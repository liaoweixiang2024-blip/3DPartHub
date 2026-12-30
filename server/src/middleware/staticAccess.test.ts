import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import express from 'express';
import type { StaticViewer } from './staticAccess.js';

process.env.DATABASE_URL ||= 'postgresql://test:test@localhost:5432/test';
process.env.JWT_SECRET ||= 'test-secret';

const { createStaticAccessGuard, GATED_STATIC_CACHE_CONTROL } = await import('./staticAccess.js');

const SESSION = '11111111-2222-3333-4444-555555555555';

type ViewerMode = 'anon' | 'ok' | 'must-change' | 'error';

type Harness = {
  port: number;
  get: (rawPath: string, viewer?: ViewerMode) => Promise<{ status: number; body: string; cacheControl: string }>;
  close: () => Promise<void>;
};

async function startHarness(options: { gateOn: boolean; ownerUserIds?: string[] }): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), 'static-access-'));
  const put = (rel: string, content: string) => {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), content);
  };
  put('models/aaaa.glb', 'MODEL');
  put('thumbnails/aaaa.png', 'THUMB');
  put(`temp-previews/${SESSION}/model.glb`, 'PRIVATE-PREVIEW');
  put('backups/backup.tar.gz', 'DB-BACKUP');
  put('favicon/x.png', 'PUBLIC');

  const owners = new Set(options.ownerUserIds ?? ['owner']);
  const app = express();
  app.use(
    '/static',
    createStaticAccessGuard({
      modelAssetsRequireAuth: async () => options.gateOn,
      verifyViewer: async (req): Promise<StaticViewer | null> => {
        const mode = (req.headers['x-viewer'] as ViewerMode | undefined) ?? 'anon';
        if (mode === 'error') throw new Error('auth backend down');
        if (mode === 'anon') return null;
        return { payload: { userId: 'u1', role: 'VIEWER' }, mustChangePassword: mode === 'must-change' };
      },
      isTempPreviewSessionOwner: async (sessionId, viewer) => sessionId === SESSION && owners.has(viewer.userId),
    }),
  );
  app.use('/static/thumbnails', express.static(join(root, 'thumbnails')));
  app.use('/static/temp-previews', express.static(join(root, 'temp-previews')));
  app.use('/static', express.static(root));

  const server: Server = createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as { port: number };

  // 原始 HTTP 请求：路径不做任何归一化，编码与 `..` 原样送到服务端
  const get = (rawPath: string, viewer: ViewerMode = 'anon') =>
    new Promise<{ status: number; body: string; cacheControl: string }>((resolve, reject) => {
      const req = request(
        { host: '127.0.0.1', port, path: rawPath, method: 'GET', headers: { 'x-viewer': viewer } },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => (body += chunk));
          res.on('end', () =>
            resolve({ status: res.statusCode ?? 0, body, cacheControl: String(res.headers['cache-control'] ?? '') }),
          );
        },
      );
      req.on('error', reject);
      req.end();
    });

  return {
    port,
    get,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        rmSync(root, { recursive: true, force: true });
      }),
  };
}

test('static access guard: browse gate cannot be bypassed with encoded or dotted paths', async (t) => {
  const h = await startHarness({ gateOn: true, ownerUserIds: [] });
  t.after(() => h.close());

  for (const path of [
    '/static/models/aaaa.glb',
    '/static/%6dodels/aaaa.glb',
    '/static/MODELS/aaaa.glb',
    '/static/thumbnails/aaaa.png',
    '/static/%74humbnails/aaaa.png',
  ]) {
    const res = await h.get(path);
    assert.equal(res.status, 401, path);
    assert.match(res.body, /LOGIN_REQUIRED_BROWSE/);
  }

  // 首段是 models、实际落到 temp-previews：修复前只过 models 的门槛，随后被通用静态处理器取到文件
  const viaDotSegments = await h.get(`/static/models/../temp-previews/${SESSION}/model.glb`);
  assert.equal(viaDotSegments.status, 401);
});

test('static access guard: logged-in users pass the browse gate and get a private cache policy', async (t) => {
  const h = await startHarness({ gateOn: true });
  t.after(() => h.close());

  const direct = await h.get('/static/models/aaaa.glb', 'ok');
  assert.equal(direct.status, 200);
  assert.equal(direct.body, 'MODEL');
  assert.equal(direct.cacheControl, GATED_STATIC_CACHE_CONTROL);

  const encoded = await h.get('/static/%6dodels/aaaa.glb', 'ok');
  assert.equal(encoded.status, 200);
  assert.equal(encoded.body, 'MODEL');

  const mustChange = await h.get('/static/models/aaaa.glb', 'must-change');
  assert.equal(mustChange.status, 403);
  assert.match(mustChange.body, /PASSWORD_CHANGE_REQUIRED/);

  const broken = await h.get('/static/models/aaaa.glb', 'error');
  assert.equal(broken.status, 500);
});

test('static access guard: gate off leaves model assets public', async (t) => {
  const h = await startHarness({ gateOn: false });
  t.after(() => h.close());

  assert.equal((await h.get('/static/models/aaaa.glb')).status, 200);
  assert.equal((await h.get('/static/%6dodels/aaaa.glb')).status, 200);
  // 门槛未生效时不强加 private：公开资源的缓存策略保持 express.static 的原样
  assert.match((await h.get('/static/favicon/x.png')).cacheControl, /^public/);
});

test('static access guard: temp previews stay bound to their owner whatever the path shape', async (t) => {
  const h = await startHarness({ gateOn: false, ownerUserIds: ['someone-else'] });
  t.after(() => h.close());

  const paths = [
    `/static/temp-previews/${SESSION}/model.glb`,
    `/static/%74emp-previews/${SESSION}/model.glb`,
    `/static/Temp-Previews/${SESSION}/model.glb`,
    `/static/models/../temp-previews/${SESSION}/model.glb`,
  ];
  for (const path of paths) {
    // 未登录：401；已登录但不是属主：404（不暴露存在性）
    assert.equal((await h.get(path, 'anon')).status, 401, `${path} anon`);
    const other = await h.get(path, 'ok');
    assert.equal(other.status, 404, `${path} non-owner`);
    assert.equal(other.body, '');
  }

  const asOwner = await startHarness({ gateOn: false, ownerUserIds: ['u1'] });
  t.after(() => asOwner.close());
  assert.equal((await asOwner.get(`/static/%74emp-previews/${SESSION}/model.glb`, 'ok')).body, 'PRIVATE-PREVIEW');
});

test('static access guard: blocked directories are unreachable from the API side', async (t) => {
  const h = await startHarness({ gateOn: false });
  t.after(() => h.close());

  for (const path of [
    '/static/backups/backup.tar.gz',
    '/static/%62ackups/backup.tar.gz',
    '/static/models/..%2fbackups%2fbackup.tar.gz',
    '/static/models/../backups/backup.tar.gz',
  ]) {
    for (const viewer of ['anon', 'ok'] as const) {
      const res = await h.get(path, viewer);
      assert.equal(res.status, 404, `${path} as ${viewer}`);
      assert.equal(res.body, '');
    }
  }
});

test('static access guard: malformed path encoding is rejected before any file lookup', async (t) => {
  const h = await startHarness({ gateOn: false });
  t.after(() => h.close());

  assert.equal((await h.get('/static/%')).status, 400);
  assert.equal((await h.get('/static/models/%E0%A4%A')).status, 400);
});
