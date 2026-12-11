import { readdirSync, statSync, rmSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Router, Response } from 'express';
import {
  getActiveBackupJob,
  getActiveImportSaveJob,
  getActiveRestoreJob,
  getActiveVerifyJob,
  getProtectedSafetySnapshotPaths,
} from '../../lib/backup.js';
import { config } from '../../lib/config.js';
import { getErrorMessage } from '../../lib/http.js';
import { createLogger } from '../../lib/logger.js';
import { prisma } from '../../lib/prisma.js';
import { authMiddleware, type AuthRequest } from '../../middleware/auth.js';
import { adminOnly, requireDangerousConfirm } from './common.js';

const log = createLogger({ component: 'cleanup' });

/** 执行清理的协议级二次确认值（客户端确认弹窗已有，此值防绕过 UI 直调接口） */
const CLEANUP_EXECUTE_CONFIRM_VALUE = 'EXECUTE_CLEANUP';
/** 孤儿判定年龄下限（天）：转换管线是「先落盘后写库」，窗口内的新文件不当孤立删除 */
const ORPHAN_MIN_AGE_DAYS = 0.25;

export function createSettingsCleanupRouter() {
  const router = Router();

  function formatBytes(bytes: number): string {
    if (bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return `${(bytes / Math.pow(k, i)).toFixed(1)} ${sizes[i]}`;
  }

  function collectFiles(dir: string, recursive = true): string[] {
    if (!existsSync(dir)) return [];
    const files: string[] = [];
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory() && recursive) {
          files.push(...collectFiles(full, recursive));
        } else if (entry.isFile()) {
          files.push(full);
        }
      }
    } catch {
      log.warn({ dir }, 'Failed to collect files from directory');
    }
    return files;
  }

  function fileAgeDays(fullPath: string): number {
    try {
      const mtime = statSync(fullPath).mtimeMs;
      return (Date.now() - mtime) / (1000 * 60 * 60 * 24);
    } catch {
      return 999;
    }
  }

  router.get('/api/settings/cleanup/scan', authMiddleware, async (req: AuthRequest, res: Response) => {
    if (!adminOnly(req, res)) return;

    try {
      const cwd = process.cwd();
      const staticDir = join(cwd, config.staticDir);
      const uploadDir = join(cwd, config.uploadDir);

      // Collect DB-known IDs
      const dbModelIds = new Set<string>();
      const dbThumbnails = new Set<string>();
      const dbUploadPaths = new Set<string>();
      const dbGltfUrls = new Set<string>();
      const dbDrawingUrls = new Set<string>();
      const dbVersionKeys = new Set<string>();

      if (prisma) {
        const models = await prisma.model.findMany({
          select: {
            id: true,
            thumbnailUrl: true,
            uploadPath: true,
            gltfUrl: true,
            drawings: { select: { fileKey: true } },
            versions: { select: { fileKey: true } },
          },
        });
        for (const m of models) {
          dbModelIds.add(m.id);
          if (m.thumbnailUrl) dbThumbnails.add(m.thumbnailUrl.split('?')[0]);
          if (m.uploadPath) dbUploadPaths.add(m.uploadPath);
          if (m.gltfUrl) dbGltfUrls.add(m.gltfUrl.split('?')[0]);
          for (const d of m.drawings) {
            if (d.fileKey) dbDrawingUrls.add(d.fileKey.split('?')[0]);
          }
          for (const v of m.versions) {
            if (v.fileKey) dbVersionKeys.add(v.fileKey.split('?')[0]);
          }
        }
      }

      const categories: Array<{
        key: string;
        label: string;
        items: Array<{ path: string; size: number; age: number }>;
        totalSize: number;
      }> = [];

      function addCategory(key: string, label: string, files: string[]) {
        const items: Array<{ path: string; size: number; age: number }> = [];
        for (const f of files) {
          try {
            items.push({ path: f, size: statSync(f).size, age: fileAgeDays(f) });
          } catch {
            // 扫描与实际清理/其他任务并发时文件可能刚被删——跳过即可，不让整个扫描 500
          }
        }
        const totalSize = items.reduce((s, i) => s + i.size, 0);
        if (items.length > 0) {
          categories.push({ key, label, items, totalSize });
        }
      }

      // 1. Orphan GLTF files in static/models/
      const modelsDir = join(staticDir, 'models');
      const allModelFiles = collectFiles(modelsDir, false);
      const orphanModels = allModelFiles.filter((f) => {
        // 年龄下限：转换管线「先落盘后写库」窗口内的新文件不当孤立（其余类别同理）
        if (fileAgeDays(f) <= ORPHAN_MIN_AGE_DAYS) return false;
        const rel = '/static/' + f.slice(staticDir.length + 1).replace(/\\/g, '/');
        const cleanRel = rel.split('?')[0];
        // Keep if referenced by any model gltfUrl or version fileKey
        if (dbGltfUrls.has(cleanRel)) return false;
        if (dbVersionKeys.has(cleanRel)) return false;
        // Also check by model ID prefix: {id}.gltf, {id}.glb, {id}_*/
        const base = f.slice(modelsDir.length + 1);
        const modelId = base.split(/[._/]/)[0];
        if (dbModelIds.has(modelId)) return false;
        return true;
      });
      addCategory('orphan_models', '孤立模型文件 (static/models)', orphanModels);

      // 2. Orphan thumbnails in static/thumbnails/
      const thumbsDir = join(staticDir, 'thumbnails');
      const allThumbs = collectFiles(thumbsDir, false);
      const orphanThumbs = allThumbs.filter((f) => {
        if (fileAgeDays(f) <= ORPHAN_MIN_AGE_DAYS) return false;
        const rel = '/static/' + f.slice(staticDir.length + 1).replace(/\\/g, '/');
        if (dbThumbnails.has(rel)) return false;
        const base = f.slice(thumbsDir.length + 1);
        const modelId = base.split(/[._]/)[0];
        if (dbModelIds.has(modelId)) return false;
        return true;
      });
      addCategory('orphan_thumbnails', '孤立缩略图 (static/thumbnails)', orphanThumbs);

      // 3. Orphan originals
      const originalsDir = join(staticDir, 'originals');
      const allOriginals = collectFiles(originalsDir, false);
      const orphanOriginals = allOriginals.filter((f) => {
        if (fileAgeDays(f) <= ORPHAN_MIN_AGE_DAYS) return false;
        const rel = '/static/' + f.slice(staticDir.length + 1).replace(/\\/g, '/');
        if (dbUploadPaths.has(rel)) return false;
        const base = f.slice(originalsDir.length + 1);
        const modelId = base.split(/[._]/)[0];
        if (dbModelIds.has(modelId)) return false;
        return true;
      });
      addCategory('orphan_originals', '孤立原始文件 (static/originals)', orphanOriginals);

      // 3.5 Orphan drawings (static/drawings — legacy flat {id}.pdf + new {modelId}/{drawingId}.pdf)
      // 必须递归：新布局图纸在子目录里，非递归会整类漏扫（功能静默失效）
      const drawingsDir = join(staticDir, 'drawings');
      const allDrawings = collectFiles(drawingsDir, true);
      const orphanDrawings = allDrawings.filter((f) => {
        if (fileAgeDays(f) <= ORPHAN_MIN_AGE_DAYS) return false;
        const rel = '/static/' + f.slice(staticDir.length + 1).replace(/\\/g, '/');
        if (dbDrawingUrls.has(rel.split('?')[0])) return false;
        const base = f.slice(drawingsDir.length + 1);
        const modelId = base.split(/[._/]/)[0];
        return !dbModelIds.has(modelId);
      });
      addCategory('orphan_drawings', '孤立图纸文件 (static/drawings)', orphanDrawings);

      // 4. Stale upload chunks (> 1 day old)
      const chunksDir = join(uploadDir, 'chunks');
      const allChunks = collectFiles(chunksDir, true);
      const staleChunks = allChunks.filter((f) => fileAgeDays(f) > 1);
      addCategory('stale_chunks', '过期的上传分片 (> 1天)', staleChunks);

      // 5. Stale batch temp files (> 1 day old)
      const batchDir = join(uploadDir, 'batch');
      const allBatch = collectFiles(batchDir, true);
      const staleBatch = allBatch.filter((f) => fileAgeDays(f) > 1);
      addCategory('stale_batch', '过期的批量导入临时文件 (> 1天)', staleBatch);

      // 6. Old safety snapshots (> 7 days) — 恢复 marker/维护标志/marker 引用快照是
      // 中断恢复凭据，与 lib 侧共用排除逻辑，既不列为垃圾更不删除
      const snapshotsDir = join(staticDir, '_safety_snapshots');
      const protectedSnapshotPaths = getProtectedSafetySnapshotPaths();
      const allSnapshots = collectFiles(snapshotsDir, true);
      const oldSnapshots = allSnapshots.filter((f) => !protectedSnapshotPaths.has(resolve(f)) && fileAgeDays(f) > 7);
      addCategory('old_snapshots', '旧安全快照 (> 7天)', oldSnapshots);

      const totalFiles = categories.reduce((s, c) => s + c.items.length, 0);
      const totalSize = categories.reduce((s, c) => s + c.totalSize, 0);

      res.json({
        categories: categories.map((c) => ({
          key: c.key,
          label: c.label,
          count: c.items.length,
          totalSize: c.totalSize,
          totalSizeText: formatBytes(c.totalSize),
          samplePaths: c.items.slice(0, 5).map((i) => i.path.split('/').pop() || i.path),
        })),
        totalFiles,
        totalSize,
        totalSizeText: formatBytes(totalSize),
      });
    } catch (err: unknown) {
      log.error({ err }, 'Scan failed');
      res.status(500).json({ detail: '扫描失败' });
    }
  });

  router.post('/api/settings/cleanup/execute', authMiddleware, async (req: AuthRequest, res: Response) => {
    if (!adminOnly(req, res)) return;

    const targets = req.body.targets as string[] | undefined;
    if (!targets || !Array.isArray(targets) || targets.length === 0) {
      res.status(400).json({ detail: '请指定要清理的分类' });
      return;
    }

    // Validate targets against allowed keys
    const allowedKeys = new Set([
      'orphan_models',
      'orphan_thumbnails',
      'orphan_originals',
      'orphan_drawings',
      'stale_chunks',
      'stale_batch',
      'old_snapshots',
    ]);
    for (const key of targets) {
      if (!allowedKeys.has(key)) {
        res.status(400).json({ detail: `不允许清理分类: ${key}` });
        return;
      }
    }

    // 备份/恢复/导入任务进行中不执行清理：恢复处于文件替换阶段时 DB 引用未就绪、
    // 上传管线先落盘后写库——刚落盘的新文件会被误判为孤立文件永久删除
    const activeJob = getActiveBackupJob() || getActiveRestoreJob() || getActiveVerifyJob() || getActiveImportSaveJob();
    if (activeJob) {
      res.status(409).json({ detail: '备份任务正在进行中，请等待完成后再执行清理', jobId: activeJob.id });
      return;
    }

    // 批量删除必须带协议级二次确认（与删除/恢复备份同款语义；客户端已有确认弹窗）
    if (!requireDangerousConfirm(req, res, CLEANUP_EXECUTE_CONFIRM_VALUE, '执行清理')) return;

    try {
      const cwd = process.cwd();
      const staticDir = join(cwd, config.staticDir);
      const uploadDir = join(cwd, config.uploadDir);

      // Re-scan to get fresh file lists (reuse same logic)
      const dbModelIds = new Set<string>();
      const dbThumbnails = new Set<string>();
      const dbUploadPaths = new Set<string>();
      const dbGltfUrls = new Set<string>();
      const dbDrawingUrls = new Set<string>();
      const dbVersionKeys = new Set<string>();

      if (prisma) {
        const models = await prisma.model.findMany({
          select: {
            id: true,
            thumbnailUrl: true,
            uploadPath: true,
            gltfUrl: true,
            drawings: { select: { fileKey: true } },
            versions: { select: { fileKey: true } },
          },
        });
        for (const m of models) {
          dbModelIds.add(m.id);
          if (m.thumbnailUrl) dbThumbnails.add(m.thumbnailUrl.split('?')[0]);
          if (m.uploadPath) dbUploadPaths.add(m.uploadPath);
          if (m.gltfUrl) dbGltfUrls.add(m.gltfUrl.split('?')[0]);
          for (const d of m.drawings) {
            if (d.fileKey) dbDrawingUrls.add(d.fileKey.split('?')[0]);
          }
          for (const v of m.versions) {
            if (v.fileKey) dbVersionKeys.add(v.fileKey.split('?')[0]);
          }
        }
      }

      let deletedCount = 0;
      let freedBytes = 0;
      let failedCount = 0;
      const errors: string[] = [];

      function safeDelete(files: string[]) {
        for (const f of files) {
          try {
            const size = statSync(f).size;
            rmSync(f, { force: true });
            deletedCount++;
            freedBytes += size;
          } catch (err: unknown) {
            failedCount++;
            if (errors.length < 5) errors.push(`${f}: ${getErrorMessage(err)}`);
          }
        }
      }

      const modelsDir = join(staticDir, 'models');
      const thumbsDir = join(staticDir, 'thumbnails');
      const originalsDir = join(staticDir, 'originals');

      if (targets.includes('orphan_models')) {
        const all = collectFiles(modelsDir, false);
        const orphans = all.filter((f) => {
          if (fileAgeDays(f) <= ORPHAN_MIN_AGE_DAYS) return false;
          const rel = '/static/' + f.slice(staticDir.length + 1).replace(/\\/g, '/');
          if (dbGltfUrls.has(rel) || dbVersionKeys.has(rel)) return false;
          const modelId = f.slice(modelsDir.length + 1).split(/[._/]/)[0];
          return !dbModelIds.has(modelId);
        });
        safeDelete(orphans);
      }

      if (targets.includes('orphan_thumbnails')) {
        const all = collectFiles(thumbsDir, false);
        const orphans = all.filter((f) => {
          if (fileAgeDays(f) <= ORPHAN_MIN_AGE_DAYS) return false;
          const rel = '/static/' + f.slice(staticDir.length + 1).replace(/\\/g, '/');
          if (dbThumbnails.has(rel)) return false;
          const modelId = f.slice(thumbsDir.length + 1).split(/[._]/)[0];
          return !dbModelIds.has(modelId);
        });
        safeDelete(orphans);
      }

      if (targets.includes('orphan_originals')) {
        const all = collectFiles(originalsDir, false);
        const orphans = all.filter((f) => {
          if (fileAgeDays(f) <= ORPHAN_MIN_AGE_DAYS) return false;
          const rel = '/static/' + f.slice(staticDir.length + 1).replace(/\\/g, '/');
          if (dbUploadPaths.has(rel)) return false;
          const modelId = f.slice(originalsDir.length + 1).split(/[._]/)[0];
          return !dbModelIds.has(modelId);
        });
        safeDelete(orphans);
      }

      if (targets.includes('orphan_drawings')) {
        const drawingsDir = join(staticDir, 'drawings');
        const all = collectFiles(drawingsDir, false);
        const orphans = all.filter((f) => {
          if (fileAgeDays(f) <= ORPHAN_MIN_AGE_DAYS) return false;
          const rel = ('/static/' + f.slice(staticDir.length + 1).replace(/\\/g, '/')).split('?')[0];
          if (dbDrawingUrls.has(rel)) return false;
          const modelId = f.slice(drawingsDir.length + 1).split(/[._/]/)[0];
          return !dbModelIds.has(modelId);
        });
        safeDelete(orphans);
      }

      if (targets.includes('stale_chunks')) {
        const all = collectFiles(join(uploadDir, 'chunks'), true);
        safeDelete(all.filter((f) => fileAgeDays(f) > 1));
      }

      if (targets.includes('stale_batch')) {
        const all = collectFiles(join(uploadDir, 'batch'), true);
        safeDelete(all.filter((f) => fileAgeDays(f) > 1));
      }

      if (targets.includes('old_snapshots')) {
        // 与扫描/lib 侧共用排除逻辑：marker、自动维护标志、marker 引用的快照是
        // 中断恢复的唯一凭据，误删会让 recover-interrupted 永久 409（只能重建）
        const protectedPaths = getProtectedSafetySnapshotPaths();
        const all = collectFiles(join(staticDir, '_safety_snapshots'), true);
        safeDelete(all.filter((f) => !protectedPaths.has(resolve(f)) && fileAgeDays(f) > 7));
      }

      log.info({ deletedCount, freedBytes, freedSizeText: formatBytes(freedBytes), failedCount }, 'Cleanup completed');
      res.json({
        deletedCount,
        freedBytes,
        freedSizeText: formatBytes(freedBytes),
        failedCount,
        errors: errors.length > 0 ? errors : undefined,
      });
    } catch (err: unknown) {
      log.error({ err }, 'Execute failed');
      res.status(500).json({ detail: '清理执行失败' });
    }
  });

  return router;
}
