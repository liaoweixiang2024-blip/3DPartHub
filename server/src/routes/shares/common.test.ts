import assert from 'node:assert/strict';
import test from 'node:test';

process.env.DATABASE_URL ||= 'postgresql://test:test@localhost:5432/test';
process.env.JWT_SECRET ||= 'test-secret';
// 驱逐测试需要真实 Redis（cacheDel 在连接不可用时直接跳过）；没有可用实例就跳过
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
const options = { skip: reachable ? false : '需要可用的 Redis（设置 TEST_REDIS_URL）才能实测缓存驱逐' };

const { SHARE_ACCESS_TOKEN_TTL_MS, hasShareAccess, invalidateShareInfoCache, shareInfoCacheKey } =
  await import('./common.js');

test('revoking a share evicts the exact cache entry the public info endpoint reads', options, async () => {
  // 回归：/info 写 v3 键、驱逐删 v2 键，撤销后旧信息最长还能活一个 TTL
  const deleted: string[] = [];
  const originalDel = redis.del;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (redis as any).del = async (...keys: string[]) => {
    deleted.push(...keys);
    return keys.length;
  };
  try {
    await invalidateShareInfoCache('share-token-1');
  } finally {
    redis.del = originalDel;
  }

  const prefix = (process.env.REDIS_KEY_PREFIX || process.env.NODE_ENV || 'dev') + ':';
  assert.deepEqual(deleted, [`${prefix}cache:share:info:v3:share-token-1`]);
  assert.equal(
    deleted.some((key) => key.includes(':v2:')),
    false,
  );
});

test('shareInfoCacheKey carries a version prefix and separates tokens', () => {
  assert.match(shareInfoCacheKey('abc'), /^cache:share:info:v\d+:[^:]+$/);
  assert.notEqual(shareInfoCacheKey('abc'), shareInfoCacheKey('abcd'));
});

test('hasShareAccess lets a password-less share through and gates the rest on a valid token', () => {
  assert.equal(hasShareAccess('s1', null, undefined), true);
  assert.equal(hasShareAccess('s1', 'hash', undefined), false);
  assert.equal(hasShareAccess('s1', 'hash', 'not-a-token'), false);
  assert.equal(SHARE_ACCESS_TOKEN_TTL_MS > 0, true);
});

test.after(() => {
  if (reachable) redis.disconnect();
});
