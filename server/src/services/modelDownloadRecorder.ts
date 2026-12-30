import type { Prisma, PrismaClient } from '@prisma/client';
import type { DownloadDevice } from '../lib/downloadDevice.js';

export class DailyDownloadLimitError extends Error {
  constructor(readonly limit: number) {
    super(`每日下载次数已达上限 (${limit} 次)`);
  }
}

type DownloadRecorderPrisma = Pick<PrismaClient, '$transaction' | 'model' | 'download' | 'downloadEvent'>;
type DownloadRecorderTransaction = Prisma.TransactionClient;

export type ModelDownloadRecordOptions = {
  userId?: string | null;
  modelId: string;
  format: string;
  fileSize: number;
  dailyLimit: number;
  noRecord: boolean;
  source?: string;
  /** 下载设备粗分类（PC/移动端统计）；缺省记 unknown */
  device?: DownloadDevice;
};

export type QueuedModelDownloadRecord = {
  userId?: string | null;
  modelId: string;
  format: string;
  fileSize: number;
  source?: string;
  device?: DownloadDevice;
};

export function shouldRecordDownloadSynchronously(options: ModelDownloadRecordOptions): boolean {
  return Boolean(options.userId && options.dailyLimit > 0);
}

export function shouldSkipDownloadRecord(options: ModelDownloadRecordOptions): boolean {
  return options.noRecord && options.dailyLimit <= 0;
}

/** 不占用户额度的来源：分享访客的事件不带用户，整库打包只有管理员可用 */
const QUOTA_EXCLUDED_SOURCES = ['share', 'batch'] as const;

export function downloadQuotaKey(modelId: string, format: string): string {
  return `${modelId}\0${format}`;
}

/**
 * 当日额度口径：今天经下载管线下载过的「不同模型 + 格式」，取自事件流水。
 * 不能数下载历史表——用户可以随时删除或清空自己的历史记录，删掉额度就恢复了。
 * 事件流水没有面向用户的删除入口，删历史不影响计数。
 */
export async function distinctModelDownloadsToday(
  prisma: Prisma.TransactionClient,
  userId: string,
  since: Date,
): Promise<Set<string>> {
  const groups = await prisma.downloadEvent.groupBy({
    by: ['modelId', 'format'],
    where: { userId, source: { notIn: [...QUOTA_EXCLUDED_SOURCES] }, createdAt: { gte: since } },
  });
  return new Set(groups.map((group) => downloadQuotaKey(group.modelId, group.format)));
}

export function startOfLocalDay(now = new Date()): Date {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  return today;
}

export async function recordModelDownload(prisma: DownloadRecorderPrisma, options: ModelDownloadRecordOptions) {
  const { userId, modelId, format, fileSize, dailyLimit, noRecord } = options;
  if (shouldSkipDownloadRecord(options)) return;

  if (!userId) {
    // 匿名下载也打事件点（统计/趋势需要），只是不写用户历史表
    await prisma.$transaction(async (tx: DownloadRecorderTransaction) => {
      await tx.downloadEvent.create({
        data: {
          modelId,
          userId: null,
          format,
          fileSize,
          source: options.source ?? 'model',
          device: options.device ?? 'unknown',
        },
      });
      await tx.model.update({
        where: { id: modelId },
        data: { downloadCount: { increment: 1 } },
      });
    });
    return;
  }

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const dayKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;

  await prisma.$transaction(async (tx: DownloadRecorderTransaction) => {
    if (dailyLimit > 0) {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`download:${userId}:${dayKey}`}))`;
      const todayDownloads = await distinctModelDownloadsToday(tx, userId!, today);
      if (todayDownloads.size >= dailyLimit) throw new DailyDownloadLimitError(dailyLimit);
    }

    if (!noRecord || dailyLimit > 0) {
      // 下载历史去重：同一用户+模型+格式只保留一行，重复下载仅刷新时间置顶。
      // 历史表只服务「我的下载」列表与 noRecord 判定；额度以事件流水为准（见
      // distinctModelDownloadsToday），同模型重复下载不消耗额度。
      await tx.download.upsert({
        where: { userId_modelId_format: { userId, modelId, format } },
        create: { userId, modelId, format, fileSize },
        update: { createdAt: new Date(), fileSize },
      });
    }

    if (!noRecord) {
      // 事件流水不去重：每次下载一行，供统计/趋势使用
      await tx.downloadEvent.create({
        data: {
          modelId,
          userId,
          format,
          fileSize,
          source: options.source ?? 'model',
          device: options.device ?? 'unknown',
        },
      });
    }

    await tx.model.update({
      where: { id: modelId },
      data: { downloadCount: { increment: 1 } },
    });
  });
}

export async function recordQueuedModelDownloads(prisma: DownloadRecorderPrisma, records: QueuedModelDownloadRecord[]) {
  if (records.length === 0) return;

  // 下载历史去重：批内先按 (userId, modelId, format) 合并，再逐键 upsert（同键只留一行，时间刷新）
  const deduped = new Map<string, { userId: string; modelId: string; format: string; fileSize: number }>();
  for (const record of records) {
    if (!record.userId) continue;
    const key = `${record.userId}\0${record.modelId}\0${record.format}`;
    deduped.set(key, {
      userId: record.userId,
      modelId: record.modelId,
      format: record.format,
      fileSize: record.fileSize,
    });
  }

  const increments = new Map<string, number>();
  for (const record of records) {
    increments.set(record.modelId, (increments.get(record.modelId) || 0) + 1);
  }

  await prisma.$transaction(async (tx: DownloadRecorderTransaction) => {
    for (const item of deduped.values()) {
      await tx.download.upsert({
        where: {
          userId_modelId_format: { userId: item.userId, modelId: item.modelId, format: item.format },
        },
        create: { userId: item.userId, modelId: item.modelId, format: item.format, fileSize: item.fileSize },
        update: { createdAt: new Date(), fileSize: item.fileSize },
      });
    }
    // 事件流水不去重、匿名也记：一条队列记录一行事件
    await tx.downloadEvent.createMany({
      data: records.map((record) => ({
        modelId: record.modelId,
        userId: record.userId ?? null,
        format: record.format,
        fileSize: record.fileSize,
        source: record.source ?? 'model',
        device: record.device ?? 'unknown',
      })),
    });
    for (const [modelId, count] of increments) {
      await tx.model.update({
        where: { id: modelId },
        data: { downloadCount: { increment: count } },
      });
    }
  });
}
