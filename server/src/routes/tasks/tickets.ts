import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { NextFunction, Router, Response } from 'express';
import multer from 'multer';
import { sendAcceleratedFile } from '../../lib/acceleratedDownload.js';
import { getBusinessConfig, labelFor } from '../../lib/businessConfig.js';
import { checkRateLimit } from '../../lib/captcha.js';
import { config } from '../../lib/config.js';
import { createProtectedResourceToken, verifyProtectedResourceToken } from '../../lib/downloadTokenStore.js';
import { logger } from '../../lib/logger.js';
import { prisma } from '../../lib/prisma.js';
import { requestSiteUrl } from '../../lib/requestSiteUrl.js';
import { optionalString } from '../../lib/requestValidation.js';
import { sendResourceError } from '../../lib/resourceErrorPage.js';
import {
  DEMAND_DUPLICATE_WINDOW_MS,
  MESSAGE_DUPLICATE_WINDOW_MS,
  cleanUserText,
  duplicateSince,
  lowQualitySubmissionReason,
} from '../../lib/submissionGuards.js';
import {
  ticketAttachmentExts,
  ticketAttachmentMaxBytes,
  ticketAttachmentMaxCount,
  ticketAttachmentMaxSizeMb,
} from '../../lib/uploadLimits.js';
import { authMiddleware, getVerifiedRequestUser, type AuthRequest } from '../../middleware/auth.js';
import { requireRole } from '../../middleware/rbac.js';
import {
  conversationAttachmentLimiter,
  conversationMessageLimiter,
  demandSubmissionLimiter,
} from '../../middleware/security.js';
import { createNotification } from '../notifications.js';

function createTicketAttachmentUpload(maxBytes: number, allowedExts: string[]) {
  return multer({
    defParamCharset: 'utf-8',
    storage: multer.diskStorage({
      destination: (_req, _file, cb) => {
        const dir = join(process.cwd(), config.staticDir, 'ticket-attachments');
        if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
        cb(null, dir);
      },
      filename: (req, file, cb) => {
        const ext = extname(file.originalname).toLowerCase();
        // 文件名嵌入工单 ID：附件与工单构造性绑定，GET 侧凭 `<ticketId>-` 前缀校验
        // 归属，别的工单的文件名无法挂进本工单的 URL（归属校验见 GET 附件分支）
        const resourceId = String(req.params?.id || '');
        const boundPrefix = /^[a-f0-9-]{8,64}$/i.test(resourceId) ? `${resourceId}-` : '';
        cb(null, `${boundPrefix}${randomUUID().slice(0, 12)}${ext}`);
      },
    }),
    limits: { fileSize: maxBytes },
    fileFilter: (_req, file, cb) => {
      const ext = extname(file.originalname).toLowerCase();
      if (!ext) {
        cb(new Error('文件必须包含扩展名'));
        return;
      }
      // 强制扩展名白名单（来自后台 ticketAttachmentExts，默认仅图片），杜绝 .html/.svg 等可执行类型
      if (!allowedExts.includes(ext)) {
        cb(new Error(`不支持的附件类型，仅支持：${allowedExts.join('、')}`));
        return;
      }
      cb(null, true);
    },
  });
}

async function ticketAttachmentUpload(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const { uploadPolicy } = await getBusinessConfig();
    const maxMb = ticketAttachmentMaxSizeMb(uploadPolicy);
    const allowedExts = ticketAttachmentExts(uploadPolicy);
    createTicketAttachmentUpload(ticketAttachmentMaxBytes(uploadPolicy), allowedExts).single('file')(
      req,
      res,
      (err) => {
        if (!err) {
          next();
          return;
        }
        if ((err as { code?: string }).code === 'LIMIT_FILE_SIZE') {
          res.status(413).json({ detail: `附件不能超过 ${maxMb}MB` });
          return;
        }
        // fileFilter 拒绝（扩展名不在白名单）等客户端可纠正的错误，返回 400 + 友好提示
        res.status(400).json({ detail: err instanceof Error ? err.message : '附件校验失败' });
      },
    );
  } catch (err) {
    next(err);
  }
}

function param(req: { params: Record<string, string | string[]> }, key: string): string {
  const v = req.params[key];
  return Array.isArray(v) ? v[0] : v;
}

/** 创建工单时随表单携带的附件（multipart files[]）。非 multipart 请求（既有 JSON
 *  调用方）直接放行；白名单/大小/数量与消息附件同一套 uploadPolicy。 */
async function ticketCreateAttachmentsUpload(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const { uploadPolicy } = await getBusinessConfig();
    const maxMb = ticketAttachmentMaxSizeMb(uploadPolicy);
    const allowedExts = ticketAttachmentExts(uploadPolicy);
    const maxCount = ticketAttachmentMaxCount(uploadPolicy);
    createTicketAttachmentUpload(ticketAttachmentMaxBytes(uploadPolicy), allowedExts).array('files', maxCount)(
      req,
      res,
      (err) => {
        if (!err) {
          next();
          return;
        }
        // multer 2.x 报错时自会回收已落盘文件（abortWithError → removeUploadedFiles）
        const code = (err as { code?: string }).code;
        if (code === 'LIMIT_FILE_SIZE') {
          res.status(413).json({ detail: `附件不能超过 ${maxMb}MB` });
          return;
        }
        if (code === 'LIMIT_UNEXPECTED_FILE' || code === 'LIMIT_FILE_COUNT') {
          res.status(400).json({ detail: `附件最多 ${maxCount} 个` });
          return;
        }
        res.status(400).json({ detail: err instanceof Error ? err.message : '附件校验失败' });
      },
    );
  } catch (err) {
    next(err);
  }
}

function ticketAttachmentFileName(attachment: string | null | undefined): string | null {
  if (!attachment) return null;
  const fileName = basename(attachment.split(/[?#]/)[0]);
  if (!fileName || fileName === '.' || fileName === '..') return null;
  return fileName;
}

function ticketAttachmentResourceId(ticketId: string, fileName: string): string {
  return `${ticketId}:${fileName}`;
}

function ticketAttachmentUrl(ticketId: string, attachment: string | null | undefined, token?: string): string | null {
  const fileName = ticketAttachmentFileName(attachment);
  if (!fileName) return null;
  const params = token ? `?download_token=${encodeURIComponent(token)}` : '';
  return `/api/tickets/${encodeURIComponent(ticketId)}/attachments/${encodeURIComponent(fileName)}${params}`;
}

function createTicketAttachmentUrl(
  ticketId: string,
  attachment: string | null | undefined,
  user: { userId: string; role: string },
): string | null {
  const fileName = ticketAttachmentFileName(attachment);
  if (!fileName) return null;
  const created = createProtectedResourceToken({
    type: 'ticket-attachment',
    resourceId: ticketAttachmentResourceId(ticketId, fileName),
    userId: user.userId,
    role: user.role,
    singleUse: false,
  });
  return ticketAttachmentUrl(ticketId, fileName, created.token);
}

function normalizeTicketAttachmentInput(ticketId: string, attachment: unknown): string | null {
  if (typeof attachment !== 'string' || !attachment.trim()) return null;
  // 只接受本工单前缀的附件 URL（消息上传接口原样返回的形态）。/static 直链旁路
  // 已移除——它允许把任意文件名挂进自己的消息，配合 GET 侧归属校验形成交叉越权
  if (!attachment.startsWith(`/api/tickets/${ticketId}/attachments/`)) {
    return null;
  }
  return ticketAttachmentUrl(ticketId, attachment);
}

// 工单来源仅允许站内白名单路径（模型详情 / 选型 / 首页搜索），存相对路径，杜绝外链与开放重定向
const TICKET_SOURCE_URL_PREFIXES = ['/model/', '/selection', '/?q='];

function cleanTicketSourceUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 300) return null;
  if (!TICKET_SOURCE_URL_PREFIXES.some((prefix) => trimmed.startsWith(prefix))) return null;
  try {
    const parsed = new URL(trimmed, 'http://ticket.source.local');
    if (parsed.origin !== 'http://ticket.source.local') return null;
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return null;
  }
}

export function createSupportTicketRouter() {
  const router = Router();

  // Create support ticket
  router.post(
    '/api/tasks',
    authMiddleware,
    demandSubmissionLimiter,
    ticketCreateAttachmentsUpload,
    async (req: AuthRequest, res: Response) => {
      const { basePart, classification, description } = req.body;
      const cleanDescription = cleanUserText(description);
      const cleanBasePart = cleanUserText(basePart, 120);
      const cleanSourceUrl = cleanTicketSourceUrl(req.body.sourceUrl);
      // multipart 附件已落盘：校验失败的早退路径必须清掉，否则留孤儿文件
      const uploadedFiles = (req.files as Express.Multer.File[] | undefined) ?? [];
      const discardUploads = () => {
        for (const file of uploadedFiles) rmSync(file.path, { force: true });
      };

      if (!cleanDescription) {
        discardUploads();
        res.status(400).json({ detail: '问题描述不能为空' });
        return;
      }
      const qualityReason = lowQualitySubmissionReason(cleanDescription, '问题描述');
      if (qualityReason) {
        discardUploads();
        res.status(400).json({ detail: qualityReason });
        return;
      }

      try {
        // 并发双击防抖：NX 锁 2 秒——查重是「先查后建」，纯查重挡不住毫秒级竞态窗口，
        // 两个并发请求只放行一个进创建
        if (!(await checkRateLimit(`ticket_create:${req.user!.userId}`, 2))) {
          discardUploads();
          res.status(429).json({ detail: '请求正在处理，请稍候重试' });
          return;
        }
        const { ticketClassifications } = await getBusinessConfig();
        const enabledClassifications = ticketClassifications
          .filter((item) => item.enabled !== false)
          .map((item) => item.value);
        const normalizedClassification = enabledClassifications.includes(classification)
          ? classification
          : enabledClassifications[0] || 'dimension';
        const duplicate = await prisma.supportTicket.findFirst({
          where: {
            userId: req.user!.userId,
            basePart: cleanBasePart || null,
            classification: normalizedClassification,
            description: cleanDescription,
            createdAt: { gte: duplicateSince(DEMAND_DUPLICATE_WINDOW_MS) },
          },
          select: { id: true },
        });
        if (duplicate) {
          discardUploads();
          res.status(409).json({ detail: '类似需求已提交，请在原工单中补充说明' });
          return;
        }
        const ticket = await prisma.supportTicket.create({
          data: {
            userId: req.user!.userId,
            basePart: cleanBasePart || null,
            sourceUrl: cleanSourceUrl,
            classification: normalizedClassification,
            description: cleanDescription,
          },
          include: { user: { select: { username: true, email: true } } },
        });
        const ticketTitle = labelFor(ticketClassifications, ticket.classification);
        await createNotification({
          userId: ticket.userId,
          title: '工单已创建',
          message: `您的工单「${ticketTitle}」已进入处理队列`,
          type: 'ticket',
          audience: 'user',
          relatedId: ticket.id,
          siteUrl: requestSiteUrl(req),
          emailTemplateKey: 'ticket_created',
          emailVars: { username: ticket.user.username, ticketTitle },
        }).catch(() => {});
        try {
          const admins = await prisma.user.findMany({ where: { role: 'ADMIN' }, select: { id: true } });
          await Promise.all(
            admins.map((admin) =>
              createNotification({
                userId: admin.id,
                title: '新工单',
                message: `${ticket.user.username} 提交了新的工单「${ticketTitle}」`,
                type: 'ticket',
                audience: 'admin',
                relatedId: ticket.id,
                siteUrl: requestSiteUrl(req),
                emailTemplateKey: 'ticket_admin_new',
                emailVars: { username: ticket.user.username, ticketTitle },
              }).catch(() => {}),
            ),
          );
        } catch {
          /* best-effort admin notification */
        }
        // 表单附件落为工单消息（content 为空、只挂附件）：不触发通知与状态流转，
        // 与创建后的手动回复（每条都会通知全部管理员）区分开
        let attachedCount = 0;
        for (const file of uploadedFiles) {
          try {
            await prisma.ticketMessage.create({
              data: {
                ticketId: ticket.id,
                userId: req.user!.userId,
                content: '',
                attachment: `/api/tickets/${ticket.id}/attachments/${file.filename}`,
                isAdmin: false,
              },
            });
            attachedCount += 1;
          } catch {
            rmSync(file.path, { force: true }); // best-effort：单附件失败不阻塞工单创建
          }
        }
        res.json({ id: ticket.id, status: ticket.status, attachments: attachedCount });
      } catch {
        discardUploads();
        res.status(500).json({ detail: '创建工单失败' });
      }
    },
  );

  // User: list own support tickets
  router.get('/api/my-tickets', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
      if (!prisma) {
        res.json([]);
        return;
      }
      const { pageSizePolicy } = await getBusinessConfig();
      const ticketListMax = Math.max(1, Math.floor(Number(pageSizePolicy.ticketListMax) || 50));
      const tickets = await prisma.supportTicket.findMany({
        where: { userId: req.user!.userId },
        orderBy: { createdAt: 'desc' },
        take: ticketListMax,
      });
      res.json(tickets);
    } catch {
      res.json([]);
    }
  });

  // Admin: list all support tickets
  router.get('/api/tickets', authMiddleware, requireRole('ADMIN'), async (req: AuthRequest, res: Response) => {
    try {
      if (!prisma) {
        res.json([]);
        return;
      }
      const { pageSizePolicy } = await getBusinessConfig();
      const ticketListMax = Math.max(1, Math.floor(Number(pageSizePolicy.ticketListMax) || 50));
      const page = Math.max(1, Number(req.query.page) || 1);
      const skip = (page - 1) * ticketListMax;
      const tickets = await prisma.supportTicket.findMany({
        orderBy: { createdAt: 'desc' },
        take: ticketListMax,
        skip,
        include: { user: { select: { username: true, email: true, avatar: true } } },
      });
      res.json(tickets);
    } catch {
      res.json([]);
    }
  });

  // Get single ticket (owner or admin)
  router.get('/api/tickets/:id', authMiddleware, async (req: AuthRequest, res: Response) => {
    const ticketId = param(req, 'id');
    try {
      if (!prisma) {
        res.status(404).json({ detail: '工单不存在' });
        return;
      }
      const ticket = await prisma.supportTicket.findUnique({
        where: { id: ticketId },
        include: { user: { select: { username: true, email: true, avatar: true } } },
      });
      if (!ticket) {
        res.status(404).json({ detail: '工单不存在' });
        return;
      }
      if (ticket.userId !== req.user!.userId && req.user!.role !== 'ADMIN') {
        res.status(403).json({ detail: '无权访问' });
        return;
      }
      res.json(ticket);
    } catch {
      res.status(500).json({ detail: '获取工单失败' });
    }
  });

  // Admin: update ticket status
  router.put('/api/tickets/:id', authMiddleware, requireRole('ADMIN'), async (req: AuthRequest, res: Response) => {
    try {
      if (!prisma) {
        res.status(500).json({ error: 'DB unavailable' });
        return;
      }
      const { status } = req.body;
      const { ticketStatuses, ticketClassifications } = await getBusinessConfig();
      if (!ticketStatuses.some((item) => item.value === status)) {
        res.status(400).json({ detail: '无效状态' });
        return;
      }
      const existing = await prisma.supportTicket.findUnique({
        where: { id: req.params.id as string },
        include: { user: { select: { username: true } } },
      });
      if (!existing) {
        res.status(404).json({ detail: '工单不存在' });
        return;
      }
      // 同状态短路：重复设置同一状态不更新、不给用户重复发通知+邮件（与询价单一致）
      if (existing.status === status) {
        res.json(existing);
        return;
      }
      // 终态不可逆：已关闭/已解决的工单不能改回其他状态（与消息/附件上传的终态口径一致），
      // 否则误操作或脚本可复活已终结工单并反复触发通知
      const terminalStatuses = new Set(ticketStatuses.filter((item) => item.terminal).map((item) => item.value));
      terminalStatuses.add('closed');
      terminalStatuses.add('resolved');
      if (terminalStatuses.has(existing.status)) {
        res.status(400).json({ detail: '该工单已终结，状态不可再变更' });
        return;
      }
      // 条件更新收口并发窗口：where 带「仍处于读到的旧状态」前置——两个管理员并发时
      // 后到者命中 0 行（工单已进终态），拒绝而不是把终态工单改活并重复发通知
      const updated = await prisma.supportTicket.updateMany({
        where: { id: req.params.id as string, status: existing.status },
        data: { status },
      });
      if (updated.count === 0) {
        res.status(400).json({ detail: '该工单状态刚被其他操作变更，请刷新后重试' });
        return;
      }
      const ticket = await prisma.supportTicket.findUnique({
        where: { id: req.params.id as string },
        include: { user: { select: { username: true } } },
      });
      if (!ticket) {
        res.status(404).json({ detail: '工单不存在' });
        return;
      }
      // Notify user about status change
      await createNotification({
        userId: ticket.userId,
        title: '工单状态更新',
        message: `您的工单「${labelFor(ticketClassifications, ticket.classification)}」状态已更新为「${labelFor(ticketStatuses, status)}」`,
        type: 'ticket',
        audience: 'user',
        relatedId: ticket.id,
        siteUrl: requestSiteUrl(req),
        emailTemplateKey: 'ticket_status_changed',
        emailVars: {
          username: ticket.user.username,
          ticketTitle: labelFor(ticketClassifications, ticket.classification),
          statusLabel: labelFor(ticketStatuses, status),
        },
      }).catch(() => {});
      res.json(ticket);
    } catch {
      res.status(500).json({ error: '更新失败' });
    }
  });

  // Admin: delete ticket and its messages
  router.delete('/api/tickets/:id', authMiddleware, requireRole('ADMIN'), async (req: AuthRequest, res: Response) => {
    const ticketId = param(req, 'id');
    try {
      if (!prisma) {
        res.status(500).json({ detail: 'DB unavailable' });
        return;
      }
      const ticket = await prisma.supportTicket.findUnique({
        where: { id: ticketId },
        include: { messages: { select: { attachment: true } } },
      });
      if (!ticket) {
        res.status(404).json({ detail: '工单不存在' });
        return;
      }

      const attachmentNames = Array.from(
        new Set(
          ticket.messages
            .map((message: { attachment: string | null }) => ticketAttachmentFileName(message.attachment))
            .filter((fileName): fileName is string => Boolean(fileName)),
        ),
      );

      await prisma.$transaction([
        prisma.notification.deleteMany({ where: { type: 'ticket', relatedId: ticketId } }),
        prisma.supportTicket.delete({ where: { id: ticketId } }),
      ]);

      for (const fileName of attachmentNames) {
        const filePath = join(process.cwd(), config.staticDir, 'ticket-attachments', fileName);
        try {
          rmSync(filePath, { force: true });
        } catch (err) {
          logger.warn({ err, filePath }, '[Tickets] Attachment cleanup failed');
        }
      }

      res.json({ ok: true });
    } catch (err: unknown) {
      if (err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'P2025') {
        res.status(404).json({ detail: '工单不存在' });
        return;
      }
      res.status(500).json({ detail: '删除工单失败' });
    }
  });

  // Get ticket messages (ticket owner or admin)
  router.get('/api/tickets/:id/messages', authMiddleware, async (req: AuthRequest, res: Response) => {
    const ticketId = param(req, 'id');
    try {
      if (!prisma) {
        res.json([]);
        return;
      }
      const ticket = await prisma.supportTicket.findUnique({ where: { id: ticketId } });
      if (!ticket) {
        res.status(404).json({ detail: '工单不存在' });
        return;
      }
      if (ticket.userId !== req.user!.userId && req.user!.role !== 'ADMIN') {
        res.status(403).json({ detail: '无权操作' });
        return;
      }
      const messages = await prisma.ticketMessage.findMany({
        where: { ticketId },
        include: { user: { select: { id: true, username: true, avatar: true } } },
        orderBy: { createdAt: 'asc' },
      });
      res.json(
        messages.map((message) => ({
          ...message,
          attachment: createTicketAttachmentUrl(ticketId, message.attachment, req.user!),
        })),
      );
    } catch {
      res.status(500).json({ detail: '获取消息失败' });
    }
  });

  router.get('/api/tickets/:id/attachments/:file', async (req, res: Response) => {
    const ticketId = param(req, 'id');
    const fileName = basename(String(req.params.file || ''));
    if (!/^[a-f0-9-]+\.[a-z0-9]+$/i.test(fileName)) {
      res.status(400).json({ detail: '附件参数无效' });
      return;
    }

    const queryToken = optionalString(req.query.download_token, { maxLength: 160 });
    const tokenPayload = queryToken
      ? verifyProtectedResourceToken(queryToken, 'ticket-attachment', ticketAttachmentResourceId(ticketId, fileName))
      : null;
    if (queryToken && !tokenPayload) {
      await sendResourceError(req, res, 401, '附件链接已失效，请回到工单详情页重新打开附件', {
        htmlTitle: '附件链接已失效',
        hint: '附件链接有效期为 5 分钟，过期后需从工单详情页重新获取',
      });
      return;
    }

    // JWT 分支必须查库解析身份：不能信任 token 里的 role 快照
    //（管理员把某人降级/禁用后，其 7 天有效期的旧 token 仍带着 ADMIN 字样会绕过下面的属主检查）
    let userId = tokenPayload?.userId ?? null;
    let role = tokenPayload?.role ?? null;
    if (tokenPayload) {
      // download_token 分支同理：token 里的 role/账号状态是签发时快照（TTL 5 分钟），
      // 降级/禁用后的旧 token 不得继续凭 ADMIN 快照通过属主检查——以查库为准
      const snapshot = await prisma.user.findUnique({
        where: { id: tokenPayload.userId },
        select: { role: true, disabled: true },
      });
      if (!snapshot || snapshot.disabled) {
        userId = null;
        role = null;
      } else {
        role = snapshot.role;
      }
    }
    if (!userId) {
      try {
        const verified = await getVerifiedRequestUser(req);
        userId = verified?.payload.userId ?? null;
        role = verified?.payload.role ?? null;
      } catch {
        userId = null;
        role = null;
      }
    }
    if (!userId) {
      await sendResourceError(req, res, 401, '需要登录后才能查看附件', { htmlTitle: '请先登录' });
      return;
    }

    try {
      const ticket = await prisma.supportTicket.findUnique({ where: { id: ticketId } });
      if (!ticket) {
        await sendResourceError(req, res, 404, '工单不存在', { htmlTitle: '工单不存在' });
        return;
      }
      if (ticket.userId !== userId && role !== 'ADMIN') {
        await sendResourceError(req, res, 403, '您没有查看该附件的权限', { htmlTitle: '无权访问' });
        return;
      }
      // 附件归属绑定：上面的属主校验只证明「你有权访问这个工单」，还需证明「这个
      // 文件确实属于这个工单」——否则把自己工单的 URL 换成别人的附件文件名即可读
      // 他人附件。新附件文件名以 `<ticketId>-` 开头（上传时构造性绑定）；旧附件
      // （历史 12 位随机名）回退校验文件名确实出现在本工单某条消息的附件 URL 中。
      if (!fileName.startsWith(`${ticketId}-`)) {
        const referenced = await prisma.ticketMessage.findFirst({
          where: { ticketId, attachment: { contains: fileName } },
          select: { id: true },
        });
        if (!referenced) {
          await sendResourceError(req, res, 403, '您没有查看该附件的权限', { htmlTitle: '无权访问' });
          return;
        }
      }

      const filePath = join(process.cwd(), config.staticDir, 'ticket-attachments', fileName);
      if (!existsSync(filePath)) {
        await sendResourceError(req, res, 404, '附件不存在或已被移除', { htmlTitle: '附件不存在' });
        return;
      }

      sendAcceleratedFile(req, res, {
        filePath,
        fileName,
        disposition: 'inline',
        cacheControl: 'private, max-age=300',
      });
    } catch {
      res.status(500).json({ detail: '读取附件失败' });
    }
  });

  // Send ticket message (ticket owner or admin)
  router.post(
    '/api/tickets/:id/messages',
    authMiddleware,
    conversationMessageLimiter,
    async (req: AuthRequest, res: Response) => {
      const ticketId = param(req, 'id');
      const { content, attachment } = req.body;
      const normalizedAttachment = normalizeTicketAttachmentInput(ticketId, attachment);
      const cleanContent = cleanUserText(content);
      if (!cleanContent && !normalizedAttachment) {
        res.status(400).json({ detail: '消息内容不能为空' });
        return;
      }
      try {
        if (!prisma) {
          res.status(500).json({ detail: 'DB unavailable' });
          return;
        }
        const ticket = await prisma.supportTicket.findUnique({ where: { id: ticketId } });
        if (!ticket) {
          res.status(404).json({ detail: '工单不存在' });
          return;
        }
        if (ticket.userId !== req.user!.userId && req.user!.role !== 'ADMIN') {
          res.status(403).json({ detail: '无权操作' });
          return;
        }
        const isAdmin = req.user!.role === 'ADMIN';
        const { ticketStatuses, ticketClassifications } = await getBusinessConfig();
        const terminalStatuses = new Set(['closed', 'resolved']);
        if (terminalStatuses.has(ticket.status)) {
          res.status(400).json({ detail: '该工单已关闭，无法发送消息' });
          return;
        }
        // 去重覆盖纯文本与附件消息：附件消息重复提交同样会给全部管理员连发
        // 通知+邮件（纯附件消息 content 为空串，附件 URL 相同即视为重复）
        const duplicateMessage = await prisma.ticketMessage.findFirst({
          where: {
            ticketId,
            userId: req.user!.userId,
            content: cleanContent,
            attachment: normalizedAttachment,
            createdAt: { gte: duplicateSince(MESSAGE_DUPLICATE_WINDOW_MS) },
          },
          select: { id: true },
        });
        if (duplicateMessage) {
          res.status(409).json({ detail: '相同内容刚刚已发送，请勿重复提交' });
          return;
        }
        let newStatus: string | null = null;
        if (isAdmin) {
          newStatus = 'waiting_user';
        } else {
          newStatus = 'in_progress';
        }
        if (newStatus && !ticketStatuses.some((item) => item.value === newStatus)) newStatus = null;
        if (newStatus && ticket.status !== newStatus) {
          const updated = await prisma.supportTicket.updateMany({
            where: { id: ticketId, status: { notIn: [...terminalStatuses] } },
            data: { status: newStatus },
          });
          if (updated.count === 0) {
            res.status(400).json({ detail: '该工单已关闭，无法发送消息' });
            return;
          }
        }
        const message = await prisma.ticketMessage.create({
          data: {
            ticketId,
            userId: req.user!.userId,
            content: cleanContent,
            attachment: normalizedAttachment,
            isAdmin,
          },
          include: { user: { select: { id: true, username: true, avatar: true } } },
        });
        // Send notification to user when admin replies
        if (isAdmin) {
          const ticketTitle = labelFor(ticketClassifications, ticket.classification);
          await createNotification({
            userId: ticket.userId,
            title: '工单回复',
            message: `管理员回复了您的工单「${ticketTitle}」`,
            type: 'ticket',
            audience: 'user',
            relatedId: ticketId,
            siteUrl: requestSiteUrl(req),
            emailTemplateKey: 'ticket_replied',
            emailVars: { ticketTitle, replyPreview: cleanContent.slice(0, 120) },
          }).catch(() => {});
        }
        // Notify admins when user replies
        if (!isAdmin) {
          try {
            const admins = await prisma.user.findMany({ where: { role: 'ADMIN' }, select: { id: true } });
            const ticketTitle = labelFor(ticketClassifications, ticket.classification);
            await Promise.all(
              admins.map((admin) =>
                createNotification({
                  userId: admin.id,
                  title: '工单新回复',
                  message: `用户回复了工单「${ticketTitle}」`,
                  type: 'ticket',
                  audience: 'admin',
                  relatedId: ticketId,
                  siteUrl: requestSiteUrl(req),
                  emailTemplateKey: 'ticket_admin_replied',
                  emailVars: {
                    username: message.user.username,
                    ticketTitle,
                    replyPreview: cleanContent.slice(0, 120),
                  },
                }).catch(() => {}),
              ),
            );
          } catch {
            /* best-effort admin notification */
          }
        }
        res.json({
          ...message,
          attachment: createTicketAttachmentUrl(ticketId, message.attachment, req.user!),
        });
      } catch {
        res.status(500).json({ detail: '发送消息失败' });
      }
    },
  );

  // Upload attachment for ticket message
  router.post(
    '/api/tickets/:id/messages/upload',
    authMiddleware,
    conversationAttachmentLimiter,
    ticketAttachmentUpload,
    async (req: AuthRequest, res: Response) => {
      const ticketId = param(req, 'id');
      try {
        if (!req.file) {
          res.status(400).json({ detail: '请选择文件' });
          return;
        }
        const { uploadPolicy } = await getBusinessConfig();
        const maxMb = ticketAttachmentMaxSizeMb(uploadPolicy);
        const maxBytes = ticketAttachmentMaxBytes(uploadPolicy);
        const allowed = ticketAttachmentExts(uploadPolicy);
        const ext = extname(req.file.originalname).toLowerCase();
        if (req.file.size > maxBytes || !allowed.includes(ext)) {
          rmSync(req.file.path, { force: true });
          res.status(400).json({ detail: `附件仅支持 ${allowed.join('/')}，最大 ${maxMb}MB` });
          return;
        }
        const ticket = await prisma.supportTicket.findUnique({ where: { id: ticketId } });
        if (!ticket) {
          rmSync(req.file.path, { force: true });
          res.status(404).json({ detail: '工单不存在' });
          return;
        }
        if (ticket.userId !== req.user!.userId && req.user!.role !== 'ADMIN') {
          rmSync(req.file.path, { force: true });
          res.status(403).json({ detail: '无权操作' });
          return;
        }
        if (['closed', 'resolved'].includes(ticket.status)) {
          rmSync(req.file.path, { force: true });
          res.status(400).json({ detail: '该工单已关闭，无法上传附件' });
          return;
        }
        const attachmentUrl = createTicketAttachmentUrl(ticketId, req.file.filename, req.user!);
        res.json({ url: attachmentUrl });
      } catch {
        if (req.file?.path) rmSync(req.file.path, { force: true });
        res.status(500).json({ detail: '上传失败' });
      }
    },
  );

  return router;
}
