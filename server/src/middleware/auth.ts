import { Request, Response, NextFunction } from 'express';
import { cacheGet, cacheSet } from '../lib/cache.js';
import { verifyAccessToken, isTokenRevoked, type TokenPayload, type VerifiedTokenPayload } from '../lib/jwt.js';
import { logger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';

const USER_CACHE_TTL = 60;

// 最近活跃节流窗口：5 分钟内同一用户至多写一次 last_active_at。
// 实现为单条带条件的 UPDATE（不匹配即空跑），对请求路径的开销可忽略。
const LAST_ACTIVE_THROTTLE_MS = 5 * 60 * 1000;

function touchUserActivity(userId: string) {
  const threshold = new Date(Date.now() - LAST_ACTIVE_THROTTLE_MS);
  prisma.user
    .updateMany({
      where: { id: userId, OR: [{ lastActiveAt: null }, { lastActiveAt: { lt: threshold } }] },
      data: { lastActiveAt: new Date() },
    })
    .catch(() => {});
}

export interface AuthRequest extends Request {
  user?: TokenPayload;
}

const ACCESS_COOKIE = 'access_token';

export function readCookie(req: Request, name: string): string | undefined {
  const cookie = req.headers.cookie;
  if (!cookie) return undefined;
  for (const part of cookie.split(';')) {
    const [rawKey, ...rawValue] = part.trim().split('=');
    if (rawKey === name) {
      try {
        return decodeURIComponent(rawValue.join('='));
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

export function getRequestToken(req: Request): string | undefined {
  const header = req.headers.authorization;
  if (header?.startsWith('Bearer ')) return header.slice(7);
  return readCookie(req, ACCESS_COOKIE);
}

export function verifyRequestToken(req: Request): VerifiedTokenPayload | null {
  const token = getRequestToken(req);
  if (!token) return null;
  try {
    return verifyAccessToken(token);
  } catch {
    return null;
  }
}

function mayContinueBeforePasswordChange(req: Request): boolean {
  const method = req.method.toUpperCase();
  const path = req.path;
  return (
    (method === 'GET' && path === '/api/auth/profile') ||
    (method === 'PUT' && path === '/api/auth/password') ||
    path === '/api/auth/logout'
  );
}

export async function getVerifiedRequestUser(
  req: Request,
): Promise<{ payload: TokenPayload; mustChangePassword: boolean } | null> {
  const payload = verifyRequestToken(req);
  if (!payload?.userId) return null;

  if (payload.iat && (await isTokenRevoked(payload.userId, payload.iat))) return null;

  const revokeBefore = await cacheGet<number>(`token_revoke_before:${payload.userId}`);
  // <=：同一秒内签发的 token 也一并吊销（降级/禁用那一秒刚刷新拿到的旧角色 token
  // 不能再活一个完整周期；revokeAllTokensBefore 传的是当前秒）
  if (revokeBefore && payload.iat && payload.iat <= revokeBefore) return null;

  const cacheKey = `auth:user:${payload.userId}`;
  const cached = await cacheGet<{ id: string; role: string; disabled?: boolean; mustChangePassword: boolean }>(
    cacheKey,
  );
  if (cached) {
    if (cached.disabled) return null; // 禁用账号一律视为未认证（改角色/禁用时管理员会清此缓存，最长 60s 兜底）
    touchUserActivity(cached.id);
    return {
      payload: {
        userId: cached.id,
        role: cached.role,
        tokenType: payload.tokenType,
      },
      mustChangePassword: cached.mustChangePassword,
    };
  }

  const user = await prisma.user.findUnique({
    where: { id: payload.userId },
    select: { id: true, role: true, disabled: true, mustChangePassword: true },
  });
  if (!user) return null;
  if (user.disabled) return null;

  touchUserActivity(user.id);
  await cacheSet(cacheKey, user, USER_CACHE_TTL).catch(() => {});

  return {
    payload: {
      userId: user.id,
      role: user.role,
      tokenType: payload.tokenType,
    },
    mustChangePassword: user.mustChangePassword,
  };
}

export async function authMiddleware(req: AuthRequest, res: Response, next: NextFunction) {
  let verified: Awaited<ReturnType<typeof getVerifiedRequestUser>>;
  try {
    verified = await getVerifiedRequestUser(req);
  } catch (err) {
    logger.error({ err }, '[auth] Failed to verify request user');
    res.status(500).json({ detail: '认证服务暂不可用' });
    return;
  }

  if (!verified) {
    res.status(401).json({ detail: '未提供认证令牌' });
    return;
  }

  req.user = verified.payload;
  if (verified.mustChangePassword && !mayContinueBeforePasswordChange(req)) {
    res.status(403).json({
      detail: '首次登录请先修改密码',
      code: 'PASSWORD_CHANGE_REQUIRED',
    });
    return;
  }

  next();
}

export async function optionalAuthMiddleware(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const verified = await getVerifiedRequestUser(req);
    if (verified) {
      req.user = verified.payload;
      if (verified.mustChangePassword && !mayContinueBeforePasswordChange(req)) {
        res.status(403).json({
          detail: '首次登录请先修改密码',
          code: 'PASSWORD_CHANGE_REQUIRED',
        });
        return;
      }
    }
  } catch {
    // Ignore — proceed without auth
  }
  next();
}
