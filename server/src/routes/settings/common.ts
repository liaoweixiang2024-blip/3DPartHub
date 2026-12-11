import { Response } from 'express';
import type { AuthRequest } from '../../middleware/auth.js';

export function adminOnly(req: AuthRequest, res: Response): boolean {
  if (req.user?.role !== 'ADMIN') {
    res.status(403).json({ detail: '需要管理员权限' });
    return false;
  }
  return true;
}

export function asSingleString(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return typeof value[0] === 'string' ? value[0] : undefined;
  return undefined;
}

/** 执行清理的协议级二次确认值（客户端确认弹窗已有，此值防绕过 UI 直调接口） */
export function readDangerousConfirm(req: AuthRequest): string {
  const body = req.body as Record<string, unknown> | undefined;
  const fromBody = asSingleString(body?.confirm);
  if (fromBody) return fromBody;
  return req.get('x-danger-confirm') || '';
}

export function requireDangerousConfirm(req: AuthRequest, res: Response, expected: string, label: string): boolean {
  if (readDangerousConfirm(req) === expected) return true;
  res.status(400).json({ detail: `${label}需要二次确认，请刷新页面后重试` });
  return false;
}
