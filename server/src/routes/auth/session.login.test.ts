import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request, type Server } from 'node:http';
import test from 'node:test';
import bcrypt from 'bcryptjs';
import express from 'express';

process.env.DATABASE_URL ||= 'postgresql://test:test@localhost:5432/test';
process.env.JWT_SECRET ||= 'test-secret';
// 登录锁定依赖 Redis 脚本；没有可用实例就跳过
process.env.REDIS_URL = process.env.TEST_REDIS_URL || 'redis://127.0.0.1:1';

const { redis } = await import('../../lib/cache.js');
const withTimeout = <T>(promise: Promise<T>): Promise<T> =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false as T), 4000);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(false as T);
      },
    );
  });
const reachable = await withTimeout(
  redis
    .ping()
    .then(() => true)
    .catch(() => false),
);
if (!reachable) redis.disconnect();
const options = { skip: reachable ? false : '需要可用的 Redis（设置 TEST_REDIS_URL）才能实测登录锁定' };

const { prisma } = await import('../../lib/prisma.js');
const { generateCaptcha } = await import('../../lib/captcha.js');
const { LOGIN_CAPTCHA_AFTER_FAILS, LOGIN_IP_MAX_FAILS, readLoginFailState } = await import('../../lib/loginGuard.js');
const { createAuthSessionRouter } = await import('./session.js');

const PASSWORD = 'correct-password-1';
// 低成本哈希让并发用例跑得快；校验逻辑与成本无关
const PASSWORD_HASH = bcrypt.hashSync(PASSWORD, 4);
const originalFindUnique = prisma.user.findUnique;
const originalUpdate = prisma.user.update;

type FakeUser = {
  id: string;
  username: string;
  email: string;
  passwordHash: string;
  role: string;
  disabled: boolean;
  mustChangePassword: boolean;
  canInvite: boolean;
  company: string | null;
  phone: string | null;
  department: string | null;
  address: string | null;
  bio: string | null;
  avatar: string | null;
  createdAt: Date;
};

function installUsers(users: FakeUser[]) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (prisma.user as any).findUnique = async (args: { where: { email?: string } }) =>
    users.find((user) => user.email === args.where.email) ?? null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (prisma.user as any).update = async () => ({});
}

async function startLoginApi(): Promise<{ server: Server; port: number }> {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use(createAuthSessionRouter());
  const server = createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, port: (server.address() as { port: number }).port };
}

type LoginResult = { status: number; body: Record<string, unknown> };

function login(port: number, body: Record<string, unknown>, ip: string): Promise<LoginResult> {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path: '/api/auth/login',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          'x-forwarded-for': ip,
        },
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (raw += chunk));
        res.on('end', () => {
          let parsed: Record<string, unknown> = {};
          try {
            parsed = JSON.parse(raw) as Record<string, unknown>;
          } catch {
            parsed = { raw };
          }
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

const tag = () => randomBytes(5).toString('hex');
const freshUser = (overrides: Partial<FakeUser> = {}): FakeUser => {
  const id = tag();
  return {
    id: `user-${id}`,
    username: `user-${id}`,
    email: `login-${id}@example.com`,
    passwordHash: PASSWORD_HASH,
    role: 'ADMIN',
    disabled: false,
    mustChangePassword: false,
    canInvite: false,
    company: null,
    phone: null,
    department: null,
    address: null,
    bio: null,
    avatar: null,
    createdAt: new Date(),
    ...overrides,
  };
};
const freshIp = () =>
  `10.${Math.floor(Math.random() * 200)}.${Math.floor(Math.random() * 200)}.${Math.floor(Math.random() * 200) + 1}`;

async function solvedCaptcha(): Promise<{ captchaId: string; captchaText: string }> {
  const { captchaId } = await generateCaptcha();
  return { captchaId, captchaText: String(await redis.get(`captcha:${captchaId}`)) };
}

test.before(() => {
  installUsers([]);
});

test.after(() => {
  prisma.user.findUnique = originalFindUnique;
  prisma.user.update = originalUpdate;
  if (reachable) redis.disconnect();
});

test(
  'login: captcha is demanded after five failures and the old counters are untouched by rejected requests',
  options,
  async (t) => {
    const user = freshUser();
    const ip = freshIp();
    installUsers([user]);
    const { server, port } = await startLoginApi();
    t.after(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    );

    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const result = await login(port, { email: user.email, password: 'wrong' }, ip);
      assert.equal(result.status, 401);
      assert.equal(result.body.code, undefined);
      assert.equal(result.body.captchaRequired, attempt >= 5, `attempt ${attempt}`);
    }
    assert.deepEqual(await readLoginFailState(user.email, ip), { emailFails: 5, ipFails: 5 });

    const missing = await login(port, { email: user.email, password: 'wrong' }, ip);
    assert.equal(missing.status, 401);
    assert.equal(missing.body.code, 'CAPTCHA_REQUIRED');
    assert.deepEqual(
      await readLoginFailState(user.email, ip),
      { emailFails: 5, ipFails: 5 },
      'no captcha → no attempt consumed',
    );

    const wrongCaptcha = await login(
      port,
      { email: user.email, password: 'wrong', captchaId: 'nope', captchaText: '000000' },
      ip,
    );
    assert.equal(wrongCaptcha.body.code, 'CAPTCHA_INVALID');
    assert.deepEqual(
      await readLoginFailState(user.email, ip),
      { emailFails: 5, ipFails: 6 },
      'a wrong captcha counts on the IP only',
    );

    const solved = await solvedCaptcha();
    const sixth = await login(port, { email: user.email, password: 'wrong', ...solved }, ip);
    assert.equal(sixth.status, 401);
    assert.equal(sixth.body.detail, '邮箱或密码错误');
    assert.deepEqual(await readLoginFailState(user.email, ip), { emailFails: 6, ipFails: 7 });
  },
);

test('login: a concurrent burst gets at most five password checks without a captcha', options, async (t) => {
  const user = freshUser();
  const ip = freshIp();
  installUsers([user]);
  const { server, port } = await startLoginApi();
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );

  const results = await Promise.all(
    Array.from({ length: 40 }, () => login(port, { email: user.email, password: 'wrong' }, ip)),
  );
  const demandedCaptcha = results.filter((result) => result.body.code === 'CAPTCHA_REQUIRED').length;
  const passwordChecked = results.filter((result) => result.body.detail === '邮箱或密码错误').length;
  const busy = results.filter((result) => result.body.code === 'LOGIN_BUSY').length;

  // 旧实现里这 40 个请求全部读到旧计数，全部进入密码校验。
  // 不变量：真正做了密码校验的请求不超过免验证码的额度（每次校验消耗一个额度且不归还）。
  // 被「稍后重试」回绝的请求会归还额度，排在其后的请求可以顶上，所以「到达校验阶段」的
  // 请求数可能略多于额度——但它们没有做密码校验。
  assert.ok(
    passwordChecked >= 1 && passwordChecked <= LOGIN_CAPTCHA_AFTER_FAILS,
    `password checks stay within the quota, got ${passwordChecked}`,
  );
  assert.equal(demandedCaptcha + passwordChecked + busy, 40, 'every request ends in exactly one of the three outcomes');
  // 计数只包含真正校验过密码的请求：被回绝的请求把额度还了回去
  assert.equal((await readLoginFailState(user.email, ip)).emailFails, passwordChecked);
});

test('login: the IP lock kicks in before any password check', options, async (t) => {
  const ip = freshIp();

  // 每个邮箱只试一次：账号计数停在 1，只有 IP 计数一路涨到阈值
  const targets = Array.from({ length: LOGIN_IP_MAX_FAILS }, () => freshUser());
  installUsers(targets);
  const { server, port } = await startLoginApi();
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );

  for (const [attempt, target] of targets.entries()) {
    const result = await login(port, { email: target.email, password: 'wrong' }, ip);
    // 第 20 次失败把 IP 计数推到阈值：这次照常校验密码，但以 429 收尾
    assert.equal(result.status, attempt === LOGIN_IP_MAX_FAILS - 1 ? 429 : 401, `attempt ${attempt + 1}`);
  }

  // 阈值已到：之后的请求不再进入密码校验（计数不变），直接回绝
  const before = await readLoginFailState(targets[0].email, ip);
  const locked = await login(port, { email: targets[0].email, password: 'wrong' }, ip);
  assert.equal(locked.status, 429);
  assert.equal(locked.body.detail, '该网络登录失败次数过多，请稍后再试');
  assert.deepEqual(await readLoginFailState(targets[0].email, ip), before);
});

test('login: a successful login clears the counters, a disabled account does not', options, async (t) => {
  const active = freshUser();
  const disabled = freshUser({ email: `disabled-${tag()}@example.com`, disabled: true, role: 'VIEWER' });
  installUsers([active, disabled]);
  const { server, port } = await startLoginApi();
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );

  const ipA = freshIp();
  const ipB = freshIp();

  assert.equal((await login(port, { email: active.email, password: 'wrong' }, ipA)).status, 401);
  assert.equal((await login(port, { email: active.email, password: 'wrong' }, ipA)).status, 401);
  const ok = await login(port, { email: active.email, password: PASSWORD, rememberMe: false }, ipA);
  assert.equal(ok.status, 200);
  assert.equal(typeof (ok.body.tokens as { accessToken: string }).accessToken, 'string');
  assert.deepEqual(await readLoginFailState(active.email, ipA), { emailFails: 0, ipFails: 0 });

  // 禁用账号凭正确密码登录：不回令牌，也不能借登录清掉 IP 的暴破窗口
  assert.equal((await login(port, { email: disabled.email, password: 'wrong' }, ipB)).status, 401);
  assert.equal((await login(port, { email: disabled.email, password: PASSWORD }, ipB)).status, 403);
  assert.deepEqual(await readLoginFailState(disabled.email, ipB), { emailFails: 2, ipFails: 2 });
});
