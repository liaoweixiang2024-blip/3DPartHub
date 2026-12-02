import { i18n, normalizeLocale } from '../i18n';
import { isSafeUrl } from './sanitizeHtml';

function isIosLikeDevice() {
  const platform = navigator.platform || '';
  const userAgent = navigator.userAgent || '';
  return /iPad|iPhone|iPod/.test(userAgent) || (platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function isStandaloneApp() {
  const standaloneNavigator = navigator as Navigator & { standalone?: boolean };
  return Boolean(
    standaloneNavigator.standalone ||
    window.matchMedia?.('(display-mode: standalone)').matches ||
    window.matchMedia?.('(display-mode: fullscreen)').matches,
  );
}

function isWeChatBrowser() {
  return /MicroMessenger/i.test(navigator.userAgent || '');
}

function isMobileLikeBrowser() {
  const userAgent = navigator.userAgent || '';
  return /Android|iPhone|iPad|iPod|Mobile/i.test(userAgent) || navigator.maxTouchPoints > 1;
}

/** 安卓厂商浏览器内核普遍不带 PDF 渲染插件（U4/小米/华为/OPPO/vivo/微信 X5；
 *  Chrome 安卓在国内无 Google 预览服务也只会下载）——inline PDF 直接导航白屏，
 *  统一分流到站内 pdf.js 查看器（纯 canvas 渲染，不依赖内核能力）。 */
function isAndroidLikeBrowser() {
  return /Android/i.test(navigator.userAgent || '') && isMobileLikeBrowser();
}

/** UC 系浏览器（UCBrowser/UCWeb/夸克，安卓与 iOS 双端，UA 带品牌标识）。
 *  其文件处理管线对陌生扩展名（.step 等 CAD 格式）一律弹「打开失败 UC不支持打开
 *  该文件」且不落盘——安卓拦远端 URL 与本地 blob 交付；iOS 拦 <a download>，
 *  且把 WebKit 内嵌 PDF 渲染也关了（图纸查看直接白屏，尽管内核本可渲染）。 */
export function isUcLikeBrowser() {
  return /UCBrowser|UCWeb|Quark/i.test(navigator.userAgent || '');
}

function isIosUcLikeBrowser() {
  return isIosLikeDevice() && isUcLikeBrowser();
}

/** 需要 pdf.js 站内查看器的平台：安卓全量 + iOS 上的 UC 系（其 WebKit 的
 *  内嵌 PDF 被浏览器自己关掉了）。Safari/Chrome iOS 与桌面原生渲染正常。 */
export function needsInAppPdfViewer() {
  return isAndroidLikeBrowser() || isIosUcLikeBrowser();
}

/** UC 系下载器「认识」的常规文件类型——这些走原生下载没问题（实测 iOS UC 下载 PDF
 *  正常弹下载选择框）。CAD/三维等陌生扩展名才会被弹「打开失败 UC不支持打开该文件」
 *  拒收，需要页内管线兜底。无扩展名（调用方未传）按常规类型放行，避免误伤图纸/打包链路。 */
const VENDOR_FRIENDLY_FILE_EXT = new Set([
  'pdf',
  'zip',
  'rar',
  '7z',
  'gz',
  'jpg',
  'jpeg',
  'png',
  'gif',
  'webp',
  'svg',
  'txt',
  'csv',
  'md',
  'doc',
  'docx',
  'xls',
  'xlsx',
  'ppt',
  'pptx',
  'mp3',
  'mp4',
  'mov',
  'apk',
]);

function isVendorUnfamiliarFile(fileName = '') {
  const ext = (
    fileName
      .split('#')[0]
      .split('?')[0]
      .match(/\.([a-z0-9]+)\s*$/i)?.[1] || ''
  ).toLowerCase();
  if (!ext) return false;
  return !VENDOR_FRIENDLY_FILE_EXT.has(ext);
}

/** 厂商浏览器的「页内取流」下载模式：安卓全量（厂商下载器对附件 URL 各有各的坑，
 *  页内取流顺带获得 Range 断点续传，跨洋抖动链路存活率高）；iOS UC 系只拦其下载器
 *  拒收的陌生扩展名（.step 等 CAD）——PDF/zip 等它认识的类型维持原生下载（v6.2.5 曾
 *  全量拦截，结果把一直正常的 PDF 下载也拖坏了）。微信已有专属 blob 分支，不重复计入；
 *  桌面与 iOS Safari/Chrome 维持浏览器原生下载。 */
export function shouldUseVendorBlobDownload(fileName = '') {
  if (isWeChatBrowser()) return false;
  if (isAndroidLikeBrowser()) return true;
  return isIosUcLikeBrowser() && isVendorUnfamiliarFile(fileName);
}

function shouldIsolateDownloadNavigation() {
  return isIosLikeDevice() && isStandaloneApp();
}

/** 移动端主屏应用（iOS/Android）下载统一走「分享/保存」操作卡：
 *  iOS PWA 是技术必需（无下载管理器，直接下载会挂起）；Android PWA 是产品选择——
 *  一步直达系统分享面板（可直接发微信等），「直接下载」仍保留为卡片按钮。
 *  微信内置浏览器排除（window.open 受限，走 blob+share 兜底链）。 */
function shouldUseShareTargetDownload() {
  return isStandaloneApp() && isMobileLikeBrowser() && !isWeChatBrowser();
}

function shouldUseBlobDownloadNavigation(fileName = '') {
  return (
    shouldIsolateDownloadNavigation() ||
    shouldUseShareTargetDownload() ||
    (isWeChatBrowser() && isMobileLikeBrowser()) ||
    shouldUseVendorBlobDownload(fileName)
  );
}

export function shouldUseIsolatedBrowserDownload() {
  // 批量打包下载与单文件下载保持同一分流：移动端主屏应用走 blob+操作卡，浏览器走原生下载
  return shouldIsolateDownloadNavigation() || shouldUseShareTargetDownload();
}

type PreparedDownloadWindow = Window | null | undefined;

type DownloadRequestOptions = {
  method?: 'GET' | 'POST';
  headers?: HeadersInit;
  body?: BodyInit | null;
  credentials?: RequestCredentials;
  fileName?: string;
  /** 仅用于厂商分流门控的文件名提示（调用方拿不到真实名时传合成名即可，如
   *  "model.step"）；不参与最终落盘命名——命名仍以 Content-Disposition 为准。 */
  gateFileName?: string;
  preparedWindow?: PreparedDownloadWindow;
};

type BrowserDocumentOptions = {
  title?: string;
  fallbackUrl?: string;
  preparedWindow?: PreparedDownloadWindow;
  /** 声明目标为 PDF：安卓内核无 PDF 渲染能力时改走站内 pdf.js 查看器（/pdf-viewer） */
  pdf?: boolean;
};

function tDownload(key: string, fallback: string, values?: Record<string, unknown>) {
  if (!i18n.isInitialized) return fallback;
  return String(i18n.t(key, { defaultValue: fallback, ...values }));
}

function currentDocumentLang() {
  const locale = normalizeLocale(i18n.language);
  if (locale === 'en-US') return 'en';
  if (locale === 'zh-TW') return 'zh-TW';
  if (locale === 'ja-JP') return 'ja';
  if (locale === 'ko-KR') return 'ko';
  if (locale === 'de-DE') return 'de';
  return 'zh-CN';
}

function currentBrowserPath() {
  return `${window.location.pathname}${window.location.search}${window.location.hash}` || '/';
}

function escapeHtml(value: string) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function jsonForInlineScript(value: string) {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

function buildDownloadWindowHtml(message = tDownload('browserDownload.preparingDownload', '正在准备下载...')) {
  const safeMessage = escapeHtml(message);
  const exitLabel = escapeHtml(tDownload('browserDownload.exit', '退出'));
  return `<!doctype html><html lang="${currentDocumentLang()}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>${safeMessage}</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f7f8fa;color:#1d1b20;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}.exit{position:fixed;top:calc(env(safe-area-inset-top,0px) + 12px);left:12px;height:36px;border:0;border-radius:18px;background:#111827;color:#fff;padding:0 14px;font-size:14px;font-weight:600}.box{max-width:280px;padding:20px;text-align:center}.spinner{width:28px;height:28px;margin:0 auto 14px;border:3px solid rgba(0,0,0,.12);border-top-color:#2563eb;border-radius:50%;animation:spin 1s linear infinite}@keyframes spin{to{transform:rotate(360deg)}}p{margin:0;font-size:14px;line-height:1.6;color:#555}</style></head><body><button class="exit" onclick="window.close()">${exitLabel}</button><div class="box"><div class="spinner"></div><p>${safeMessage}</p></div></body></html>`;
}

function buildDocumentViewerHtml(href: string, options: BrowserDocumentOptions = {}) {
  const title = escapeHtml(options.title || tDownload('browserDownload.filePreview', '文件预览'));
  const safeHref = escapeHtml(href);
  const fallbackUrl = options.fallbackUrl || '/';
  const exitLabel = escapeHtml(tDownload('browserDownload.exit', '退出'));
  const openLabel = escapeHtml(tDownload('browserDownload.open', '打开'));
  const fallbackText = escapeHtml(
    tDownload('browserDownload.documentFallback', '如果图纸没有显示，点右上角“打开”；完成后点左上角“退出”。'),
  );
  return `<!doctype html><html lang="${currentDocumentLang()}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>${title}</title><style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#111827;color:#f9fafb;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}.bar{height:calc(52px + env(safe-area-inset-top,0px));padding:env(safe-area-inset-top,0px) 12px 0;display:flex;align-items:center;gap:10px;background:#111827;border-bottom:1px solid rgba(255,255,255,.1);box-sizing:border-box}.exit,.open{height:36px;border:0;border-radius:18px;padding:0 14px;font-size:14px;font-weight:700;text-decoration:none;display:inline-flex;align-items:center;justify-content:center}.exit{background:#fff;color:#111827}.open{margin-left:auto;background:rgba(255,255,255,.12);color:#fff}.title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:14px;font-weight:700}.viewer{display:block;width:100%;height:calc(100% - 52px - env(safe-area-inset-top,0px));border:0;background:#f3f4f6}.fallback{position:fixed;left:16px;right:16px;bottom:calc(env(safe-area-inset-bottom,0px) + 16px);padding:10px 12px;border-radius:12px;background:rgba(17,24,39,.82);backdrop-filter:blur(12px);font-size:12px;line-height:1.5;color:#d1d5db}</style></head><body><div class="bar"><button class="exit" id="exitButton" type="button">${exitLabel}</button><div class="title">${title}</div><a class="open" href="${safeHref}" target="_self" referrerpolicy="no-referrer">${openLabel}</a></div><iframe class="viewer" src="${safeHref}" title="${title}" referrerpolicy="no-referrer"></iframe><div class="fallback">${fallbackText}</div><script>const fallbackUrl=${jsonForInlineScript(
    fallbackUrl,
  )};document.getElementById('exitButton').addEventListener('click',function(){try{window.close()}catch(e){}setTimeout(function(){if(!window.closed)location.href=fallbackUrl},80)})</script></body></html>`;
}

function updatePreparedWindow(win: PreparedDownloadWindow, message: string) {
  if (!win || win.closed) return;
  try {
    win.document.open();
    win.document.write(buildDownloadWindowHtml(message));
    win.document.close();
  } catch {
    // Cross-context windows may not expose document writes; navigation fallback still works.
  }
}

function closePreparedWindow(win: PreparedDownloadWindow) {
  if (!win || win.closed) return;
  try {
    win.close();
  } catch {
    // Nothing useful to do if the browser refuses to close it.
  }
}

function openPreparedDownloadWindow(fileName = ''): PreparedDownloadWindow {
  // iOS UC 系：window.open('', '_blank') 会把页面劫持成空白标签且内容写不进去
  // （2026-12-01 iPhone UC 实测：下载一触发整页跳空白，进度浮层从未渲染）。
  // 进度与操作卡改由页内浮层承担（presentVendorDownloadOverlay）。
  if (isIosUcLikeBrowser()) return null;
  if (!shouldIsolateDownloadNavigation() && !shouldUseShareTargetDownload() && !shouldUseVendorBlobDownload(fileName)) {
    return null;
  }
  const win = window.open('', '_blank');
  if (win) {
    try {
      win.opener = null;
    } catch {
      // Some browsers expose opener as readonly for isolated contexts.
    }
    updatePreparedWindow(win, tDownload('browserDownload.preparingDownload', '正在准备下载...'));
  }
  return win;
}

export function prepareBrowserDownload(): PreparedDownloadWindow {
  return openPreparedDownloadWindow();
}

export function prepareBrowserDocument(
  message = tDownload('browserDownload.openingFile', '正在打开文件...'),
): PreparedDownloadWindow {
  // iOS UC 系同上：不开窗，改当前页直接导航到目标（图纸会落站内 pdf.js 查看器）
  if (isIosUcLikeBrowser()) return null;
  const win = window.open('', '_blank');
  if (win) {
    try {
      win.opener = null;
    } catch {
      // Some browsers expose opener as readonly for isolated contexts.
    }
    updatePreparedWindow(win, message);
  }
  return win;
}

export function cancelPreparedBrowserDownload(win: PreparedDownloadWindow) {
  closePreparedWindow(win);
}

function parseContentDispositionFileName(disposition: string | null): string {
  if (!disposition) return '';

  const utf8Match = disposition.match(/filename\*=UTF-8''([^;\n]+)/i);
  if (utf8Match?.[1]) {
    try {
      return decodeURIComponent(utf8Match[1].trim().replace(/^"|"$/g, ''));
    } catch {
      return utf8Match[1].trim().replace(/^"|"$/g, '');
    }
  }

  const plainMatch = disposition.match(/filename="?([^";\n]+)"?/i);
  return plainMatch?.[1]?.trim() || '';
}

function sanitizeFileName(fileName: string) {
  const cleaned = Array.from(fileName || 'download')
    .map((char) => {
      const code = char.charCodeAt(0);
      return code <= 31 || /[<>:"/\\|?*]/.test(char) ? '_' : char;
    })
    .join('')
    .trim();
  return cleaned || 'download';
}

/** 跨 window 的异常对象不满足 instanceof DOMException，只能按 name 判断（分享取消等）。 */
function isAbortErrorLike(error: unknown) {
  return Boolean(error) && (error as { name?: string }).name === 'AbortError';
}

function formatFileSize(bytes: number) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const rounded = unit === 0 || value >= 10 ? Math.round(value) : Number(value.toFixed(1));
  return `${rounded} ${units[unit]}`;
}

async function shareBlobFile(blob: Blob, fileName: string) {
  if (typeof File === 'undefined') return false;
  const file = new File([blob], sanitizeFileName(fileName), {
    type: blob.type || 'application/octet-stream',
  });
  const sharePayload = { files: [file], title: file.name };
  const canShareFiles =
    typeof navigator.share === 'function' &&
    typeof navigator.canShare === 'function' &&
    navigator.canShare(sharePayload);
  if (!canShareFiles) return false;
  await navigator.share(sharePayload);
  return true;
}

/**
 * iOS 主屏 WebApp 内的分享面板只能在「聚焦窗口」里可靠弹出：旧实现先开浮层（浮层抢走焦点），
 * 再从失焦的主窗口调用 navigator.share，会静默挂起（面板不弹、Promise 永不 settle），
 * 表现为卡死在“请选择存储到文件…”提示页。此页把浮层本身渲染成保存/分享操作页，
 * 分享调用改在该聚焦窗口内先自动尝试一次，失败/挂起时用户仍可点按钮手动触发（手势+聚焦，最可靠）。
 */
function buildShareTargetHtml(fileName: string, fileSize: number, androidLike = false) {
  const name = escapeHtml(fileName || 'download');
  const size = escapeHtml(formatFileSize(fileSize));
  // iOS 分享面板有「存储到文件」接收方；安卓面板没有——文案按平台区分，避免误导
  const hint = escapeHtml(
    androidLike
      ? tDownload('browserDownload.chooseShareTargetAndroid', '选择分享目标发送文件，或点“直接下载”保存到手机')
      : tDownload('browserDownload.chooseShareTarget', '请选择“存储到文件”或分享目标'),
  );
  const saveLabel = escapeHtml(
    androidLike
      ? tDownload('browserDownload.shareFile', '分享')
      : tDownload('browserDownload.saveOrShare', '保存到文件 / 分享'),
  );
  const directLabel = escapeHtml(tDownload('browserDownload.directDownload', '直接下载'));
  const failText = escapeHtml(tDownload('browserDownload.shareFailed', '无法打开分享面板，请点“直接下载”重试'));
  const exitLabel = escapeHtml(tDownload('browserDownload.exit', '退出'));
  return `<!doctype html><html lang="${currentDocumentLang()}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>${name}</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f7f8fa;color:#1d1b20;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}.exit{position:fixed;top:calc(env(safe-area-inset-top,0px) + 12px);left:12px;height:36px;border:0;border-radius:18px;background:#111827;color:#fff;padding:0 14px;font-size:14px;font-weight:600}.card{box-sizing:border-box;width:min(320px,calc(100vw - 48px));padding:24px 20px;text-align:center;background:#fff;border:1px solid rgba(0,0,0,.06);border-radius:20px;box-shadow:0 12px 32px rgba(17,24,39,.08)}.icon{width:56px;height:56px;margin:0 auto 12px;display:grid;place-items:center;border-radius:16px;background:#111827;color:#fff}.icon svg{width:26px;height:26px}.name{font-size:15px;font-weight:700;word-break:break-all}.size{margin-top:2px;font-size:13px;color:#6b7280}.hint{margin:14px 0 18px;font-size:13px;line-height:1.6;color:#6b7280}.btn{display:flex;width:100%;height:48px;align-items:center;justify-content:center;border:0;border-radius:14px;font-size:15px;font-weight:700}.btn.primary{background:#111827;color:#fff}.btn.ghost{margin-top:10px;background:transparent;border:1.5px solid rgba(17,24,39,.18);color:#374151}.fail{margin:12px 0 0;font-size:12px;line-height:1.5;color:#b91c1c}.fail[hidden]{display:none}</style></head><body><button class="exit" onclick="window.close()">${exitLabel}</button><div class="card"><div class="icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="m7 11 5 5 5-5"/><path d="M5 21h14"/></svg></div><div class="name">${name}</div>${size ? `<div class="size">${size}</div>` : ''}<p class="hint">${hint}</p><button class="btn primary" id="shareBtn" type="button">${saveLabel}</button><button class="btn ghost" id="directBtn" type="button">${directLabel}</button><p class="fail" id="shareFailHint" hidden>${failText}</p></div></body></html>`;
}

function presentShareTargetWindow(
  win: NonNullable<PreparedDownloadWindow>,
  blob: Blob,
  blobUrl: string,
  fileName: string,
) {
  try {
    const doc = win.document;
    doc.open();
    doc.write(buildShareTargetHtml(fileName, blob.size, !isIosLikeDevice()));
    doc.close();
  } catch {
    // Cross-context windows may not expose document writes; fall back to navigation download.
    return false;
  }

  const shareFromWindow = async () => {
    const realmFile = (win as unknown as { File?: typeof File }).File;
    const file =
      realmFile && typeof realmFile === 'function'
        ? new realmFile([blob], fileName, { type: blob.type || 'application/octet-stream' })
        : createShareFileFallback(blob, fileName);
    if (!file) return false;
    const targetNavigator = win.navigator;
    if (!targetNavigator || typeof targetNavigator.share !== 'function') return false;
    const sharePayload = { files: [file], title: file.name };
    if (typeof targetNavigator.canShare === 'function' && !targetNavigator.canShare(sharePayload)) {
      return false;
    }
    await targetNavigator.share(sharePayload);
    return true;
  };

  const failHint = win.document.getElementById('shareFailHint');
  win.document.getElementById('shareBtn')?.addEventListener('click', () => {
    failHint?.setAttribute('hidden', '');
    shareFromWindow()
      .then((shared) => {
        if (shared) {
          closePreparedWindow(win);
          return;
        }
        failHint?.removeAttribute('hidden');
      })
      .catch((error: unknown) => {
        if (isAbortErrorLike(error)) return;
        failHint?.removeAttribute('hidden');
      });
  });
  win.document.getElementById('directBtn')?.addEventListener('click', () => {
    // 优先 <a download>（Safari iOS 13+ 官方下载通道），失败再退回整窗导航到 blob:
    let delivered = false;
    try {
      const anchor = win.document.createElement('a');
      anchor.href = blobUrl;
      anchor.download = fileName;
      anchor.rel = 'noopener';
      anchor.style.display = 'none';
      win.document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      delivered = true;
    } catch {
      delivered = false;
    }
    if (!delivered && !navigatePreparedWindowToBlob(win, blobUrl)) {
      triggerBrowserDownload(blobUrl, fileName);
    }
  });

  // 零点击优化：窗口聚焦时先自动拉起一次分享面板；挂起或失败也不阻塞，页面上按钮随时可点。
  shareFromWindow()
    .then((shared) => {
      if (shared) closePreparedWindow(win);
    })
    .catch(() => {});
  return true;
}

function createShareFileFallback(blob: Blob, fileName: string) {
  if (typeof File === 'undefined') return null;
  return new File([blob], fileName, { type: blob.type || 'application/octet-stream' });
}

type VendorDownloadOverlay = {
  updateProgress: (message: string) => void;
  presentCard: (blob: Blob, blobUrl: string, fileName: string) => void;
  close: () => void;
};

let activeVendorOverlay: HTMLElement | null = null;

/** iOS UC 系的页内下载浮层：其 window.open('', '_blank') 会把页面劫持成空白标签
 *  （见 openPreparedDownloadWindow 注释），下载进度与「保存到文件 / 分享」操作卡
 *  都在当前文档内渲染。分享面板必须由用户手势触发——fetch 完成后自动调
 *  navigator.share 会被 iOS 以缺少 transient activation 拒绝，卡片按钮的点击
 *  正是这个手势。 */
function presentVendorDownloadOverlay(
  initialMessage: string,
  options: { zipHref?: string } = {},
): VendorDownloadOverlay {
  activeVendorOverlay?.remove();
  const container = document.createElement('div');
  container.setAttribute('role', 'dialog');
  container.style.cssText =
    'position:fixed;inset:0;z-index:2147483647;display:grid;place-items:center;background:rgba(17,24,39,.45);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;';
  activeVendorOverlay = container;

  const renderProgress = (message: string) => {
    const safeMessage = escapeHtml(message);
    const exitLabel = escapeHtml(tDownload('browserDownload.exit', '退出'));
    container.innerHTML = `<div style="box-sizing:border-box;width:min(320px,calc(100vw - 48px));padding:24px 20px;text-align:center;background:#fff;border:1px solid rgba(0,0,0,.06);border-radius:20px;box-shadow:0 12px 32px rgba(17,24,39,.24);"><div style="width:28px;height:28px;margin:0 auto 14px;border:3px solid rgba(0,0,0,.12);border-top-color:#2563eb;border-radius:50%;animation:vendor-dl-spin 1s linear infinite;"></div><p data-progress="1" style="margin:0;font-size:14px;line-height:1.6;color:#374151;">${safeMessage}</p><button type="button" data-exit="1" style="margin-top:14px;height:38px;padding:0 16px;border:1.5px solid rgba(17,24,39,.18);border-radius:14px;background:transparent;color:#374151;font-size:14px;font-weight:600;">${exitLabel}</button></div><style>@keyframes vendor-dl-spin{to{transform:rotate(360deg)}}</style>`;
    container.querySelector('[data-exit]')?.addEventListener('click', () => container.remove());
  };

  const renderCard = (blob: Blob, blobUrl: string, fileName: string) => {
    const name = escapeHtml(fileName || 'download');
    const size = escapeHtml(formatFileSize(blob.size));
    const hint = escapeHtml(tDownload('browserDownload.chooseShareTarget', '请选择“存储到文件”或分享目标'));
    const saveLabel = escapeHtml(tDownload('browserDownload.saveOrShare', '保存到文件 / 分享'));
    // iOS UC 对 blob 交付整体静默吞掉（连拒收弹窗都没有），「直接下载」在它上面必死；
    // 提供了 zipHref（服务端 wrap=zip 的远端地址）时改走「下载 zip 压缩包」——
    // zip 是 UC 认识的类型，与其原生下载器兼容。
    const hasZipChannel = Boolean(options.zipHref);
    const directLabel = escapeHtml(
      hasZipChannel
        ? tDownload('browserDownload.downloadAsZip', '下载 zip 压缩包')
        : tDownload('browserDownload.directDownload', '直接下载'),
    );
    const failText = escapeHtml(
      hasZipChannel
        ? tDownload('browserDownload.shareFailedZip', '无法打开分享面板，请点“下载 zip 压缩包”')
        : tDownload('browserDownload.shareFailed', '无法打开分享面板，请点“直接下载”重试'),
    );
    const exitLabel = escapeHtml(tDownload('browserDownload.exit', '退出'));
    container.innerHTML = `<div style="box-sizing:border-box;width:min(320px,calc(100vw - 48px));padding:24px 20px;text-align:center;background:#fff;border:1px solid rgba(0,0,0,.06);border-radius:20px;box-shadow:0 12px 32px rgba(17,24,39,.24);"><div data-exit-host="1" style="display:flex;justify-content:flex-end;margin:-8px -8px 0;"><button type="button" data-exit="1" style="height:32px;padding:0 12px;border:0;border-radius:16px;background:transparent;color:#6b7280;font-size:13px;font-weight:600;">${exitLabel}</button></div><div style="width:56px;height:56px;margin:0 auto 12px;display:grid;place-items:center;border-radius:16px;background:#111827;color:#fff;"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:26px;height:26px;"><path d="M12 3v12"/><path d="m7 11 5 5 5-5"/><path d="M5 21h14"/></svg></div><div style="font-size:15px;font-weight:700;word-break:break-all;">${name}</div>${size ? `<div style="margin-top:2px;font-size:13px;color:#6b7280;">${size}</div>` : ''}<p style="margin:14px 0 18px;font-size:13px;line-height:1.6;color:#6b7280;">${hint}</p><button type="button" data-share="1" style="display:flex;width:100%;height:48px;align-items:center;justify-content:center;border:0;border-radius:14px;background:#111827;color:#fff;font-size:15px;font-weight:700;">${saveLabel}</button><button type="button" data-direct="1" style="display:flex;width:100%;height:48px;margin-top:10px;align-items:center;justify-content:center;border:1.5px solid rgba(17,24,39,.18);border-radius:14px;background:transparent;color:#374151;font-size:15px;font-weight:700;">${directLabel}</button><p data-fail="1" hidden style="margin:12px 0 0;font-size:12px;line-height:1.5;color:#b91c1c;">${failText}</p></div>`;
    const failHint = container.querySelector<HTMLElement>('[data-fail]');
    container.querySelector('[data-exit]')?.addEventListener('click', () => container.remove());
    container.querySelector('[data-share]')?.addEventListener('click', () => {
      failHint?.setAttribute('hidden', '');
      shareBlobFile(blob, fileName)
        .then((shared) => {
          if (shared) container.remove();
          else failHint?.removeAttribute('hidden');
        })
        .catch((error: unknown) => {
          if (isAbortErrorLike(error)) return;
          failHint?.removeAttribute('hidden');
        });
    });
    container.querySelector('[data-direct]')?.addEventListener('click', () => {
      if (options.zipHref) {
        // 远端 zip：不带 download 属性，交给浏览器原生下载器（UC 只认远端 URL 通道）
        const anchor = document.createElement('a');
        anchor.href = options.zipHref;
        anchor.rel = 'noopener';
        anchor.style.display = 'none';
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        return;
      }
      const anchor = document.createElement('a');
      anchor.href = blobUrl;
      anchor.download = fileName;
      anchor.rel = 'noopener';
      anchor.style.display = 'none';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
    });
  };

  renderProgress(initialMessage);
  return {
    updateProgress(message) {
      if (!container.isConnected) return;
      const node = container.querySelector('[data-progress]');
      if (node) node.textContent = message;
    },
    presentCard(blob, blobUrl, fileName) {
      if (!container.isConnected) document.body.appendChild(container);
      renderCard(blob, blobUrl, fileName);
    },
    close() {
      container.remove();
      if (activeVendorOverlay === container) activeVendorOverlay = null;
    },
  };
}

function navigatePreparedWindowToBlob(win: PreparedDownloadWindow, blobUrl: string) {
  if (win && !win.closed) {
    try {
      win.location.replace(blobUrl);
      return true;
    } catch {
      // Fall through to a normal browser-triggered download.
    }
  }
  return false;
}

/** 安卓页内取流的单文件内存上限：超过则回退浏览器原生下载（其下载器自己流式落盘，
 *  页内 blob 会把低配手机内存打爆）。 */
const ANDROID_BLOB_MAX_BYTES = 512 * 1024 * 1024;
/** 传输停滞看门狗：链路抖动时 read() 可能长时间不吐字节，超时即中断并走断点续传重试 */
const BLOB_FETCH_STALL_MS = 60_000;
/** 总尝试次数（首次 + 最多 3 次 Range 断点续传） */
const BLOB_FETCH_MAX_ATTEMPTS = 4;

type BlobFetchProgress = (loadedBytes: number, totalBytes: number) => void;

async function fetchBlobDownload(
  href: string,
  options: DownloadRequestOptions = {},
  onProgress?: BlobFetchProgress,
): Promise<{ blob: Blob | null; fileName: string; oversize: boolean }> {
  let loaded = 0;
  const parts: BlobPart[] = [];
  let contentType = '';
  let disposition = '';

  for (let attempt = 1; attempt <= BLOB_FETCH_MAX_ATTEMPTS; attempt += 1) {
    const controller = new AbortController();
    let lastActivity = Date.now();
    const watchdog = window.setInterval(() => {
      if (Date.now() - lastActivity > BLOB_FETCH_STALL_MS) controller.abort();
    }, 5000);
    try {
      const headers = new Headers(options.headers);
      if (loaded > 0) headers.set('Range', `bytes=${loaded}-`);
      const response = await fetch(href, {
        method: options.method || 'GET',
        headers,
        body: options.body,
        credentials: options.credentials || 'include',
        signal: controller.signal,
      });
      lastActivity = Date.now();
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new Error(
          text ||
            tDownload('browserDownload.downloadFailedWithStatus', '下载失败: {{status}}', {
              status: response.status,
            }),
        );
      }
      // 续传请求被中间层剥 Range 回 200 全量：已收内容作废、从头计
      if (loaded > 0 && response.status !== 206) {
        loaded = 0;
        parts.length = 0;
      }
      if (!contentType) contentType = response.headers.get('Content-Type') || '';
      if (!disposition) disposition = response.headers.get('Content-Disposition') || '';
      // 206 的 Content-Length 是「剩余量」，进度总量 = 已收 + 剩余
      const contentLength = Number(response.headers.get('Content-Length') || 0);
      const totalBytes = loaded > 0 && response.status === 206 ? loaded + contentLength : contentLength;
      // 超大文件不在页内攒 blob，交给浏览器原生下载器流式落盘。
      // 仅 GET 生效——POST（批量 zip）没有可原生触达的 URL，超大也只能页内攒。
      if ((options.method || 'GET') === 'GET' && loaded === 0 && totalBytes >= ANDROID_BLOB_MAX_BYTES) {
        return { blob: null, fileName: '', oversize: true };
      }

      const streamBody = response.body;
      if (streamBody && typeof streamBody.getReader === 'function') {
        const reader = streamBody.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          lastActivity = Date.now();
          if (done) break;
          if (value) {
            parts.push(value);
            loaded += value.byteLength;
            onProgress?.(loaded, totalBytes);
          }
        }
      } else {
        const whole = await response.blob();
        parts.length = 0;
        parts.push(whole);
        loaded = whole.size;
        onProgress?.(loaded, totalBytes);
      }

      const blob = new Blob(parts, contentType ? { type: contentType } : undefined);
      const fileName = options.fileName || parseContentDispositionFileName(disposition);
      return { blob, fileName: sanitizeFileName(fileName), oversize: false };
    } catch (error) {
      // 首次就没字节（4xx/5xx/网络拒绝）或已到重试上限：如实抛出
      if (loaded === 0 || attempt >= BLOB_FETCH_MAX_ATTEMPTS) throw error;
      // 有进度但中断（停滞看门狗/链路抖动）：Range 断点续传重试（下载令牌 TTL 内可复用）
    } finally {
      window.clearInterval(watchdog);
    }
  }
  throw new Error(tDownload('browserDownload.batchZipFailed', 'Download failed'));
}

/**
 * 探测下载链路是否支持 Range 断点续传（GB 级大文件下载前的体检）。
 * 发一个只要 1 字节的 Range 请求，只看响应状态码：206=链路支持续传；
 * 200=中间层（代理/CDN）剥掉了 Range 头回全量——浏览器并行分段与中断续传
 * 都会被迫整单重下。拿到状态码立即 abort 断流，不接收 body（200 时最多
 * 漏掉 TCP 窗口内的几 KB）。返回 null=探测本身失败（不阻塞下载，静默跳过）。
 */
export async function probeRangeDownloadSupport(href: string): Promise<boolean | null> {
  const controller = new AbortController();
  try {
    const response = await fetch(href, {
      headers: { Range: 'bytes=0-0' },
      credentials: 'include',
      cache: 'no-store',
      signal: controller.signal,
    });
    return response.status === 206;
  } catch {
    return null;
  } finally {
    controller.abort();
  }
}

export async function downloadBrowserFile(href: string, options: DownloadRequestOptions = {}): Promise<void> {
  if (!href) return;

  const gateName = options.gateFileName || options.fileName || '';
  if (!shouldUseBlobDownloadNavigation(gateName) || href.startsWith('blob:')) {
    triggerBrowserDownload(href, options.fileName);
    return;
  }

  // iOS UC 系：window.open 会劫持空白页，进度与操作卡全部在页内浮层渲染
  const overlay =
    isIosUcLikeBrowser() && isVendorUnfamiliarFile(gateName)
      ? presentVendorDownloadOverlay(tDownload('browserDownload.preparingDownload', '正在准备下载...'), {
          // blob 交付被 UC 静默吞掉，操作卡备好远端 zip 通道（服务端 wrap=zip，
          // 下载令牌 TTL 内可复用）作为「直接下载」的替代
          zipHref: href.startsWith('blob:') ? undefined : `${href}${href.includes('?') ? '&' : '?'}wrap=zip`,
        })
      : null;
  const preparedWindow = options.preparedWindow ?? openPreparedDownloadWindow(gateName);
  updatePreparedWindow(preparedWindow, tDownload('browserDownload.preparingDownload', '正在准备下载...'));
  // 进度写进浮层（节流 600ms；浮层被弹窗拦截器干掉时静默降级，下载照常进行）
  let lastProgressPaint = 0;
  const { blob, fileName, oversize } = await fetchBlobDownload(href, options, (loadedBytes, totalBytes) => {
    const now = Date.now();
    if (now - lastProgressPaint < 600) return;
    lastProgressPaint = now;
    const loadedText = formatFileSize(loadedBytes);
    const message = totalBytes
      ? tDownload('browserDownload.progressWithTotal', '正在下载… {{loaded}} / {{total}}', {
          loaded: loadedText,
          total: formatFileSize(totalBytes),
        })
      : tDownload('browserDownload.progress', '正在下载… {{loaded}}', { loaded: loadedText });
    overlay?.updateProgress(message);
    updatePreparedWindow(preparedWindow, message);
  });
  if (oversize || !blob) {
    overlay?.close();
    if (!blob && !oversize) throw new Error(tDownload('browserDownload.batchZipFailed', 'Download failed'));
    // 超大文件不在页内攒 blob：交给浏览器原生下载器（流式落盘不吃页内内存）
    triggerBrowserDownload(href, options.fileName);
    closePreparedWindow(preparedWindow);
    return;
  }
  await downloadBrowserBlob(blob, fileName, { preparedWindow, overlay });
}

export async function downloadBrowserBlob(
  blob: Blob,
  fileName = 'download',
  options: { preparedWindow?: PreparedDownloadWindow; overlay?: VendorDownloadOverlay | null } = {},
): Promise<void> {
  const preparedWindow = options.preparedWindow;
  const overlay = options.overlay;
  const safeFileName = sanitizeFileName(fileName);

  if (!shouldUseBlobDownloadNavigation(safeFileName)) {
    overlay?.close();
    const blobUrl = URL.createObjectURL(blob);
    triggerBrowserDownload(blobUrl, safeFileName);
    window.setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
    return;
  }

  const blobUrl = URL.createObjectURL(blob);

  // iOS UC 系陌生扩展名（.step 等）：操作卡在页内浮层渲染，按钮点击即用户手势，
  // 此时拉起 iOS 分享面板（存储到文件 / 发微信）才不会被系统拒绝。
  if (overlay) {
    overlay.presentCard(blob, blobUrl, safeFileName);
    // 卡片交给用户操作，放宽回收时间。
    window.setTimeout(() => URL.revokeObjectURL(blobUrl), 10 * 60_000);
    return;
  }

  // 自动拉起分享面板只对 PWA/微信场景有意义；安卓普通浏览器（UC 等）的 blob
  // 模式期望朴素落盘，弹分享面板反而吓人——直接走 <a download>。
  const preferShareDelivery =
    shouldIsolateDownloadNavigation() || shouldUseShareTargetDownload() || (isWeChatBrowser() && isMobileLikeBrowser());

  if (preferShareDelivery) {
    // iOS 主屏 WebApp：浮层已抢走焦点，分享必须改在浮层内进行，否则会静默挂起（见 buildShareTargetHtml 注释）。
    if (
      preparedWindow &&
      !preparedWindow.closed &&
      presentShareTargetWindow(preparedWindow, blob, blobUrl, safeFileName)
    ) {
      // 分享页自带「直接下载」兜底；blobUrl 交给用户操作，放宽回收时间。
      window.setTimeout(() => URL.revokeObjectURL(blobUrl), 10 * 60_000);
      return;
    }

    // 没有可用浮层（如 window.open 被拦截）：主窗口仍处于聚焦状态，直接分享后回退 <a download>。
    try {
      const shared = await shareBlobFile(blob, safeFileName);
      if (shared) {
        window.setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
        return;
      }
    } catch (error) {
      if (isAbortErrorLike(error)) {
        window.setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
        return;
      }
    }
  }

  // 安卓普通浏览器 blob 模式的浮层此刻还停在「正在下载… x / y」进度页：
  // 主窗口 <a download> 触发本地保存后顺手关掉它（关不掉也无妨，用户可点退出）。
  closePreparedWindow(preparedWindow);
  triggerBrowserDownload(blobUrl, safeFileName);
  window.setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
}

export async function downloadBrowserPostFile(
  href: string,
  body: BodyInit,
  options: Omit<DownloadRequestOptions, 'method' | 'body'> = {},
): Promise<void> {
  await downloadBrowserFile(href, {
    ...options,
    method: 'POST',
    body,
  });
}

export function openBrowserDocument(href: string, options: BrowserDocumentOptions = {}) {
  if (!href) return;
  // 统一协议白名单入口：管理员配置/用户提交的 URL（画册、附件、图纸链接）汇到这里，
  // javascript:/data:text/html 等不得在弹窗或当前页导航执行（站内 /api 相对路径与 http(s) 不受影响）
  if (!isSafeUrl(href)) return;

  // 安卓 PDF 分流：厂商内核渲染不了 inline PDF（白屏），改开站内 pdf.js 查看器。
  // 短令牌 URL 自包含访问控制，viewer 页只收同源地址；iOS/桌面内核原生可渲染，维持直开零回归。
  if (options.pdf && needsInAppPdfViewer()) {
    const viewerUrl = `/pdf-viewer?url=${encodeURIComponent(href)}&title=${encodeURIComponent(options.title || '')}`;
    const preparedWindow = options.preparedWindow;
    if (preparedWindow && !preparedWindow.closed) {
      try {
        preparedWindow.location.replace(viewerUrl);
        return;
      } catch {
        // 跨上下文窗口拒绝导航时落到下方当前页跳转
      }
    }
    window.location.assign(viewerUrl);
    return;
  }

  // iOS UC 系不开窗（劫持空白页，见 openPreparedDownloadWindow 注释）：落到底部当前页导航
  const preparedWindow = options.preparedWindow ?? (isIosUcLikeBrowser() ? null : window.open('about:blank', '_blank'));
  if (preparedWindow) {
    try {
      preparedWindow.opener = null;
    } catch {
      // Some browsers expose opener as readonly for isolated contexts.
    }
  }

  if (shouldIsolateDownloadNavigation()) {
    if (preparedWindow && !preparedWindow.closed) {
      try {
        preparedWindow.document.open();
        preparedWindow.document.write(buildDocumentViewerHtml(href, options));
        preparedWindow.document.close();
        return;
      } catch {
        // Fall through to direct navigation.
      }
    }
    window.location.href = href;
    return;
  }

  if (preparedWindow && !preparedWindow.closed) {
    preparedWindow.location.replace(href);
    return;
  }
  window.location.href = href;
}

export function openDocumentUrl(href: string, options: BrowserDocumentOptions = {}) {
  openBrowserDocument(href, {
    ...options,
    fallbackUrl: options.fallbackUrl || currentBrowserPath(),
  });
}

export function triggerBrowserDownload(href: string, fileName = '') {
  if (!href) return;

  if (shouldIsolateDownloadNavigation() && !href.startsWith('blob:')) {
    const preparedWindow = openPreparedDownloadWindow();
    if (preparedWindow && !preparedWindow.closed) {
      preparedWindow.location.replace(href);
      return;
    }
  }

  const a = document.createElement('a');
  a.href = href;
  a.download = fileName;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
}
