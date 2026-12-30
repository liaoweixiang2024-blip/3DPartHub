import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

process.env.DATABASE_URL ||= 'postgresql://test:test@localhost:5432/test';
process.env.JWT_SECRET ||= 'test-secret';

const express = (await import('express')).default;
const { createCanvas } = await import('canvas');
const { errorHandler } = await import('../../middleware/errorHandler.js');
const {
  PRODUCT_WALL_DIR,
  PRODUCT_WALL_IMAGE_MAX_PIXELS,
  PRODUCT_WALL_IMAGE_MAX_SIDE,
  createPolicyImageUpload,
  generatePreviewImage,
  getPolicyMulter,
  imageRatioFromBuffer,
  isImageDecodeAllowed,
  readImageHeader,
  readImageHeaderFromFile,
} = await import('./shared.js');

// ── 图片构造 ─────────────────────────────────────────────────

function rasterBuffer(mime: 'image/png' | 'image/jpeg', width: number, height: number): Buffer {
  const canvas = createCanvas(width, height);
  const context = canvas.getContext('2d');
  context.fillStyle = '#3366ff';
  context.fillRect(0, 0, width, height);
  return canvas.toBuffer(mime);
}

function u16be(value: number): Buffer {
  const out = Buffer.alloc(2);
  out.writeUInt16BE(value);
  return out;
}

/** 640×480 的 SOF0 段：长度 17、精度 8、高 0x01e0、宽 0x0280、3 个分量 */
const JPEG_START_OF_FRAME = Buffer.from([
  0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0xe0, 0x02, 0x80, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
]);

function jpegSegment(marker: number, payload: Buffer): Buffer {
  return Buffer.concat([Buffer.from([0xff, marker]), u16be(payload.length + 2), payload]);
}

/** EXIF 段里塞一段「长得像 SOF」的字节（512×256），解析器必须按段长跳过它，读到真正的 SOF（640×480） */
function jpegWithExifSegment(): Buffer {
  const decoy = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x00, 0x02, 0x00]);
  const app1 = jpegSegment(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), decoy]));
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app1, JPEG_START_OF_FRAME, Buffer.from([0xff, 0xd9])]);
}

/** 一串很长的 APP2（ICC 之类的大块元数据会拆成多个 ≤64KB 的段）挡在 SOF 前面 */
function jpegWithLongAppSegment(appBytes: number): Buffer {
  const segments: Buffer[] = [];
  for (let written = 0; written < appBytes; written += 65000) {
    segments.push(jpegSegment(0xe2, Buffer.alloc(Math.min(65000, appBytes - written))));
  }
  return Buffer.concat([Buffer.from([0xff, 0xd8]), ...segments, JPEG_START_OF_FRAME, Buffer.from([0xff, 0xd9])]);
}

function gifHeader(width: number, height: number): Buffer {
  const header = Buffer.from('GIF89a', 'latin1');
  const size = Buffer.alloc(4);
  size.writeUInt16LE(width, 0);
  size.writeUInt16LE(height, 2);
  return Buffer.concat([header, size, Buffer.from([0x80, 0x00, 0x00])]);
}

function riffWebp(chunk: string, body: Buffer): Buffer {
  const header = Buffer.alloc(12);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(4 + body.length, 4);
  header.write('WEBP', 8, 'latin1');
  const chunkHeader = Buffer.alloc(8);
  chunkHeader.write(chunk, 0, 'latin1');
  chunkHeader.writeUInt32LE(body.length, 4);
  return Buffer.concat([header, chunkHeader, body]);
}

/** 有损 WebP：宽高是帧头里的 14 位小端 */
function lossyWebpHeader(width: number, height: number): Buffer {
  const frame = Buffer.alloc(10);
  frame[3] = 0x9d;
  frame[4] = 0x01;
  frame[5] = 0x2a;
  frame.writeUInt16LE(width, 6);
  frame.writeUInt16LE(height, 8);
  return riffWebp('VP8 ', frame);
}

/** 无损 WebP：签名 0x2F 后是 14 位宽-1、14 位高-1 */
function losslessWebpHeader(width: number, height: number): Buffer {
  const body = Buffer.alloc(5);
  body[0] = 0x2f;
  body.writeUInt32LE((width - 1) | ((height - 1) << 14), 1);
  return riffWebp('VP8L', body);
}

/** 扩展 WebP：画布宽-1、高-1 各 24 位小端 */
function extendedWebpHeader(width: number, height: number): Buffer {
  const body = Buffer.alloc(10);
  body.writeUIntLE(width - 1, 4, 3);
  body.writeUIntLE(height - 1, 7, 3);
  return riffWebp('VP8X', body);
}

function pngHeader(width: number, height: number): Buffer {
  const out = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(out, 0);
  out.writeUInt32BE(13, 8);
  out.write('IHDR', 12, 'latin1');
  out.writeUInt32BE(width, 16);
  out.writeUInt32BE(height, 20);
  out[24] = 8;
  out[25] = 6;
  return out;
}

const svgWithNamespace = '<svg xmlns="http://www.w3.org/2000/svg"';

// ── 文件头解析 ───────────────────────────────────────────────

test('readImageHeader reads width/height from PNG, JPEG, GIF and WebP headers', () => {
  assert.deepEqual(readImageHeader(rasterBuffer('image/png', 321, 123)), { kind: 'raster', width: 321, height: 123 });
  assert.deepEqual(readImageHeader(rasterBuffer('image/jpeg', 200, 150)), {
    kind: 'raster',
    width: 200,
    height: 150,
  });
  assert.deepEqual(readImageHeader(jpegWithExifSegment()), { kind: 'raster', width: 640, height: 480 });
  assert.deepEqual(readImageHeader(gifHeader(4660, 22136)), { kind: 'raster', width: 4660, height: 22136 });
  assert.deepEqual(readImageHeader(lossyWebpHeader(1920, 1080)), { kind: 'raster', width: 1920, height: 1080 });
  assert.deepEqual(readImageHeader(losslessWebpHeader(800, 600)), { kind: 'raster', width: 800, height: 600 });
  assert.deepEqual(readImageHeader(extendedWebpHeader(4096, 2160)), { kind: 'raster', width: 4096, height: 2160 });
  // 文件头声明的大尺寸不依赖真实像素数据
  assert.deepEqual(readImageHeader(pngHeader(60000, 60000)), { kind: 'raster', width: 60000, height: 60000 });
});

test('readImageHeader reports SVG dimensions and flags unknown content', () => {
  const svg = (source: string) => readImageHeader(Buffer.from(source));

  assert.deepEqual(svg(`${svgWithNamespace} width="120" height="60"></svg>`), { kind: 'svg', width: 120, height: 60 });
  assert.deepEqual(svg(`${svgWithNamespace} width="100pt" height="40.5px"></svg>`), {
    kind: 'svg',
    width: 125,
    height: 40.5,
  });
  // 行内 style 优先于 width/height 属性
  assert.deepEqual(svg(`${svgWithNamespace} width="120" height="60" style="width:3in;height:2in"></svg>`), {
    kind: 'svg',
    width: 270,
    height: 180,
  });
  // 注释里的 <svg 不算根元素；只有 viewBox 的取不到宽高
  assert.deepEqual(
    svg(
      `<?xml version="1.0"?><!-- <svg width="9000" height="9000"></svg> -->${svgWithNamespace} viewBox="0 0 120 60"></svg>`,
    ),
    { kind: 'svg', width: null, height: null },
  );

  assert.deepEqual(readImageHeader(Buffer.alloc(0)), { kind: 'unknown' });
  assert.deepEqual(readImageHeader(Buffer.from('not an image at all')), { kind: 'unknown' });
  assert.deepEqual(readImageHeader(pngHeader(10, 10).subarray(0, 20)), { kind: 'unknown' });
  // 伪装成位图的 SVG 文本同样按 SVG 处理，不会当成位图去解码
  assert.deepEqual(readImageHeader(Buffer.from(`${svgWithNamespace} width="120" height="60"/>`)), {
    kind: 'svg',
    width: 120,
    height: 60,
  });
});

test('isImageDecodeAllowed enforces the pixel and side limits and never allows SVG', () => {
  const raster = (width: number, height: number) => ({ kind: 'raster', width, height }) as const;
  const side = PRODUCT_WALL_IMAGE_MAX_SIDE;

  const maxPixels = PRODUCT_WALL_IMAGE_MAX_PIXELS;

  // 恰好等于像素上限允许，多 5000 像素就拒绝
  assert.equal(isImageDecodeAllowed(raster(5000, maxPixels / 5000)), true);
  assert.equal(isImageDecodeAllowed(raster(5000, maxPixels / 5000 + 1)), false);
  assert.equal(isImageDecodeAllowed(raster(side, side)), false);
  assert.equal(isImageDecodeAllowed(raster(side + 1, 1)), false);
  assert.equal(isImageDecodeAllowed(raster(1, side + 1)), false);
  assert.equal(isImageDecodeAllowed(raster(side, 1000)), true);
  assert.equal(isImageDecodeAllowed(raster(0, 10)), false);
  assert.equal(isImageDecodeAllowed({ kind: 'svg', width: 10, height: 10 }), false);
  assert.equal(isImageDecodeAllowed({ kind: 'unknown' }), false);
});

test('imageRatioFromBuffer takes the ratio from the header without decoding pixels', () => {
  assert.equal(imageRatioFromBuffer(rasterBuffer('image/png', 321, 123)), '321 / 123');
  assert.equal(imageRatioFromBuffer(jpegWithExifSegment()), '640 / 480');
  assert.equal(imageRatioFromBuffer(Buffer.from(`${svgWithNamespace} width="120" height="60"></svg>`)), '120 / 60');
  // 只有文件头、没有像素数据：比例照样读得出来，说明没有走解码
  assert.equal(imageRatioFromBuffer(pngHeader(30000, 30000)), '30000 / 30000');
  // 判定不了的图回落到默认比例
  assert.equal(imageRatioFromBuffer(Buffer.from('not an image at all')), '4 / 5');
  assert.equal(imageRatioFromBuffer(pngHeader(30000, 30000).subarray(0, 20)), '4 / 5');
});

test('readImageHeaderFromFile reads a small head first and widens the scan only for JPEGs with long metadata', () => {
  const root = mkdtempSync(join(tmpdir(), 'pw-header-test-'));
  const headerOf = (name: string, content: Buffer) => {
    const file = join(root, name);
    writeFileSync(file, content);
    return readImageHeaderFromFile(file, statSync(file).size);
  };

  try {
    // PNG 的尺寸固定在开头：文件再大也只读开头一小段
    const bigPng = Buffer.concat([rasterBuffer('image/png', 120, 60), Buffer.alloc(512 * 1024)]);
    assert.deepEqual(headerOf('big.png', bigPng), { kind: 'raster', width: 120, height: 60 });

    // 320KB 的 APP2 挡在 SOF 前面：第一段读不到，必须放大范围再找
    assert.deepEqual(headerOf('wide.jpg', jpegWithLongAppSegment(320 * 1024)), {
      kind: 'raster',
      width: 640,
      height: 480,
    });
    assert.deepEqual(readImageHeader(jpegWithLongAppSegment(320 * 1024)), { kind: 'raster', width: 640, height: 480 });

    assert.deepEqual(headerOf('broken.png', Buffer.from('definitely not an image')), { kind: 'unknown' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── 预览生成：解码前的安全闸 ─────────────────────────────────

test('generatePreviewImage skips over-limit and SVG sources but still renders in-limit ones', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pw-preview-test-'));
  const createdPreviews: string[] = [];
  const render = async (fileName: string, content: Buffer) => {
    const sourcePath = join(root, fileName);
    const id = randomUUID();
    const previewPath = join(PRODUCT_WALL_DIR, 'previews', `${id}.jpg`);
    createdPreviews.push(previewPath);
    writeFileSync(sourcePath, content);
    return { previewUrl: await generatePreviewImage(sourcePath, `/static/product-wall/${id}.png`), previewPath };
  };

  try {
    // 真实的 20001×3 图片：交给 canvas 解码很容易，但宽超过上限，必须不解码、不出预览
    const overSide = await render('over-side.png', rasterBuffer('image/png', PRODUCT_WALL_IMAGE_MAX_SIDE + 1, 3));
    assert.equal(overSide.previewUrl, null);
    assert.equal(existsSync(overSide.previewPath), false);

    // 声明了大尺寸的 SVG：canvas 会按 5000×5000 整图栅格化
    const svg = await render(
      'big.svg',
      Buffer.from(`${svgWithNamespace} width="5000" height="5000"><rect width="5000" height="5000"/></svg>`),
    );
    assert.equal(svg.previewUrl, null);
    assert.equal(existsSync(svg.previewPath), false);

    const broken = await render('broken.png', Buffer.from('definitely not an image'));
    assert.equal(broken.previewUrl, null);
    assert.equal(existsSync(broken.previewPath), false);

    // 界内的 1000×100 图片照常出预览
    const allowed = await render('allowed.png', rasterBuffer('image/png', 1000, 100));
    assert.match(allowed.previewUrl || '', /^\/static\/product-wall\/previews\/.+\.jpg$/);
    assert.equal(existsSync(allowed.previewPath), true);
  } finally {
    for (const previewPath of createdPreviews) rmSync(previewPath, { force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

// ── multer 按策略取实例 ──────────────────────────────────────

test('getPolicyMulter reuses one instance per policy value and mirrors the policy in its limits', () => {
  const first = getPolicyMulter(4096, 3);
  assert.equal(getPolicyMulter(4096, 3), first);
  assert.notEqual(getPolicyMulter(4096, 4), first);
  assert.notEqual(getPolicyMulter(8192, 3), first);

  const limits = (first as unknown as { limits: { fileSize: number; files: number } }).limits;
  assert.deepEqual(limits, { fileSize: 4096, files: 3 });

  // 缓存有上限：塞满后整体换新，不会随后台改策略无限增长
  for (let index = 0; index < 8; index += 1) getPolicyMulter(1000 + index, 1);
  assert.notEqual(getPolicyMulter(4096, 3), first);
});

// ── 上传中间件：限额在落盘前生效（真实 HTTP 请求）────────────

const BOUNDARY = 'pw-shared-test-boundary';
const TEST_POLICY = { maxSizeMb: 1, maxBytes: 1024 * 1024, maxFiles: 2 };

function filePart(content: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from(
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="files"; filename="a.png"\r\nContent-Type: image/png\r\n\r\n`,
    ),
    content,
    Buffer.from('\r\n'),
  ]);
}

function multipartBody(parts: Buffer[]): Buffer {
  return Buffer.concat([...parts, Buffer.from(`--${BOUNDARY}--\r\n`)]);
}

type UploadServer = {
  port: number;
  state: { reached: number; fileCount: number };
  close: () => Promise<void>;
  /** 返回本次请求在图库目录里新增的文件名（multer 落盘的临时文件） */
  newFilesSince: (before: Set<string>) => string[];
};

function startUploadServer(options: { maxCount?: number; policy?: typeof TEST_POLICY } = {}): Promise<UploadServer> {
  const app = express();
  const state = { reached: 0, fileCount: 0 };
  const upload = createPolicyImageUpload(async () => options.policy ?? TEST_POLICY);
  app.post('/upload', upload.array('files', options.maxCount ?? 200), (req, res) => {
    state.reached += 1;
    state.fileCount = (req.files as Express.Multer.File[]).length;
    res.json({ ok: true });
  });
  app.use(errorHandler);
  const server = http.createServer(app);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: (server.address() as AddressInfo).port,
        state,
        close: () =>
          new Promise((done) => {
            server.close(() => done());
            server.closeAllConnections();
          }),
        newFilesSince: (before) => readdirSync(PRODUCT_WALL_DIR).filter((name) => !before.has(name)),
      });
    });
  });
}

/** 发一次上传请求。服务端提前拒绝时连接可能在请求体发完前就被收走，这是预期行为：
 *  请求侧的写入错误不算失败，但必须等连接真正关闭再返回，否则测试结束后还有悬挂的写入。 */
function postMultipart(port: number, body: Buffer): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    let response: { status: number; body: string } | null = null;
    let requestClosed = false;
    let settled = false;
    const settle = () => {
      if (settled || !requestClosed) return;
      settled = true;
      if (response) resolve(response);
      else reject(new Error('upload connection closed before a response arrived'));
    };
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/upload',
        agent: false,
        headers: {
          'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
          'content-length': String(body.length),
        },
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (data += chunk));
        res.on('error', () => {});
        res.on('end', () => {
          response = { status: res.statusCode || 0, body: data };
          settle();
        });
      },
    );
    req.on('error', () => {});
    req.on('close', () => {
      requestClosed = true;
      settle();
    });
    req.end(body);
  });
}

/** 只发请求头、声明一个超预算的 Content-Length，请求体一个字节都不发：
 *  粗筛只看声明值，响应必须在没有请求体的情况下照常到达。 */
function announceOversizedBody(port: number, declaredLength: number): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const guard = setTimeout(() => reject(new Error('no response to the announced Content-Length')), 5000);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/upload',
        agent: false,
        headers: {
          'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
          'content-length': String(declaredLength),
        },
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (data += chunk));
        res.on('error', () => {});
        res.on('end', () => {
          clearTimeout(guard);
          req.destroy();
          resolve({ status: res.statusCode || 0, body: data });
        });
      },
    );
    req.on('error', () => {});
    req.flushHeaders();
  });
}

/** 发一次上传请求，断言图库目录没有留下任何文件（超限请求被 multer 中止后会清掉已落盘的文件） */
async function uploadExpectingNoLeftover(server: UploadServer, body: Buffer) {
  const before = new Set(readdirSync(PRODUCT_WALL_DIR));
  try {
    return await postMultipart(server.port, body);
  } finally {
    const leftovers = server.newFilesSince(before);
    for (const name of leftovers) rmSync(join(PRODUCT_WALL_DIR, name), { force: true });
    assert.deepEqual(leftovers, [], '超限请求不应在图库目录留下文件');
  }
}

test('policy upload middleware rejects oversized, too many and oversized-body requests before they land on disk', async (t) => {
  const server = await startUploadServer();
  t.after(() => server.close());

  // 界内：2 个小文件正常进入处理函数，文件已落盘
  const before = new Set(readdirSync(PRODUCT_WALL_DIR));
  const ok = await postMultipart(
    server.port,
    multipartBody([filePart(Buffer.alloc(1024, 1)), filePart(Buffer.alloc(2048, 2))]),
  );
  try {
    assert.deepEqual({ status: ok.status, body: JSON.parse(ok.body) }, { status: 200, body: { ok: true } });
    assert.equal(server.state.reached, 1);
    assert.equal(server.state.fileCount, 2);
    assert.equal(server.newFilesSince(before).length, 2);
  } finally {
    for (const name of server.newFilesSince(before)) rmSync(join(PRODUCT_WALL_DIR, name), { force: true });
  }

  // 单个文件超过策略上限：不再写满 200MB 才报错
  server.state.reached = 0;
  const oversized = await uploadExpectingNoLeftover(
    server,
    multipartBody([filePart(Buffer.alloc(TEST_POLICY.maxBytes + 64 * 1024, 3))]),
  );
  assert.equal(oversized.status, 400);
  assert.match(JSON.parse(oversized.body).message, /^单张图片不能超过 1MB$/);
  assert.equal(server.state.reached, 0);

  // 文件数超过策略上限
  const tooMany = await uploadExpectingNoLeftover(
    server,
    multipartBody([filePart(Buffer.alloc(1024, 4)), filePart(Buffer.alloc(1024, 5)), filePart(Buffer.alloc(1024, 6))]),
  );
  assert.equal(tooMany.status, 400);
  assert.match(JSON.parse(tooMany.body).message, /^单次最多上传 2 张图片$/);
  assert.equal(server.state.reached, 0);

  // 声明的请求体超过「文件数 × 单文件上限 + 余量」：只凭 Content-Length 就拒绝，不等请求体
  const budget = TEST_POLICY.maxFiles * TEST_POLICY.maxBytes + 1024 * 1024;
  const beforeAnnounced = new Set(readdirSync(PRODUCT_WALL_DIR));
  const oversizedBody = await announceOversizedBody(server.port, budget + 1024);
  assert.equal(oversizedBody.status, 413);
  assert.match(JSON.parse(oversizedBody.body).message, /上传内容总大小超过限制（单次最多 2 个文件，每个不超过 1MB）$/);
  assert.equal(server.state.reached, 0);
  assert.deepEqual(server.newFilesSince(beforeAnnounced), []);
});

test('policy upload middleware still rejects unsupported file types with the original message', async (t) => {
  const server = await startUploadServer();
  t.after(() => server.close());

  const part = Buffer.concat([
    Buffer.from(
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="files"; filename="notes.txt"\r\nContent-Type: text/plain\r\n\r\n`,
    ),
    Buffer.from('hello'),
    Buffer.from('\r\n'),
  ]);
  const response = await uploadExpectingNoLeftover(server, multipartBody([part]));

  assert.equal(response.status, 400);
  assert.match(JSON.parse(response.body).message, /^不支持的图片或压缩包格式/);
});

test('policy upload middleware caps files at the lower of the policy and the call-site count', async (t) => {
  // 策略放行 5 个，调用点传的是 2：按 2 生效，提示里也报 2
  const server = await startUploadServer({ maxCount: 2, policy: { ...TEST_POLICY, maxFiles: 5 } });
  t.after(() => server.close());

  const response = await uploadExpectingNoLeftover(
    server,
    multipartBody([filePart(Buffer.alloc(1024, 1)), filePart(Buffer.alloc(1024, 2)), filePart(Buffer.alloc(1024, 3))]),
  );

  assert.equal(response.status, 400);
  assert.equal(JSON.parse(response.body).message, '单次最多上传 2 张图片');
  assert.equal(server.state.reached, 0);
});
