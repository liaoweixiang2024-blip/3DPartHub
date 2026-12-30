import assert from 'node:assert/strict';
import test from 'node:test';
import bcrypt from 'bcryptjs';

process.env.DATABASE_URL ||= 'postgresql://test:test@localhost:5432/test';
process.env.JWT_SECRET ||= 'test-secret';

const { PasswordWorkBusyError, hashPassword, verifyPassword, verifyPasswordLimited } = await import('./password.js');

test('password hashing round-trips and rejects a wrong password', async () => {
  const hash = await hashPassword('correct horse battery staple');
  assert.equal(await verifyPassword('correct horse battery staple', hash), true);
  assert.equal(await verifyPassword('wrong password', hash), false);
  assert.match(hash, /^\$2[ab]\$12\$/);
});

test('verifyPasswordLimited caps how many verifications run at once', async () => {
  // 低成本哈希让用例跑得快；并发上限与成本无关
  const hash = await bcrypt.hash('secret-pw', 4);
  const inFlight = Array.from({ length: 4 }, () => verifyPasswordLimited('secret-pw', hash));

  // bcryptjs 的校验在主线程分片执行，来多少并发就占多少 CPU：第 5 个请求立即被回绝，不排队
  await assert.rejects(verifyPasswordLimited('secret-pw', hash), PasswordWorkBusyError);

  assert.deepEqual(await Promise.all(inFlight), [true, true, true, true]);
  assert.equal(await verifyPasswordLimited('secret-pw', hash), true, 'slots are released after completion');
  assert.equal(await verifyPasswordLimited('other', hash), false);
});

test('verifyPasswordLimited releases its slot when the verification itself fails', async () => {
  const inFlight = Array.from({ length: 4 }, () => verifyPasswordLimited('secret-pw', 'not-a-bcrypt-hash'));
  await assert.rejects(verifyPasswordLimited('secret-pw', 'not-a-bcrypt-hash'), PasswordWorkBusyError);

  const settled = await Promise.allSettled(inFlight);
  assert.equal(
    settled.every((result) => result.status === 'fulfilled' && result.value === false),
    true,
  );
  // 哈希非法时 bcryptjs 返回 false 或抛错，两种情况下占用都必须归还
  assert.equal(
    await verifyPasswordLimited('secret-pw', 'not-a-bcrypt-hash'),
    await verifyPassword('secret-pw', 'not-a-bcrypt-hash'),
  );
});
