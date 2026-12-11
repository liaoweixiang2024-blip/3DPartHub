import { closeSync, existsSync, openSync, readSync, readdirSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import type { Prisma } from '@prisma/client';
import { Router, Response } from 'express';
import multer from 'multer';
import { sendAcceleratedFile } from '../../lib/acceleratedDownload.js';
import {
  cancelRestoreJob,
  clearLeftoverRestoreBackupDirs,
  deleteBackup,
  getActiveImportSaveJob,
  getActiveBackupJob,
  getActiveRestoreJob,
  getActiveVerifyJob,
  getBackupArchivePath,
  getBackupEncryptionStatus,
  getBackupHealth,
  getBackupPolicyCheck,
  getBackupStats,
  getImportSaveJob,
  getJob,
  getRestoreJob,
  getVerifyJob,
  listBackups,
  normalizeBackupScope,
  renameBackup,
  isEncryptedBackupArchiveFile,
  detectInterruptedRestores,
  performInterruptedRestoreRecovery,
  startBackupJob,
  startImportSaveJob,
  startRestoreJob,
  startRestoreJobFromFile,
  startVerifyBackupJob,
} from '../../lib/backup.js';
import { config } from '../../lib/config.js';
import { createProtectedResourceToken, verifyProtectedResourceToken } from '../../lib/downloadTokenStore.js';
import { getErrorMessage } from '../../lib/http.js';
import { createLogger } from '../../lib/logger.js';
import { prisma } from '../../lib/prisma.js';
import { requestSiteUrl } from '../../lib/requestSiteUrl.js';
import { sendResourceError } from '../../lib/resourceErrorPage.js';
import { BACKUP_DIRECT_UPLOAD_MAX_BYTES } from '../../lib/uploadLimits.js';
import { backupDownloadFileName } from '../../lib/zipDownloadName.js';
import { authMiddleware, type AuthRequest } from '../../middleware/auth.js';
import { createNotification } from '../notifications.js';
import { adminOnly, asSingleString } from './common.js';

const log = createLogger({ component: 'settings-backup' });

const managedUploadRoot = resolve(process.cwd(), config.uploadDir);
const managedBackupRoot = resolve(process.cwd(), config.staticDir, 'backups');

const SAFE_BACKUP_ID_RE = /^[a-zA-Z0-9_\-.:]+$/;
const IMPORT_RESTORE_CONFIRM_VALUE = 'RESTORE_IMPORT';
const BACKUP_POLICY_ALERT_COOLDOWN_MS = 6 * 60 * 60 * 1000;

function validateBackupId(id: string | null | undefined): string | null {
  if (!id || !SAFE_BACKUP_ID_RE.test(id) || id.includes('..')) return null;
  return id;
}

function readDangerousConfirm(req: AuthRequest): string {
  const body = req.body as Record<string, unknown> | undefined;
  const fromBody = asSingleString(body?.confirm);
  if (fromBody) return fromBody;
  return req.get('x-danger-confirm') || '';
}

function requireDangerousConfirm(req: AuthRequest, res: Response, expected: string, label: string): boolean {
  if (readDangerousConfirm(req) === expected) return true;
  res.status(400).json({ detail: `${label}需要二次确认，请刷新页面后重试` });
  return false;
}

function backupPolicyAlertRelatedId(result: Awaited<ReturnType<typeof getBackupPolicyCheck>>): string {
  const keys = [...result.report.blockers, ...result.report.warnings]
    .map((item) => item.key)
    .sort()
    .join(',');
  return `backup-policy:${result.report.riskLevel}:${keys || 'ok'}`;
}

async function notifyAdminsAboutBackupPolicy(
  result: Awaited<ReturnType<typeof getBackupPolicyCheck>>,
  siteUrl?: string,
) {
  if (result.report.riskLevel === 'low') return;
  const relatedId = backupPolicyAlertRelatedId(result);
  const since = new Date(Date.now() - BACKUP_POLICY_ALERT_COOLDOWN_MS);
  try {
    const admins = await prisma.user.findMany({ where: { role: 'ADMIN' }, select: { id: true } });
    await Promise.all(
      admins.map(async (admin) => {
        const exists = await prisma.notification.findFirst({
          where: {
            userId: admin.id,
            type: 'backup',
            relatedId,
            createdAt: { gte: since },
          },
          select: { id: true },
        });
        if (exists) return null;
        return createNotification({
          userId: admin.id,
          title: result.report.riskLevel === 'high' ? '备份体检发现高风险' : '备份体检需要关注',
          message: result.report.summary,
          type: 'backup',
          audience: 'admin',
          relatedId,
          siteUrl,
          emailTemplateKey: 'backup_policy_alert',
          emailVars: {
            riskLevel: result.report.riskLevel === 'high' ? '高风险' : '中风险',
            summary: result.report.summary,
          },
        });
      }),
    );
  } catch (err) {
    log.warn({ err }, 'Failed to create backup policy alert notifications');
  }
}

async function recordBackupPolicyCheckAudit(
  req: AuthRequest,
  result: Awaited<ReturnType<typeof getBackupPolicyCheck>>,
) {
  try {
    await prisma.auditLog.create({
      data: {
        userId: req.user?.userId || null,
        action: 'backup_policy_check',
        resource: 'backup',
        resourceId: null,
        details: {
          method: req.method,
          path: req.originalUrl || req.path,
          status: result.status,
          riskLevel: result.report.riskLevel,
          summary: result.report.summary,
          blockers: result.report.blockers,
          warnings: result.report.warnings,
          nextActions: result.report.nextActions,
          estimatedBackupSizeText: result.estimatedBackupSizeText,
          checkedAt: result.checkedAt,
        } as unknown as Prisma.InputJsonObject,
      },
    });
  } catch (err) {
    log.warn({ err }, 'Failed to write backup policy check audit log');
  }
}

function getActiveBackupOperation(): { id: string; label: string } | null {
  const backupJob = getActiveBackupJob();
  if (backupJob) return { id: backupJob.id, label: '备份创建' };
  const restoreJob = getActiveRestoreJob();
  if (restoreJob) return { id: restoreJob.id, label: '备份恢复' };
  const verifyJob = getActiveVerifyJob();
  if (verifyJob) return { id: verifyJob.id, label: '备份校验' };
  const importSaveJob = getActiveImportSaveJob();
  if (importSaveJob) return { id: importSaveJob.id, label: '备份导入保存' };
  return null;
}

function blockBackupMutationIfBusy(res: Response): boolean {
  const active = getActiveBackupOperation();
  if (!active) return false;
  res.status(409).json({
    detail: `${active.label}任务正在进行中，请等待完成后再操作备份文件`,
    jobId: active.id,
  });
  return true;
}

function cleanupTempBackupUpload(path: string | undefined) {
  if (!path) return;
  try {
    rmSync(path, { force: true });
  } catch (err) {
    log.warn({ err, path }, 'Failed to clean up temporary backup upload');
  }
}

function hasGzipMagic(path: string): boolean {
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.alloc(2);
    const bytesRead = readSync(fd, buffer, 0, buffer.length, 0);
    return bytesRead === 2 && buffer[0] === 0x1f && buffer[1] === 0x8b;
  } finally {
    closeSync(fd);
  }
}

function isBackupArchiveFilename(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.endsWith('.tar.gz') || lower.endsWith('.tgz');
}

function validateBackupArchiveUpload(path: string, res: Response, options: { cleanup?: boolean } = {}): boolean {
  try {
    const st = statSync(path);
    if (st.size <= 0) {
      if (options.cleanup) cleanupTempBackupUpload(path);
      res.status(400).json({ detail: '备份文件为空，请重新选择有效的备份文件' });
      return false;
    }
    if (!hasGzipMagic(path) && !isEncryptedBackupArchiveFile(path)) {
      if (options.cleanup) cleanupTempBackupUpload(path);
      res.status(400).json({ detail: '备份文件内容无效，请上传有效的 .tar.gz / .tgz 文件' });
      return false;
    }
    return true;
  } catch {
    if (options.cleanup) cleanupTempBackupUpload(path);
    res.status(400).json({ detail: '备份文件无法读取，请重新上传' });
    return false;
  }
}

const backupUpload = multer({
  defParamCharset: 'utf-8',
  dest: '/tmp',
  limits: { fileSize: BACKUP_DIRECT_UPLOAD_MAX_BYTES }, // Larger backups use the chunked restore/import flow.
  fileFilter: (_req, file, cb) => {
    if (
      isBackupArchiveFilename(file.originalname) ||
      file.mimetype === 'application/gzip' ||
      file.mimetype === 'application/x-gzip'
    ) {
      cb(null, true);
    } else {
      cb(new Error('只支持 .tar.gz / .tgz 格式的备份文件'));
    }
  },
});

function resolveManagedUploadPath(filePath: unknown): string | null {
  if (typeof filePath !== 'string' || !filePath.trim()) return null;
  const resolved = resolve(filePath);
  if (resolved !== managedUploadRoot && !resolved.startsWith(`${managedUploadRoot}${sep}`)) {
    return null;
  }
  // 收紧为「上传根第一层的备份归档」：分片合并产物就在这一层（<hex16>_<名>.tar.gz）。
  // 更深的任意路径（用户附件/模型目录等）一律拒绝——这些目录里的 .tar.gz 可能是普通
  // 用户预置的文件，防止诱导管理员把它当备份导入。
  if (resolve(dirname(resolved)) !== managedUploadRoot) return null;
  if (!isBackupArchiveFilename(basename(resolved))) return null;
  return existsSync(resolved) ? resolved : null;
}

function resolveBackupPath(filePath: unknown): string | null {
  if (typeof filePath !== 'string' || !filePath.trim()) return null;
  const resolved = resolve(filePath);
  // Only allow files inside backup dir or uploads dir
  const allowed = [managedBackupRoot, managedUploadRoot];
  const ok = allowed.some((root) => resolved === root || resolved.startsWith(`${root}${sep}`));
  if (!ok) return null;
  if (!existsSync(resolved)) return null;
  if (!isBackupArchiveFilename(resolved)) return null;
  return resolved;
}

export function createSettingsBackupRouter() {
  const router = Router();

  // Admin: get backup stats
  router.get('/api/settings/backup/stats', authMiddleware, async (req: AuthRequest, res: Response) => {
    if (!adminOnly(req, res)) return;
    try {
      const stats = await getBackupStats();
      res.json(stats);
    } catch {
      res.status(500).json({ detail: '获取备份信息失败' });
    }
  });

  // Admin: backup encryption status. Secrets stay in server environment variables.
  router.get('/api/settings/backup/encryption', authMiddleware, async (req: AuthRequest, res: Response) => {
    if (!adminOnly(req, res)) return;
    res.json(getBackupEncryptionStatus());
  });

  // Admin: backup policy health and scheduler status
  router.get('/api/settings/backup/health', authMiddleware, async (req: AuthRequest, res: Response) => {
    if (!adminOnly(req, res)) return;
    try {
      const health = await getBackupHealth();
      res.json(health);
    } catch {
      res.status(500).json({ detail: '获取备份健康状态失败' });
    }
  });

  // Admin: run backup policy preflight checks
  router.post('/api/settings/backup/check', authMiddleware, async (req: AuthRequest, res: Response) => {
    if (!adminOnly(req, res)) return;
    try {
      const result = await getBackupPolicyCheck();
      await recordBackupPolicyCheckAudit(req, result);
      await notifyAdminsAboutBackupPolicy(result, requestSiteUrl(req));
      res.json(result);
    } catch (err: unknown) {
      log.error({ err }, 'Policy check failed');
      res.status(500).json({ detail: '备份策略体检失败' });
    }
  });

  // Admin: verify one backup archive without restoring it
  router.post('/api/settings/backup/verify/:id', authMiddleware, async (req: AuthRequest, res: Response) => {
    if (!adminOnly(req, res)) return;
    const backupId = validateBackupId(asSingleString(req.params.id));
    if (!backupId) {
      res.status(400).json({ detail: '备份参数无效' });
      return;
    }
    try {
      const jobId = startVerifyBackupJob(backupId, req.user!.userId);
      res.json({ jobId });
    } catch (err: unknown) {
      const msg = getErrorMessage(err);
      const isBusy = msg.includes('正在进行中') || msg.includes('locked');
      log.error({ err }, 'Verify failed');
      res.status(isBusy ? 409 : 400).json({
        detail: isBusy ? '任务正在进行中' : '备份校验失败',
        jobId: err instanceof Error && 'jobId' in err ? (err as Error & { jobId?: string }).jobId : undefined,
      });
    }
  });

  router.get('/api/settings/backup/verify-progress/:jobId', authMiddleware, async (req: AuthRequest, res: Response) => {
    if (!adminOnly(req, res)) return;
    const jobId = asSingleString(req.params.jobId);
    if (!jobId) {
      res.status(400).json({ detail: '校验任务参数无效' });
      return;
    }
    const job = getVerifyJob(jobId);
    if (!job) {
      res.status(404).json({ detail: '校验任务不存在，服务器可能已重启' });
      return;
    }
    res.json({
      id: job.id,
      backupId: job.backupId,
      stage: job.stage,
      percent: job.percent,
      message: job.message,
      error: job.error,
      result: job.result,
      logs: job.logs,
    });
  });

  // Admin: list all saved backups
  router.get('/api/settings/backup/list', authMiddleware, async (req: AuthRequest, res: Response) => {
    if (!adminOnly(req, res)) return;
    try {
      res.json(listBackups());
    } catch (err) {
      log.error({ err }, 'Failed to list backups');
      res.status(500).json({ detail: '获取备份列表失败' });
    }
  });

  // Admin: get the currently running backup job, used to recover progress after refresh
  router.get('/api/settings/backup/active', authMiddleware, async (req: AuthRequest, res: Response) => {
    if (!adminOnly(req, res)) return;
    const job = getActiveBackupJob();
    if (!job) {
      res.json(null);
      return;
    }
    res.json({
      id: job.id,
      stage: job.stage,
      percent: job.percent,
      message: job.message,
      error: job.error,
      scope: job.scope,
      logs: job.logs,
    });
  });

  // Admin: get active restore/import tasks, used to recover progress after refresh
  router.get('/api/settings/backup/restore-active', authMiddleware, async (req: AuthRequest, res: Response) => {
    if (!adminOnly(req, res)) return;
    const job = getActiveRestoreJob();
    if (!job) {
      res.json(null);
      return;
    }
    res.json({
      id: job.id,
      stage: job.stage,
      percent: job.percent,
      message: job.message,
      error: job.error,
      result: job.result,
      logs: job.logs,
      cancelled: job.cancelled,
      destructiveStarted: job.destructiveStarted,
    });
  });

  // Admin: cancel an in-progress restore (only safe before DB schema reset)
  router.post('/api/settings/backup/restore/cancel/:id', authMiddleware, async (req: AuthRequest, res: Response) => {
    if (!adminOnly(req, res)) return;
    const jobId = asSingleString(req.params.id);
    if (!jobId) {
      res.status(400).json({ detail: '恢复任务参数无效' });
      return;
    }
    try {
      const result = cancelRestoreJob(jobId);
      if (!result.cancelled) {
        res.status(409).json({ detail: result.message });
        return;
      }
      res.json({ cancelled: true, message: result.message });
    } catch (err: unknown) {
      log.error({ err, jobId }, 'Cancel restore failed');
      res.status(500).json({ detail: getErrorMessage(err) || '取消恢复失败' });
    }
  });

  // List restores that were hard-interrupted during the destructive phase (SIGKILL/OOM/power loss).
  // Each entry carries a preserved pre-restore snapshot that can be rolled back to.
  // file-stage-interrupted 条目没有快照（DB 已导入成功），只有残留的旧目录清单——仅提示，走清理接口。
  router.get('/api/settings/backup/interrupted-restores', authMiddleware, async (req: AuthRequest, res: Response) => {
    if (!adminOnly(req, res)) return;
    try {
      res.json({ interrupted: detectInterruptedRestores() });
    } catch (err: unknown) {
      log.error({ err }, 'List interrupted restores failed');
      res.status(500).json({ detail: getErrorMessage(err) || '查询中断恢复失败' });
    }
  });

  // 清理文件替换阶段硬中断残留的 .restore_backup_* 旧目录（确认不需要回滚时用）。
  router.post(
    '/api/settings/backup/clear-leftover-restore-dirs',
    authMiddleware,
    async (req: AuthRequest, res: Response) => {
      if (!adminOnly(req, res)) return;
      try {
        const result = clearLeftoverRestoreBackupDirs();
        if (result.errors.length > 0) {
          res.json({ ok: false, removed: result.removed, errors: result.errors, message: '部分残留目录清理失败' });
          return;
        }
        res.json({
          ok: true,
          removed: result.removed,
          message: result.removed > 0 ? `已清理 ${result.removed} 个残留目录` : '无残留目录',
        });
      } catch (err: unknown) {
        log.error({ err }, 'Clear leftover restore dirs failed');
        res.status(500).json({ detail: getErrorMessage(err) || '清理残留目录失败' });
      }
    },
  );

  // Recover from a hard-interrupted restore by rolling back to its preserved pre-restore snapshot.
  router.post('/api/settings/backup/recover-interrupted', authMiddleware, async (req: AuthRequest, res: Response) => {
    if (!adminOnly(req, res)) return;
    const durableSnapshot = asSingleString((req.body as Record<string, unknown> | undefined)?.durableSnapshot);
    if (!durableSnapshot) {
      res.status(400).json({ detail: '缺少 durableSnapshot 参数' });
      return;
    }
    try {
      const result = await performInterruptedRestoreRecovery(durableSnapshot);
      if (!result.ok) {
        res.status(409).json({ detail: result.message });
        return;
      }
      res.json({ ok: true, message: result.message });
    } catch (err: unknown) {
      log.error({ err, durableSnapshot }, 'Recover interrupted restore failed');
      res.status(500).json({ detail: getErrorMessage(err) || '中断恢复失败' });
    }
  });

  router.get('/api/settings/backup/import-save-active', authMiddleware, async (req: AuthRequest, res: Response) => {
    if (!adminOnly(req, res)) return;
    const job = getActiveImportSaveJob();
    if (!job) {
      res.json(null);
      return;
    }
    res.json({
      id: job.id,
      stage: job.stage,
      percent: job.percent,
      message: job.message,
      error: job.error,
      result: job.result,
      logs: job.logs,
    });
  });

  router.get('/api/settings/backup/verify-active', authMiddleware, async (req: AuthRequest, res: Response) => {
    if (!adminOnly(req, res)) return;
    const job = getActiveVerifyJob();
    if (!job) {
      res.json(null);
      return;
    }
    res.json({
      id: job.id,
      backupId: job.backupId,
      stage: job.stage,
      percent: job.percent,
      message: job.message,
      error: job.error,
      result: job.result,
      logs: job.logs,
    });
  });

  // Admin: start backup creation
  router.post('/api/settings/backup/create', authMiddleware, async (req: AuthRequest, res: Response) => {
    if (!adminOnly(req, res)) return;
    try {
      const jobId = startBackupJob(normalizeBackupScope(req.body?.scope));
      res.json({ jobId });
    } catch (err: unknown) {
      const msg = getErrorMessage(err);
      const isBusy = msg.includes('正在进行中') || msg.includes('locked');
      log.error({ err }, 'Backup create failed');
      res.status(isBusy ? 409 : 500).json({
        detail: isBusy ? '任务正在进行中' : '启动备份失败',
        jobId:
          (err instanceof Error && 'jobId' in err ? (err as Error & { jobId?: string }).jobId : undefined) ||
          getActiveBackupJob()?.id,
      });
    }
  });

  // Admin: poll backup progress
  router.get('/api/settings/backup/progress/:id', authMiddleware, async (req: AuthRequest, res: Response) => {
    if (!adminOnly(req, res)) return;
    const jobId = validateBackupId(asSingleString(req.params.id));
    if (!jobId) {
      res.status(400).json({ detail: '备份任务参数无效' });
      return;
    }
    const job = getJob(jobId);
    if (!job) {
      res.status(404).json({ detail: '备份任务不存在' });
      return;
    }
    res.json({
      stage: job.stage,
      percent: job.percent,
      message: job.message,
      error: job.error,
      scope: job.scope,
      encrypted: job.encrypted,
      logs: job.logs,
    });
  });

  // Admin: generate a short-lived download token
  router.post('/api/settings/backup/download-token/:id', authMiddleware, async (req: AuthRequest, res: Response) => {
    if (!adminOnly(req, res)) return;
    const backupId = validateBackupId(asSingleString(req.params.id));
    if (!backupId) {
      res.status(400).json({ detail: '备份参数无效' });
      return;
    }
    const filePath = getBackupArchivePath(backupId);
    if (!filePath) {
      res.status(404).json({ detail: '备份文件不存在' });
      return;
    }
    // singleUse: false + 8 小时 TTL：下载工具（迅雷/IDM）会先 HEAD 探测再分段多线程
    // 拉取，一次性令牌在第一次探测就被烧掉，后续请求全部 401——工具端表现为
    // 「无法从网站上提取文件，请尝试登录相应网站」。改成与图纸/附件一致的
    // 可复用令牌；备份文件体积大（GB 级），TTL 给到 8 小时覆盖慢速下载/断点续传，
    // 同时把 URL 泄漏暴露窗口压到原 24h 的 1/3（备份含整库用户与密码哈希）。
    // 令牌仍是 32 字节随机、绑定备份 ID，且下载端每次回库复核签发者仍是活跃 ADMIN。
    const created = createProtectedResourceToken({
      type: 'backup-download',
      resourceId: backupId,
      userId: req.user!.userId,
      role: req.user!.role,
      ttlMs: 8 * 60 * 60 * 1000,
      singleUse: false,
    });
    res.json({
      ...created,
      url: `/api/settings/backup/download/${encodeURIComponent(backupId)}/${encodeURIComponent(created.token)}`,
    });
  });

  // Download backup file using one-time token (no JWT in URL)
  router.get('/api/settings/backup/download/:id/:token', async (req: AuthRequest, res: Response) => {
    const backupId = validateBackupId(asSingleString(req.params.id));
    const token = asSingleString(req.params.token);
    if (!backupId || !token) {
      await sendResourceError(req, res, 400, '下载令牌无效', { htmlTitle: '下载链接无效' });
      return;
    }
    // verify（非 consume）：同一令牌需支持下载工具的 HEAD 探测 + 分段 Range 请求复用
    const tokenPayload = verifyProtectedResourceToken(token, 'backup-download', backupId);
    if (!tokenPayload) {
      await sendResourceError(req, res, 401, '备份下载链接已失效，请回到系统设置重新发起下载', {
        htmlTitle: '下载链接已失效',
        hint: '备份下载链接有效期为 8 小时，过期后请重新发起下载',
      });
      return;
    }
    // 令牌内身份是签发时快照，且 24h 可复用：创建者被降级/禁用后旧令牌必须立即失效
    // （备份含整库用户与密码哈希，不能只凭 URL 里的令牌放行到自然过期）
    const creator = tokenPayload.userId
      ? await prisma.user.findUnique({
          where: { id: tokenPayload.userId },
          select: { role: true, disabled: true },
        })
      : null;
    if (!creator || creator.disabled || creator.role !== 'ADMIN') {
      await sendResourceError(req, res, 401, '备份下载链接已失效，请回到系统设置重新发起下载', {
        htmlTitle: '下载链接已失效',
        hint: '该链接对已变更权限的账号不再有效，请使用管理员账号重新发起下载',
      });
      return;
    }
    const filePath = getBackupArchivePath(backupId);
    if (!filePath) {
      await sendResourceError(req, res, 404, '备份文件不存在或已被清理', { htmlTitle: '备份不存在' });
      return;
    }
    // forceStream：备份目录是 bind mount，nginx 容器若未挂载同目录，X-Accel 会 404 且 API 无感知；
    // 强制 Node 直连流式下发，下载链路不再依赖 nginx 能否看到备份文件（见 acceleratedDownload.ts）。
    // 下载文件名带 模块+数量+日期（存储文件名保持 ID 兼容旧记录，仅展示名变化）。
    const record = listBackups().find((item) => item.id === backupId);
    sendAcceleratedFile(req, res, {
      filePath,
      fileName: record
        ? backupDownloadFileName({
            scopeLabel: record.scopeLabel,
            itemCount: record.itemCount,
            modelCount: record.modelCount,
            fileCount: record.fileCount,
            createdAt: record.createdAt,
          })
        : basename(filePath),
      contentType: 'application/gzip',
      disposition: 'attachment',
      cacheControl: 'private, no-store',
      forceStream: true,
    });
  });

  // Admin: rename a backup
  router.put('/api/settings/backup/rename/:id', authMiddleware, async (req: AuthRequest, res: Response) => {
    if (!adminOnly(req, res)) return;
    if (blockBackupMutationIfBusy(res)) return;
    const { name } = req.body;
    if (!name) {
      res.status(400).json({ detail: '名称不能为空' });
      return;
    }
    const backupId = validateBackupId(asSingleString(req.params.id));
    if (!backupId) {
      res.status(400).json({ detail: '备份参数无效' });
      return;
    }
    const record = renameBackup(backupId, name);
    if (!record) {
      res.status(404).json({ detail: '备份不存在' });
      return;
    }
    res.json(record);
  });

  // Admin: delete a backup
  router.delete('/api/settings/backup/delete/:id', authMiddleware, async (req: AuthRequest, res: Response) => {
    if (!adminOnly(req, res)) return;
    if (blockBackupMutationIfBusy(res)) return;
    const backupId = validateBackupId(asSingleString(req.params.id));
    if (!backupId) {
      res.status(400).json({ detail: '备份参数无效' });
      return;
    }
    if (!requireDangerousConfirm(req, res, backupId, '删除备份')) return;
    try {
      const ok = deleteBackup(backupId);
      if (!ok) {
        res.status(404).json({ detail: '备份不存在' });
        return;
      }
      res.json({ success: true });
    } catch (err: unknown) {
      log.error({ err, backupId }, 'Delete backup failed');
      res.status(500).json({ detail: getErrorMessage(err) || '删除备份失败，请检查备份目录权限' });
    }
  });

  // Admin: start restore job from a saved backup
  router.post('/api/settings/backup/restore/:id', authMiddleware, async (req: AuthRequest, res: Response) => {
    if (!adminOnly(req, res)) return;
    try {
      const backupId = validateBackupId(asSingleString(req.params.id));
      if (!backupId) {
        res.status(400).json({ detail: '备份参数无效' });
        return;
      }
      if (!requireDangerousConfirm(req, res, backupId, '恢复备份')) return;
      const force = (req.body as Record<string, unknown> | undefined)?.force === true;
      const jobId = startRestoreJob(backupId, req.user!.userId, force);
      res.json({ jobId });
    } catch (err: unknown) {
      const msg = getErrorMessage(err);
      const isBusy = msg.includes('正在进行中') || msg.includes('locked');
      log.error({ err }, 'Restore failed');
      res.status(isBusy ? 409 : 500).json({ detail: isBusy ? '任务正在进行中' : '启动恢复失败' });
    }
  });

  // Admin: poll restore progress
  router.get(
    '/api/settings/backup/restore-progress/:jobId',
    authMiddleware,
    async (req: AuthRequest, res: Response) => {
      if (!adminOnly(req, res)) return;
      const jobId = asSingleString(req.params.jobId);
      if (!jobId) {
        res.status(400).json({ detail: '恢复任务参数无效' });
        return;
      }
      const job = getRestoreJob(jobId);
      if (!job) {
        res.status(404).json({ detail: '恢复任务不存在，服务器可能已重启' });
        return;
      }
      res.json({
        stage: job.stage,
        percent: job.percent,
        message: job.message,
        error: job.error,
        result: job.result,
        logs: job.logs,
        cancelled: job.cancelled,
        destructiveStarted: job.destructiveStarted,
      });
    },
  );

  // Admin: import backup from uploaded file (async)
  router.post(
    '/api/settings/backup/import',
    authMiddleware,
    (req: AuthRequest, res: Response, next) => {
      if (!adminOnly(req, res)) return;
      if (!requireDangerousConfirm(req, res, IMPORT_RESTORE_CONFIRM_VALUE, '导入并恢复备份')) return;
      next();
    },
    backupUpload.single('file'),
    async (req: AuthRequest, res: Response) => {
      const file = req.file;
      if (!file) {
        res.status(400).json({ detail: '请选择备份文件' });
        return;
      }
      try {
        if (!validateBackupArchiveUpload(file.path, res, { cleanup: true })) return;
        const jobId = startRestoreJobFromFile(file.path, true, req.user!.userId);
        res.json({ jobId });
      } catch (err: unknown) {
        cleanupTempBackupUpload(file.path);
        const msg = getErrorMessage(err);
        const isBusy = msg.includes('正在进行中') || msg.includes('locked');
        log.error({ err }, 'Import failed');
        res.status(isBusy ? 409 : 500).json({ detail: isBusy ? '任务正在进行中' : '启动恢复失败' });
      }
    },
  );

  // Admin: poll import-save progress
  router.get(
    '/api/settings/backup/import-save-progress/:jobId',
    authMiddleware,
    async (req: AuthRequest, res: Response) => {
      if (!adminOnly(req, res)) return;
      const jobId = asSingleString(req.params.jobId);
      if (!jobId) {
        res.status(400).json({ detail: '任务参数无效' });
        return;
      }
      const job = getImportSaveJob(jobId);
      if (!job) {
        res.status(404).json({ detail: '任务不存在' });
        return;
      }
      res.json({
        stage: job.stage,
        percent: job.percent,
        message: job.message,
        error: job.error,
        result: job.result,
        logs: job.logs,
      });
    },
  );

  // Admin: import backup from chunked upload (called after chunks are merged)
  router.post('/api/settings/backup/import-chunked', authMiddleware, async (req: AuthRequest, res: Response) => {
    if (!adminOnly(req, res)) return;
    const managedPath = resolveManagedUploadPath(req.body?.filePath);
    if (!managedPath) {
      res.status(400).json({ detail: '文件路径无效' });
      return;
    }
    if (!requireDangerousConfirm(req, res, IMPORT_RESTORE_CONFIRM_VALUE, '导入并恢复备份')) return;
    try {
      if (!validateBackupArchiveUpload(managedPath, res, { cleanup: true })) return;
      const jobId = startRestoreJobFromFile(managedPath, true, req.user!.userId);
      res.json({ jobId });
    } catch (err: unknown) {
      cleanupTempBackupUpload(managedPath);
      const msg = getErrorMessage(err);
      const isBusy = msg.includes('正在进行中') || msg.includes('locked');
      log.error({ err }, 'Chunked import failed');
      res.status(isBusy ? 409 : 500).json({ detail: isBusy ? '任务正在进行中' : '启动恢复失败' });
    }
  });

  // Admin: import backup from server-local path (no upload needed)
  router.post('/api/settings/backup/import-path', authMiddleware, async (req: AuthRequest, res: Response) => {
    if (!adminOnly(req, res)) return;
    const filePath = req.body?.path;
    const resolved = resolveBackupPath(filePath);
    if (!resolved) {
      res.status(400).json({ detail: '路径无效，仅支持备份目录下的 .tar.gz / .tgz 文件' });
      return;
    }
    if (!requireDangerousConfirm(req, res, IMPORT_RESTORE_CONFIRM_VALUE, '导入并恢复备份')) return;
    try {
      if (!validateBackupArchiveUpload(resolved, res)) return;
      const jobId = startRestoreJobFromFile(resolved, false, req.user!.userId); // Don't delete server-local files
      res.json({ jobId });
    } catch (err: unknown) {
      const msg = getErrorMessage(err);
      const isBusy = msg.includes('正在进行中') || msg.includes('locked');
      log.error({ err }, 'Path import failed');
      res.status(isBusy ? 409 : 500).json({ detail: isBusy ? '任务正在进行中' : '启动恢复失败' });
    }
  });

  // Admin: list server-local backup files for import
  router.get('/api/settings/backup/server-files', authMiddleware, async (req: AuthRequest, res: Response) => {
    if (!adminOnly(req, res)) return;
    try {
      const files: { name: string; path: string; size: number; modifiedAt: string }[] = [];
      for (const dir of [managedBackupRoot, managedUploadRoot]) {
        if (!existsSync(dir)) continue;
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (!entry.isFile()) continue;
          if (!isBackupArchiveFilename(entry.name)) continue;
          const fullPath = join(dir, entry.name);
          const st = statSync(fullPath);
          files.push({ name: entry.name, path: fullPath, size: st.size, modifiedAt: st.mtime.toISOString() });
        }
      }
      files.sort((a, b) => new Date(b.modifiedAt).getTime() - new Date(a.modifiedAt).getTime());
      res.json(files);
    } catch (err) {
      log.warn({ err }, 'Failed to list server-local backup files');
      res.json([]);
    }
  });

  // Admin: save uploaded file as backup record (no restore) - async job for large files
  router.post(
    '/api/settings/backup/import-save',
    authMiddleware,
    (req: AuthRequest, res: Response, next) => {
      if (!adminOnly(req, res)) return;
      next();
    },
    backupUpload.single('file'),
    async (req: AuthRequest, res: Response) => {
      const file = req.file;
      if (!file) {
        res.status(400).json({ detail: '请选择备份文件' });
        return;
      }
      try {
        // Return async job - inspection of large archives can be slow
        if (!validateBackupArchiveUpload(file.path, res, { cleanup: true })) return;
        const jobId = startImportSaveJob(file.path, file.originalname);
        res.json({ jobId });
      } catch (err: unknown) {
        cleanupTempBackupUpload(file.path);
        const msg = getErrorMessage(err);
        const isBusy = msg.includes('正在进行中') || msg.includes('locked');
        log.error({ err }, 'Import-save failed');
        res.status(isBusy ? 409 : 500).json({ detail: isBusy ? '任务正在进行中' : '启动保存任务失败' });
      }
    },
  );

  // Admin: save chunked upload as backup record (no restore) - async job
  router.post('/api/settings/backup/import-save-chunked', authMiddleware, async (req: AuthRequest, res: Response) => {
    if (!adminOnly(req, res)) return;
    const managedPath = resolveManagedUploadPath(req.body?.filePath);
    const fileName = req.body?.fileName;
    if (!managedPath) {
      res.status(400).json({ detail: '文件路径无效' });
      return;
    }
    try {
      if (!validateBackupArchiveUpload(managedPath, res, { cleanup: true })) return;
      const jobId = startImportSaveJob(managedPath, fileName || '备份文件');
      res.json({ jobId });
    } catch (err: unknown) {
      cleanupTempBackupUpload(managedPath);
      const msg = getErrorMessage(err);
      const isBusy = msg.includes('正在进行中') || msg.includes('locked');
      log.error({ err }, 'Chunked import-save failed');
      res.status(isBusy ? 409 : 500).json({ detail: isBusy ? '任务正在进行中' : '启动保存任务失败' });
    }
  });

  return router;
}
