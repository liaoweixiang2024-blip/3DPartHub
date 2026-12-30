import { randomBytes } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { Router, Response } from 'express';
import { getBusinessConfig } from '../../lib/businessConfig.js';
import { cacheDel } from '../../lib/cache.js';
import { storePasswordResetToken } from '../../lib/captcha.js';
import { sendPasswordResetEmail } from '../../lib/email.js';
import { revokeAllTokensBefore } from '../../lib/jwt.js';
import { clearLoginLockState } from '../../lib/loginGuard.js';
import { hashPassword } from '../../lib/password.js';
import { prisma } from '../../lib/prisma.js';
import { requestSiteUrl } from '../../lib/requestSiteUrl.js';
import {
  CONTACT_PHONE_SETTING_MESSAGE,
  getSetting,
  isValidContactPhoneSetting,
  normalizeContactPhoneSetting,
} from '../../lib/settings.js';
import { authMiddleware, type AuthRequest } from '../../middleware/auth.js';
import { requireRole } from '../../middleware/rbac.js';

const RESET_TOKEN_TTL_SECONDS = 1800;
const PASSWORD_MIN_LENGTH = 8;
const USER_ROLES = ['ADMIN', 'EDITOR', 'VIEWER', 'INTERNAL'] as const;
type UserRole = (typeof USER_ROLES)[number];
const USER_SORTS = ['created_at', 'downloads', 'favorites', 'last_login'] as const;
type UserSort = (typeof USER_SORTS)[number];
const USER_EDITABLE_TEXT_FIELDS = ['company', 'phone', 'department', 'bio'] as const;
const EXPORT_LIMIT = 5000;
const BATCH_LIMIT = 200;
// stats 接口的 Redis 缓存键（见 GET /api/admin/users/stats）
const USER_STATS_CACHE_KEY = 'cache:admin:users:stats';

/** 角色/禁用/删除等影响统计的操作成功后调用，让 tab 计数立即生效而不是等 60s 缓存过期 */
function invalidateUserStatsCache() {
  return cacheDel(USER_STATS_CACHE_KEY).catch(() => {});
}

function routeParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function queryRole(value: unknown): UserRole | undefined {
  const role = Array.isArray(value) ? value[0] : value;
  return USER_ROLES.includes(role as UserRole) ? (role as UserRole) : undefined;
}

function querySort(value: unknown): UserSort {
  const sort = Array.isArray(value) ? value[0] : value;
  return USER_SORTS.includes(sort as UserSort) ? (sort as UserSort) : 'created_at';
}

function parseIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return Array.from(new Set(value.map((id) => String(id)).filter(Boolean))).slice(0, BATCH_LIMIT);
}

function escapeCsvField(value: unknown): string {
  const str = value == null ? '' : String(value);
  // 公式注入防护：= + - @ Tab CR 开头的值在 Excel 里会当公式执行（用户把「公司」设成
  // =HYPERLINK(...) 或 =cmd|... 时，管理员打开导出表即中招）——前置单引号强制为文本，
  // 与客户端 safeSpreadsheetText 策略一致
  const guarded = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
  return /[",\n\r]/.test(guarded) ? `"${guarded.replace(/"/g, '""')}"` : guarded;
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function resolveOrderBy(sort: UserSort, order: 'asc' | 'desc'): Prisma.UserOrderByWithRelationInput[] {
  if (sort === 'downloads') return [{ downloads: { _count: order } }];
  if (sort === 'favorites') return [{ favorites: { _count: order } }];
  // 「最近活跃」按 lastActiveAt 优先、lastLoginAt 兜底（老用户在产生新活跃前 lastActiveAt 为 null）
  if (sort === 'last_login')
    return [{ lastActiveAt: { sort: order, nulls: 'last' } }, { lastLoginAt: { sort: order, nulls: 'last' } }];
  return [{ createdAt: order }];
}

const userListItemSelect = {
  id: true,
  username: true,
  email: true,
  role: true,
  company: true,
  phone: true,
  department: true,
  disabled: true,
  lastLoginAt: true,
  lastActiveAt: true,
  avatar: true,
  bio: true,
  mustChangePassword: true,
  canInvite: true,
  createdAt: true,
  _count: { select: { downloads: true, favorites: true, shareLinks: true } },
} satisfies Prisma.UserSelect;

function buildListWhere(query: Record<string, unknown>): Prisma.UserWhereInput {
  const where: Prisma.UserWhereInput = {};
  const role = queryRole(query.role);
  if (role) where.role = role;
  if (query.disabled === 'true') where.disabled = true;
  if (query.disabled === 'false') where.disabled = false;
  const search = typeof query.search === 'string' ? query.search : undefined;
  if (search) {
    where.OR = [
      { username: { contains: search, mode: 'insensitive' } },
      { email: { contains: search, mode: 'insensitive' } },
      { company: { contains: search, mode: 'insensitive' } },
    ];
  }
  return where;
}

/**
 * 若该变更会减少"在用管理员"（role=ADMIN 且未禁用）数量，且当前只剩 1 个在用管理员，返回 true。
 * 用于阻止降级 / 禁用 / 删除最后一个在用管理员。targetRemainsActiveAdmin=true 表示变更后仍是活跃管理员（无需保护）。
 */
async function wouldLoseLastActiveAdmin(
  tx: Prisma.TransactionClient,
  targetId: string,
  targetRemainsActiveAdmin: boolean,
): Promise<boolean> {
  if (targetRemainsActiveAdmin) return false;
  const current = await tx.user.findUnique({ where: { id: targetId }, select: { role: true, disabled: true } });
  if (!current || current.role !== 'ADMIN' || current.disabled) return false;
  const activeAdminCount = await tx.user.count({ where: { role: 'ADMIN', disabled: false } });
  return activeAdminCount <= 1;
}

/** 统一抛出带 code 的错误，便于事务内 catch 分流。 */
function fail(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

export function createAdminUsersRouter() {
  const router = Router();

  // ===== Stats =====
  router.get('/api/admin/users/stats', authMiddleware, requireRole('ADMIN'), async (_req, res: Response) => {
    try {
      const { cacheGetOrSet } = await import('../../lib/cache.js');
      const { value } = await cacheGetOrSet(USER_STATS_CACHE_KEY, 60, async () => {
        const [total, roleGroups, active, disabled] = await Promise.all([
          prisma.user.count(),
          prisma.user.groupBy({ by: ['role'], _count: { _all: true } }),
          prisma.user.count({ where: { OR: [{ downloads: { some: {} } }, { favorites: { some: {} } }] } }),
          prisma.user.count({ where: { disabled: true } }),
        ]);
        const roleCounts = Object.fromEntries(roleGroups.map((item) => [item.role, item._count._all]));
        return {
          total,
          admin: roleCounts.ADMIN || 0,
          editor: roleCounts.EDITOR || 0,
          viewer: roleCounts.VIEWER || 0,
          internal: roleCounts.INTERNAL || 0,
          active,
          disabled,
        };
      });
      res.json(value);
    } catch {
      res.status(500).json({ detail: '获取用户统计失败' });
    }
  });

  // ===== List =====
  router.get('/api/admin/users', authMiddleware, requireRole('ADMIN'), async (req: AuthRequest, res: Response) => {
    try {
      const { pageSizePolicy } = await getBusinessConfig();
      const defaultPageSize = Math.max(1, Math.floor(Number(pageSizePolicy.adminUserDefault) || 20));
      const maxPageSize = Math.max(1, Math.floor(Number(pageSizePolicy.adminUserMax) || 100));
      const page = Math.max(1, Number(req.query.page) || 1);
      const pageSize = Math.min(maxPageSize, Math.max(1, Number(req.query.page_size) || defaultPageSize));
      const sort = querySort(req.query.sort);
      const order = req.query.order === 'asc' ? 'asc' : 'desc';
      const where = buildListWhere(req.query as Record<string, unknown>);

      const [users, total] = await Promise.all([
        prisma.user.findMany({
          where,
          orderBy: resolveOrderBy(sort, order),
          skip: (page - 1) * pageSize,
          take: pageSize,
          select: userListItemSelect,
        }),
        prisma.user.count({ where }),
      ]);

      res.json({ total, items: users, page, pageSize });
    } catch {
      res.status(500).json({ detail: '获取用户列表失败' });
    }
  });

  // ===== Export CSV =====
  router.get(
    '/api/admin/users/export',
    authMiddleware,
    requireRole('ADMIN'),
    async (req: AuthRequest, res: Response) => {
      try {
        const sort = querySort(req.query.sort);
        const order = req.query.order === 'asc' ? 'asc' : 'desc';
        const where = buildListWhere(req.query as Record<string, unknown>);
        const users = await prisma.user.findMany({
          where,
          orderBy: resolveOrderBy(sort, order),
          take: EXPORT_LIMIT,
          select: userListItemSelect,
        });
        const header = [
          '用户名',
          '邮箱',
          '角色',
          '公司',
          '部门',
          '电话',
          '禁用',
          '下载',
          '收藏',
          '注册时间',
          '最近登录',
          '最近活跃',
        ];
        const rows = users.map((u) => [
          u.username,
          u.email,
          u.role,
          u.company ?? '',
          u.department ?? '',
          u.phone ?? '',
          u.disabled ? '是' : '否',
          u._count.downloads,
          u._count.favorites,
          u.createdAt.toISOString(),
          u.lastLoginAt ? u.lastLoginAt.toISOString() : '',
          u.lastActiveAt ? u.lastActiveAt.toISOString() : '',
        ]);
        const csv = [header, ...rows].map((r) => r.map(escapeCsvField).join(',')).join('\r\n');
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="users.csv"');
        res.send('\uFEFF' + csv); // BOM 避免 Excel 中文乱码
      } catch {
        res.status(500).json({ detail: '导出失败' });
      }
    },
  );

  // ===== Audit history for a user =====
  router.get(
    '/api/admin/users/:id/audit',
    authMiddleware,
    requireRole('ADMIN'),
    async (req: AuthRequest, res: Response) => {
      const userId = routeParam(req.params.id);
      if (!userId) {
        res.status(400).json({ detail: '用户参数无效' });
        return;
      }
      try {
        const target = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
        if (!target) {
          res.status(404).json({ detail: '用户不存在' });
          return;
        }
        const [logs, logins] = await Promise.all([
          prisma.auditLog.findMany({
            where: {
              OR: [
                // 管理员对该用户的操作（含创建：路由显式挂 auditResourceId）；
                // 用户自助操作（改资料/改密/换绑邮箱）也归 user 资源并绑定 resourceId
                { resource: 'user', resourceId: userId },
                // 历史自助行（resource 曾归 other 且未绑 resourceId）：操作者=本人，按路径兜底
                { userId, details: { path: ['path'], equals: '/api/auth/profile' } },
                { userId, details: { path: ['path'], equals: '/api/auth/password' } },
                { userId, details: { path: ['path'], equals: '/api/auth/change-email' } },
              ],
            },
            orderBy: { createdAt: 'desc' },
            take: 30,
            select: { id: true, action: true, details: true, createdAt: true, userId: true },
          }),
          // 登录尝试（含失败，statusCode 401）：登录发生时尚未认证，行上没有用户 id，
          // 靠 details.body.email 关联（成功登录的邮箱与库内一致；登录路由大小写归一，
          // 大小写不一致的失败尝试不在此列，走审计日志页看全量）。JSON 路径过滤无索引，
          // 登录行数千级扫描毫秒级，弹窗按需查询可接受
          prisma.auditLog.findMany({
            where: {
              resource: 'auth',
              action: 'login',
              details: { path: ['body', 'email'], equals: target.email },
            },
            orderBy: { createdAt: 'desc' },
            take: 30,
            select: { id: true, details: true, createdAt: true },
          }),
        ]);
        // 操作人用户名（audit.userId 是执行管理员的 id）：弹窗「最近管理操作」显示谁操作的
        const operatorIds = [...new Set(logs.map((log) => log.userId).filter((v): v is string => Boolean(v)))];
        const operators = operatorIds.length
          ? await prisma.user.findMany({ where: { id: { in: operatorIds } }, select: { id: true, username: true } })
          : [];
        const operatorNameById = new Map(operators.map((operator) => [operator.id, operator.username]));
        res.json({
          items: logs.map((log) => ({
            ...log,
            operatorName: log.userId ? (operatorNameById.get(log.userId) ?? null) : null,
          })),
          logins,
        });
      } catch {
        res.status(500).json({ detail: '获取审计记录失败' });
      }
    },
  );

  // ===== General edit (company/phone/department/bio/role/mustChangePassword/disabled) =====
  router.put('/api/admin/users/:id', authMiddleware, requireRole('ADMIN'), async (req: AuthRequest, res: Response) => {
    const userId = routeParam(req.params.id);
    if (!userId) {
      res.status(400).json({ detail: '用户参数无效' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const actorId = req.user!.userId;

    const data: Prisma.UserUpdateInput = {};
    for (const field of USER_EDITABLE_TEXT_FIELDS) {
      if (body[field] !== undefined) {
        data[field] = body[field] === null ? null : String(body[field]).slice(0, 500);
      }
    }
    if (typeof body.mustChangePassword === 'boolean') data.mustChangePassword = body.mustChangePassword;
    if (typeof body.canInvite === 'boolean') data.canInvite = body.canInvite;

    // 管理员改邮箱：普通用户走「换绑邮箱」双向验证（旧邮箱收不到码时无解，如默认种子邮箱），
    // 管理员操作本身是受信通道（登录 + 审计日志），允许直改；格式与唯一性仍强校验。
    let emailChanged = false;
    if (body.email !== undefined) {
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        res.status(400).json({ detail: '邮箱格式无效' });
        return;
      }
      const existing = await prisma.user.findUnique({ where: { email }, select: { id: true } });
      if (existing && existing.id !== userId) {
        res.status(409).json({ detail: '该邮箱已被其他账号使用' });
        return;
      }
      data.email = email;
    }

    const wantRole = USER_ROLES.includes(body.role as UserRole) ? (body.role as UserRole) : undefined;
    const wantDisabled = typeof body.disabled === 'boolean' ? body.disabled : undefined;

    let roleOrDisableChanged = false;
    try {
      const updated = await prisma.$transaction(
        async (tx) => {
          const current = await tx.user.findUnique({
            where: { id: userId },
            select: { id: true, role: true, disabled: true, email: true },
          });
          if (!current) throw fail('P2025', 'NOT_FOUND');

          // 邮箱未变化时从 data 剔除，避免空更新或误触发登录态作废
          if (data.email && data.email === current.email) {
            delete data.email;
          } else if (data.email) {
            emailChanged = true;
          }

          if (wantRole && wantRole !== current.role) {
            if (userId === actorId) throw fail('SELF', 'SELF');
            if (await wouldLoseLastActiveAdmin(tx, userId, wantRole === 'ADMIN'))
              throw fail('LAST_ADMIN', 'LAST_ADMIN');
            data.role = wantRole;
            roleOrDisableChanged = true;
          }
          if (wantDisabled !== undefined && wantDisabled !== current.disabled) {
            if (userId === actorId) throw fail('SELF', 'SELF');
            if (wantDisabled && (await wouldLoseLastActiveAdmin(tx, userId, false))) {
              throw fail('LAST_ADMIN', 'LAST_ADMIN');
            }
            data.disabled = wantDisabled;
            roleOrDisableChanged = true;
          }

          if (Object.keys(data).length === 0) {
            throw fail('NO_CHANGE', 'NO_CHANGE');
          }

          return tx.user.update({
            where: { id: userId },
            data,
            select: {
              id: true,
              username: true,
              email: true,
              role: true,
              company: true,
              phone: true,
              department: true,
              bio: true,
              disabled: true,
              mustChangePassword: true,
              canInvite: true,
              lastLoginAt: true,
              createdAt: true,
            },
          });
        },
        { isolationLevel: 'Serializable' },
      );

      if (roleOrDisableChanged || emailChanged) {
        // 邮箱是登录凭证：换绑后作废旧令牌强制重新登录（与自助换绑邮箱一致），并清用户缓存
        await Promise.all([
          revokeAllTokensBefore(userId, nowSeconds()).catch(() => {}),
          cacheDel(`auth:user:${userId}`).catch(() => {}),
          ...(roleOrDisableChanged ? [invalidateUserStatsCache()] : []),
        ]);
      }
      res.json({ data: updated });
    } catch (err: unknown) {
      const code = err instanceof Error && 'code' in err ? (err as NodeJS.ErrnoException).code : undefined;
      if (code === 'P2025') {
        res.status(404).json({ detail: '用户不存在' });
        return;
      }
      if (code === 'SELF') {
        res.status(400).json({ detail: '不能对自己执行该操作' });
        return;
      }
      if (code === 'LAST_ADMIN') {
        res.status(400).json({ detail: '不能移除最后一个在用管理员' });
        return;
      }
      if (code === 'NO_CHANGE') {
        res.status(400).json({ detail: '没有需要更新的字段' });
        return;
      }
      if (code === 'P2034') {
        // Serializable 冲突：两个管理员并发互降时保护计数会失效，SSI 会让其中一方
        // 序列化失败——提示重试即可，绝不放行成 0 名在用管理员
        res.status(409).json({ detail: '操作与并发管理操作冲突，请重试' });
        return;
      }
      if (code === 'P2002') {
        // 并发改到同一邮箱：事务外的预检拦不住，数据库唯一约束兜底
        res.status(409).json({ detail: '该邮箱已被其他账号使用' });
        return;
      }
      res.status(500).json({ detail: '更新用户失败' });
    }
  });

  // ===== Update role (inline select 兼容入口) =====
  router.put(
    '/api/admin/users/:id/role',
    authMiddleware,
    requireRole('ADMIN'),
    async (req: AuthRequest, res: Response) => {
      const { role } = req.body;
      const userId = routeParam(req.params.id);
      if (!userId) {
        res.status(400).json({ detail: '用户参数无效' });
        return;
      }
      if (!USER_ROLES.includes(role as UserRole)) {
        res.status(400).json({ detail: '无效的角色' });
        return;
      }
      if (userId === req.user!.userId && role !== 'ADMIN') {
        res.status(400).json({ detail: '不能修改自己的角色' });
        return;
      }
      try {
        const user = await prisma.$transaction(
          async (tx) => {
            const current = await tx.user.findUnique({ where: { id: userId }, select: { role: true, disabled: true } });
            if (!current) throw fail('P2025', 'NOT_FOUND');
            if (current.role === 'ADMIN' && role !== 'ADMIN') {
              const adminCount = await tx.user.count({ where: { role: 'ADMIN', disabled: false } });
              if (adminCount <= 1) throw fail('LAST_ADMIN', 'LAST_ADMIN');
            }
            return tx.user.update({
              where: { id: userId },
              data: { role },
              select: { id: true, username: true, email: true, role: true },
            });
          },
          { isolationLevel: 'Serializable' },
        );
        await Promise.all([
          revokeAllTokensBefore(userId, nowSeconds()).catch(() => {}),
          cacheDel(`auth:user:${userId}`).catch(() => {}),
          invalidateUserStatsCache(),
        ]);
        res.json({ data: user });
      } catch (err: unknown) {
        const code = err instanceof Error && 'code' in err ? (err as NodeJS.ErrnoException).code : undefined;
        if (code === 'P2025') {
          res.status(404).json({ detail: '用户不存在' });
          return;
        }
        if (code === 'LAST_ADMIN') {
          res.status(400).json({ detail: '不能移除最后一个管理员' });
          return;
        }
        if (code === 'P2034') {
          res.status(409).json({ detail: '操作与并发管理操作冲突，请重试' });
          return;
        }
        res.status(500).json({ detail: '修改角色失败' });
      }
    },
  );

  // ===== Reset password (set temp password) =====
  // ===== Create user（管理员直建账号） =====
  // 与注册同一套校验策略（用户名/密码/邮箱/手机号），但管理员操作可信：
  // 免邮箱验证码、免邀请码；默认强制首次登录改密（管理员设的是转交用的临时密码）。
  router.post('/api/admin/users', authMiddleware, requireRole('ADMIN'), async (req: AuthRequest, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const role = queryRole(body.role) ?? 'VIEWER';
    const company = typeof body.company === 'string' ? body.company.trim() : '';
    const department = typeof body.department === 'string' ? body.department.trim() : '';
    const phone = normalizeContactPhoneSetting(body.phone);

    const passwordMinLength = Math.max(
      6,
      Math.floor(Number(await getSetting<number>('security_password_min_length')) || 8),
    );
    const usernameMinLength = Math.max(
      1,
      Math.floor(Number(await getSetting<number>('security_username_min_length')) || 2),
    );
    const usernameMaxLength = Math.max(
      usernameMinLength,
      Math.floor(Number(await getSetting<number>('security_username_max_length')) || 32),
    );

    if (password.length < passwordMinLength || password.length > 128) {
      res.status(400).json({ detail: `密码长度应在${passwordMinLength}-128位之间` });
      return;
    }
    if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      res.status(400).json({ detail: '邮箱格式不正确' });
      return;
    }
    if (username.length < usernameMinLength || username.length > usernameMaxLength) {
      res.status(400).json({ detail: `用户名长度应在${usernameMinLength}-${usernameMaxLength}位之间` });
      return;
    }
    if (!/^[\p{L}\p{N}_\-.]+$/u.test(username)) {
      res.status(400).json({ detail: '用户名只能包含字母、数字、下划线、连字符和点' });
      return;
    }
    if (
      body.phone !== undefined &&
      body.phone !== null &&
      body.phone !== '' &&
      !isValidContactPhoneSetting(body.phone)
    ) {
      res.status(400).json({ detail: CONTACT_PHONE_SETTING_MESSAGE });
      return;
    }

    try {
      const existing = await prisma.user.findFirst({
        where: { OR: [{ username }, { email }] },
        select: { id: true },
      });
      if (existing) {
        res.status(409).json({ detail: '用户名或邮箱已存在' });
        return;
      }

      const passwordHash = await hashPassword(password);
      const created = await prisma.user.create({
        data: {
          username,
          email,
          passwordHash,
          role,
          company: company || null,
          department: department || null,
          phone: phone || null,
          // 管理员设的密码视为转交用的临时密码，默认强制首登改密（可显式关掉）
          mustChangePassword: body.mustChangePassword !== false,
        },
        select: userListItemSelect,
      });
      await invalidateUserStatsCache();
      // autoAudit 从路由参数推不出新建用户的 id（POST /api/admin/users 无 :id），
      // 显式挂给审计中间件，让被创建用户的编辑弹窗能看到「创建用户」记录
      res.locals.auditResourceId = created.id;
      res.status(201).json(created);
    } catch (err: unknown) {
      // 并发创建同名/同邮箱：findFirst 预检与 create 之间存在竞态，数据库唯一约束
      // 兜底抛 P2002——给管理员友好响应而不是 500
      if (err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'P2002') {
        res.status(409).json({ detail: '用户名或邮箱已存在' });
        return;
      }
      res.status(500).json({ detail: '创建用户失败' });
    }
  });

  router.post(
    '/api/admin/users/:id/reset-password',
    authMiddleware,
    requireRole('ADMIN'),
    async (req: AuthRequest, res: Response) => {
      const userId = routeParam(req.params.id);
      if (!userId) {
        res.status(400).json({ detail: '用户参数无效' });
        return;
      }
      const { password } = (req.body ?? {}) as { password?: unknown };
      if (typeof password !== 'string' || password.length < PASSWORD_MIN_LENGTH) {
        res.status(400).json({ detail: `密码至少 ${PASSWORD_MIN_LENGTH} 位` });
        return;
      }
      try {
        const passwordHash = await hashPassword(password);
        await prisma.user.update({
          where: { id: userId },
          data: { passwordHash, mustChangePassword: true },
        });
        await Promise.all([
          revokeAllTokensBefore(userId, nowSeconds()).catch(() => {}),
          cacheDel(`auth:user:${userId}`).catch(() => {}),
        ]);
        res.json({ ok: true });
      } catch (err: unknown) {
        if (err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'P2025') {
          res.status(404).json({ detail: '用户不存在' });
          return;
        }
        res.status(500).json({ detail: '重置密码失败' });
      }
    },
  );

  // ===== Send reset email =====
  router.post(
    '/api/admin/users/:id/send-reset-email',
    authMiddleware,
    requireRole('ADMIN'),
    async (req: AuthRequest, res: Response) => {
      const userId = routeParam(req.params.id);
      if (!userId) {
        res.status(400).json({ detail: '用户参数无效' });
        return;
      }
      try {
        const user = await prisma.user.findUnique({
          where: { id: userId },
          select: { id: true, email: true },
        });
        if (!user) {
          res.status(404).json({ detail: '用户不存在' });
          return;
        }
        const token = randomBytes(32).toString('hex');
        await storePasswordResetToken(token, user.id, RESET_TOKEN_TTL_SECONDS);
        await sendPasswordResetEmail(user.email, token, requestSiteUrl(req));
        res.json({ ok: true });
      } catch {
        res.status(500).json({ detail: '发送重置邮件失败' });
      }
    },
  );

  // ===== Unlock login (clear login failure counters) =====
  // 登录防爆破三层：邮箱 5 次失败→图形验证码 / 30 次→临时锁号 / IP 20 次→网络锁。
  // 锁号与网络锁默认 15 分钟自动解除；此接口供管理员立即解锁被误伤的用户。
  router.post(
    '/api/admin/users/unlock-login',
    authMiddleware,
    requireRole('ADMIN'),
    async (req: AuthRequest, res: Response) => {
      const body = (req.body ?? {}) as { email?: unknown; ip?: unknown };
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        res.status(400).json({ detail: '邮箱格式无效' });
        return;
      }
      const ip = typeof body.ip === 'string' ? body.ip : undefined;
      try {
        const user = await prisma.user.findUnique({ where: { email }, select: { id: true, email: true } });
        if (!user) {
          res.status(404).json({ detail: '用户不存在' });
          return;
        }
        await clearLoginLockState({ email: user.email, ip });
        res.json({ ok: true, email: user.email });
      } catch {
        res.status(500).json({ detail: '解锁失败' });
      }
    },
  );

  // ===== Batch (role / disable / enable) =====
  router.post(
    '/api/admin/users/batch',
    authMiddleware,
    requireRole('ADMIN'),
    async (req: AuthRequest, res: Response) => {
      const actorId = req.user!.userId;
      const body = (req.body ?? {}) as Record<string, unknown>;
      const ids = parseIds(body.ids);
      const action = body.action;
      if (!ids.length) {
        res.status(400).json({ detail: '请选择用户' });
        return;
      }
      if (action !== 'role' && action !== 'disable' && action !== 'enable') {
        res.status(400).json({ detail: '无效的操作' });
        return;
      }
      const role = action === 'role' ? queryRole(body.role) : undefined;
      if (action === 'role' && !role) {
        res.status(400).json({ detail: '无效的角色' });
        return;
      }

      try {
        const now = nowSeconds();
        const result = await prisma.$transaction(
          async (tx) => {
            const targets = await tx.user.findMany({
              where: { id: { in: ids } },
              select: { id: true, role: true, disabled: true },
            });
            const updated: string[] = [];
            const skipped: Array<{ id: string; reason: string }> = [];
            for (const t of targets) {
              if (t.id === actorId) {
                skipped.push({ id: t.id, reason: '不能操作自己' });
                continue;
              }
              if (action === 'role' && role && role !== t.role) {
                if (await wouldLoseLastActiveAdmin(tx, t.id, role === 'ADMIN')) {
                  skipped.push({ id: t.id, reason: '最后一个管理员' });
                  continue;
                }
                await tx.user.update({ where: { id: t.id }, data: { role } });
                updated.push(t.id);
              } else if (action === 'disable' && !t.disabled) {
                if (await wouldLoseLastActiveAdmin(tx, t.id, false)) {
                  skipped.push({ id: t.id, reason: '最后一个管理员' });
                  continue;
                }
                await tx.user.update({ where: { id: t.id }, data: { disabled: true } });
                updated.push(t.id);
              } else if (action === 'enable' && t.disabled) {
                await tx.user.update({ where: { id: t.id }, data: { disabled: false } });
                updated.push(t.id);
              } else {
                skipped.push({ id: t.id, reason: '无需变更' });
              }
            }
            return { updated, skipped };
          },
          { isolationLevel: 'Serializable' },
        );
        await Promise.all([
          ...result.updated.flatMap((id) => [
            revokeAllTokensBefore(id, now).catch(() => {}),
            cacheDel(`auth:user:${id}`).catch(() => {}),
          ]),
          ...(result.updated.length > 0 ? [invalidateUserStatsCache()] : []),
        ]);
        res.json(result);
      } catch (err: unknown) {
        const code = err instanceof Error && 'code' in err ? (err as NodeJS.ErrnoException).code : undefined;
        if (code === 'P2034') {
          res.status(409).json({ detail: '操作与并发管理操作冲突，请重试' });
          return;
        }
        res.status(500).json({ detail: '批量操作失败' });
      }
    },
  );

  // ===== Delete (self + last-active-admin 保护) =====
  router.delete(
    '/api/admin/users/:id',
    authMiddleware,
    requireRole('ADMIN'),
    async (req: AuthRequest, res: Response) => {
      const userId = routeParam(req.params.id);
      const actorId = req.user!.userId;
      if (!userId) {
        res.status(400).json({ detail: '用户参数无效' });
        return;
      }
      if (userId === actorId) {
        res.status(400).json({ detail: '不能删除自己' });
        return;
      }
      try {
        await prisma.$transaction(
          async (tx) => {
            if (await wouldLoseLastActiveAdmin(tx, userId, false)) throw fail('LAST_ADMIN', 'LAST_ADMIN');
            const exists = await tx.user.findUnique({ where: { id: userId }, select: { id: true } });
            if (!exists) throw fail('P2025', 'NOT_FOUND');
            // 防级联误删：该用户名下有模型/版本时禁止直接删除——否则 user.delete 会因 schema
            // onDelete:Cascade 连带硬删其全部模型/版本/收藏/下载/评论/分享（跨 6 表，不可逆，无回收站）。
            // 要求先在「模型管理」转移归属或先删除这些模型。
            const [modelCount, versionCount] = await Promise.all([
              tx.model.count({ where: { createdById: userId } }),
              tx.modelVersion.count({ where: { createdById: userId } }),
            ]);
            if (modelCount > 0 || versionCount > 0) throw fail('HAS_CONTENT', 'HAS_CONTENT');
            // 业务记录（工单/询价/选型分享）的 user 关联为 FK Restrict，直接删会被数据库拒绝（P2003）。
            // 这些记录属业务历史、应保留——要求改用「禁用账号」，而非随删用户消失。
            const [ticketCount, inquiryCount, selectionShareCount] = await Promise.all([
              tx.supportTicket.count({ where: { userId } }),
              tx.inquiry.count({ where: { userId } }),
              tx.selectionShare.count({ where: { createdById: userId } }),
            ]);
            if (ticketCount > 0 || inquiryCount > 0 || selectionShareCount > 0) {
              throw fail('HAS_RECORDS', 'HAS_RECORDS');
            }
            await tx.user.delete({ where: { id: userId } });
          },
          { isolationLevel: 'Serializable' },
        );
        await Promise.all([
          revokeAllTokensBefore(userId, nowSeconds()).catch(() => {}),
          cacheDel(`auth:user:${userId}`).catch(() => {}),
          invalidateUserStatsCache(),
        ]);
        res.json({ message: '用户已删除' });
      } catch (err: unknown) {
        const code = err instanceof Error && 'code' in err ? (err as NodeJS.ErrnoException).code : undefined;
        if (code === 'LAST_ADMIN') {
          res.status(400).json({ detail: '不能删除最后一个在用管理员' });
          return;
        }
        if (code === 'P2025') {
          res.status(404).json({ detail: '用户不存在' });
          return;
        }
        if (code === 'HAS_CONTENT') {
          res.status(400).json({
            detail:
              '该用户名下还有模型或模型版本，直接删除会连带清空其全部模型/版本/收藏/下载/评论/分享（不可逆）。请先在「模型管理」将这些模型的归属转移给其他用户，或先删除这些模型，再删除该用户。',
          });
          return;
        }
        if (code === 'HAS_RECORDS') {
          res.status(400).json({
            detail: '该用户存在工单、询价或选型分享等业务记录（需保留），无法直接删除。建议改用「禁用账号」。',
          });
          return;
        }
        if (code === 'P2003') {
          res.status(400).json({
            detail: '该用户存在关联业务记录，无法直接删除。建议改用「禁用账号」。',
          });
          return;
        }
        if (code === 'P2034') {
          res.status(409).json({ detail: '操作与并发管理操作冲突，请重试' });
          return;
        }
        res.status(500).json({ detail: '删除用户失败' });
      }
    },
  );

  return router;
}
