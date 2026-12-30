import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';

process.env.DATABASE_URL ||= 'postgresql://test:test@localhost:5432/test';
process.env.JWT_SECRET ||= 'test-secret';
// 这些用例必须在真实 Redis 上执行 Lua 脚本；没有可用实例（如 CI 未提供）就跳过
process.env.REDIS_URL = process.env.TEST_REDIS_URL || 'redis://127.0.0.1:1';

const { redis } = await import('./cache.js');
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
const options = { skip: reachable ? false : '需要可用的 Redis（设置 TEST_REDIS_URL）才能实测 Lua 脚本' };

const {
  LOGIN_CAPTCHA_AFTER_FAILS,
  LOGIN_HARD_LOCK_FAILS,
  LOGIN_IP_MAX_FAILS,
  LOGIN_LOCK_SECONDS,
  admitLoginAttempt,
  clearLoginFailures,
  clearLoginLockState,
  loginFailKey,
  loginIpKey,
  readLoginFailState,
  recordLoginFailureByIp,
  releaseLoginAttempt,
} = await import('./loginGuard.js');

/** 每个用例用随机邮箱与 IP，互不干扰，也不需要清库 */
const subject = () => {
  const tag = randomBytes(5).toString('hex');
  return {
    email: `login-${tag}@example.com`,
    ip: `10.${parseInt(tag.slice(0, 2), 16)}.${parseInt(tag.slice(2, 4), 16)}.${parseInt(tag.slice(4, 6), 16)}`,
  };
};

test('login guard: thresholds apply sequentially and counters expire', options, async () => {
  const { email, ip } = subject();

  for (let attempt = 1; attempt <= LOGIN_CAPTCHA_AFTER_FAILS; attempt += 1) {
    const admission = await admitLoginAttempt(email, ip, false);
    assert.equal(admission.kind, 'admitted', `attempt ${attempt}`);
    assert.equal(admission.kind === 'admitted' && admission.emailFails, attempt);
  }
  // 第 6 次起必须带已通过的验证码
  assert.equal((await admitLoginAttempt(email, ip, false)).kind, 'captcha-required');
  assert.deepEqual(await readLoginFailState(email, ip), { emailFails: 5, ipFails: 5 }, '被拒的请求不占额度');

  assert.equal((await admitLoginAttempt(email, ip, true)).kind, 'admitted');
  // 每次换一个来源 IP：IP 维度最多 20 次，先于账号硬锁触发，这里只验证账号维度
  for (let attempt = 7; attempt <= LOGIN_HARD_LOCK_FAILS; attempt += 1) {
    assert.equal(
      (await admitLoginAttempt(email, `198.51.100.${attempt}`, true)).kind,
      'admitted',
      `attempt ${attempt}`,
    );
  }
  assert.equal((await admitLoginAttempt(email, '198.51.100.250', true)).kind, 'account-locked');
  assert.equal((await readLoginFailState(email, '198.51.100.250')).emailFails, LOGIN_HARD_LOCK_FAILS);

  const ttl = await redis.ttl(loginFailKey(email));
  assert.ok(ttl > 0 && ttl <= LOGIN_LOCK_SECONDS, `counter must expire within the lock window, got ${ttl}`);
});

test('login guard: the IP lock is independent of the email counter', options, async () => {
  const { ip } = subject();

  for (let attempt = 1; attempt <= LOGIN_IP_MAX_FAILS; attempt += 1) {
    assert.equal((await admitLoginAttempt(`other-${attempt}-${ip}@example.com`, ip, true)).kind, 'admitted');
  }
  assert.equal((await admitLoginAttempt('fresh-account@example.com', ip, true)).kind, 'ip-locked');
  assert.deepEqual(
    await readLoginFailState('fresh-account@example.com', ip),
    { emailFails: 0, ipFails: 20 },
    'rejected request left the counters untouched',
  );
});

test('login guard: concurrent requests cannot all slip past the captcha threshold', options, async () => {
  const { email, ip } = subject();

  // 旧实现先读后写：一批并发请求读到的都是 0，全部免验证码进入密码校验
  const results = await Promise.all(
    Array.from({ length: 40 }, async () => (await admitLoginAttempt(email, ip, false)).kind),
  );
  assert.equal(results.filter((kind) => kind === 'admitted').length, LOGIN_CAPTCHA_AFTER_FAILS);
  assert.equal(results.filter((kind) => kind === 'captcha-required').length, 40 - LOGIN_CAPTCHA_AFTER_FAILS);
  assert.deepEqual(await readLoginFailState(email, ip), { emailFails: 5, ipFails: 5 });
});

test('login guard: a concurrent burst cannot exceed the IP lock either', options, async () => {
  const { ip } = subject();

  const results = await Promise.all(
    Array.from(
      { length: 60 },
      async (_, index) => (await admitLoginAttempt(`burst-${index}@example.com`, ip, true)).kind,
    ),
  );
  assert.equal(results.filter((kind) => kind === 'admitted').length, LOGIN_IP_MAX_FAILS);
  assert.equal(results.filter((kind) => kind === 'ip-locked').length, 60 - LOGIN_IP_MAX_FAILS);
});

test('login guard: releasing and clearing give the quota back', options, async () => {
  const { email, ip } = subject();

  assert.equal((await admitLoginAttempt(email, ip, false)).kind, 'admitted');
  assert.equal((await admitLoginAttempt(email, ip, false)).kind, 'admitted');
  await releaseLoginAttempt(email, ip);
  assert.deepEqual(await readLoginFailState(email, ip), { emailFails: 1, ipFails: 1 });

  await clearLoginFailures(email, ip);
  assert.deepEqual(await readLoginFailState(email, ip), { emailFails: 0, ipFails: 0 });
  await releaseLoginAttempt(email, ip);
  assert.deepEqual(
    await readLoginFailState(email, ip),
    { emailFails: 0, ipFails: 0 },
    'release never drives counters negative',
  );
});

test('login guard: the admin unlock clears the same key the counter uses', options, async () => {
  // 回归：解锁曾用明文邮箱拼键，而计数键是邮箱的哈希，邮箱维度的解锁从未生效
  const { email, ip } = subject();
  await admitLoginAttempt(email, ip, false);

  await clearLoginLockState({ email: `  ${email.toUpperCase()} ` });
  assert.equal((await readLoginFailState(email, ip)).emailFails, 0, 'unlock is case and whitespace insensitive');
  assert.equal((await readLoginFailState(email, ip)).ipFails, 1, 'email unlock leaves the IP counter alone');

  await clearLoginLockState({ ip });
  assert.equal((await readLoginFailState(email, ip)).ipFails, 0);
  assert.equal(await redis.exists(loginIpKey(ip)), 0);
});

test('login guard: a wrong captcha answer is counted per IP only', options, async () => {
  const { email, ip } = subject();

  assert.equal(await recordLoginFailureByIp(ip), 1);
  assert.equal(await recordLoginFailureByIp(ip), 2);
  assert.equal((await redis.ttl(loginIpKey(ip))) <= LOGIN_LOCK_SECONDS, true);
  assert.deepEqual(await readLoginFailState(email, ip), { emailFails: 0, ipFails: 2 });
});

test('login guard: the email counter key is the hash of the email', options, async () => {
  const { email } = subject();
  await admitLoginAttempt(email, '203.0.113.9', false);
  assert.equal(await redis.exists(loginFailKey(email)), 1);
  assert.equal(loginFailKey(email).includes(email), false);
  assert.equal(loginFailKey(` ${email.toUpperCase()} `), loginFailKey(email));
});

test.after(() => {
  if (reachable) redis.disconnect();
});
