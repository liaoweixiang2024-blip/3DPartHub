import { existsSync } from 'node:fs';
import type { PrismaClient } from '@prisma/client';
import { ZipArchive } from 'archiver';
import { Router, Request, Response } from 'express';
import { sendAcceleratedFile } from '../../lib/acceleratedDownload.js';
import { deviceFromRequest } from '../../lib/downloadDevice.js';
import {
  claimModelDownloadRecordMark,
  isModelDownloadRecordRejected,
  markModelDownloadRecordRejected,
  verifyModelDownloadToken,
} from '../../lib/downloadTokenStore.js';
import { logger } from '../../lib/logger.js';
import { createNotification } from '../../lib/notificationDelivery.js';
import { requestSiteUrl } from '../../lib/requestSiteUrl.js';
import { optionalString } from '../../lib/requestValidation.js';
import { sendResourceError } from '../../lib/resourceErrorPage.js';
import { getSetting } from '../../lib/settings.js';
import { getVerifiedRequestUser, readCookie, verifyRequestToken } from '../../middleware/auth.js';
import { trackActiveModelDownload } from '../../services/activeModelDownloads.js';
import { getInvisibleCategoryIds } from '../../services/categoryAccess.js';
import { enqueueModelDownloadRecord } from '../../services/modelDownloadQueue.js';
import {
  DailyDownloadLimitError,
  recordModelDownload,
  shouldRecordDownloadSynchronously,
  shouldSkipDownloadRecord,
} from '../../services/modelDownloadRecorder.js';
import {
  resolveDbModelDownloadTarget,
  resolveMetadataModelDownloadTarget,
  type ModelDownloadTarget,
} from '../../services/modelDownloadTarget.js';
import { MODEL_STATUS } from '../../services/modelStatus.js';

type ModelDownloadContext = {
  prisma: PrismaClient | null;
  getMeta: (id: string) => Record<string, unknown> | null;
};

function notifyModelOwnerAboutDownload(
  prisma: PrismaClient,
  modelId: string,
  downloaderId: string | null | undefined,
  format: string,
  siteUrl?: string,
) {
  void (async () => {
    try {
      const model = await prisma.model.findUnique({
        where: { id: modelId },
        select: { id: true, name: true, createdById: true },
      });
      if (!model || model.createdById === downloaderId) return;
      const downloader = downloaderId
        ? await prisma.user.findUnique({ where: { id: downloaderId }, select: { username: true } })
        : null;
      await createNotification({
        userId: model.createdById,
        title: '模型被下载',
        message: `${downloader ? `用户「${downloader.username}」` : '有用户'}下载了模型「${model.name}」`,
        type: 'download',
        audience: 'owner',
        relatedId: model.id,
        siteUrl,
        emailTemplateKey: 'download_notice',
        emailVars: {
          modelName: model.name,
          downloadFormat: format.toUpperCase(),
          downloaderName: downloader?.username || '',
        },
      });
    } catch (err) {
      logger.warn({ err, modelId }, '[models] Failed to notify model owner about download');
    }
  })();
}

const MODEL_DOWNLOAD_TOKEN_COOKIE = 'bh_dl';

export function createModelDownloadRouter({ prisma, getMeta }: ModelDownloadContext) {
  const router = Router();

  // Download model file
  router.get('/api/models/:id/download', async (req: Request, res: Response) => {
    const id = req.params.id as string;
    const isHeadRequest = req.method === 'HEAD';
    const queryDownloadToken = optionalString(req.query.download_token, { maxLength: 160 });
    // 令牌通道优先级：query（历史已分发链接兼容 / iOS UC zip 通道自包含）→ header（fetch
    // 取流，避免共享 cookie 被并发下载覆盖）→ cookie（纯导航下载，path 收窄到 /api/models）。
    // 新版客户端默认不再把令牌拼进 URL（v6.2.9）：令牌进 URL 会落浏览器历史与代理访问日志。
    const headerDownloadToken = optionalString(req.get('x-download-token'), { maxLength: 160 });
    const cookieDownloadToken = readCookie(req, MODEL_DOWNLOAD_TOKEN_COOKIE);
    const downloadToken = queryDownloadToken || headerDownloadToken || cookieDownloadToken;
    // 令牌 TTL 内可多次校验（verify 而非一次性 consume）：华为/鸿蒙等浏览器的系统下载
    // 管理器会对同一 URL 发起多次请求（重拉 / Range 续传），一次性令牌在第一次请求即被
    // 销毁，第二次请求 401 → 下载器报「下载失败」（桌面 Chrome 单请求不受影响，此前掩盖
    // 了该问题）。打点只记一次由 claimModelDownloadRecordMark 保证，与图纸/备份令牌同款语义。
    const downloadTokenPayload = downloadToken ? verifyModelDownloadToken(downloadToken) : null;
    let requestedFormat = optionalString(req.query.format, { maxLength: 20 });

    if (downloadToken) {
      if (!downloadTokenPayload || downloadTokenPayload.modelId !== id) {
        await sendResourceError(req, res, 401, '下载链接已失效，请回到模型详情页重新发起下载', {
          htmlTitle: '下载链接已失效',
          hint: '下载链接有时效，过期后请回到模型详情页重新发起下载',
        });
        return;
      }
      if (requestedFormat && requestedFormat !== downloadTokenPayload.format) {
        await sendResourceError(req, res, 403, '下载链接与请求的文件格式不匹配，请重新发起下载', {
          htmlTitle: '下载链接无效',
        });
        return;
      }
      requestedFormat = downloadTokenPayload.format;
    }

    // Authenticated API callers should use the Authorization header.
    // Browser direct downloads use short-lived download_token values (TTL 内可复用，见上方
    // verify 注释) instead of JWT query strings.
    const rawAuthHeaderPayload = verifyRequestToken(req);
    let verifiedAuthUser: Awaited<ReturnType<typeof getVerifiedRequestUser>> | null = null;
    if (rawAuthHeaderPayload) {
      try {
        verifiedAuthUser = await getVerifiedRequestUser(req);
      } catch (err) {
        logger.error({ err }, '[models] Failed to verify download user');
        res.status(500).json({ detail: '认证服务暂不可用' });
        return;
      }
      if (!verifiedAuthUser) {
        res.status(401).json({ detail: '认证令牌无效或用户不存在' });
        return;
      }
      if (verifiedAuthUser.mustChangePassword) {
        res.status(403).json({ detail: '首次登录请先修改密码', code: 'PASSWORD_CHANGE_REQUIRED' });
        return;
      }
    }
    const authHeaderPayload = verifiedAuthUser?.payload || null;
    const authPayload = downloadTokenPayload || authHeaderPayload;

    // 「下载功能」关闭时文件直链同样不可用：featureGuard 只挂在 /api/downloads 前缀上，
    // 这里不拦的话，已签发的短令牌链接与带登录态的直连 GET 照样能取到文件
    if ((await getSetting<boolean>('feature_downloads_enabled')) === false && authHeaderPayload?.role !== 'ADMIN') {
      await sendResourceError(req, res, 403, '下载功能已关闭', { htmlTitle: '下载功能已关闭' });
      return;
    }

    // Check if login is required to download
    const requireLogin = await getSetting<boolean>('require_login_download');
    if (requireLogin && !authPayload) {
      await sendResourceError(req, res, 401, '需要登录后才能下载', { htmlTitle: '请先登录' });
      return;
    }
    const dailyLimit = await getSetting<number>('daily_download_limit');
    const authUserId = authPayload?.userId;

    let target: ModelDownloadTarget | null = null;

    // 分类访问控制：受限分类下的模型，非白名单用户（含匿名，即使未开登录下载）一律 403
    const invisibleCategories = await getInvisibleCategoryIds(
      authHeaderPayload?.role ?? null,
      authHeaderPayload?.userId ?? downloadTokenPayload?.userId ?? null,
    );

    if (prisma) {
      try {
        const m = await prisma.model.findUnique({ where: { id } });
        if (m) {
          if (m.status !== MODEL_STATUS.COMPLETED && authHeaderPayload?.role !== 'ADMIN') {
            await sendResourceError(req, res, 404, '文件不存在或尚未完成处理', { htmlTitle: '文件不存在' });
            return;
          }
          if (m.categoryId && invisibleCategories.has(m.categoryId)) {
            await sendResourceError(req, res, 403, '您没有下载该模型的权限', { htmlTitle: '无权下载' });
            return;
          }
          target = resolveDbModelDownloadTarget(m, requestedFormat);
        }
      } catch {
        // Fallback
      }
    }

    // Filesystem fallback
    if (!target) {
      const meta = getMeta(id);
      if (!meta) {
        await sendResourceError(req, res, 404, '模型不存在或已被删除', { htmlTitle: '模型不存在' });
        return;
      }
      if (typeof meta.category_id === 'string' && invisibleCategories.has(meta.category_id)) {
        await sendResourceError(req, res, 403, '您没有下载该模型的权限', { htmlTitle: '无权下载' });
        return;
      }
      target = resolveMetadataModelDownloadTarget(id, meta, requestedFormat);
    }

    if (!target || !existsSync(target.filePath)) {
      await sendResourceError(req, res, 404, '文件不存在或已被移除', { htmlTitle: '文件不存在' });
      return;
    }

    if (!isHeadRequest && prisma && target.record) {
      const device = deviceFromRequest(req);
      const recordOptions = {
        userId: authUserId,
        ...target.record,
        dailyLimit: Number(dailyLimit) || 0,
        // noRecord 只认令牌内的服务端标志（签发端已核实该用户确有历史下载记录），
        // URL 查询参数不再有效——防任意用户用 ?no_record=1 抑制自己的统计流水
        noRecord: downloadTokenPayload?.noRecord === true,
        device,
      };
      // 同一令牌只打一次点：华为/鸿蒙下载器的二次请求（重拉/续传）跳过打点直接出流。
      // 限额拒绝时写 rejected 终态标记（见 catch 内 markRejected），同令牌后续请求
      // 一律 429——否则并发窗口内的兄弟请求会以「已打点」跳过限额检查白嫖文件流。
      let markState: 'skip' | 'claimed' | 'marked' | 'rejected' = 'skip';
      if (downloadToken) {
        markState = claimModelDownloadRecordMark(downloadToken, downloadTokenPayload?.expiresAt ?? 0);
        if (markState === 'rejected') {
          res.status(429).json({ detail: '今日下载次数已达上限，请明天再试' });
          return;
        }
      }
      const shouldRecordThisRequest = markState !== 'marked';
      try {
        if (!shouldRecordThisRequest) {
          // 同令牌已打点：不再重复计数/通知/限额，直接进入文件下发。
        } else if (shouldSkipDownloadRecord(recordOptions)) {
          // Internal/no-record downloads skip statistics without touching the hot DB path.
        } else if (shouldRecordDownloadSynchronously(recordOptions)) {
          await recordModelDownload(prisma, recordOptions);
          notifyModelOwnerAboutDownload(
            prisma,
            target.record.modelId,
            authUserId,
            target.record.format,
            requestSiteUrl(req),
          );
        } else {
          const queued = await enqueueModelDownloadRecord({
            userId: authUserId,
            modelId: target.record.modelId,
            format: target.record.format,
            fileSize: target.record.fileSize,
            device,
          });
          if (!queued) {
            await recordModelDownload(prisma, recordOptions);
          }
          notifyModelOwnerAboutDownload(
            prisma,
            target.record.modelId,
            authUserId,
            target.record.format,
            requestSiteUrl(req),
          );
        }
      } catch (err) {
        if (err instanceof DailyDownloadLimitError) {
          // 写限额拒绝终态标记（不再归还删除——删除挡不住并发窗口内的兄弟请求）：
          // 同令牌的后续请求与出流前复核见到即 429。
          if (downloadToken) {
            markModelDownloadRecordRejected(downloadToken, downloadTokenPayload?.expiresAt ?? 0);
          }
          res.status(429).json({ detail: err.message });
          return;
        }
        // 记录失败（DB 抖动等）按可用性优先放行下载——有意设计，不是漏洞：
        // 1) 每日限额是策略旋钮而非安全边界（鉴权/分类权限在更前面，不受此处影响）；
        // 2) DB 不可用时整条链路本就降级走文件系统元数据（target.record 为空、完全不打点），
        //    此处改 fail-closed 只会让 DB 打嗝期间全站无法下载，换不来真实的配额保障。
        logger.error({ err }, '[models] Failed to record download');
      }
    }

    // 限额拒绝终态复核：跳过打点的并发兄弟请求可能在本令牌的限额裁决完成后才到达
    // 出流点——出流前再查一次 rejected 标记，把竞态窗口压到标记写入与流启动的极限间隙。
    if (downloadToken && isModelDownloadRecordRejected(downloadToken)) {
      res.status(429).json({ detail: '今日下载次数已达上限，请明天再试' });
      return;
    }

    let releaseActiveDownload: (() => void) | null = null;
    if (!isHeadRequest && target.record?.modelId) {
      releaseActiveDownload = trackActiveModelDownload(target.record.modelId);
      const releaseOnce = () => {
        releaseActiveDownload?.();
        releaseActiveDownload = null;
      };
      res.once('close', releaseOnce);
      res.once('finish', releaseOnce);
    }

    try {
      // iOS UC 系浏览器对 blob 交付静默吞掉（点了没反应）、对 .step 等陌生扩展名远端
      // URL 弹「打开失败」拒收——唯一可靠通道是「远端 URL + 它认识的类型」。wrap=zip
      // 把模型文件打包成 zip 下发（UC 认识 zip，与其原生下载器兼容；iOS「文件」App
      // 点击 zip 即可解压得到原始模型文件）。
      if (optionalString(req.query.wrap, { maxLength: 8 }) === 'zip') {
        if (isHeadRequest) {
          res.status(200).setHeader('Content-Type', 'application/zip');
          res.end();
          return;
        }
        const zipBaseName = target.fileName.replace(/\.[^.]+$/, '') || target.fileName;
        res.setHeader('Content-Type', 'application/zip');
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="model.zip"; filename*=UTF-8''${encodeURIComponent(`${zipBaseName}.zip`)}`,
        );
        res.setHeader('Cache-Control', 'private, no-store');
        const archive = new ZipArchive({ zlib: { level: 5 } });
        archive.on('error', (err) => {
          logger.error({ err, modelId: id }, '[models] Failed to wrap model download as zip');
          if (!res.headersSent) {
            res.status(500).json({ detail: '打包下载失败' });
          } else {
            res.destroy(err);
          }
        });
        archive.pipe(res);
        archive.file(target.filePath, { name: target.fileName });
        await archive.finalize();
        return;
      }
      sendAcceleratedFile(req, res, {
        filePath: target.filePath,
        fileName: target.fileName,
        contentType: target.contentType,
        disposition: 'attachment',
        // 计数下载（受每日限额约束）不缓存，确保每次下载都打点、限额准确。
        cacheControl: 'private, no-store',
      });
    } catch (err) {
      releaseActiveDownload?.();
      throw err;
    }
  });

  return router;
}
