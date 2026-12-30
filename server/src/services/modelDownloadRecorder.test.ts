import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DailyDownloadLimitError,
  distinctModelDownloadsToday,
  downloadQuotaKey,
  recordModelDownload,
  recordQueuedModelDownloads,
  shouldRecordDownloadSynchronously,
  shouldSkipDownloadRecord,
} from './modelDownloadRecorder.js';

function createPrismaMock(existingDownloadCount = 0) {
  const calls: string[] = [];
  const eventCreateArgs: Array<Record<string, unknown>>[] = [];
  const eventCreateManyArgs: Array<{ data: Array<Record<string, unknown>> }> = [];
  const groupByArgs: Array<Record<string, unknown>> = [];
  const tx = {
    $queryRaw: async () => {
      calls.push('lock');
    },
    // 历史表可被用户随意删除：mock 里不提供任何读历史的入口，额度只能来自事件流水
    download: {
      upsert: async () => {
        // 下载历史去重：同用户+模型+格式只留一行（mock 与生产同款调用序列）
        calls.push('download.upsert');
      },
    },
    downloadEvent: {
      groupBy: async (args: Record<string, unknown>) => {
        calls.push('downloadEvent.groupBy');
        groupByArgs.push(args);
        return Array.from({ length: existingDownloadCount }, (_, index) => ({ modelId: `m${index}`, format: 'glb' }));
      },
      create: async (args: { data: Record<string, unknown> }) => {
        calls.push('downloadEvent.create');
        eventCreateArgs.push([args.data]);
      },
      createMany: async (args: { data: Array<Record<string, unknown>> }) => {
        calls.push('downloadEvent.createMany');
        eventCreateManyArgs.push(args);
      },
    },
    model: {
      update: async () => {
        calls.push('tx.model.update');
      },
    },
  };
  return {
    calls,
    eventCreateArgs,
    eventCreateManyArgs,
    groupByArgs,
    prisma: {
      $transaction: async (fn: (txArg: typeof tx) => Promise<void>) => {
        calls.push('transaction');
        await fn(tx);
      },
    },
  };
}

test('records an anonymous download event without creating a user history record', async () => {
  const { prisma, calls, eventCreateArgs } = createPrismaMock();

  await recordModelDownload(prisma, {
    modelId: 'm1',
    format: 'glb',
    fileSize: 100,
    dailyLimit: 0,
    noRecord: false,
  });

  assert.deepEqual(calls, ['transaction', 'downloadEvent.create', 'tx.model.update']);
  assert.equal(eventCreateArgs.length, 1);
  assert.deepEqual(eventCreateArgs[0][0], {
    modelId: 'm1',
    userId: null,
    format: 'glb',
    fileSize: 100,
    source: 'model',
    device: 'unknown',
  });
});

test('records authenticated downloads inside a transaction', async () => {
  const { prisma, calls, eventCreateArgs } = createPrismaMock(1);

  await recordModelDownload(prisma, {
    userId: 'u1',
    modelId: 'm1',
    format: 'glb',
    fileSize: 100,
    dailyLimit: 5,
    noRecord: false,
  });

  assert.deepEqual(calls, [
    'transaction',
    'lock',
    'downloadEvent.groupBy',
    'download.upsert',
    'downloadEvent.create',
    'tx.model.update',
  ]);
  assert.deepEqual(eventCreateArgs[0][0], {
    modelId: 'm1',
    userId: 'u1',
    format: 'glb',
    fileSize: 100,
    source: 'model',
    device: 'unknown',
  });
});

test('passes source through to the download event', async () => {
  const { prisma, eventCreateArgs } = createPrismaMock();

  await recordModelDownload(prisma, {
    userId: 'u1',
    modelId: 'm1',
    format: 'glb',
    fileSize: 100,
    dailyLimit: 0,
    noRecord: false,
    source: 'favorites',
  });

  assert.equal(eventCreateArgs[0][0].source, 'favorites');
});

test('passes device through to the download event, defaulting to unknown', async () => {
  const mobile = createPrismaMock();
  await recordModelDownload(mobile.prisma, {
    userId: 'u1',
    modelId: 'm1',
    format: 'glb',
    fileSize: 100,
    dailyLimit: 0,
    noRecord: false,
    device: 'mobile',
  });

  assert.equal(mobile.eventCreateArgs[0][0].device, 'mobile');
});

test('still records authenticated download when noRecord is true and daily limit is enabled', async () => {
  const { prisma, calls, eventCreateArgs } = createPrismaMock(1);

  await recordModelDownload(prisma, {
    userId: 'u1',
    modelId: 'm1',
    format: 'glb',
    fileSize: 100,
    dailyLimit: 5,
    noRecord: true,
  });

  // 历史行仍要写（「我的下载」列表与 noRecord 判定依赖它），事件流水不写（noRecord=内部重下，不打统计）
  assert.deepEqual(calls, ['transaction', 'lock', 'downloadEvent.groupBy', 'download.upsert', 'tx.model.update']);
  assert.equal(eventCreateArgs.length, 0);
});

test('skips authenticated download record when noRecord is true and no daily limit is configured', async () => {
  const { prisma, calls } = createPrismaMock(0);

  await recordModelDownload(prisma, {
    userId: 'u1',
    modelId: 'm1',
    format: 'glb',
    fileSize: 100,
    dailyLimit: 0,
    noRecord: true,
  });

  assert.deepEqual(calls, []);
});

test('flushes queued records: history deduped, one event per record including anonymous', async () => {
  const { prisma, calls, eventCreateManyArgs } = createPrismaMock();

  await recordQueuedModelDownloads(prisma, [
    { userId: 'u1', modelId: 'm1', format: 'glb', fileSize: 100 },
    { userId: 'u1', modelId: 'm1', format: 'glb', fileSize: 100 },
    { userId: null, modelId: 'm2', format: 'stp', fileSize: 200 },
  ]);

  assert.deepEqual(calls, [
    'transaction',
    'download.upsert',
    'downloadEvent.createMany',
    'tx.model.update',
    'tx.model.update',
  ]);
  assert.equal(eventCreateManyArgs.length, 1);
  assert.equal(eventCreateManyArgs[0].data.length, 3);
  assert.deepEqual(eventCreateManyArgs[0].data[2], {
    modelId: 'm2',
    userId: null,
    format: 'stp',
    fileSize: 200,
    source: 'model',
    device: 'unknown',
  });
});

test('keeps per-record device in queued flushes', async () => {
  const { prisma, eventCreateManyArgs } = createPrismaMock();

  await recordQueuedModelDownloads(prisma, [
    { userId: 'u1', modelId: 'm1', format: 'glb', fileSize: 100, device: 'mobile' },
    { userId: null, modelId: 'm2', format: 'stp', fileSize: 200, device: 'desktop' },
  ]);

  assert.equal(eventCreateManyArgs[0].data[0].device, 'mobile');
  assert.equal(eventCreateManyArgs[0].data[1].device, 'desktop');
});

test('classifies async-safe records without daily limit', () => {
  const options = {
    userId: 'u1',
    modelId: 'm1',
    format: 'glb',
    fileSize: 100,
    dailyLimit: 0,
    noRecord: false,
  };

  assert.equal(shouldRecordDownloadSynchronously(options), false);
  assert.equal(shouldSkipDownloadRecord(options), false);
});

test('keeps daily limit records synchronous', () => {
  const options = {
    userId: 'u1',
    modelId: 'm1',
    format: 'glb',
    fileSize: 100,
    dailyLimit: 5,
    noRecord: false,
  };

  assert.equal(shouldRecordDownloadSynchronously(options), true);
});

test('throws when daily download limit is reached', async () => {
  const { prisma, calls } = createPrismaMock(5);

  await assert.rejects(
    () =>
      recordModelDownload(prisma, {
        userId: 'u1',
        modelId: 'm1',
        format: 'glb',
        fileSize: 100,
        dailyLimit: 5,
        noRecord: false,
      }),
    DailyDownloadLimitError,
  );
  assert.deepEqual(calls, ['transaction', 'lock', 'downloadEvent.groupBy']);
});

test('daily quota counts distinct models from the event ledger, not from deletable history', async () => {
  const since = new Date('2026-12-30T00:00:00+08:00');
  const groups: Array<{ modelId: string; format: string }> = [];
  const seen: Array<{ by: string[]; where: unknown }> = [];
  const prisma = {
    downloadEvent: {
      groupBy: async (args: { by: string[]; where: unknown }) => {
        seen.push(args);
        return groups;
      },
    },
  } as unknown as Parameters<typeof distinctModelDownloadsToday>[0];

  // 同一模型同一天下两次只算一个；同一模型的不同格式各算一个
  groups.push({ modelId: 'm1', format: 'glb' }, { modelId: 'm1', format: 'step' });
  assert.deepEqual(
    [...(await distinctModelDownloadsToday(prisma, 'u1', since))],
    [downloadQuotaKey('m1', 'glb'), downloadQuotaKey('m1', 'step')],
  );
  // 只看该用户当天、经下载管线写入的事件；分享访客与管理员整库打包不占个人额度
  assert.deepEqual(seen[0]?.by, ['modelId', 'format']);
  assert.deepEqual(seen[0]?.where, {
    userId: 'u1',
    source: { notIn: ['share', 'batch'] },
    createdAt: { gte: since },
  });
});

test('clearing the download history does not give the quota back', async () => {
  // 今天已经下满 5 个不同模型（事件流水里都有），随后把「我的下载」清空——
  // 历史表是空的，但额度必须仍然用尽
  const { prisma, calls } = createPrismaMock(5);
  await assert.rejects(
    () =>
      recordModelDownload(prisma, {
        userId: 'u1',
        modelId: 'brand-new-model',
        format: 'glb',
        fileSize: 100,
        dailyLimit: 5,
        noRecord: false,
      }),
    DailyDownloadLimitError,
  );
  assert.deepEqual(calls, ['transaction', 'lock', 'downloadEvent.groupBy']);
});
