import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';

process.env.DATABASE_URL ||= 'postgresql://test:test@localhost:5432/test';
process.env.JWT_SECRET ||= 'test-secret';
// 一次性凭证的校验脚本是 Lua，必须在真实 Redis 上执行；没有可用实例就跳过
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

const { checkEmailCode, clearEmailCode, generateCaptcha, storeEmailCode, verifyCaptcha, verifyEmailCode } =
  await import('./captcha.js');

const uniqueSubject = () => `owner-${randomBytes(6).toString('hex')}@example.com`;

test('email code: a valid code is single-use and wrong guesses are bounded', options, async () => {
  const subject = uniqueSubject();
  await storeEmailCode(subject, '428571');

  for (let attempt = 1; attempt < 5; attempt += 1) {
    assert.equal(await checkEmailCode(subject, '000000'), 'wrong', `attempt ${attempt}`);
  }
  assert.equal(await checkEmailCode(subject, '428571'), 'ok');
  assert.equal(await checkEmailCode(subject, '428571'), 'wrong', 'consumed on success');
});

test('email code: the code is invalidated after five wrong attempts', options, async () => {
  const subject = uniqueSubject();
  await storeEmailCode(subject, '428571');

  for (let attempt = 1; attempt <= 4; attempt += 1) {
    assert.equal(await checkEmailCode(subject, '111111'), 'wrong');
  }
  assert.equal(await checkEmailCode(subject, '222222'), 'exhausted');
  // 正确的码也不再被接受：持有被盗登录态的人不能在有效期内把 6 位数穷举完
  assert.equal(await checkEmailCode(subject, '428571'), 'wrong');
  assert.equal(await verifyEmailCode(subject, '428571'), false);
});

test('email code: issuing a new code resets the attempt counter', options, async () => {
  const subject = uniqueSubject();
  await storeEmailCode(subject, '111111');
  for (let attempt = 0; attempt < 4; attempt += 1) await checkEmailCode(subject, '000000');

  await storeEmailCode(subject, '222222');
  assert.equal(await checkEmailCode(subject, '222222'), 'ok');
});

test('email code: concurrent guesses are all counted', options, async () => {
  const subject = uniqueSubject();
  await storeEmailCode(subject, '900900');

  const results = await Promise.all(
    Array.from({ length: 60 }, (_, index) => checkEmailCode(subject, index % 2 ? '000000' : '999999')),
  );
  assert.equal(results.filter((result) => result === 'exhausted').length, 1, 'exactly one guess sees the invalidation');
  assert.equal(await checkEmailCode(subject, '900900'), 'wrong');
});

test('email code: email addresses never appear in Redis key names', options, async () => {
  const local = `plain-${randomBytes(6).toString('hex')}`;
  const subject = `${local}@Example.COM`;
  await storeEmailCode(`change_email:${subject}`, '123456');

  const keys = await redis.keys('email_code:*');
  const mine = keys.filter((key) => key.includes(`${local}@`.toLowerCase()) || key.includes('example.com'));
  assert.deepEqual(mine, [], 'key names must be hashed');
  assert.equal(
    await verifyEmailCode(`change_email:${`${local}@example.com`}`, '123456'),
    true,
    'lookups normalise case',
  );
});

test('email code: clearEmailCode drops the code and its counter', options, async () => {
  const subject = uniqueSubject();
  await storeEmailCode(subject, '123456');
  await checkEmailCode(subject, '000000');
  await clearEmailCode(subject);
  assert.equal(await verifyEmailCode(subject, '123456'), false);
});

test('graphical captcha: single-use on success, invalidated after five wrong tries', options, async () => {
  // generateCaptcha 不返回答案文本；用例从 Redis 读存储值来构造正确输入
  const second = await generateCaptcha();
  const answer = String(await redis.get(`captcha:${second.captchaId}`));
  assert.equal(await verifyCaptcha(second.captchaId, answer.toUpperCase()), true, 'comparison is case-insensitive');
  assert.equal(await verifyCaptcha(second.captchaId, answer), false, 'consumed on success');

  const third = await generateCaptcha();
  const thirdAnswer = String(await redis.get(`captcha:${third.captchaId}`));
  for (let attempt = 0; attempt < 5; attempt += 1) await verifyCaptcha(third.captchaId, 'zzzzzz');
  assert.equal(await verifyCaptcha(third.captchaId, thirdAnswer), false, 'invalidated after five wrong tries');
});

test.after(() => {
  if (reachable) redis.disconnect();
});
