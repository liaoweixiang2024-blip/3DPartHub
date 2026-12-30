import type { NextFunction, Request, Response } from 'express';
import { logger } from '../lib/logger.js';
import { classifyStaticPath } from '../lib/staticPathPolicy.js';

export type StaticViewer = {
  payload: { userId: string; role: string };
  mustChangePassword: boolean;
};

export type StaticAccessDependencies = {
  /** /static/models 与 /static/thumbnails 是否要求登录（随「需登录浏览」开关） */
  modelAssetsRequireAuth: () => Promise<boolean>;
  /** 解析并校验当前请求的登录身份：null 表示未登录或令牌已失效，抛错表示认证服务不可用 */
  verifyViewer: (req: Request) => Promise<StaticViewer | null>;
  isTempPreviewSessionOwner: (sessionId: string, viewer: StaticViewer['payload']) => Promise<boolean>;
};

/** 过了登录门槛的文件不得进共享缓存：public 缓存头会让链路上的代理把已登录用户
 *  取到的模型、缩略图、临时预览回放给匿名访客。 */
export const GATED_STATIC_CACHE_CONTROL = 'private, max-age=300';

/**
 * /static 的目录级访问门槛，必须挂在所有静态处理器之前。
 * 路径判定走 classifyStaticPath（解码 + 归一化），与 express.static 的落盘口径一致。
 */
export function createStaticAccessGuard(deps: StaticAccessDependencies) {
  async function requireViewer(req: Request, res: Response): Promise<StaticViewer | null> {
    try {
      const verified = await deps.verifyViewer(req);
      if (!verified) {
        res.status(401).json({ detail: '需要登录后才能查看模型预览', code: 'LOGIN_REQUIRED_BROWSE' });
        return null;
      }
      if (verified.mustChangePassword) {
        res.status(403).json({ detail: '首次登录请先修改密码', code: 'PASSWORD_CHANGE_REQUIRED' });
        return null;
      }
      return verified;
    } catch (err) {
      logger.error({ err }, 'Failed to authorize model asset');
      res.status(500).json({ detail: '认证服务暂不可用' });
      return null;
    }
  }

  return async (req: Request, res: Response, next: NextFunction) => {
    const path = classifyStaticPath(req.path);

    switch (path.kind) {
      case 'invalid':
        res.status(400).end();
        return;
      case 'blocked':
        res.status(404).end();
        return;
      case 'model-assets': {
        if (!(await deps.modelAssetsRequireAuth())) break;
        if (!(await requireViewer(req, res))) return;
        res.setHeader('Cache-Control', GATED_STATIC_CACHE_CONTROL);
        break;
      }
      case 'temp-preview': {
        // 临时预览是登录用户上传的 STEP 转换产物（可能含商业机密图纸）：登录只是第一步，
        // 还须通过属主校验；不匹配一律 404，不暴露存在性
        const viewer = await requireViewer(req, res);
        if (!viewer) return;
        if (!(await deps.isTempPreviewSessionOwner(path.sessionId, viewer.payload))) {
          res.status(404).end();
          return;
        }
        res.setHeader('Cache-Control', GATED_STATIC_CACHE_CONTROL);
        break;
      }
      default:
        break;
    }

    next();
  };
}
