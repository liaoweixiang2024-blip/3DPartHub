import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

process.env.DATABASE_URL ||= 'postgresql://test:test@localhost:5432/test';
process.env.JWT_SECRET ||= 'test-secret';
// 配了 TEST_S3_ENDPOINT（且可达）才会跑真实对象存储的集成用例；没配就跳过
process.env.STATIC_DIR = join(tmpdir(), `storage-provider-test-${process.pid}`);
const S3_ENDPOINT = process.env.TEST_S3_ENDPOINT || '';

const {
  S3Storage,
  createS3Client,
  deriveStorageKey,
  isCloudStorageConfigured,
  keyFromStaticUrl,
  readStorageSettings,
  resolveStorageEndpoint,
} = await import('./storageProvider.js');
const { config } = await import('./config.js');

test('createS3Client builds a working client from an ESM entry that has no default export', async () => {
  // 回归：minio 的 ESM 入口只有命名导出，旧实现取 .default 得到 undefined，
  // 所有云端存储 provider 在构造客户端时就抛 TypeError
  const client = await createS3Client(
    readStorageSettings({
      storage_provider: 'minio',
      storage_endpoint: 'http://127.0.0.1:9000',
      storage_bucket: 'models',
      storage_access_key_id: 'ak',
      storage_access_key_secret: 'sk',
    }),
  );
  for (const method of [
    'putObject',
    'fPutObject',
    'getObject',
    'getPartialObject',
    'statObject',
    'removeObject',
    'presignedGetObject',
    'bucketExists',
  ]) {
    assert.equal(typeof (client as unknown as Record<string, unknown>)[method], 'function', method);
  }
});

test('storage settings are normalised from raw admin values', () => {
  assert.deepEqual(resolveStorageEndpoint('https://oss-cn-hangzhou.aliyuncs.com/', true), {
    endPoint: 'oss-cn-hangzhou.aliyuncs.com',
    port: undefined,
    useSSL: true,
  });
  // 不带协议的地址跟随后台的 SSL 开关
  assert.deepEqual(resolveStorageEndpoint('minio.internal:9000', false), {
    endPoint: 'minio.internal',
    port: 9000,
    useSSL: false,
  });
  assert.deepEqual(resolveStorageEndpoint('minio.internal:9000', true), {
    endPoint: 'minio.internal',
    port: 9000,
    useSSL: true,
  });
  // 带了协议的地址以协议为准
  assert.deepEqual(resolveStorageEndpoint('http://oss.example.com:9000', true), {
    endPoint: 'oss.example.com',
    port: 9000,
    useSSL: false,
  });

  const settings = readStorageSettings({
    storage_provider: 's3',
    storage_endpoint: ' 192.168.1.10:9000/ ',
    storage_use_ssl: '0',
    storage_bucket: ' models ',
    storage_access_key_id: 'ak',
    storage_access_key_secret: 'sk',
    storage_force_path_style: 'yes',
  });
  assert.equal(settings.endpoint, '192.168.1.10');
  assert.equal(settings.port, 9000);
  assert.equal(settings.useSSL, false);
  assert.equal(settings.bucket, 'models');
  assert.equal(settings.pathStyle, true);

  // 缺任一必填项就不算配置了云端存储——provider 为 local 时无论填什么都走本地
  assert.equal(isCloudStorageConfigured(settings), true);
  assert.equal(isCloudStorageConfigured({ ...settings, bucket: '' }), false);
  assert.equal(isCloudStorageConfigured({ ...settings, provider: 'local' }), false, 'local 永远不算云端');
  assert.equal(isCloudStorageConfigured(readStorageSettings({})), false);
});

test('storage keys mirror the /static request path', () => {
  const localPath = resolve(process.cwd(), config.staticDir, 'models', 'abc.glb');
  assert.equal(deriveStorageKey(localPath), join('models', 'abc.glb'));
  assert.equal(keyFromStaticUrl('/static/thumbnails/abc_sm.png'), join('thumbnails', 'abc_sm.png'));
  assert.equal(keyFromStaticUrl('models/abc.glb'), join('models', 'abc.glb'));
});

function s3Settings(bucket: string): ReturnType<typeof readStorageSettings> {
  return readStorageSettings({
    storage_provider: 'minio',
    storage_endpoint: `http://${S3_ENDPOINT}`,
    storage_bucket: bucket,
    storage_access_key_id: process.env.TEST_S3_ACCESS_KEY || 'minioadmin',
    storage_access_key_secret: process.env.TEST_S3_SECRET_KEY || 'minioadmin',
    // 用 IP 访问必须走路径式寻址：默认的虚拟主机式会把桶名拼进主机名，解析不到
    storage_force_path_style: true,
  });
}

// 用例必须同步注册：`--test-force-exit` 下，注册前若有异步等待，前面的用例一跑完进程就会退出
test('S3Storage round-trips files against a real object store', async (t) => {
  if (!S3_ENDPOINT) {
    t.skip('需要真实对象存储（设置 TEST_S3_ENDPOINT）');
    return;
  }
  const bucket = `3dph-test-${randomBytes(6).toString('hex')}`;
  const settings = s3Settings(bucket);
  const admin = await createS3Client(settings);
  // 端点不可达时跳过而不是失败：本用例只验证「连得上时行为正确」
  const reachable = await admin.bucketExists(bucket).catch(() => null);
  if (reachable === null) {
    t.skip(`对象存储不可达：${S3_ENDPOINT}`);
    return;
  }
  await admin.makeBucket(bucket);
  const provider = new S3Storage(settings);

  const localPath = resolve(process.cwd(), config.staticDir, 'models', `${randomBytes(5).toString('hex')}.glb`);
  mkdirSync(join(localPath, '..'), { recursive: true });
  const payload = randomBytes(64 * 1024);
  writeFileSync(localPath, payload);
  const key = deriveStorageKey(localPath);

  try {
    await provider.uploadFile(localPath, 'model/gltf-binary');
    assert.equal(await provider.exists(key), true);

    const whole = await provider.resolveObject(key);
    assert.ok(whole);
    assert.equal(whole.partial, false);
    assert.equal(whole.fullSize, payload.length);
    assert.equal(whole.contentType, 'model/gltf-binary');
    assert.equal(whole.etag, whole.etag?.replace(/^"|"$/g, ''), 'etag 已去掉引号，可直接回给浏览器做 If-None-Match');
    assert.deepEqual(Buffer.from(await readStream(whole.stream)), Buffer.from(payload));

    const range = await provider.resolveObject(key, 'bytes=1024-2047');
    assert.ok(range);
    assert.equal(range.partial, true);
    assert.equal(range.contentLength, 1024);
    assert.equal(range.contentRange, `bytes 1024-2047/${payload.length}`);
    assert.deepEqual(Buffer.from(await readStream(range.stream)), Buffer.from(payload.subarray(1024, 2048)));

    // 既有契约：无法满足的区间头按「没有区间」处理，返回整文件（parseRangeHeader 回 null 决定）
    const unsatisfiable = await provider.resolveObject(key, 'bytes=99999999-');
    assert.ok(unsatisfiable);
    assert.equal(unsatisfiable.partial, false);
    assert.deepEqual(
      Buffer.from(await readStream(unsatisfiable.stream)),
      Buffer.from(payload),
      '无法满足的区间回退为整文件',
    );
    assert.equal(await provider.resolveObject('models/does-not-exist.glb'), null);

    await provider.deleteFile(key);
    assert.equal(await provider.exists(key), false);
  } finally {
    rmSync(localPath, { force: true });
    // 清掉测试桶里的残留对象后删桶
    for await (const object of admin.listObjectsV2(bucket, '', true)) await admin.removeObject(bucket, object.name);
    await admin.removeBucket(bucket);
  }
});

async function readStream(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream as AsyncIterable<Buffer | string>) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

test.after(() => {
  rmSync(join(tmpdir(), `storage-provider-test-${process.pid}`), { recursive: true, force: true });
});
