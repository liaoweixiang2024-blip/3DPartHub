import { createHash, randomBytes } from 'node:crypto';
import svgCaptcha from 'svg-captcha';
import { redis } from './cache.js';

interface CaptchaResult {
  captchaId: string;
  captchaSvg: string;
}

/** 校验失败多少次后作废凭证。图形验证码与邮箱验证码都是 6 位，不设上限时
 *  10 分钟有效期内可以无限次穷举。 */
const VERIFY_MAX_ATTEMPTS = 5;

/**
 * 一次性凭证校验（图形验证码、邮箱验证码）：
 * 匹配 → 删除凭证与失败计数，返回 1；
 * 不匹配 → 失败计数 +1（与凭证同时过期），返回 0；
 * 失败达到上限 → 凭证作废，返回 -1。
 * 读、比较、计数、删除在一个脚本内原子完成，并发猜测也按次计数。
 */
const VERIFY_SCRIPT = `
local stored = redis.call("GET", KEYS[1])
if not stored then return 0 end
if stored == ARGV[1] then
  redis.call("DEL", KEYS[1], KEYS[2])
  return 1
end
local fails = redis.call("INCR", KEYS[2])
local ttl = redis.call("PTTL", KEYS[1])
if ttl > 0 then redis.call("PEXPIRE", KEYS[2], ttl) end
if fails >= tonumber(ARGV[2]) then
  redis.call("DEL", KEYS[1], KEYS[2])
  return -1
end
return 0
`;

type OneTimeCheck = 'ok' | 'wrong' | 'exhausted';

async function checkOneTimeValue(
  key: string,
  expected: string,
  maxAttempts = VERIFY_MAX_ATTEMPTS,
): Promise<OneTimeCheck> {
  const result = await redis.eval(VERIFY_SCRIPT, 2, key, `${key}:fails`, expected, String(maxAttempts));
  if (result === 1) return 'ok';
  if (result === -1) return 'exhausted';
  return 'wrong';
}

export async function generateCaptcha(ttlSeconds = 300): Promise<CaptchaResult> {
  const captcha = svgCaptcha.create({
    size: 6,
    noise: 5,
    color: true,
    background: '#f0f0f0',
    width: 150,
    height: 44,
    ignoreChars: 'o0il1',
  });

  const captchaId = `cap_${randomBytes(18).toString('base64url')}`;
  const key = `captcha:${captchaId}`;

  await redis.set(key, captcha.text.toLowerCase(), 'EX', Math.max(60, ttlSeconds));

  return { captchaId, captchaSvg: captcha.data };
}

export async function verifyCaptcha(captchaId: string, text: string): Promise<boolean> {
  const check = await checkOneTimeValue(`captcha:${captchaId}`, text.toLowerCase());
  return check === 'ok';
}

export async function checkRateLimit(key: string, ttlSeconds: number): Promise<boolean> {
  const result = await redis.set(key, '1', 'EX', Math.max(1, ttlSeconds), 'NX');
  return result === 'OK';
}

/** 邮箱不进键名：验证码主题（邮箱或带前缀的邮箱）取哈希后作键，Redis 里不留明文邮箱 */
function emailCodeKey(subject: string): string {
  const digest = createHash('sha256').update(subject.trim().toLowerCase()).digest('hex').slice(0, 40);
  return `email_code:${digest}`;
}

export async function storeEmailCode(subject: string, code: string, ttlSeconds = 600): Promise<void> {
  const key = emailCodeKey(subject);
  await redis.set(key, code, 'EX', Math.max(60, ttlSeconds));
  // 换发新码后失败计数归零，旧码的尝试次数不带过来
  await redis.del(`${key}:fails`);
}

export async function checkEmailCode(subject: string, code: string): Promise<OneTimeCheck> {
  return checkOneTimeValue(emailCodeKey(subject), code);
}

export async function verifyEmailCode(subject: string, code: string): Promise<boolean> {
  const check = await checkEmailCode(subject, code);
  return check === 'ok';
}

/** Store a single-use password-reset token mapping token → userId (TTL in seconds). */
export async function storePasswordResetToken(token: string, userId: string, ttlSeconds = 1800): Promise<void> {
  const key = `pwreset:${token}`;
  await redis.set(key, userId, 'EX', Math.max(60, ttlSeconds));
}

/**
 * Atomically consume a password-reset token (GET + DEL), returning the userId
 * or null if the token is missing/expired. Single-use by construction.
 */
export async function consumePasswordResetToken(token: string): Promise<string | null> {
  const key = `pwreset:${token}`;
  const result = await redis.eval(
    `local stored = redis.call("GET", KEYS[1])
     if not stored then return false end
     redis.call("DEL", KEYS[1])
     return stored`,
    1,
    key,
  );
  return result ? String(result) : null;
}

/** 作废某个验证码主题的当前验证码（发信失败时回收） */
export async function clearEmailCode(subject: string): Promise<void> {
  const key = emailCodeKey(subject);
  await redis.del(key, `${key}:fails`);
}
