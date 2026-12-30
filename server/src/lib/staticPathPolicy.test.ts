import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyStaticPath, decodeRequestPath } from './staticPathPolicy.js';

test('classifyStaticPath: top-level directories map to their access class', () => {
  assert.equal(classifyStaticPath('/models/a.glb').kind, 'model-assets');
  assert.equal(classifyStaticPath('/thumbnails/a.png').kind, 'model-assets');
  assert.deepEqual(classifyStaticPath('/temp-previews/11111111-2222-3333-4444-555555555555/model.glb'), {
    kind: 'temp-preview',
    normalized: '/temp-previews/11111111-2222-3333-4444-555555555555/model.glb',
    sessionId: '11111111-2222-3333-4444-555555555555',
  });
  assert.equal(classifyStaticPath('/favicon/x.png').kind, 'public');
  assert.equal(classifyStaticPath('/').kind, 'public');
});

test('classifyStaticPath: percent-encoded segment names cannot hide the directory', () => {
  // 回归：门槛曾用未解码的原始路径取首段，/static/%6dodels/x.glb 认不出 models
  assert.equal(classifyStaticPath('/%6dodels/a.glb').kind, 'model-assets');
  assert.equal(classifyStaticPath('/%74humbnails/a.png').kind, 'model-assets');
  const preview = classifyStaticPath('/%74emp-previews/abc/model.glb');
  assert.equal(preview.kind, 'temp-preview');
  assert.equal(preview.sessionId, 'abc');
  assert.equal(classifyStaticPath('/%62ackups/x.tar.gz').kind, 'blocked');
});

test('classifyStaticPath: dot segments are resolved before the directory is decided', () => {
  assert.equal(classifyStaticPath('/models/../backups/x.tar.gz').kind, 'blocked');
  assert.equal(classifyStaticPath('/models/..%2fbackups%2fx.tar.gz').kind, 'blocked');
  assert.equal(classifyStaticPath('/models/../temp-previews/abc/model.glb').kind, 'temp-preview');
  assert.equal(classifyStaticPath('/models/./a.glb').kind, 'model-assets');
});

test('classifyStaticPath: directory names are compared case-insensitively', () => {
  // Express 的挂载匹配不区分大小写：/static/MODELS 与 /static/models 是同一目录
  assert.equal(classifyStaticPath('/MODELS/a.glb').kind, 'model-assets');
  assert.equal(classifyStaticPath('/Temp-Previews/abc/model.glb').kind, 'temp-preview');
  assert.equal(classifyStaticPath('/Backups/x.tar.gz').kind, 'blocked');
});

test('classifyStaticPath: blocked and restore work directories stay blocked', () => {
  for (const dir of [
    'backups',
    '_backup_db',
    '_safety_snapshots',
    'html-previews',
    'originals',
    'ticket-attachments',
    'inquiry-attachments',
    'drawings',
    'batch',
  ]) {
    assert.equal(classifyStaticPath(`/${dir}/x`).kind, 'blocked', dir);
  }
  assert.equal(classifyStaticPath('/.restore_abc/x').kind, 'blocked');
});

test('classifyStaticPath: malformed encodings and null bytes are rejected', () => {
  assert.equal(classifyStaticPath('/%').kind, 'invalid');
  assert.equal(classifyStaticPath('/models/%E0%A4%A').kind, 'invalid');
  assert.equal(classifyStaticPath('/models/%00/a.glb').kind, 'invalid');
  // 只解码一次：双编码的目录名不是 models，磁盘上也不存在这个目录
  assert.equal(classifyStaticPath('/%256dodels/a.glb').kind, 'public');
});

test('decodeRequestPath: mirrors the decode used for the access decision', () => {
  assert.equal(decodeRequestPath('/%6dodels/a.glb'), '/models/a.glb');
  assert.equal(decodeRequestPath('/%'), null);
  assert.equal(decodeRequestPath('/a%00b'), null);
});
