import axios, { type AxiosError } from 'axios';
import { i18n } from '../i18n';

type ErrorToastType = 'error' | 'info';
type ErrorNotifier = (message: string, type?: ErrorToastType) => void;

let notifier: ErrorNotifier | null = null;
const recentMessages = new Map<string, number>();
const DEDUPE_MS = 2500;

export function setGlobalErrorNotifier(next: ErrorNotifier | null) {
  notifier = next;
}

function normalizeMessage(message: string) {
  return message.replace(/\s+/g, ' ').trim();
}

// iOS/WebKit 对跨域或被脱敏的错误只报 "Script error."（无任何细节）。
// 直接把这句原文弹给用户毫无意义，换成友好文案。
const MUTED_SCRIPT_ERROR_RE = /^script error\.?$/i;

function isMutedScriptError(message: string) {
  return MUTED_SCRIPT_ERROR_RE.test(normalizeMessage(message));
}

function shouldSkipMessage(message: string) {
  const normalized = normalizeMessage(message);
  if (!normalized) return true;

  const now = Date.now();
  const last = recentMessages.get(normalized) || 0;
  recentMessages.set(normalized, now);

  for (const [key, time] of recentMessages) {
    if (now - time > DEDUPE_MS * 2) recentMessages.delete(key);
  }

  return now - last < DEDUPE_MS;
}

function isMessageObject(value: unknown): value is { message?: string; detail?: string; error?: string } {
  return !!value && typeof value === 'object';
}

function getResponseMessage(data: unknown) {
  if (typeof data === 'string' && data.trim()) return data;
  if (isMessageObject(data)) {
    if (data.message) return data.message;
    if (data.detail) return data.detail;
    if (data.error) return data.error;
  }
  return '';
}

function getHeaderValue(headers: unknown, name: string) {
  if (!headers || typeof headers !== 'object') return '';

  const maybeHeaders = headers as {
    get?: (headerName: string) => unknown;
    [key: string]: unknown;
  };

  const fromGet = maybeHeaders.get?.(name);
  const rawValue = fromGet ?? maybeHeaders[name] ?? maybeHeaders[name.toLowerCase()];
  if (Array.isArray(rawValue)) return String(rawValue[0] || '');
  if (rawValue == null) return '';
  return String(rawValue);
}

function parseRetrySeconds(value: string) {
  if (!value.trim()) return null;

  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) return Math.ceil(numeric);

  const timestamp = Date.parse(value);
  if (!Number.isNaN(timestamp)) {
    const seconds = Math.ceil((timestamp - Date.now()) / 1000);
    if (seconds > 0) return seconds;
  }

  return null;
}

function tToast(key: string, fallback: string, options?: Record<string, unknown>) {
  if (!i18n.isInitialized) return fallback;
  return String(i18n.t(`toast.${key}`, { defaultValue: fallback, ...options }));
}

function formatRetryWait(seconds: number) {
  const normalizedSeconds = Math.max(1, Math.ceil(seconds));
  if (normalizedSeconds > 60) {
    return tToast('retryMinutes', `${Math.ceil(normalizedSeconds / 60)} minutes`, {
      count: Math.ceil(normalizedSeconds / 60),
    });
  }
  return tToast('retrySeconds', `${normalizedSeconds} seconds`, { count: normalizedSeconds });
}

function stripRetryText(message: string) {
  // 后端文案可能是「请15分钟后重试」或「请稍后再试」——都剥掉，避免与前端拼的
  // 「请 {{time}}后再试」叠成「……请15分钟后重试，请 14 分钟后再试」
  return message
    .replace(/[，,]?\s*请(?:稍后|\d+\s*秒后|\d+\s*分钟后)[再重]试\s*$/, '')
    .replace(/[，,]?\s*请(?:稍后|\d+\s*秒后|\d+\s*分钟后)[再重]试(?=[，,。])/g, '')
    .trim();
}

export function isRateLimitError(error: unknown): error is AxiosError {
  return axios.isAxiosError(error) && error.response?.status === 429;
}

/** 浏览门槛 401（匿名访问被「需登录浏览」拦截，模型/选型/模型预览三处）。
 *  唯一正确的承接是页面级锁屏/登录引导（BrowseLoginLock），弹错误 toast 只会和锁屏重复打扰。 */
export function isBrowseLoginRequiredError(error: unknown): boolean {
  if (!axios.isAxiosError(error) || error.response?.status !== 401) return false;
  const data = error.response.data as { code?: unknown; detail?: unknown } | undefined;
  if (!data || typeof data !== 'object') return false;
  return (
    data.code === 'LOGIN_REQUIRED_BROWSE' ||
    data.detail === '需要登录后才能浏览模型' ||
    data.detail === '需要登录后才能浏览选型' ||
    data.detail === '需要登录后才能查看模型预览'
  );
}

/** client.ts 令牌刷新链路（refresh 失败/超时）创建的「会话不可恢复」错误。
 *  它不是 axios 错误——此前各静默漏斗（isSessionExpiredError 只认 axios 401）认不出它，
 *  未登录访客碰到需登录接口时会弹英文 "Session expired" 原文，看着像错误代码。 */
export class SessionExpiredError extends Error {
  constructor() {
    super(tToast('sessionExpired', '登录状态已过期，请重新登录'));
    this.name = 'SessionExpiredError';
  }
}

/** 会话过期 401（或刷新链路的 SessionExpiredError）：client.ts 拦截器已统一承接
 *  （登出 + 跳登录页，不弹错误 toast）；匿名场景无会话可跳，由页面级登录引导承接。
 *  SWR 全局 onError 等兜底漏斗对这类错误静默，避免闪一条「登录状态已过期」/英文原文。 */
export function isSessionExpiredError(error: unknown): boolean {
  if (error instanceof SessionExpiredError) return true;
  return axios.isAxiosError(error) && error.response?.status === 401 && !isBrowseLoginRequiredError(error);
}

export function getRateLimitRetrySeconds(error: unknown) {
  if (!isRateLimitError(error)) return null;

  const retryAfter = getHeaderValue(error.response?.headers, 'retry-after');
  const retryAfterSeconds = parseRetrySeconds(retryAfter);
  if (retryAfterSeconds) return retryAfterSeconds;

  const resetAfter = getHeaderValue(error.response?.headers, 'ratelimit-reset');
  return parseRetrySeconds(resetAfter);
}

export function getRateLimitErrorMessage(error: unknown) {
  const fallback = tToast('rateLimit', 'Too many requests. Please try again later');
  if (!isRateLimitError(error)) return fallback;

  const serverMessage = getResponseMessage(error.response?.data);
  const retrySeconds = getRateLimitRetrySeconds(error);
  if (!retrySeconds) return toDisplayableErrorText(serverMessage, fallback);

  const baseMessage =
    stripRetryText(toDisplayableErrorText(serverMessage, tToast('rateLimitBase', 'Too many requests'))) || fallback;
  return tToast('rateLimitWithWait', `${baseMessage}. Please try again after ${formatRetryWait(retrySeconds)}`, {
    message: baseMessage,
    time: formatRetryWait(retrySeconds),
  });
}

function statusText(status: number | undefined): string | null {
  if (status === undefined) return null;
  if (status === 401) return tToast('sessionExpired', 'Your session has expired. Please log in again');
  if (status === 403) return tToast('permissionDenied', 'You do not have permission to perform this action');
  if (status === 404) return tToast('resourceNotFound', 'The requested resource does not exist');
  if (status === 413) return tToast('uploadTooLarge', 'Uploaded content is too large');
  if (status >= 502) return tToast('serviceUnavailable', 'Service is temporarily unavailable. Please try again later');
  if (status >= 500) return tToast('serverError', 'Server error. Please try again later');
  return null;
}

/** 状态码对应的用户文案；没有固定文案的状态（400/409/422 等业务校验）回落到调用方的 fallback */
export function httpStatusText(status: number | null | undefined, fallback: string): string {
  return statusText(status ?? undefined) ?? fallback;
}

/** 已知冗长/技术性的服务端报错 → 一句话友好提示。
 *  命中规则的原始文案保留在 console（[server-error] 前缀），便于排查。 */
const VERBOSE_SERVER_MESSAGE_RULES: Array<{ re: RegExp; textKey: string; text: string }> = [
  {
    // 转换子进程 OOM / 内存不足：服务端附带信号名、源文件大小、容器配额、调参建议等诊断信息
    re: /heap out of memory|SIGABRT|SIGSEGV|SIGKILL|OOM|内存不足|内存配额|转换子进程异常退出/i,
    textKey: 'netMisc.errorServerOom',
    text: '服务器内存不足，转换失败：大文件请拆分上传，或联系管理员调大服务器内存配置',
  },
  {
    // 上传体积超限（nginx / express body 限制返回的原文）
    re: /payload too large|entity too large|request entity|multererror/i,
    textKey: 'netMisc.errorUploadTooLarge',
    text: '文件过大，超出服务器上传限制',
  },
  {
    // Prisma 内部错误原文（Invalid `prisma.xxx()` …）对用户无意义
    re: /Invalid `prisma\.|prismaclientvalidationerror|prisma client/i,
    textKey: 'netMisc.errorDataService',
    text: '数据服务异常，请稍后重试；持续出现请联系管理员',
  },
];

/** 服务端原始报错简化：规则映射 → 剥 HTML 错误页/换行堆栈 → 超长截断到首句 */
function simplifyServerMessage(raw: string): string {
  const original = raw.trim();
  if (!original) return original;
  // 原始完整文案进 console，弹窗只给简短版
  console.info('[server-error]', original);

  // nginx / 网关错误页是整页 HTML，先剥标签
  const stripped = /<[a-z!]/i.test(original)
    ? original
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
    : original;

  const rule = VERBOSE_SERVER_MESSAGE_RULES.find((item) => item.re.test(stripped));
  if (rule) return i18n.isInitialized ? String(i18n.t(rule.textKey, { defaultValue: rule.text })) : rule.text;

  // 兜底：只取第一行（去掉换行携带的堆栈/元信息），超长时截到首个句读或 60 字
  let brief = stripped.split(/\r?\n/)[0].trim();
  if (brief.length > 80) {
    const sentence = brief.match(/^[^。；;！!]{1,60}[。；;！!]/);
    brief = sentence ? sentence[0] : `${brief.slice(0, 60)}…`;
  }
  return brief || original;
}

// 网关 / 防火墙 / 容器 nginx 自己生成的整页 HTML 错误页（502 Bad Gateway、504 Gateway Time-out 等）
const HTML_DOCUMENT_RE = /<!doctype\s+html|<html[\s>]|<head[\s>]|<body[\s>]|<title[\s>]|<h1[\s>]|<center[\s>]/i;

// 「像代码」的报错原文：HTTP 状态行、网关签名、JS 异常类名、堆栈、errno、数据库与压缩包解析报错。
// 业务提示是人话，不会命中这些片段；命中一律换成 fallback——界面上出现这些看着就像 bug。
const TECHNICAL_MESSAGE_RES = [
  /\b[45]\d{2}\s*(?:Bad Request|Unauthorized|Forbidden|Not Found|Method Not Allowed|Request Time-?out|Payload Too Large|Request Entity Too Large|URI Too Long|Unsupported Media Type|Unprocessable Entity|Too Many Requests|Internal Server Error|Not Implemented|Bad Gateway|Service (?:Temporarily )?Unavailable|Gateway Time-?out|Insufficient Storage)\b/i,
  /^\s*(?:[45]\d{2}\s*)?(?:bad request|unauthorized|forbidden|not found|method not allowed|request time-?out|payload too large|request entity too large|uri too long|unsupported media type|unprocessable entity|too many requests|internal server error|not implemented|bad gateway|service (?:temporarily )?unavailable|gateway time-?out|insufficient storage)\s*$/i,
  /\bHTTP(?:\/[\d.]+)?\s*[45]\d{2}\b/i,
  /^\s*[45]\d{2}\s*$/,
  /\b(?:nginx|openresty|apache|cloudflare|bt[- ]?waf)\b/i,
  /\b\w*(?:Error|Exception)\b/,
  /Cannot read propert|is not a function|is not defined|is not iterable|Unexpected (?:token|end of (?:JSON|input))|Invalid or unexpected token/i,
  /\[object \w+\]|^(?:undefined|null)$/,
  /assertion failed|aborted\(|runtimeerror|webassembly|\bwasm\b/i,
  /^\s*at\s+.+:\d+:\d+\)?\s*$/m,
  /\b[\w./@-]+\.(?:ts|tsx|js|mjs|cjs|jsx):\d+(?::\d+)?\b/,
  /\bnode:(?:internal|modules)\/|\bwebpack-internal:\/\//,
  /\bE(?:CONNRESET|CONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|EACCES|ENOSPC|ENOENT|ENETUNREACH|EHOSTUNREACH|EPROTO)\b/,
  /^(?:Failed to fetch|Load failed|NetworkError when attempting to fetch resource\.?|Network request failed|Network Error)$/i,
  /timeout of \d+ms exceeded|Request failed with status code|ERR_NETWORK|ERR_BAD_RESPONSE|ERR_BAD_REQUEST|ECONNABORTED|cross-?origin|\bCORS\b/i,
  /\bprisma\b|\bpsql\b|\bpostgres(?:ql)?\b|\bSQL\b|connection pool|too many connections|Timed out fetching a new connection|server closed the connection unexpectedly|relation "[\w.]+" does not exist|column "[\w.]+"|syntax error at or near|invalid input syntax/i,
  /central directory|corrupt(?:ed)? zip|invalid (?:zip|xlsx|csv)|not a zip/i,
  /\bprocess\.env\b|\bSIG(?:KILL|TERM|SEGV|ABRT|BUS|FPE|ILL)\b|\bexit(?:ed)? (?:with )?(?:code|status) \d+/i,
];

function looksTechnical(text: string) {
  return TECHNICAL_MESSAGE_RES.some((re) => re.test(text));
}

// 只有本文件与下载模块自己抛的 Error 才可能带用户文案；其余带类名的（TypeError/DOMException/第三方库）一律不看原文
const USER_FACING_ERROR_NAMES = new Set(['Error', 'SessionExpiredError', 'DownloadAuthRequiredError']);

// 中文/日文/韩文界面下纯 ASCII 的报错只可能是英文开发字符串（服务端英文兜底、第三方库、浏览器异常）。
// 英/德界面无法按文字区分，只靠上面的「像代码」判定。
function isCjkUiLanguage() {
  return /^(?:zh|ja|ko)(?:-|$)/i.test(i18n.language || '');
}

/** 把任意来源的报错原文变成可直接展示的文字：不像人话的一律换成 fallback */
export function toDisplayableErrorText(raw: unknown, fallback: string, errorName?: string): string {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  if (errorName && !USER_FACING_ERROR_NAMES.has(errorName)) return fallback;
  if (HTML_DOCUMENT_RE.test(raw)) return fallback;
  const simplified = simplifyServerMessage(raw);
  if (looksTechnical(simplified)) return fallback;
  if (isCjkUiLanguage() && !/[^ -~]/.test(simplified)) return fallback;
  return simplified;
}

/** 不经 axios 的请求（fetch / XHR）拿到非 2xx 响应时，换成可展示的报错文字 */
export function httpErrorMessage(status: number, body: unknown, fallback: string): string {
  const statusFallback = httpStatusText(status, fallback);
  let payload: unknown = body;
  if (typeof body === 'string') {
    try {
      payload = JSON.parse(body);
    } catch {
      // 非 JSON 响应体（HTML 错误页 / 纯文本）按原文走过滤
    }
  }
  const message = getResponseMessage(payload);
  return message ? toDisplayableErrorText(message, statusFallback) : statusFallback;
}

export function getErrorMessage(error: unknown, fallback?: string): string {
  const defaultFallback = fallback || tToast('operationFailed', 'Operation failed. Please try again later');

  // 被浏览器脱敏的错误（典型：iOS 点系统分享面板后 WebGL 上下文恢复时抛错）
  // 只有 "Script error." 一句原文，换成通用兜底文案而不是弹英文术语
  if (typeof error === 'string' && isMutedScriptError(error)) return defaultFallback;
  if (axios.isAxiosError(error)) {
    const status = error.response?.status;

    if (status === 429) return getRateLimitErrorMessage(error);
    if (axios.isCancel(error)) return defaultFallback;
    if (error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT') {
      return tToast('requestTimeout', 'The request timed out. Please try again later');
    }
    if (!error.response || status === 0 || error.code === 'ERR_NETWORK') {
      return tToast('networkFailed', 'Network connection failed. Check the server or network');
    }

    const statusFallback = httpStatusText(status, defaultFallback);
    const responseMessage = getResponseMessage(error.response?.data);
    // 服务端文案：是人话才展示（整页 HTML 错误页 / 状态行 / 英文开发原文换成按状态码的固定文案）
    if (responseMessage) return toDisplayableErrorText(responseMessage, statusFallback);
    return statusFallback;
  }

  if (error instanceof Error && error.message) {
    if (isMutedScriptError(error.message)) return defaultFallback;
    return toDisplayableErrorText(error.message, defaultFallback, error.name);
  }
  if (typeof error === 'string' && error.trim()) return toDisplayableErrorText(error, defaultFallback);

  return defaultFallback;
}

/** 判断「原始错误」（未经 getErrorMessage 转换）是否为浏览器脱敏的 Script error */
function isMutedScriptErrorValue(error: unknown): boolean {
  if (typeof error === 'string') return isMutedScriptError(error);
  if (error instanceof Error) return isMutedScriptError(error.message);
  return false;
}

/** 主动取消的请求（fetch / axios abort）：不是故障，不该弹提示 */
function isAbortError(error: unknown): boolean {
  if (axios.isCancel(error)) return true;
  return !!error && typeof error === 'object' && (error as { name?: unknown }).name === 'AbortError';
}

export function notifyGlobalError(error: unknown, fallback?: string, type: ErrorToastType = 'error') {
  // 浏览门槛 401 静默：client.ts 拦截器已静默拒绝，这里兜住其余漏斗
  // （SWR 全局 onError / unhandledrejection），由页面锁屏统一承接，不再弹右上角 toast
  if (isBrowseLoginRequiredError(error)) return;

  // 会话过期/未登录吃到的 401 也静默：client.ts 拦截器统一承接（跳登录页），
  // 匿名场景由页面级登录引导承接——不弹 toast，否则会闪英文 "Session expired" 原文
  if (isSessionExpiredError(error)) return;

  if (isAbortError(error)) return;

  // 脱敏错误对用户是噪音（用户无法据此做任何事），静默吞掉不上 toast。
  // 典型场景：iOS Safari 点系统分享/添加主屏幕 → 页面挂起恢复时 WebGL 抛错。
  // 注意：必须在「原始错误」上判断——getErrorMessage 会把 Script error 替换成
  // fallback 文案（如「页面运行出错」），替换后的文案永远匹配不上脱敏判断。
  if (isMutedScriptErrorValue(error)) return;

  const message = getErrorMessage(error, fallback);
  if (shouldSkipMessage(message)) return;

  if (notifier) {
    notifier(message, type);
    return;
  }

  if (import.meta.env.DEV) console.error(message, error);
}
