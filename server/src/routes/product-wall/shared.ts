import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  createWriteStream,
  writeFileSync,
  statSync,
} from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import { Transform, type TransformCallback } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type {
  ProductWallCategory as ProductWallCategoryRow,
  ProductWallImage as ProductWallImageRow,
} from '@prisma/client';
import AdmZip from 'adm-zip';
import { createCanvas, loadImage } from 'canvas';
import { Request, type RequestHandler, Response, type NextFunction } from 'express';
import multer from 'multer';
import { createExtractorFromData } from 'node-unrar-js';
import { getBusinessConfig } from '../../lib/businessConfig.js';
import { config } from '../../lib/config.js';
import { badRequest, httpError } from '../../lib/http.js';
import { logger } from '../../lib/logger.js';
import { prisma } from '../../lib/prisma.js';
import { fetchRemoteImageGuarded, isRemoteImageHostBlockedError } from '../../lib/remoteImageFetch.js';
import { persistFile } from '../../lib/storageProvider.js';
import {
  productArchiveExtractMaxFiles,
  productImageMaxSizeMb,
  productImageUploadMaxFiles,
} from '../../lib/uploadLimits.js';
import { type AuthRequest } from '../../middleware/auth.js';

// ── Types ───────────────────────────────────────────────────

export type ProductWallKind = string;
export type ProductWallStatus = 'pending' | 'approved' | 'rejected';

export type ProductWallCategoryItem = {
  id: string;
  name: string;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
};

export type ProductWallItem = {
  id: string;
  title: string;
  description?: string;
  kind: ProductWallKind;
  image: string;
  previewImage?: string;
  ratio: string;
  tags: string[];
  sortOrder: number;
  createdAt: string;
  status: ProductWallStatus;
  uploaderId?: string;
  reviewedAt?: string;
  reviewedBy?: string;
  rejectReason?: string;
};

// ── Constants ───────────────────────────────────────────────

export const PRODUCT_WALL_DIR = join(process.cwd(), config.staticDir, 'product-wall');
const PRODUCT_WALL_PREVIEW_DIR = join(PRODUCT_WALL_DIR, 'previews');
const FALLBACK_MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const MULTER_MAX_IMAGE_FILES = 200;
const PRODUCT_WALL_PREVIEW_MAX_WIDTH = 640;
const PRODUCT_WALL_PREVIEW_JPEG_QUALITY = 0.76;
const PRODUCT_WALL_PREVIEW_BACKFILL_LIMIT = 80;
const PRODUCT_WALL_PREVIEW_BACKFILL_BATCH_SIZE = 12;
const PRODUCT_WALL_PREVIEW_BACKFILL_DELAY_MS = 300;
export const PRODUCT_WALL_PREVIEW_MIN_SOURCE_BYTES = 768 * 1024;
const DEFAULT_PRODUCT_WALL_CATEGORIES: ProductWallKind[] = ['公司产品', '使用案例', '客户案例', '海报'];
const IMAGE_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
};
const IMAGE_FILE_EXTENSIONS: Record<string, string> = {
  '.png': 'png',
  '.jpg': 'jpg',
  '.jpeg': 'jpg',
  '.gif': 'gif',
  '.webp': 'webp',
  '.svg': 'svg',
};

mkdirSync(PRODUCT_WALL_DIR, { recursive: true });
mkdirSync(PRODUCT_WALL_PREVIEW_DIR, { recursive: true });

// ── Error class ─────────────────────────────────────────────

export class MaxBytesExceededError extends Error {
  constructor(readonly maxBytes: number) {
    super(`Remote image exceeds ${maxBytes} bytes`);
  }
}

// ── Helpers: MIME / filename ────────────────────────────────

function normalizeMimeType(value: string) {
  return value.split(';')[0]?.trim().toLowerCase() || '';
}

function imageExtFromMimeType(value: string) {
  return IMAGE_EXTENSIONS[normalizeMimeType(value)] || null;
}

function imageExtFromFilename(value: string) {
  const match = value.toLowerCase().match(/\.[a-z0-9]+$/);
  return match ? IMAGE_FILE_EXTENSIONS[match[0]] || null : null;
}

function isZipUpload(file: Express.Multer.File) {
  const type = normalizeMimeType(file.mimetype);
  return (
    type === 'application/zip' ||
    type === 'application/x-zip-compressed' ||
    file.originalname.toLowerCase().endsWith('.zip')
  );
}

function isRarUpload(file: Express.Multer.File) {
  const type = normalizeMimeType(file.mimetype);
  return (
    type === 'application/vnd.rar' ||
    type === 'application/x-rar-compressed' ||
    file.originalname.toLowerCase().endsWith('.rar')
  );
}

// ── Middleware ───────────────────────────────────────────────

export function requireAdmin(req: AuthRequest, res: Response, next: NextFunction) {
  if (req.user?.role !== 'ADMIN') {
    res.status(403).json({ detail: '需要管理员权限' });
    return;
  }
  next();
}

function parseCsvSetting(value: string): string[] {
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * 图库上传权限：ADMIN 始终放行；其他角色按「允许角色白名单 + 指定用户 ID 白名单」判定。
 * 两份白名单存于 settings（CSV），改动后即时生效（getSetting 直读）。
 */
export async function canUploadProductWall(user: { userId: string; role: string }): Promise<boolean> {
  if (user.role === 'ADMIN') return true;
  const { getSetting } = await import('../../lib/settings.js');
  const [rolesRaw, idsRaw] = await Promise.all([
    getSetting<string>('product_wall_upload_roles'),
    getSetting<string>('product_wall_upload_allowed_user_ids'),
  ]);
  const roles = parseCsvSetting(String(rolesRaw ?? ''));
  const userIds = parseCsvSetting(String(idsRaw ?? ''));
  return roles.includes(user.role) || userIds.includes(user.userId);
}

// ── Helpers: parsing ────────────────────────────────────────

export function parseTags(value: unknown, fallbackTitle = ''): string[] {
  const raw = Array.isArray(value) ? value.join(',') : String(value || '');
  const tags = Array.from(
    new Set(
      raw
        .split(/[,，\s]+/)
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  );
  if (tags.length) return tags.slice(0, 20);
  return fallbackTitle
    .split(/[\s_\-—]+/)
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, 6);
}

export function normalizeKind(value: unknown): ProductWallKind {
  const text = String(value || '')
    .trim()
    .slice(0, 24);
  return text || DEFAULT_PRODUCT_WALL_CATEGORIES[0];
}

export function normalizeStatus(value: unknown): ProductWallStatus {
  return value === 'pending' || value === 'rejected' ? value : 'approved';
}

function basenameFromUploadName(value: string) {
  const normalized = value.replace(/\\/g, '/');
  const leaf = normalized.split('/').filter(Boolean).pop() || normalized;
  try {
    return decodeURIComponent(leaf);
  } catch {
    return leaf;
  }
}

function decodeLatin1Bytes(value: string, encoding: string) {
  try {
    return new TextDecoder(encoding).decode(Buffer.from(value, 'latin1'));
  } catch {
    return '';
  }
}

function filenameQualityScore(value: string) {
  if (!value) return -1000;
  const cjkCount = (value.match(/[㐀-鿿]/g) || []).length;
  const readableCount = (value.match(/[a-zA-Z0-9_\-\s()[\]（）【】.]/g) || []).length;
  const replacementCount = (value.match(/�/g) || []).length;
  const controlCount = (value.match(/[\x00-\x1f\x7f-\x9f]/g) || []).length;
  const mojibakeCount = (value.match(/[ÃÂâäåæçèéêëìíîïðñòóôõöùúûüýÿ¤¦§¨©ª«¬®¯°±²³´µ¶·¸¹º»¼½¾¿╔╗╚╝╠╣╦╩╬═║]/g) || [])
    .length;
  return cjkCount * 12 + readableCount - replacementCount * 50 - controlCount * 20 - mojibakeCount * 6;
}

function fixMojibakeFilename(value: string) {
  const candidates = [
    value,
    decodeLatin1Bytes(value, 'utf-8'),
    decodeLatin1Bytes(value, 'gbk'),
    decodeLatin1Bytes(value, 'gb18030'),
  ].filter(Boolean);
  return candidates.reduce(
    (best, item) => (filenameQualityScore(item) > filenameQualityScore(best) ? item : best),
    value,
  );
}

export function safeTitle(value: unknown, fallback = '产品图片') {
  const normalize = (input: unknown) =>
    fixMojibakeFilename(basenameFromUploadName(String(input || '')))
      .replace(/\.[^.]+$/, '')
      .replace(/[\x00-\x1f\x7f-\x9f]/g, '')
      .trim();
  const text = normalize(value) || normalize(fallback) || '产品图片';
  return text.slice(0, 80);
}

export function safeDescription(value: unknown) {
  return String(value || '')
    .replace(/[\x00-\x1f\x7f-\x9f]/g, '')
    .trim()
    .slice(0, 500);
}

export function requirePublicUploadMeta(req: AuthRequest, res: Response, files?: Express.Multer.File[]) {
  if (req.user?.role === 'ADMIN') return true;
  const title = safeTitle(req.body?.title, '');
  const description = safeDescription(req.body?.description);
  if (title && description) return true;
  if (files?.length) {
    for (const file of files) rmSync(file.path, { force: true });
  }
  res.status(400).json({ detail: title ? '请填写图片描述' : '请填写图片标题' });
  return false;
}

function tagsFromJson(value: unknown, fallbackTitle: string) {
  return Array.isArray(value) ? value.map(String).filter(Boolean) : parseTags(value, fallbackTitle);
}

// ── Mappers ─────────────────────────────────────────────────

// v6.2.2：公开列表传 { includeReviewMeta: false } 剥离审核字段——
// uploaderId/reviewedBy/reviewedAt 对匿名访客是内部用户 UUID 泄漏（被拒投稿者
// 可借此识别审核人身份）；管理端路径保持完整字段不变。
export function toProductWallItem(row: ProductWallImageRow, opts?: { includeReviewMeta?: boolean }): ProductWallItem {
  const includeReviewMeta = opts?.includeReviewMeta !== false;
  const previewImage = resolveProductWallPreviewImageUrl(row);
  return {
    id: row.id,
    title: row.title,
    description: row.description || undefined,
    kind: normalizeKind(row.kind),
    image: row.imageUrl,
    previewImage,
    ratio: row.ratio,
    tags: tagsFromJson(row.tags, row.title),
    sortOrder: row.sortOrder,
    createdAt: row.createdAt.toISOString(),
    status: normalizeStatus(row.status),
    uploaderId: includeReviewMeta ? row.uploaderId || undefined : undefined,
    reviewedAt: includeReviewMeta ? row.reviewedAt?.toISOString() : undefined,
    reviewedBy: includeReviewMeta ? row.reviewedById || undefined : undefined,
    rejectReason: includeReviewMeta ? row.rejectReason || undefined : undefined,
  };
}

export function toProductWallCategory(row: ProductWallCategoryRow): ProductWallCategoryItem {
  return {
    id: row.id,
    name: row.name,
    sortOrder: row.sortOrder,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

// ── Seed / data init ────────────────────────────────────────

async function ensureCategorySeed() {
  const categoryCount = await prisma.productWallCategory.count();
  if (categoryCount > 0) return;
  await prisma.productWallCategory.createMany({
    data: DEFAULT_PRODUCT_WALL_CATEGORIES.map((name, index) => ({ name, sortOrder: index })),
    skipDuplicates: true,
  });
}

export async function ensureProductWallData() {
  await ensureCategorySeed();
}

// ── Sort order ──────────────────────────────────────────────

async function nextSortOrder() {
  const result = await prisma.productWallImage.aggregate({ _max: { sortOrder: true } });
  return (result._max.sortOrder ?? -1) + 1;
}

// ── Remote image security ───────────────────────────────────

function createMaxBytesTransform(maxBytes: number) {
  let bytesRead = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback) {
      bytesRead += chunk.length;
      if (bytesRead > maxBytes) {
        callback(new MaxBytesExceededError(maxBytes));
        return;
      }
      callback(null, chunk);
    },
  });
}

// ── Path helpers ────────────────────────────────────────────

function productWallRelativePathFromUrl(url?: string | null) {
  if (!url?.startsWith('/static/product-wall/')) return null;
  const cleanUrl = url.split(/[?#]/)[0] || '';
  const rawRelativePath = cleanUrl.slice('/static/product-wall/'.length).replace(/\\/g, '/');
  if (!rawRelativePath) return null;
  try {
    const relativePath = rawRelativePath
      .split('/')
      .map((part) => decodeURIComponent(part))
      .join('/');
    const parts = relativePath.split('/');
    if (parts.some((part) => !part || part === '.' || part === '..')) return null;
    return relativePath;
  } catch {
    return null;
  }
}

export function productWallLocalPathFromUrl(url?: string | null) {
  const relativePath = productWallRelativePathFromUrl(url);
  if (!relativePath) return null;
  const filePath = resolve(PRODUCT_WALL_DIR, relativePath);
  const root = resolve(process.cwd(), config.staticDir, 'product-wall');
  if (filePath === root || !filePath.startsWith(`${root}${sep}`)) return null;
  return filePath;
}

export function removeManagedImage(url?: string | null) {
  const filePath = productWallLocalPathFromUrl(url);
  if (!filePath) return;
  rmSync(filePath, { force: true });
}

// ── 回收站过期清理 ───────────────────────────────────────────

const PRODUCT_WALL_TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const PRODUCT_WALL_TRASH_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
let lastTrashSweepAt = 0;

/**
 * 惰性清理回收站：删除弹窗文案承诺「保留 30 天」，这里在管理员访问回收站列表时
 * 顺带把过期记录彻底删除（文件 + 数据行，云端 best-effort）。1 小时节流避免频繁扫表。
 */
export async function sweepExpiredProductWallTrash(): Promise<void> {
  const now = Date.now();
  if (now - lastTrashSweepAt < PRODUCT_WALL_TRASH_SWEEP_INTERVAL_MS) return;
  lastTrashSweepAt = now;
  try {
    const expired = await prisma.productWallImage.findMany({
      where: { deletedAt: { not: null, lt: new Date(now - PRODUCT_WALL_TRASH_RETENTION_MS) } },
    });
    if (!expired.length) return;
    await prisma.productWallImage.deleteMany({ where: { id: { in: expired.map((t) => t.id) } } });
    // 行已删，文件清理必须逐个 best-effort：单个 rm 抛错若冒泡会跳过其余文件与云删，
    // 且行已不在、下次扫描 findMany 不再返回这些行——孤儿文件永不重试
    for (const item of expired) {
      for (const url of [item.imageUrl, item.previewImageUrl]) {
        try {
          removeManagedImage(url);
        } catch (err) {
          logger.warn({ err, url }, '[product-wall] Trash sweep: failed to remove managed image');
        }
      }
    }
    try {
      const { deleteCloudFiles, keyFromStaticUrl } = await import('../../lib/storageProvider.js');
      await deleteCloudFiles(
        expired
          .flatMap((item) => [item.imageUrl, item.previewImageUrl])
          .filter((u): u is string => u != null && u.startsWith('/static/'))
          .map((u) => keyFromStaticUrl(u.split('?')[0])),
      );
    } catch (err) {
      logger.warn({ err }, '[product-wall] Trash sweep: failed to remove cloud files');
    }
    logger.warn({ count: expired.length }, '[product-wall] Swept expired trash items (30d retention)');
  } catch (err) {
    // 清理失败不影响主流程，下次访问再试
    lastTrashSweepAt = 0;
    logger.warn({ err }, '[product-wall] Trash sweep failed');
  }
}

export function productWallPreviewUrlFromImageUrl(url?: string | null) {
  const relativePath = productWallRelativePathFromUrl(url);
  if (!relativePath || relativePath.startsWith('previews/')) return null;
  const leaf = basename(relativePath).replace(/\.[^.]+$/, '') || randomUUID();
  const safeLeaf = leaf.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 80) || randomUUID();
  return `/static/product-wall/previews/${safeLeaf}.jpg`;
}

function resolveProductWallPreviewImageUrl(row: ProductWallImageRow) {
  if (row.previewImageUrl) return row.previewImageUrl;
  const deterministicPreviewUrl = productWallPreviewUrlFromImageUrl(row.imageUrl);
  const deterministicPreviewPath = productWallLocalPathFromUrl(deterministicPreviewUrl);
  if (deterministicPreviewPath && existsSync(deterministicPreviewPath)) return deterministicPreviewUrl || row.imageUrl;
  return row.imageUrl;
}

// ── Preview backfill ────────────────────────────────────────

const previewBackfillInFlight = new Set<string>();
const previewBackfillQueue = new Map<string, ProductWallImageRow>();
let previewBackfillScheduled = false;

function shouldBackfillProductWallPreview(row: ProductWallImageRow) {
  if (!row.imageUrl.startsWith('/static/product-wall/')) return false;
  // preview 为空，或被历史粘性标记钉成原图本身——都进队重验
  // （生产镜像不含 scripts/ 无法跑修复脚本，靠读时回填自动修复；
  // 小图在 ensure 里按大小过滤直接跳过，不会反复重写）
  return !row.previewImageUrl || row.previewImageUrl === row.imageUrl;
}

async function markProductWallPreviewAsOriginal(row: ProductWallImageRow): Promise<ProductWallImageRow> {
  try {
    return await prisma.productWallImage.update({
      where: { id: row.id },
      data: { previewImageUrl: row.imageUrl },
    });
  } catch {
    return { ...row, previewImageUrl: row.imageUrl } as ProductWallImageRow;
  }
}

async function ensureProductWallPreview(row: ProductWallImageRow): Promise<ProductWallImageRow> {
  if (!shouldBackfillProductWallPreview(row)) return row;
  if (previewBackfillInFlight.has(row.id)) return row;
  const sourcePath = productWallLocalPathFromUrl(row.imageUrl);
  if (!sourcePath) return row;

  let sourceSize = 0;
  try {
    sourceSize = statSync(sourcePath).size;
  } catch {
    return row;
  }
  if (sourceSize < PRODUCT_WALL_PREVIEW_MIN_SOURCE_BYTES) {
    // 小图用原图是正常语义：已是该值就不重写（避免入队行的每次读取都白写 DB）
    if (row.previewImageUrl === row.imageUrl) return row;
    return markProductWallPreviewAsOriginal(row);
  }

  previewBackfillInFlight.add(row.id);
  try {
    const previewUrl = await generatePreviewImage(sourcePath, row.imageUrl);
    if (!previewUrl) {
      // 走到这里说明源文件已过大小过滤（≥768KB），null 只能是生成异常：
      // 保留 NULL 让下次读取重试，不做「永久用原图」的粘性标记——
      // 历史上一批行就是被这个标记钉死在 2-4MB 原图上，图片管理页滚动卡顿的根源
      return row;
    }
    if (previewUrl === row.imageUrl) {
      return markProductWallPreviewAsOriginal(row);
    }
    try {
      return await prisma.productWallImage.update({
        where: { id: row.id },
        data: { previewImageUrl: previewUrl },
      });
    } catch {
      return { ...row, previewImageUrl: previewUrl } as ProductWallImageRow;
    }
  } catch {
    return row;
  } finally {
    previewBackfillInFlight.delete(row.id);
  }
}

function scheduleProductWallPreviewBackfill() {
  if (previewBackfillScheduled || !previewBackfillQueue.size) return;
  previewBackfillScheduled = true;
  const timer = setTimeout(() => {
    previewBackfillScheduled = false;
    void flushProductWallPreviewBackfillQueue().catch((err) =>
      logger.warn({ err }, '[ProductWall] Preview backfill flush failed'),
    );
  }, PRODUCT_WALL_PREVIEW_BACKFILL_DELAY_MS);
  timer.unref?.();
}

async function flushProductWallPreviewBackfillQueue() {
  const batch = Array.from(previewBackfillQueue.values()).slice(0, PRODUCT_WALL_PREVIEW_BACKFILL_BATCH_SIZE);
  for (const row of batch) previewBackfillQueue.delete(row.id);
  for (const row of batch) await ensureProductWallPreview(row);
  scheduleProductWallPreviewBackfill();
}

export function queueProductWallPreviewBackfill(rows: ProductWallImageRow[]) {
  const candidates = rows.filter(shouldBackfillProductWallPreview).slice(0, PRODUCT_WALL_PREVIEW_BACKFILL_LIMIT);
  if (!candidates.length) return;

  for (const row of candidates) {
    if (previewBackfillInFlight.has(row.id) || previewBackfillQueue.has(row.id)) continue;
    previewBackfillQueue.set(row.id, row);
  }
  scheduleProductWallPreviewBackfill();
}

// ── Upload policy ───────────────────────────────────────────

const ALLOWED_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/svg+xml']);
/** Content-Length 粗筛的余量：multipart 报文头与表单字段最多允许占这么多 */
const UPLOAD_REQUEST_OVERHEAD_BYTES = 1024 * 1024;
const POLICY_MULTER_CACHE_MAX = 8;

type ProductWallUploadPolicy = Awaited<ReturnType<typeof getProductWallUploadPolicy>>;

function productWallFileFilter(_req: Request, file: Express.Multer.File, cb: multer.FileFilterCallback) {
  if (ALLOWED_IMAGE_MIMES.has(normalizeMimeType(file.mimetype)) || isZipUpload(file) || isRarUpload(file)) {
    cb(null, true);
  } else {
    cb(new Error(`不支持的图片或压缩包格式: ${file.mimetype}`));
  }
}

const policyMulterInstances = new Map<string, multer.Multer>();

/** 按业务策略值取 multer 实例：limits 直接等于策略值，策略一改就换新实例（同策略值复用）。
 *  落盘前就由 multer 截断/拒收，而不是等文件全部写完再由 validateProductWallUploadFiles 校验。 */
export function getPolicyMulter(maxBytes: number, maxFiles: number): multer.Multer {
  const key = `${maxBytes}:${maxFiles}`;
  const cached = policyMulterInstances.get(key);
  if (cached) return cached;
  if (policyMulterInstances.size >= POLICY_MULTER_CACHE_MAX) policyMulterInstances.clear();
  const instance = multer({
    defParamCharset: 'utf-8',
    dest: PRODUCT_WALL_DIR,
    limits: { fileSize: maxBytes, files: maxFiles },
    fileFilter: productWallFileFilter,
  });
  policyMulterInstances.set(key, instance);
  return instance;
}

/** multer 的限额错误换成与 validateProductWallUploadFiles 相同的文案；其余错误原样透传 */
function translateUploadLimitError(
  err: unknown,
  field: string,
  policy: ProductWallUploadPolicy,
  effectiveMaxFiles: number,
): unknown {
  if (!(err instanceof multer.MulterError)) return err;
  if (err.code === 'LIMIT_FILE_SIZE') return badRequest(`单张图片不能超过 ${policy.maxSizeMb}MB`);
  if (err.code === 'LIMIT_FILE_COUNT' || (err.code === 'LIMIT_UNEXPECTED_FILE' && err.field === field)) {
    return badRequest(`单次最多上传 ${effectiveMaxFiles} 张图片`);
  }
  return err;
}

/** 调用方式与 multer 实例的 .array() 一致，但限额在请求到来时按业务策略解析。
 *  超过「文件数 × 单文件上限 + 余量」的请求按 Content-Length 直接拒绝，不读请求体。 */
export function createPolicyImageUpload(resolvePolicy: () => Promise<ProductWallUploadPolicy>) {
  return {
    array(field: string, maxCount?: number): RequestHandler {
      return async (req, res, next) => {
        let policy: ProductWallUploadPolicy;
        try {
          policy = await resolvePolicy();
        } catch (err) {
          next(err);
          return;
        }
        const effectiveMaxFiles = Math.max(1, Math.min(policy.maxFiles, maxCount ?? policy.maxFiles));
        const declaredLength = Number(req.headers['content-length']);
        if (
          req.headers['content-length'] &&
          Number.isFinite(declaredLength) &&
          declaredLength > effectiveMaxFiles * policy.maxBytes + UPLOAD_REQUEST_OVERHEAD_BYTES
        ) {
          next(
            httpError(
              413,
              `上传内容总大小超过限制（单次最多 ${effectiveMaxFiles} 个文件，每个不超过 ${policy.maxSizeMb}MB）`,
            ),
          );
          return;
        }
        getPolicyMulter(policy.maxBytes, effectiveMaxFiles).array(field, effectiveMaxFiles)(
          req,
          res,
          (err: unknown) => {
            next(err ? translateUploadLimitError(err, field, policy, effectiveMaxFiles) : undefined);
          },
        );
      };
    },
  };
}

export const imageUpload = createPolicyImageUpload(getProductWallUploadPolicy);

export async function getProductWallUploadPolicy() {
  const { uploadPolicy } = await getBusinessConfig();
  const maxSizeMb = productImageMaxSizeMb(uploadPolicy);
  const maxFiles = productImageUploadMaxFiles(uploadPolicy);
  return { maxSizeMb, maxBytes: maxSizeMb * 1024 * 1024, maxFiles };
}

export async function validateProductWallUploadFiles(files: Express.Multer.File[]) {
  const policy = await getProductWallUploadPolicy();
  if (files.length > policy.maxFiles) {
    for (const file of files) rmSync(file.path, { force: true });
    throw badRequest(`单次最多上传 ${policy.maxFiles} 张图片`);
  }
  const oversized = files.find((file) => file.size > policy.maxBytes);
  if (oversized) {
    for (const file of files) rmSync(file.path, { force: true });
    throw badRequest(`单张图片不能超过 ${policy.maxSizeMb}MB`);
  }
}

// ── Image ratio ─────────────────────────────────────────────

type PendingProductWallImage = {
  title: string;
  ext: string;
  size: number;
  ratio?: string;
  sourcePath?: string;
  buffer?: Buffer;
};

function cleanupPendingImages(images: PendingProductWallImage[]) {
  for (const image of images) {
    if (image.sourcePath) rmSync(image.sourcePath, { force: true });
  }
}

// ── Image header ────────────────────────────────────────────

/** 交给 canvas 解码的像素上限：超过即不解码 */
export const PRODUCT_WALL_IMAGE_MAX_PIXELS = 50_000_000;
export const PRODUCT_WALL_IMAGE_MAX_SIDE = 20_000;
/** 读头部判定尺寸时最多扫这么多字节（JPEG 的 APP 段可能很长，SOF 在其后） */
const IMAGE_HEADER_SCAN_MAX_BYTES = 16 * 1024 * 1024;
const IMAGE_HEAD_PROBE_BYTES = 256 * 1024;
/** 记下「这张图不解码」的结论，上限防止无限增长 */
const PREVIEW_DECODE_SKIP_CACHE_MAX = 2000;
const previewDecodeSkipCache = new Set<string>();
const DEFAULT_IMAGE_RATIO = '4 / 5';

export type RasterImageHeader = { kind: 'raster'; width: number; height: number };

export type ImageHeader =
  | RasterImageHeader
  | { kind: 'svg'; width: number | null; height: number | null }
  | { kind: 'unknown' };

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function readPngDimensions(buf: Buffer) {
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIGNATURE) || buf.toString('latin1', 12, 16) !== 'IHDR') {
    return null;
  }
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function readGifDimensions(buf: Buffer) {
  const signature = buf.toString('latin1', 0, 6);
  if (buf.length < 10 || (signature !== 'GIF87a' && signature !== 'GIF89a')) return null;
  return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
}

function readWebpDimensions(buf: Buffer) {
  if (buf.length < 25 || buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WEBP') {
    return null;
  }
  const chunk = buf.toString('latin1', 12, 16);
  // VP8X 画布宽-1 / 高-1 各 24 位小端
  if (chunk === 'VP8X') {
    return buf.length >= 30 ? { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) } : null;
  }
  // VP8L：签名 0x2F 后是 14 位宽-1、14 位高-1
  if (chunk === 'VP8L') {
    const bits = buf.readUInt32LE(21);
    return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) };
  }
  // VP8（有损）：帧起始码 9D 01 2A 后是两个 14 位宽高
  if (chunk === 'VP8 ' && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
    return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  }
  return null;
}

function readJpegDimensions(buf: Buffer) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 4 <= buf.length) {
    if (buf[offset] !== 0xff) return null;
    const marker = buf[offset + 1];
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    offset += 2;
    // 无长度字段的独立标记：SOI、TEM、RSTn
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    // 到了扫描数据或文件尾还没见到 SOF：判定不了
    if (marker === 0xd9 || marker === 0xda || offset + 2 > buf.length) return null;
    const segmentLength = buf.readUInt16BE(offset);
    if (segmentLength < 2) return null;
    const isStartOfFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isStartOfFrame) {
      if (offset + 7 > buf.length) return null;
      return { width: buf.readUInt16BE(offset + 5), height: buf.readUInt16BE(offset + 3) };
    }
    offset += segmentLength;
  }
  return null;
}

/** librsvg 换算 SVG 绝对单位用的是 90dpi，与 canvas 实测一致 */
const SVG_ABSOLUTE_UNIT_PX: Record<string, number> = {
  px: 1,
  pt: 90 / 72,
  pc: 15,
  mm: 90 / 25.4,
  cm: 90 / 2.54,
  in: 90,
  q: 90 / 101.6,
};

function svgLengthToPx(value: string | null | undefined): number | null {
  if (!value) return null;
  const match = value.trim().match(/^(-?\d*\.?\d+)(px|pt|pc|mm|cm|in|q)?$/i);
  if (!match) return null;
  const px = Number(match[1]) * SVG_ABSOLUTE_UNIT_PX[(match[2] || 'px').toLowerCase()];
  return Number.isFinite(px) && px > 0 ? px : null;
}

function readSvgTagAttribute(tag: string, name: string): string | null {
  const match = tag.match(new RegExp(`[\\s]${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  if (!match) return null;
  return (match[1] ?? match[2] ?? match[3] ?? '').trim();
}

/** 取根 <svg> 起始标签：先剥掉注释与 CDATA，再按引号状态找到真正的 '>' */
function extractSvgRootTag(text: string): string | null {
  const stripped = text.replace(/<!--[\s\S]*?(?:-->|$)/g, ' ').replace(/<!\[CDATA\[[\s\S]*?(?:\]\]>|$)/g, ' ');
  const open = stripped.search(/<svg[\s/>]/i);
  if (open < 0) return null;
  let quote = '';
  for (let index = open + 4; index < stripped.length; index += 1) {
    const char = stripped[index];
    if (quote) {
      if (char === quote) quote = '';
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '>') {
      return stripped.slice(open, index);
    }
  }
  return null;
}

/** 只为算比例：行内 style 的宽高优先于 width/height 属性（CSS 优先级如此，canvas 实测一致） */
function readSvgDimensions(text: string): { width: number | null; height: number | null } {
  const tag = extractSvgRootTag(text);
  if (!tag) return { width: null, height: null };
  const declarations = (readSvgTagAttribute(tag, 'style') || '')
    .split(';')
    .map((declaration) => declaration.replace(/\s*!important\s*$/i, '').trim())
    .filter(Boolean);
  const fromStyle = (property: string) => {
    for (const declaration of declarations) {
      const separator = declaration.indexOf(':');
      if (separator > 0 && declaration.slice(0, separator).trim().toLowerCase() === property) {
        return svgLengthToPx(declaration.slice(separator + 1).trim());
      }
    }
    return null;
  };
  return {
    width: fromStyle('width') ?? svgLengthToPx(readSvgTagAttribute(tag, 'width')),
    height: fromStyle('height') ?? svgLengthToPx(readSvgTagAttribute(tag, 'height')),
  };
}

/** 只读文件头判定格式与尺寸，不解码像素。unknown = 不支持的格式、损坏或被伪装的文件。 */
export function readImageHeader(buffer: Buffer): ImageHeader {
  // 位图格式不会以 '<' 开头；以 '<' 开头的（含 BOM/空白前导）按 XML/SVG 文本处理
  if (/^\s*</.test(buffer.toString('utf8', 0, Math.min(buffer.length, 64)))) {
    const svg = readSvgDimensions(buffer.toString('utf8', 0, Math.min(buffer.length, 64 * 1024)));
    return svg.width || svg.height ? { kind: 'svg', ...svg } : { kind: 'svg', width: null, height: null };
  }
  const dimensions =
    readPngDimensions(buffer) || readGifDimensions(buffer) || readWebpDimensions(buffer) || readJpegDimensions(buffer);
  return dimensions ? { kind: 'raster', ...dimensions } : { kind: 'unknown' };
}

/** 是否允许把这张图交给 canvas 解码。SVG 一律不允许：它的尺寸可以被 <style>/style 改写，
 *  读属性防不住，而 canvas 在赋 src 时就按最终尺寸整图栅格化。 */
export function isImageDecodeAllowed(header: ImageHeader): boolean {
  if (header.kind !== 'raster' || header.width <= 0 || header.height <= 0) return false;
  return (
    header.width <= PRODUCT_WALL_IMAGE_MAX_SIDE &&
    header.height <= PRODUCT_WALL_IMAGE_MAX_SIDE &&
    header.width * header.height <= PRODUCT_WALL_IMAGE_MAX_PIXELS
  );
}

function readFileHead(path: string, size: number, maxBytes: number): Buffer {
  const fd = openSync(path, 'r');
  try {
    const chunk = Buffer.alloc(Math.min(size, maxBytes));
    let read = 0;
    while (read < chunk.length) {
      const count = readSync(fd, chunk, read, chunk.length - read, read);
      if (count <= 0) break;
      read += count;
    }
    return chunk.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

/** 读文件头判定格式与尺寸。先只读开头一小段；仅当是 JPEG 且 SOF 落在前段之外时才放大读取范围。 */
export function readImageHeaderFromFile(path: string, size: number): ImageHeader {
  const head = readFileHead(path, size, IMAGE_HEAD_PROBE_BYTES);
  const header = readImageHeader(head);
  if (header.kind !== 'unknown' || size <= head.length || head[0] !== 0xff || head[1] !== 0xd8) return header;
  return readImageHeader(readFileHead(path, size, IMAGE_HEADER_SCAN_MAX_BYTES));
}

function ratioFromImageHeader(header: ImageHeader): string {
  if (header.kind === 'unknown') return DEFAULT_IMAGE_RATIO;
  const width = header.width ? Math.max(1, Math.round(header.width)) : 0;
  const height = header.height ? Math.max(1, Math.round(header.height)) : 0;
  return width && height ? `${width} / ${height}` : DEFAULT_IMAGE_RATIO;
}

/** 显示比例只取自文件头，不解码像素 */
export function imageRatioFromBuffer(buffer: Buffer) {
  try {
    if (buffer.length > 20 * 1024 * 1024) return DEFAULT_IMAGE_RATIO;
    // 只读文件头取宽高：此前为量比例整图解码，正是解压炸弹的入口
    return ratioFromImageHeader(readImageHeader(buffer));
  } catch {
    return DEFAULT_IMAGE_RATIO;
  }
}

/** 压缩包条目魔数校验：扩展名可以伪造，内容必须真是声明的图片格式 */
function hasImageMagic(buffer: Buffer, ext: string): boolean {
  if (buffer.length < 12) return false;
  if (ext === 'png') return buffer.subarray(0, 4).toString('latin1') === '\x89PNG';
  if (ext === 'jpg' || ext === 'jpeg') return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  if (ext === 'gif') return buffer.subarray(0, 3).toString('latin1') === 'GIF';
  if (ext === 'webp')
    return buffer.subarray(0, 4).toString('latin1') === 'RIFF' && buffer.subarray(8, 12).toString('latin1') === 'WEBP';
  if (ext === 'svg') return buffer.subarray(0, 512).toString('utf8').includes('<svg');
  return false;
}

function imageRatioFromPath(path: string) {
  const size = statSync(path).size;
  if (size > 20 * 1024 * 1024) return DEFAULT_IMAGE_RATIO;
  return ratioFromImageHeader(readImageHeaderFromFile(path, size));
}

// ── Preview generation ──────────────────────────────────────

export async function generatePreviewImage(
  sourcePath: string,
  sourceImageUrl?: string,
  maxWidth = PRODUCT_WALL_PREVIEW_MAX_WIDTH,
): Promise<string | null> {
  try {
    const previewUrl =
      productWallPreviewUrlFromImageUrl(sourceImageUrl) || `/static/product-wall/previews/${randomUUID()}.jpg`;
    const previewPath = productWallLocalPathFromUrl(previewUrl);
    if (!previewPath) return null;
    if (existsSync(previewPath)) return previewUrl;

    // 解码前先读文件头：canvas 在赋 src 时就整图解码，几 MB 的高分辨率图（或声明了巨大
    // 尺寸的 SVG）能占数 GB。尺寸超限或判定不了的图不交给 canvas——原图照常可用，只是没有预览
    const sourceStat = statSync(sourcePath);
    const skipCacheKey = `${sourcePath}|${sourceStat.size}|${sourceStat.mtimeMs}`;
    if (previewDecodeSkipCache.has(skipCacheKey)) return null;
    const header = readImageHeaderFromFile(sourcePath, sourceStat.size);
    if (header.kind !== 'raster' || !isImageDecodeAllowed(header)) {
      // 读时回填会对没有预览的图反复重试：记下结论，之后的重试不再读文件、不再打日志
      if (previewDecodeSkipCache.size >= PREVIEW_DECODE_SKIP_CACHE_MAX) previewDecodeSkipCache.clear();
      previewDecodeSkipCache.add(skipCacheKey);
      if (header.kind === 'raster') {
        logger.warn(
          { sourceImageUrl: sourceImageUrl || null, width: header.width, height: header.height },
          '[ProductWall] Preview skipped: image dimensions exceed the decode limit',
        );
      }
      return null;
    }
    if (header.width <= maxWidth && sourceStat.size < PRODUCT_WALL_PREVIEW_MIN_SOURCE_BYTES) return null;

    const image = await loadImage(sourcePath);

    const width = Math.min(maxWidth, Math.max(1, Math.round(image.width)));
    const scale = width / image.width;
    const height = Math.max(1, Math.round(image.height * scale));
    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(image, 0, 0, width, height);
    writeFileSync(previewPath, canvas.toBuffer('image/jpeg', { quality: PRODUCT_WALL_PREVIEW_JPEG_QUALITY }));
    await persistFile(previewPath);
    return previewUrl;
  } catch (err) {
    logger.warn({ err, sourcePath }, '[ProductWall] Preview generation failed');
    return null;
  }
}

// ── Collect uploaded images ─────────────────────────────────

async function collectProductWallUploadImages(files: Express.Multer.File[]) {
  const policy = await getProductWallUploadPolicy();
  const { uploadPolicy } = await getBusinessConfig();
  const maxArchiveExtract = productArchiveExtractMaxFiles(uploadPolicy);
  const images: PendingProductWallImage[] = [];
  // 解压累计上限 = 与直传同一预算（maxFiles × 单张上限）：没有它，一个压缩包
  // 解出的全部条目都驻留内存直到循环结束（50×50MB=2.5GB），白名单用户可 OOM 进程
  const maxTotalExtractBytes = policy.maxFiles * policy.maxBytes;
  let totalExtractedBytes = 0;
  const canAddImage = (size: number) => {
    if (images.length >= policy.maxFiles) {
      return false;
    }
    if (size > policy.maxBytes) {
      return false;
    }
    if (totalExtractedBytes + size > maxTotalExtractBytes) {
      return false;
    }
    return true;
  };

  for (const file of files) {
    if (isZipUpload(file)) {
      let zip: AdmZip;
      try {
        zip = new AdmZip(file.path);
      } catch {
        cleanupPendingImages(images);
        for (const item of files) rmSync(item.path, { force: true });
        throw badRequest('压缩包读取失败，请上传 zip 格式文件');
      }
      try {
        const MAX_SINGLE_IMAGE_BYTES = 50 * 1024 * 1024;
        for (const entry of zip.getEntries()) {
          if (images.length >= maxArchiveExtract) break;
          if (totalExtractedBytes >= maxTotalExtractBytes) break;
          if (entry.isDirectory || entry.entryName.startsWith('__MACOSX/')) continue;
          const ext = imageExtFromFilename(entry.entryName);
          if (!ext) continue;
          const declaredSize = entry.header.size;
          // 解压前先按 zip 头声明大小做累计（getData 会整条解进内存，事后检查就晚了）
          if (declaredSize > MAX_SINGLE_IMAGE_BYTES || totalExtractedBytes + declaredSize > maxTotalExtractBytes) {
            continue;
          }
          const buffer = entry.getData();
          if (!buffer.length) continue;
          if (buffer.length > MAX_SINGLE_IMAGE_BYTES) continue;
          totalExtractedBytes += buffer.length;
          if (totalExtractedBytes > maxTotalExtractBytes) break;
          if (!hasImageMagic(buffer, ext)) continue; // 扩展名可伪造，内容必须真是图片
          if (!canAddImage(buffer.length)) continue;
          images.push({
            title: basename(entry.entryName),
            ext,
            size: buffer.length,
            ratio: imageRatioFromBuffer(buffer),
            buffer,
          });
        }
      } finally {
        rmSync(file.path, { force: true });
      }
      continue;
    }

    if (isRarUpload(file)) {
      try {
        const archiveBuffer = readFileSync(file.path);
        const data = archiveBuffer.buffer.slice(
          archiveBuffer.byteOffset,
          archiveBuffer.byteOffset + archiveBuffer.byteLength,
        );
        const extractor = await createExtractorFromData({ data });
        const extracted = extractor.extract({
          files: (header) => !header.flags.directory && Boolean(imageExtFromFilename(header.name)),
        });
        for (const item of extracted.files) {
          if (images.length >= maxArchiveExtract) break;
          if (totalExtractedBytes >= maxTotalExtractBytes) break;
          const ext = imageExtFromFilename(item.fileHeader.name);
          const content = item.extraction;
          if (!ext || !content?.length) continue;
          totalExtractedBytes += content.byteLength;
          if (totalExtractedBytes > maxTotalExtractBytes) break;
          const contentBuffer = Buffer.from(content);
          if (!hasImageMagic(contentBuffer, ext)) continue;
          if (!canAddImage(content.byteLength)) continue;
          images.push({
            title: basename(item.fileHeader.name),
            ext,
            size: content.byteLength,
            ratio: imageRatioFromBuffer(contentBuffer),
            buffer: contentBuffer,
          });
        }
      } catch {
        cleanupPendingImages(images);
        for (const item of files) rmSync(item.path, { force: true });
        throw badRequest('rar 压缩包读取失败，请确认文件未损坏且未加密');
      } finally {
        rmSync(file.path, { force: true });
      }
      continue;
    }

    const ext = imageExtFromMimeType(file.mimetype) || imageExtFromFilename(file.originalname);
    if (!ext) {
      rmSync(file.path, { force: true });
      continue;
    }
    if (!canAddImage(file.size)) {
      rmSync(file.path, { force: true });
      continue;
    }
    images.push({
      title: file.originalname,
      ext,
      size: file.size,
      ratio: imageRatioFromPath(file.path),
      sourcePath: file.path,
    });
  }

  return images;
}

// ── Create items from upload ────────────────────────────────

export async function createItemsFromUploadedFiles(
  req: AuthRequest,
  files: Express.Multer.File[],
  status: ProductWallStatus,
) {
  const images = await collectProductWallUploadImages(files);
  const startSortOrder = await nextSortOrder();
  const created: ProductWallItem[] = [];
  try {
    for (const image of images) {
      const filename = `${randomUUID()}.${image.ext}`;
      const targetPath = join(PRODUCT_WALL_DIR, filename);
      if (image.sourcePath) renameSync(image.sourcePath, targetPath);
      else if (image.buffer) writeFileSync(targetPath, image.buffer);
      await persistFile(targetPath);
      const imageUrl = `/static/product-wall/${filename}`;
      const previewUrl = (await generatePreviewImage(targetPath, imageUrl)) || imageUrl;
      const title = safeTitle(req.body?.title, image.title || '产品图片');
      const description = safeDescription(req.body?.description);
      const row: ProductWallImageRow = await prisma.productWallImage.create({
        data: {
          title,
          description: description || null,
          kind: normalizeKind(req.body?.kind),
          imageUrl,
          previewImageUrl: previewUrl,
          ratio: image.ratio || '4 / 5',
          tags: parseTags(req.body?.tags, title),
          sortOrder: startSortOrder + created.length,
          status,
          uploaderId: req.user?.userId,
        },
      });
      created.push(toProductWallItem(row));
    }
  } catch (err) {
    // 中途失败（如某条 create 落库报错）时清掉还没消费掉的源文件，避免图库目录积孤儿
    cleanupPendingImages(images);
    throw err;
  }
  return created;
}

// ── Create item from remote URL ─────────────────────────────

export async function createItemFromRemoteUrl(req: AuthRequest, res: Response, status: ProductWallStatus) {
  let filePath = '';
  try {
    const { url } = req.body || {};
    if (!url || typeof url !== 'string') {
      res.status(400).json({ detail: '请提供图片地址' });
      return;
    }
    const parsedUrl = new URL(url);
    if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
      res.status(400).json({ detail: '仅支持 http/https 图片地址' });
      return;
    }
    try {
      const resp = await fetchRemoteImageGuarded(parsedUrl, { timeoutMs: 15000 });
      if (!resp.ok) {
        resp.body.resume();
        res.status(400).json({ detail: `下载图片失败: HTTP ${resp.status}` });
        return;
      }
      const ext = imageExtFromMimeType(resp.contentType);
      if (!ext) {
        resp.body.resume();
        res.status(400).json({ detail: '远程文件不是支持的图片格式' });
        return;
      }
      const filename = `${randomUUID()}.${ext}`;
      filePath = join(PRODUCT_WALL_DIR, filename);
      const { maxBytes } = await getProductWallUploadPolicy();
      await pipeline(
        resp.body,
        createMaxBytesTransform(maxBytes || FALLBACK_MAX_IMAGE_BYTES),
        createWriteStream(filePath),
      );
      await persistFile(filePath);
      const imageUrl = `/static/product-wall/${filename}`;
      const previewUrl = (await generatePreviewImage(filePath, imageUrl)) || imageUrl;
      const title = safeTitle(req.body?.title || parsedUrl.pathname.split('/').pop(), '链接图片');
      const description = safeDescription(req.body?.description);
      const item = await prisma.productWallImage.create({
        data: {
          title,
          description: description || null,
          kind: normalizeKind(req.body?.kind),
          imageUrl,
          previewImageUrl: previewUrl,
          ratio: imageRatioFromPath(filePath),
          tags: parseTags(req.body?.tags, title),
          sortOrder: await nextSortOrder(),
          status,
          uploaderId: req.user?.userId,
        },
      });
      res.json({ item: toProductWallItem(item) });
    } catch (err) {
      if (isRemoteImageHostBlockedError(err)) {
        res.status(400).json({ detail: '不允许从本机、内网或保留地址下载图片' });
        return;
      }
      throw err;
    }
  } catch (err: unknown) {
    if (filePath) rmSync(filePath, { force: true });
    if (err instanceof Error && err.name === 'AbortError') {
      res.status(400).json({ detail: '下载图片超时' });
      return;
    }
    if (err instanceof MaxBytesExceededError) {
      res.status(400).json({ detail: `图片不能超过 ${Math.round(err.maxBytes / 1024 / 1024)}MB` });
      return;
    }
    res.status(400).json({ detail: '下载图片失败，请确认地址可访问且不是内网地址' });
  }
}
