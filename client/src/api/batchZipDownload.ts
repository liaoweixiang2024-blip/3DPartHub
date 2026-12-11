import { i18n } from '../i18n';
import {
  cancelPreparedBrowserDownload,
  downloadBrowserBlob,
  downloadBrowserPostFile,
  prepareBrowserDownload,
  shouldUseVendorBlobDownload,
  shouldUseIsolatedBrowserDownload,
} from '../lib/browserDownload';
import { getAccessToken, useAuthStore } from '../stores/useAuthStore';
import { unwrapApiData } from './response';

type BatchFieldValue = string | number | boolean | string[] | undefined;

export type BatchZipDownloadResult = {
  fileCount: number;
};

type BatchZipDownloadOptions = {
  url: string;
  fields: Record<string, BatchFieldValue>;
  legacyUrl?: string;
  legacyFields?: Record<string, BatchFieldValue>;
  fallbackFileCount: number;
  fallbackFileName: string;
};

type BatchZipPreflightResponse = {
  fileCount?: number;
};

function tDownload(key: string, fallback: string) {
  if (!i18n.isInitialized) return fallback;
  return String(i18n.t(key, { defaultValue: fallback }));
}

function waitForBrowserPaint(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => window.setTimeout(resolve, 0));
    } else {
      window.setTimeout(resolve, 0);
    }
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function serializeFieldValue(value: BatchFieldValue): string {
  if (Array.isArray(value)) return JSON.stringify(value);
  return String(value ?? '');
}

function submitPostDownload(url: string, fields: Record<string, BatchFieldValue>): void {
  const frameName = `download-frame-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const iframe = document.createElement('iframe');
  iframe.name = frameName;
  iframe.style.display = 'none';
  iframe.setAttribute('aria-hidden', 'true');
  document.body.appendChild(iframe);

  const form = document.createElement('form');
  form.method = 'POST';
  form.action = url;
  form.target = frameName;
  form.enctype = 'application/x-www-form-urlencoded';
  form.style.display = 'none';

  Object.entries(fields).forEach(([name, value]) => {
    if (typeof value === 'undefined') return;
    const input = document.createElement('input');
    input.type = 'hidden';
    input.name = name;
    input.value = serializeFieldValue(value);
    form.appendChild(input);
  });

  document.body.appendChild(form);
  form.submit();
  form.remove();
  window.setTimeout(() => iframe.remove(), 60_000);
}

async function readDownloadError(resp: Response, fallback: string): Promise<string> {
  const data = await resp.json().catch(() => null);
  if (data && typeof data === 'object') {
    const payload = data as { message?: unknown; detail?: unknown; error?: unknown };
    if (typeof payload.message === 'string' && payload.message) return payload.message;
    if (typeof payload.detail === 'string' && payload.detail) return payload.detail;
    if (typeof payload.error === 'string' && payload.error) return payload.error;
  }
  return fallback;
}

async function saveBatchBlobResponse(
  resp: Response,
  fileCount: number,
  fallbackFileName: string,
  preparedWindow?: ReturnType<typeof prepareBrowserDownload>,
): Promise<BatchZipDownloadResult> {
  const blob = await resp.blob();
  const disposition = resp.headers.get('Content-Disposition') || '';
  // 优先 filename*（RFC 5987，UTF-8 中文名）；老浏览器/代理剥掉该段时回退 filename=（ASCII），
  // 都没有才用调用方兜底名
  const starred = disposition.match(/filename\*=UTF-8''([^;\s]+)/i);
  const plain = disposition.match(/filename="?([^";\n]+)"?/);
  const resolvedName = starred ? decodeURIComponent(starred[1]) : plain ? plain[1] : fallbackFileName;
  await downloadBrowserBlob(blob, resolvedName, { preparedWindow });
  return { fileCount };
}

/**
 * 带会话自愈的 JSON POST：本文件用裸 fetch（要读 blob/流），不走 axios 实例，
 * 也就享受不到 client.ts 的 401→refresh→重试拦截器。 accessToken 过期后首下
 * 必 401，用户手动重试才能成功——这里手动补齐同样的自愈逻辑（最多重试一次）。
 */
async function postJsonWithAuthRefresh(
  url: string,
  fields: Record<string, BatchFieldValue>,
  buildHeaders: (extra?: Record<string, string>) => Record<string, string>,
  extra?: Record<string, string>,
): Promise<Response> {
  const doFetch = () =>
    fetch(url, {
      method: 'POST',
      credentials: 'include',
      headers: buildHeaders(extra),
      body: JSON.stringify(fields),
    });

  const resp = await doFetch();
  if (resp.status !== 401) return resp;

  const refreshed = await useAuthStore.getState().restoreSessionFromCookie();
  if (!refreshed) return resp;
  const newToken = getAccessToken();
  if (!newToken) return resp;
  return doFetch();
}

export async function downloadBatchZip({
  url,
  fields,
  legacyUrl,
  legacyFields,
  fallbackFileCount,
  fallbackFileName,
}: BatchZipDownloadOptions): Promise<BatchZipDownloadResult> {
  const preparedWindow = prepareBrowserDownload();
  await waitForBrowserPaint();
  let activeUrl = url;
  let activeFields = fields;
  // 每次构建头时现取 token：401 自愈刷新后 doFetch 重试必须带上新令牌，
  // 闭包捕获旧值会让重试必然再吃一次 401（getRequestToken header 优先于 cookie）
  const buildHeaders = (extra?: Record<string, string>) => {
    const current = getAccessToken();
    return {
      'Content-Type': 'application/json',
      ...(current ? { Authorization: `Bearer ${current}` } : {}),
      ...extra,
    };
  };
  let resp: Response;

  try {
    resp = await postJsonWithAuthRefresh(activeUrl, activeFields, buildHeaders, { 'X-Download-Preflight': '1' });

    if (resp.status === 404 && legacyUrl) {
      activeUrl = legacyUrl;
      activeFields = legacyFields ?? fields;
      resp = await postJsonWithAuthRefresh(activeUrl, activeFields, buildHeaders, { 'X-Download-Preflight': '1' });
    }

    if (!resp.ok) {
      throw new Error(
        await readDownloadError(resp, tDownload('browserDownload.batchZipFailed', 'Batch download failed')),
      );
    }

    const contentType = resp.headers.get('Content-Type') || '';
    if (!contentType.includes('application/json')) {
      return saveBatchBlobResponse(resp, fallbackFileCount, fallbackFileName, preparedWindow);
    }

    const checked = unwrapApiData<BatchZipPreflightResponse>(await resp.json().catch(() => ({})));
    const fileCount = Math.max(1, Math.floor(Number(checked?.fileCount) || fallbackFileCount));

    await waitForBrowserPaint();
    if (shouldUseIsolatedBrowserDownload() || shouldUseVendorBlobDownload(fallbackFileName)) {
      await downloadBrowserPostFile(activeUrl, JSON.stringify(activeFields), {
        preparedWindow,
        headers: buildHeaders(),
        credentials: 'include',
        fileName: fallbackFileName,
      });
    } else {
      submitPostDownload(activeUrl, activeFields);
    }
    await delay(700);
    return { fileCount };
  } catch (error) {
    cancelPreparedBrowserDownload(preparedWindow);
    throw error;
  }
}
