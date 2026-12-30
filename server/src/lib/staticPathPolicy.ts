import { posix } from 'node:path';

/** /static 下禁止直接访问的顶层目录，必须与 client/nginx.conf 的拦截正则保持一致。 */
export const BLOCKED_STATIC_DIRS: ReadonlySet<string> = new Set([
  'backups',
  '_backup_db',
  '_safety_snapshots',
  'html-previews',
  'originals',
  'ticket-attachments',
  'inquiry-attachments',
  'drawings',
  'batch',
]);

export type StaticPathClass = {
  kind: 'invalid' | 'blocked' | 'model-assets' | 'temp-preview' | 'public';
  /** 解码并归一化后的路径；kind 为 invalid 时为空串 */
  normalized: string;
  /** 仅 kind 为 temp-preview 时有值 */
  sessionId: string;
};

/**
 * /static 路径的目录级判定，入参是剥掉 /static 前缀的原始路径。
 * express.static 落盘前会先解码 %XX、再解析 `..`，判定必须基于同一个结果——
 * 否则 `/static/%6dodels/x.glb`、`/static/models/../backups/x` 这类路径认不出目录，
 * 就越过了 models 的登录门槛与 backups 等目录的拦截。
 * 目录名按小写比较：Express 的挂载匹配不区分大小写，/static/MODELS 与 /static/models 落到同一目录。
 */
export function classifyStaticPath(rawPath: string): StaticPathClass {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return { kind: 'invalid', normalized: '', sessionId: '' };
  }
  if (decoded.includes('\0')) return { kind: 'invalid', normalized: '', sessionId: '' };

  const normalized = posix.normalize(decoded);
  const segments = normalized.split('/').filter(Boolean);
  const first = (segments[0] || '').toLowerCase();
  const base = { normalized, sessionId: '' };

  if (BLOCKED_STATIC_DIRS.has(first) || first.startsWith('.restore_')) return { kind: 'blocked', ...base };
  if (first === 'models' || first === 'thumbnails') return { kind: 'model-assets', ...base };
  if (first === 'temp-previews') return { kind: 'temp-preview', normalized, sessionId: segments[1] || '' };
  return { kind: 'public', ...base };
}

/** 请求路径的安全解码：编码非法时返回 null，由调用方按 400 处理。 */
export function decodeRequestPath(rawPath: string): string | null {
  try {
    const decoded = decodeURIComponent(rawPath);
    return decoded.includes('\0') ? null : decoded;
  } catch {
    return null;
  }
}
