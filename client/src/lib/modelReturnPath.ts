const MODEL_DETAIL_RETURN_PATH_KEY = 'model_detail_return_path_v1';

export function isModelDetailPath(pathname: string) {
  return /^\/model\/[^/]+\/?$/.test(pathname);
}

function isControlCode(code: number) {
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
}

/** 站内路径白名单：以 / 开头，紧随的字符不得是斜杠、反斜杠、空白或控制字符（URL 解析会
 *  吃掉制表/换行，`/%09/evil.com` 于是变成协议相对地址 `//evil.com`），整体也不得含
 *  控制字符或反斜杠——否则浏览器/路由会当成外部 URL */
export function isSameSitePath(value: string): boolean {
  if (!value.startsWith('/')) return false;
  for (let index = 1; index < value.length; index += 1) {
    const char = value[index];
    if (char === '\\' || isControlCode(value.charCodeAt(index))) return false;
    if (index === 1 && (char === '/' || /\s/.test(char))) return false;
  }
  return true;
}

export function normalizeModelReturnPath(value?: string | null, currentPath = '') {
  if (!value) return null;
  try {
    const decoded = decodeURIComponent(value);
    if (!isSameSitePath(decoded)) return null;
    if (decoded === currentPath) return null;
    return decoded;
  } catch {
    if (!isSameSitePath(value) || value === currentPath) return null;
    return value;
  }
}

export function saveModelReturnPath(path: string) {
  if (typeof window === 'undefined') return;
  const normalized = normalizeModelReturnPath(path);
  if (!normalized) return;
  try {
    window.sessionStorage.setItem(MODEL_DETAIL_RETURN_PATH_KEY, normalized);
  } catch {
    // Ignore private browsing or storage quota failures.
  }
}

export function getModelReturnPath(currentPath = '') {
  if (typeof window === 'undefined') return null;
  try {
    return normalizeModelReturnPath(window.sessionStorage.getItem(MODEL_DETAIL_RETURN_PATH_KEY), currentPath);
  } catch {
    return null;
  }
}
