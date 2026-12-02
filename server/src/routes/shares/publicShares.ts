import { existsSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import bcrypt from 'bcryptjs';
import { Router, Request, Response } from 'express';
import { sendAcceleratedFile } from '../../lib/acceleratedDownload.js';
import { cacheDel, cacheGetOrSet, prefixedRedisKey, resolveCacheTtl, TTL, redis } from '../../lib/cache.js';
import { config } from '../../lib/config.js';
import { deviceFromRequest } from '../../lib/downloadDevice.js';
import { createProtectedResourceToken } from '../../lib/downloadTokenStore.js';
import { logger } from '../../lib/logger.js';
import { modelDownloadFileName, modelDownloadSourceName } from '../../lib/modelDownloadName.js';
import { prisma } from '../../lib/prisma.js';
import { getAllSettings, getSetting } from '../../lib/settings.js';
import { getInvisibleCategoryIdsForRequest } from '../../services/categoryAccess.js';
import { withAssetVersion } from '../../services/gltfAsset.js';
import { resolveDbModelDownloadTarget } from '../../services/modelDownloadTarget.js';
import { MODEL_STATUS } from '../../services/modelStatus.js';
import { asSingleString, hasShareAccess, SHARE_ACCESS_TOKEN_TTL_MS } from './common.js';

type ShareInfoCache = {
  allowDownload: boolean;
  allowDrawing: boolean;
  allowPreview: boolean;
  downloadCount: number;
  downloadLimit: number;
  expiresAt: Date | null;
  id: string;
  model: {
    categoryId: string | null;
    description: string | null;
    drawings: Array<{ id: string; name: string; size: number | null }>;
    format: string;
    gltfSize: number;
    gltfUrl: string;
    id: string;
    name: string;
    originalFormat: string | null;
    originalName: string;
    originalSize: number;
    status: string;
    thumbnailUrl: string | null;
    updatedAt: Date;
    uploadPath: string | null;
  } | null;
  modelId: string;
};

// v6.2.2：分享 token 不再是分类权限的永久公开旁路。创建侧早已校验「当前用户看得见
// 该模型才能创建分享」，但模型事后移入受限分类 / 分类权限收紧时，旧 token 仍可匿名
// 拉走全量内容。现在公开侧每个端点都按「当前请求者的不可见分类集合」复核一次，
// 不可见 → 404，与站内列表/详情口径一致（模型下架 404 的既有行为同款）。
async function shareModelInvisibleForRequest(
  req: Request,
  modelCategoryId: string | null | undefined,
): Promise<boolean> {
  if (!modelCategoryId) return false;
  const invisible = await getInvisibleCategoryIdsForRequest(req);
  return invisible.has(modelCategoryId);
}

// 与 model-drawings.ts 的 resolveDrawingPath 同逻辑：把 drawingUrl 限制在 static/drawings 内。
function resolveDrawingPath(modelId: string, drawingUrl?: string | null): string | null {
  let candidate: string;
  if (drawingUrl?.startsWith('/static/')) {
    candidate = join(config.staticDir, drawingUrl.slice('/static/'.length));
  } else {
    candidate = join(config.staticDir, 'drawings', `${modelId}.pdf`);
  }
  const resolved = resolve(candidate);
  const staticRoot = resolve(config.staticDir);
  if (resolved !== staticRoot && !resolved.startsWith(`${staticRoot}${sep}`)) return null;
  return resolved;
}

export function createPublicSharesRouter() {
  const router = Router();

  // Get share info
  router.get('/api/shares/:token/info', async (req: Request, res: Response) => {
    const token = asSingleString(req.params.token);
    if (!token) {
      res.status(400).json({ detail: '分享参数无效' });
      return;
    }

    const detailTtl = resolveCacheTtl((await getAllSettings()).cache_model_detail_ttl_seconds, TTL.MODEL_DETAIL);
    // v2: 响应新增 drawings 数组（旧缓存无该字段，避免 TTL 窗口内丢图纸）
    // v3: model 新增 categoryId（v6.2.2 公开侧分类可见性复核需要；v2 缓存无该字段）
    const { value: shareRaw } = await cacheGetOrSet<ShareInfoCache | null>(
      `cache:share:info:v3:${token}`,
      detailTtl,
      async () => {
        const result = await prisma.shareLink.findUnique({
          where: { token },
          select: {
            id: true,
            modelId: true,
            allowPreview: true,
            allowDownload: true,
            allowDrawing: true,
            downloadLimit: true,
            downloadCount: true,
            expiresAt: true,
          },
        });
        if (result) {
          const model = await prisma.model.findUnique({
            where: { id: result.modelId },
            select: {
              id: true,
              categoryId: true,
              name: true,
              originalName: true,
              format: true,
              originalSize: true,
              gltfUrl: true,
              gltfSize: true,
              originalFormat: true,
              uploadPath: true,
              thumbnailUrl: true,
              description: true,
              status: true,
              drawings: {
                orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
                select: { id: true, name: true, size: true },
              },
              updatedAt: true,
            },
          });
          return { ...result, model };
        }
        return result;
      },
    );

    const sharePassword: string | null = shareRaw?.id
      ? ((await prisma.shareLink.findUnique({ where: { id: shareRaw.id }, select: { password: true } }))?.password ??
        null)
      : null;
    const share = shareRaw;

    if (!share) {
      res.status(404).json({ detail: '分享链接不存在' });
      return;
    }

    if (!share.model) {
      await cacheDel(`cache:share:info:v3:${token}`);
      res.status(404).json({ detail: '分享的模型已被删除' });
      return;
    }

    // 模型被删除/下架/转换中：与详情页口径一致（非 COMPLETED 对外不可见），
    // 分享旁路不得继续暴露其元数据；缓存里带着旧状态也要即刻驱逐
    if (share.model.status !== MODEL_STATUS.COMPLETED) {
      await cacheDel(`cache:share:info:v3:${token}`);
      res.status(404).json({ detail: '分享的模型已下架' });
      return;
    }

    // v6.2.2：分类权限收紧/模型改入受限分类后，旧分享 token 对当前请求者立即失效
    if (await shareModelInvisibleForRequest(req, share.model.categoryId)) {
      res.status(404).json({ detail: '分享的模型不可用' });
      return;
    }

    if (share.expiresAt && new Date() > share.expiresAt) {
      res.status(410).json({ detail: '分享链接已过期', expired: true });
      return;
    }

    // Increment view count (best effort)
    prisma.shareLink.update({ where: { id: share.id }, data: { viewCount: { increment: 1 } } }).catch(() => {});

    const model = share.model;
    const siteTitle = await getSetting<string>('site_title').catch(() => '3DPartHub');
    const accessVerified = hasShareAccess(share.id, sharePassword, req.query.share_access_token);

    res.json({
      id: share.id,
      modelName: model.name || model.originalName,
      format: model.originalFormat || model.format,
      fileSize: model.originalSize,
      // 密码保护的分享：未过密码验证前只暴露密码墙所需的最小字段（模型名/大小/开关/剩余次数）。
      // description/缩略图/图纸清单与 gltfUrl 同口径收在 accessVerified 之后——
      // 此前仅 gltfUrl 被门控，持有链接的未授权方可读到模型描述与图纸文件名清单
      description: accessVerified ? model.description : undefined,
      thumbnailUrl: accessVerified ? withAssetVersion(model.thumbnailUrl, model.updatedAt) : undefined,
      allowPreview: share.allowPreview,
      allowDownload: share.allowDownload,
      downloadLimit: share.downloadLimit,
      downloadCount: share.downloadCount,
      remainingDownloads: share.downloadLimit > 0 ? Math.max(0, share.downloadLimit - share.downloadCount) : -1,
      hasPassword: !!sharePassword,
      expiresAt: share.expiresAt,
      siteTitle,
      gltfUrl: share.allowPreview && accessVerified ? withAssetVersion(model.gltfUrl, model.updatedAt) : undefined,
      // /static/drawings 属于 blockedStaticDirs，直接下发静态路径会 404；
      // 改为下发受分享令牌保护的接口路径，与下载接口同一套校验。
      drawingUrl:
        accessVerified && share.allowDrawing && model.drawings[0]
          ? `/api/shares/${encodeURIComponent(token)}/drawing`
          : null,
      drawings: accessVerified && share.allowDrawing ? model.drawings : [],
    });
  });

  // Verify password
  router.post('/api/shares/:token/verify', async (req: Request, res: Response) => {
    const token = asSingleString(req.params.token);
    const { password } = req.body;
    if (!token) {
      res.status(400).json({ detail: '分享参数无效' });
      return;
    }

    if (!password) {
      res.status(400).json({ detail: '请输入密码' });
      return;
    }

    const share = await prisma.shareLink.findUnique({ where: { token } });
    if (!share) {
      res.status(404).json({ detail: '分享链接不存在' });
      return;
    }

    // v6.2.2：模型已删或对当前请求者不可见（分类权限收紧）时，验证接口同口径 404，
    // 不再对已失效分享继续放行密码爆破尝试
    const verifyModel = await prisma.model.findUnique({
      where: { id: share.modelId },
      select: { categoryId: true },
    });
    if (!verifyModel || (await shareModelInvisibleForRequest(req, verifyModel.categoryId))) {
      res.status(404).json({ detail: '分享链接不存在' });
      return;
    }

    if (share.expiresAt && new Date() > share.expiresAt) {
      res.status(410).json({ detail: '分享链接已过期' });
      return;
    }

    if (!share.password) {
      res.json({ verified: true });
      return;
    }

    const attemptsKey = `share_verify:${share.id}`;
    const attempts = await redis.incr(attemptsKey);
    if (attempts === 1) await redis.expire(attemptsKey, 300);
    if (attempts > 10) {
      res.status(429).json({ detail: '尝试次数过多，请稍后再试' });
      return;
    }

    const valid = await bcrypt.compare(password, share.password);
    if (!valid) {
      res.status(403).json({ detail: '密码错误' });
      return;
    }

    const created = createProtectedResourceToken({
      type: 'share-access',
      resourceId: share.id,
      userId: 'anonymous',
      ttlMs: SHARE_ACCESS_TOKEN_TTL_MS,
      singleUse: false,
    });

    res.json({ verified: true, accessToken: created.token, expiresAt: created.expiresAt });
  });

  // View PDF drawing via share link (inline). Validates the share, resolves one drawing row, streams it.
  async function sendShareDrawing(req: Request, res: Response, token: string, drawingId: string | null): Promise<void> {
    const share = await prisma.shareLink.findUnique({
      where: { token },
      select: {
        id: true,
        modelId: true,
        expiresAt: true,
        allowDrawing: true,
        password: true,
      },
    });

    if (!share) {
      res.status(404).json({ detail: '分享链接不存在' });
      return;
    }

    if (share.expiresAt && new Date() > share.expiresAt) {
      res.status(410).json({ detail: '分享链接已过期', expired: true });
      return;
    }

    if (!share.allowDrawing) {
      res.status(403).json({ detail: '此链接不允许查看图纸' });
      return;
    }

    if (!hasShareAccess(share.id, share.password, req.query.share_access_token)) {
      res.status(403).json({ detail: '请输入正确的分享密码' });
      return;
    }

    const model = await prisma.model.findUnique({
      where: { id: share.modelId },
      select: {
        id: true,
        categoryId: true,
        name: true,
        originalName: true,
        updatedAt: true,
        status: true,
      },
    });
    if (!model || model.status !== MODEL_STATUS.COMPLETED) {
      res.status(404).json({ detail: '分享的模型已被删除或下架' });
      return;
    }

    // v6.2.2：分类可见性复核（与 /info 同口径）
    if (await shareModelInvisibleForRequest(req, model.categoryId)) {
      res.status(404).json({ detail: '分享的模型不可用' });
      return;
    }

    const drawing = await prisma.modelDrawing.findFirst({
      where: { modelId: model.id, ...(drawingId ? { id: drawingId } : {}) },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { fileKey: true, name: true },
    });
    if (!drawing) {
      res.status(404).json({ detail: '图纸不存在' });
      return;
    }

    const drawingPath = resolveDrawingPath(model.id, drawing.fileKey);
    if (!drawingPath || !existsSync(drawingPath)) {
      res.status(404).json({ detail: '图纸文件不存在' });
      return;
    }

    const sourceName = modelDownloadSourceName(model.name || drawing.name, model.originalName, model.id);
    const fileName = modelDownloadFileName(sourceName, 'pdf', model.id);
    sendAcceleratedFile(req, res, {
      filePath: drawingPath,
      fileName,
      contentType: 'application/pdf',
      disposition: 'inline',
      cacheControl: 'private, no-store',
    });
  }

  // 凭分享令牌流式返回 GLB 预览文件。
  // 必要性：开启「需登录浏览」后 /static/models/* 对匿名请求 401，而查看器（three.js）裸 fetch
  // 只能靠同源 cookie 通过——微信等第三方 webview 常无有效会话，导致分享预览报
  // "Could not load ...: fetch for ... responded with 401"。走本端点纯凭分享令牌鉴权，
  // 未登录环境（微信/隐私窗口）也能预览；权限位/密码/过期校验与 download/drawing 端点一致。
  router.get('/api/shares/:token/model-preview', async (req: Request, res: Response) => {
    const token = asSingleString(req.params.token);
    if (!token) {
      res.status(400).json({ detail: '分享参数无效' });
      return;
    }

    const share = await prisma.shareLink.findUnique({
      where: { token },
      select: {
        id: true,
        modelId: true,
        expiresAt: true,
        allowPreview: true,
        password: true,
      },
    });

    if (!share) {
      res.status(404).json({ detail: '分享链接不存在' });
      return;
    }

    if (share.expiresAt && new Date() > share.expiresAt) {
      res.status(410).json({ detail: '分享链接已过期', expired: true });
      return;
    }

    if (!share.allowPreview) {
      res.status(403).json({ detail: '此链接不允许预览' });
      return;
    }

    if (!hasShareAccess(share.id, share.password, req.query.share_access_token)) {
      res.status(403).json({ detail: '请输入正确的分享密码' });
      return;
    }

    const model = await prisma.model.findUnique({
      where: { id: share.modelId },
      select: { id: true, categoryId: true, gltfUrl: true, status: true },
    });

    // 非 COMPLETED（软删除/下架/转换中）不得经分享链接取预览文件
    if (!model || model.status !== MODEL_STATUS.COMPLETED) {
      res.status(404).json({ detail: '模型文件不存在' });
      return;
    }

    // v6.2.2：分类可见性复核（与 /info 同口径）
    if (await shareModelInvisibleForRequest(req, model.categoryId)) {
      res.status(404).json({ detail: '模型文件不存在' });
      return;
    }

    // gltfUrl 形如 /static/models/<id>.glb（可能带 ?v= 版本参数）；限制在 static 根目录内的 .glb
    const rawUrl = model?.gltfUrl?.split('?')[0] || '';
    let previewPath: string | null = null;
    if (rawUrl.startsWith('/static/') && rawUrl.endsWith('.glb')) {
      const candidate = resolve(join(config.staticDir, rawUrl.slice('/static/'.length)));
      const staticRoot = resolve(config.staticDir);
      if (candidate.startsWith(`${staticRoot}${sep}`)) previewPath = candidate;
    }
    if (!model || !previewPath || !existsSync(previewPath)) {
      res.status(404).json({ detail: '模型文件不存在' });
      return;
    }

    sendAcceleratedFile(req, res, {
      filePath: previewPath,
      fileName: `${model.id}.glb`,
      contentType: 'model/gltf-binary',
      disposition: 'inline',
      // 与 drawing 一致：预览不落浏览器缓存，密码/权限变更即时生效
      cacheControl: 'private, no-store',
    });
  });

  // View a specific PDF drawing via share link
  router.get('/api/shares/:token/drawing/:drawingId', async (req: Request, res: Response) => {
    const token = asSingleString(req.params.token);
    const drawingId = asSingleString(req.params.drawingId);
    if (!token || !drawingId) {
      res.status(400).json({ detail: '分享参数无效' });
      return;
    }
    await sendShareDrawing(req, res, token, drawingId);
  });

  // Legacy: view the first PDF drawing via share link
  router.get('/api/shares/:token/drawing', async (req: Request, res: Response) => {
    const token = asSingleString(req.params.token);
    if (!token) {
      res.status(400).json({ detail: '分享参数无效' });
      return;
    }
    await sendShareDrawing(req, res, token, null);
  });

  // Download via share link
  router.get('/api/shares/:token/download', async (req: Request, res: Response) => {
    const token = asSingleString(req.params.token);
    if (!token) {
      res.status(400).json({ detail: '分享参数无效' });
      return;
    }

    const share = await prisma.shareLink.findUnique({
      where: { token },
      select: {
        id: true,
        modelId: true,
        expiresAt: true,
        allowDownload: true,
        password: true,
        downloadLimit: true,
      },
    });

    if (!share) {
      res.status(404).json({ detail: '分享链接不存在' });
      return;
    }

    if (share.expiresAt && new Date() > share.expiresAt) {
      res.status(410).json({ detail: '分享链接已过期' });
      return;
    }

    if (!share.allowDownload) {
      res.status(403).json({ detail: '此链接不允许下载' });
      return;
    }

    if (!hasShareAccess(share.id, share.password, req.query.share_access_token)) {
      res.status(403).json({ detail: '请输入正确的分享密码' });
      return;
    }

    const model = await prisma.model.findUnique({ where: { id: share.modelId } });
    if (!model) {
      res.status(404).json({ detail: '分享的模型已被删除' });
      return;
    }
    // 与站内下载口径一致：非 COMPLETED（软删除/下架/转换中）不得经分享链接下载原文件
    if (model.status !== MODEL_STATUS.COMPLETED) {
      res.status(404).json({ detail: '分享的模型已下架' });
      return;
    }

    // v6.2.2：分类可见性复核（与 /info 同口径）——受限分类模型的旧分享链接立即失效
    if (await shareModelInvisibleForRequest(req, model.categoryId)) {
      res.status(404).json({ detail: '分享的模型不可用' });
      return;
    }

    const target = resolveDbModelDownloadTarget(model, 'original') || resolveDbModelDownloadTarget(model);
    if (!target || !existsSync(target.filePath)) {
      res.status(404).json({ detail: '文件不存在' });
      return;
    }

    // 同一下载器会话只计一次：浏览器/系统下载管理器对同一文件会发多次请求
    // （Range 续传/中断重拉），按「分享+IP+5 分钟窗口」去重——否则限额 N 次的
    // 分享被断 3 次续传就烧掉 3 个名额，可能只服务 1 个真实用户（可用性缺陷）。
    // 与模型下载令牌的打点去重同款语义；Redis 抖动按首次处理（多计、不放行超额）。
    const sessionKey = prefixedRedisKey(`share_dl_session:${share.id}:${req.ip || 'unknown'}`);
    let countedThisSession = true;
    try {
      countedThisSession = (await redis.set(sessionKey, '1', 'EX', 300, 'NX')) === 'OK';
    } catch {
      countedThisSession = true;
    }

    if (countedThisSession) {
      // Atomically claim one download slot before streaming.
      // Use $transaction with row-level lock to prevent concurrent limit bypass.
      let claimed = false;
      if (share.downloadLimit > 0) {
        await prisma.$transaction(async (tx) => {
          const locked = await tx.$queryRaw<Array<{ download_count: number }>>`
            SELECT download_count FROM share_links WHERE id = ${share.id} FOR UPDATE
          `;
          if (locked.length > 0 && locked[0].download_count < share.downloadLimit) {
            await tx.shareLink.update({ where: { id: share.id }, data: { downloadCount: { increment: 1 } } });
            claimed = true;
          }
        });
      } else {
        await prisma.shareLink.update({ where: { id: share.id }, data: { downloadCount: { increment: 1 } } });
        claimed = true;
      }
      if (!claimed) {
        // 限额拒绝必须删除会话标记：否则被拒的首次请求烧掉标记，5 分钟内的
        // 重试会跳过限额检查直接出流（与模型下载打点标记的教训同源）
        try {
          await redis.del(sessionKey);
        } catch {
          /* best-effort：删失败时窗口过期前可能少拦一次重试 */
        }
        res.status(429).json({ detail: '下载次数已达上限' });
        return;
      }

      // Invalidate the cached share info so the remaining-download count stays accurate.
      // 注意 key 带 v3 前缀（写入是 cache:share:info:v3:...，历史上曾漏写版本号导致余量长期显示旧值）
      await cacheDel(`cache:share:info:v3:${token}`);
    }

    // 分享下载同样计入全局统计：写下载事件流水 + 递增模型下载次数。
    // 统计失败不阻断下载本身（上方限额计数已独立完成）。
    try {
      if (countedThisSession) {
        await prisma.$transaction([
          prisma.downloadEvent.create({
            data: {
              modelId: share.modelId,
              format: target.record?.format || model.originalFormat || model.format || 'unknown',
              fileSize: target.record?.fileSize || 0,
              source: 'share',
              shareId: share.id,
              device: deviceFromRequest(req),
            },
          }),
          prisma.model.update({
            where: { id: share.modelId },
            data: { downloadCount: { increment: 1 } },
          }),
        ]);
      }
    } catch (err) {
      logger.warn({ err, shareId: share.id }, '[shares] Failed to record share download event');
    }

    sendAcceleratedFile(req, res, {
      filePath: target.filePath,
      fileName: target.fileName,
      contentType: 'application/octet-stream',
      disposition: 'attachment',
      // 计数下载（受分享下载限额约束）不缓存，确保每次下载都打点、限额准确。
      cacheControl: 'private, no-store',
    });
  });

  return router;
}
