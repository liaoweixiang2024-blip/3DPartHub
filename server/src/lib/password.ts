import bcrypt from 'bcryptjs';

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, 12);
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

/** 同时进行的密码校验上限。bcryptjs 的异步接口在主线程分片执行，来多少并发就占多少
 *  CPU；登录是未鉴权入口，超出上限的请求直接回绝，不排队也不校验。 */
const MAX_CONCURRENT_VERIFICATIONS = 4;
let activeVerifications = 0;

export class PasswordWorkBusyError extends Error {
  constructor() {
    super('Password verification capacity is saturated');
    this.name = 'PasswordWorkBusyError';
  }
}

export async function verifyPasswordLimited(password: string, hash: string): Promise<boolean> {
  if (activeVerifications >= MAX_CONCURRENT_VERIFICATIONS) throw new PasswordWorkBusyError();
  activeVerifications += 1;
  try {
    return await verifyPassword(password, hash);
  } finally {
    activeVerifications -= 1;
  }
}
