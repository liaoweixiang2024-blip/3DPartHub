import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request, type Server } from 'node:http';
import test from 'node:test';
import express, { type Response } from 'express';

process.env.DATABASE_URL ||= 'postgresql://test:test@localhost:5432/test';
process.env.JWT_SECRET ||= 'test-secret';

const { prisma } = await import('../lib/prisma.js');
const { autoAudit } = await import('./autoAudit.js');

type AuditRow = { userId: string | null; action: string; details: Record<string, unknown> };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const captured: any[] = [];
prisma.auditLog.create = async (args: { data: unknown }) => {
  captured.push(args.data);
  return args.data;
};

async function startApp(statusFor: (url: string) => number): Promise<{ server: Server; port: number }> {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use(autoAudit);
  app.post('/api/anything', (req, res: Response) => {
    res.status(statusFor(req.originalUrl)).json({ ok: true });
  });
  app.get('/api/anything', (_req, res: Response) => {
    res.json({ ok: true });
  });
  const server = createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, port: (server.address() as { port: number }).port };
}

function post(port: number, path: string, body: unknown): Promise<number> {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

test('auto audit: request details are clipped and the query string is not stored', async (t) => {
  captured.length = 0;
  const { server, port } = await startApp(() => 404);
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );

  const status = await post(port, '/api/anything?download_token=ONE_TIME_SECRET&page=2', {
    description: 'd'.repeat(300_000),
    title: 't'.repeat(5000),
    email: '  Someone@Example.COM ',
    name: 42,
    password: 'must-not-be-stored',
    modelId: 'm'.repeat(400),
  });
  assert.equal(status, 404);

  await settle();
  assert.equal(captured.length, 1, 'failed anonymous requests are still audited');
  const row = captured[0] as AuditRow;
  assert.equal(row.userId, null);

  // 查询串里可能带一次性凭证，审计只留路径
  assert.equal(row.details.path, '/api/anything');
  assert.equal(JSON.stringify(row.details).includes('ONE_TIME_SECRET'), false);

  const body = row.details.body as Record<string, unknown>;
  assert.equal((body.description as string).length, 200);
  assert.equal((body.title as string).length, 200);
  assert.equal((body.modelId as string).length, 200);
  assert.equal(body.email, 'someone@example.com');
  assert.equal(body.name, 42);
  assert.equal('password' in body, false);
  assert.ok(JSON.stringify(row.details).length < 1_500, 'a single request can no longer store megabytes');
});

test('auto audit: only mutating API requests below 500 are recorded', async (t) => {
  captured.length = 0;
  const { server, port } = await startApp((url) => (url.includes('boom') ? 500 : 200));
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );

  assert.equal(await post(port, '/api/anything?boom=1', { name: 'x' }), 500);
  assert.equal(await post(port, '/api/anything', { name: 'kept' }), 200);
  await settle();

  assert.equal(captured.length, 1);
  assert.equal((captured[0] as AuditRow).details.statusCode, 200);
});
