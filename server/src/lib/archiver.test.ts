import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import test from 'node:test';
import AdmZip from 'adm-zip';
import { ZipArchive } from 'archiver';

process.env.DATABASE_URL ||= 'postgresql://test:test@localhost:5432/test';
process.env.JWT_SECRET ||= 'test-secret';

type Entry = { filePath?: string; content?: string; name: string };
type ArchiveEvent = { type: 'error' | 'warning'; code?: string };

/** 与导出/打包下载各路由完全相同的调用序列：new ZipArchive → pipe → file / append → finalize */
async function zipEntries(entries: Entry[]): Promise<{ buffer: Buffer; events: ArchiveEvent[] }> {
  const chunks: Buffer[] = [];
  const sink = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    },
  });
  const archive = new ZipArchive({ zlib: { level: 5 } });
  const events: ArchiveEvent[] = [];
  for (const type of ['error', 'warning'] as const) {
    archive.on(type, (error: NodeJS.ErrnoException) => events.push({ type, code: error.code }));
  }
  archive.pipe(sink);
  const sunk = once(sink, 'finish');
  for (const entry of entries) {
    if (entry.filePath) archive.file(entry.filePath, { name: entry.name });
    else archive.append(entry.content ?? '', { name: entry.name });
  }
  await archive.finalize();
  await sunk;
  return { buffer: Buffer.concat(chunks), events };
}

test('archiver zips files and inline entries with their names and bytes intact', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'archiver-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const glb = join(dir, 'model.glb');
  const bin = join(dir, 'model.bin');
  const glbBytes = randomBytes(200_000);
  const binBytes = randomBytes(50_000);
  const notes = join(dir, 'notes.txt');
  writeFileSync(glb, glbBytes);
  writeFileSync(bin, binBytes);
  writeFileSync(notes, '压缩测试\n'.repeat(20_000));
  const manifest = JSON.stringify({ version: 1, name: '定制环喷' }, null, 2);

  const { buffer, events } = await zipEntries([
    { filePath: glb, name: '模型-1/model.glb' },
    { filePath: bin, name: '模型-1/model.bin' },
    { filePath: notes, name: 'notes.txt' },
    { content: manifest, name: 'manifest.json' },
  ]);
  assert.deepEqual(events, []);

  const zip = new AdmZip(buffer);
  assert.deepEqual(
    zip
      .getEntries()
      .map((entry) => entry.entryName)
      .sort(),
    ['manifest.json', '模型-1/model.bin', '模型-1/model.glb', 'notes.txt'].sort(),
  );
  assert.deepEqual(zip.readFile('模型-1/model.glb'), Buffer.from(glbBytes));
  assert.deepEqual(zip.readFile('模型-1/model.bin'), Buffer.from(binBytes));
  assert.equal(zip.readAsText('manifest.json'), manifest);
  // 压缩级别 5 对可压缩内容确实生效（100KB 的重复文本应压到几 KB 以内）
  assert.ok(zip.getEntry('notes.txt')!.getCompressedData().length < 4_000);
});

test('archiver: a missing input file raises an ENOENT warning and the rest of the archive still completes', async (t) => {
  // 这是打包下载各路由依赖的既有契约（archiver 7 与 8 实测一致）：缺失文件不是 error，
  // finalize 照常完成，包里是其余文件。需要在打包前拒绝的路由必须自己先校验文件存在。
  const dir = mkdtempSync(join(tmpdir(), 'archiver-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const first = join(dir, 'first.txt');
  writeFileSync(first, 'first');

  const { buffer, events } = await zipEntries([
    { filePath: first, name: 'first.txt' },
    { filePath: join(dir, `not-there-${randomBytes(4).toString('hex')}.glb`), name: 'missing.glb' },
    { content: '{"a":1}', name: 'manifest.json' },
  ]);
  assert.deepEqual(events, [{ type: 'warning', code: 'ENOENT' }]);
  assert.deepEqual(
    new AdmZip(buffer)
      .getEntries()
      .map((entry) => entry.entryName)
      .sort(),
    ['first.txt', 'manifest.json'],
  );
});
