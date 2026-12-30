import { createHash } from 'node:crypto';
import { redis } from './cache.js';

/** 同一邮箱失败 ≥ 此值后要求图形验证码（不锁号）：真用户输对验证码仍可登录，
 *  陌生人知道邮箱恶意输错密码锁不死账号，只会让该邮箱登录多一步验证码 */
export const LOGIN_CAPTCHA_AFTER_FAILS = 5;
/** 保底硬锁：要求验证码后仍持续失败到该值（验证码被 OCR/打码平台破解的迹象），
 *  临时锁号防爆破。阈值远高于验证码阈值——真人忘密码会走重置。管理端可手动解锁。 */
export const LOGIN_HARD_LOCK_FAILS = 30;
/** 硬锁定只按 IP 维度：防跨账号撞库 + 「用受害者邮箱错密码」的定向骚扰只会被
 *  攻击者自己的 IP 锁拦住，受害者从其他网络仍可正常登录。 */
export const LOGIN_IP_MAX_FAILS = 20;
/** 计数窗口：首次失败后 15 分钟自动清零 */
export const LOGIN_LOCK_SECONDS = 900;
export const LOGIN_UNKNOWN_IP = 'unknown';

const LOGIN_FAIL_PREFIX = 'login_fail:';
const LOGIN_FAIL_IP_PREFIX = 'login_fail_ip:';

// 邮箱经 SHA256（取前 24 hex）再进 Redis key 名——邮箱是用户可控字符串，
// key 名卫生与命名空间隔离都更好。解锁与计数必须用同一个函数算键，否则解锁删不到。
export function loginFailKey(email: string): string {
  const digest = createHash('sha256').update(email.trim().toLowerCase()).digest('hex').slice(0, 24);
  return `${LOGIN_FAIL_PREFIX}${digest}`;
}

export function loginIpKey(ip: string): string {
  return `${LOGIN_FAIL_IP_PREFIX}${ip}`;
}

export async function readLoginFailState(email: string, ip: string): Promise<{ emailFails: number; ipFails: number }> {
  const [emailValue, ipValue] = await redis.mget(loginFailKey(email), loginIpKey(ip));
  return { emailFails: Number(emailValue) || 0, ipFails: Number(ipValue) || 0 };
}

/** 验证码答错只计 IP、不计邮箱（真人手误不该加速阈值） */
export async function recordLoginFailureByIp(ip: string): Promise<number> {
  const key = loginIpKey(ip);
  const fails = await redis.incr(key);
  if (fails === 1) await redis.expire(key, LOGIN_LOCK_SECONDS);
  return fails;
}

export type LoginAdmission =
  | { kind: 'admitted'; emailFails: number; ipFails: number }
  | { kind: 'captcha-required' }
  | { kind: 'ip-locked' }
  | { kind: 'account-locked' };

/**
 * 登录准入：在同一脚本里给邮箱计数与 IP 计数各 +1，再按递增后的值判定。
 * 计数的含义是「已失败 + 校验中」，登录成功会清零——所以先占额度再校验密码：
 * 并发请求各自拿到递增后的序号，超过阈值的在进入密码校验之前就被挡下。
 * 先读后写的旧实现里，一批并发请求读到的都是旧计数，全部免验证码进入密码校验。
 * 未获准入的请求在脚本内把两个计数减回去，不占额度。
 */
const ADMIT_SCRIPT = `
local e = redis.call('INCR', KEYS[1])
if redis.call('PTTL', KEYS[1]) < 0 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
local i = redis.call('INCR', KEYS[2])
if redis.call('PTTL', KEYS[2]) < 0 then redis.call('EXPIRE', KEYS[2], ARGV[1]) end
local verdict = 1
if ARGV[2] == '0' and e > tonumber(ARGV[3]) then
  verdict = 0
elseif i > tonumber(ARGV[4]) then
  verdict = 2
elseif e > tonumber(ARGV[5]) then
  verdict = 3
end
if verdict ~= 1 then
  redis.call('DECR', KEYS[1])
  redis.call('DECR', KEYS[2])
end
return { verdict, e, i }
`;

export async function admitLoginAttempt(email: string, ip: string, captchaSolved: boolean): Promise<LoginAdmission> {
  const result = (await redis.eval(
    ADMIT_SCRIPT,
    2,
    loginFailKey(email),
    loginIpKey(ip),
    String(LOGIN_LOCK_SECONDS),
    captchaSolved ? '1' : '0',
    String(LOGIN_CAPTCHA_AFTER_FAILS),
    String(LOGIN_IP_MAX_FAILS),
    String(LOGIN_HARD_LOCK_FAILS),
  )) as [number, number, number];
  const [verdict, emailFails, ipFails] = result.map(Number);
  if (verdict === 0) return { kind: 'captcha-required' };
  if (verdict === 2) return { kind: 'ip-locked' };
  if (verdict === 3) return { kind: 'account-locked' };
  return { kind: 'admitted', emailFails, ipFails };
}

/** 已准入但没能走到密码校验（如系统繁忙直接回绝）：把占用的额度还回去 */
export async function releaseLoginAttempt(email: string, ip: string): Promise<void> {
  await redis.eval(
    `
    for index = 1, #KEYS do
      local current = tonumber(redis.call('GET', KEYS[index]) or '0')
      if current > 0 then redis.call('DECR', KEYS[index]) end
    end
    return 1
    `,
    2,
    loginFailKey(email),
    loginIpKey(ip),
  );
}

/** 登录成功：清空该邮箱与该 IP 的失败计数 */
export async function clearLoginFailures(email: string, ip: string): Promise<void> {
  await redis.del(loginFailKey(email), loginIpKey(ip));
}

/** 管理端解锁登录：清空该邮箱（及可选 IP）的登录失败计数，
 *  「账号已临时锁定」与 IP 锁立即解除，无需等 15 分钟计数窗口过期。 */
export async function clearLoginLockState(target: { email?: string; ip?: string }): Promise<void> {
  const keys: string[] = [];
  const email = target.email?.trim().toLowerCase();
  if (email) keys.push(loginFailKey(email));
  if (typeof target.ip === 'string' && target.ip.trim() && target.ip.length <= 64) {
    keys.push(loginIpKey(target.ip.trim()));
  }
  if (keys.length) await redis.del(...keys);
}
