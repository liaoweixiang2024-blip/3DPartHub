import { i18n } from '../i18n';
import {
  cancelPreparedBrowserDownload,
  downloadBrowserFile,
  openBrowserDocument,
  prepareBrowserDocument,
  prepareBrowserDownload,
} from '../lib/browserDownload';
import { getPublicSettingsSnapshot } from '../lib/publicSettings';
import { batchZipName } from '../lib/zipDownloadName';
import { getAccessToken, useAuthStore } from '../stores/useAuthStore';
import { downloadBatchZip } from './batchZipDownload';
import client from './client';
import { unwrapApiData } from './response';

function tDownload(key: string, fallback: string) {
  if (!i18n.isInitialized) return fallback;
  return String(i18n.t(key, { defaultValue: fallback }));
}

export interface DownloadHistoryItem {
  id: string;
  modelId: string;
  format: string;
  fileSize: number;
  createdAt: string;
  model: {
    model_id: string;
    name: string;
    format: string;
    thumbnail_url: string | null;
    gltf_size: number;
  } | null;
}

export interface DownloadAdminStats {
  summary: {
    totalModelDownloads: number;
    historyRecords: number;
    todayDownloads: number;
    weekDownloads: number;
    activeDownloaders: number;
    downloadedBytes?: number;
  };
  topModels: Array<{
    model_id: string;
    name: string;
    format: string;
    thumbnail_url: string | null;
    category: string | null;
    download_count: number;
  }>;
  recentDownloads: Array<{
    id: string;
    model_id: string;
    model_name: string;
    model_format: string;
    thumbnail_url: string | null;
    user_id: string | null;
    username: string;
    format: string;
    file_size: number;
    source: string;
    /** 下载设备粗分类：mobile | desktop | unknown（老数据/UA 缺失为 unknown） */
    device?: string;
    /** 分享下载的归因：分享创建者用户名（分享/用户已删除时为 null） */
    shared_by: string | null;
    created_at: string;
  }>;
  formatStats: Array<{
    format: string;
    downloads: number;
    bytes: number;
  }>;
  deviceStats?: Array<{
    device: string;
    downloads: number;
    bytes: number;
  }>;
  dailyStats: Array<{
    date: string;
    downloads: number;
    bytes: number;
  }>;
}

type DownloadHistoryResponse = DownloadHistoryItem[] | { data?: DownloadHistoryItem[] };

export type DownloadAdminRecord = DownloadAdminStats['recentDownloads'][number];

export interface DownloadAdminRecordsPage {
  items: DownloadAdminRecord[];
  total: number;
  page: number;
  page_size: number;
}

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';

function apiUrl(path: string): string {
  return `${API_BASE_URL.replace(/\/$/, '')}${path}`;
}

export class DownloadAuthRequiredError extends Error {
  constructor() {
    super(tDownload('protected.loginTitle', 'Login required'));
    this.name = 'DownloadAuthRequiredError';
  }
}

export function isDownloadAuthRequiredError(error: unknown): error is DownloadAuthRequiredError {
  return error instanceof DownloadAuthRequiredError;
}

async function requireDownloadAuth() {
  const settings = getPublicSettingsSnapshot();
  const requireLogin = settings.require_login_download;
  if (!requireLogin) return;
  const { isAuthenticated } = useAuthStore.getState();
  if (!isAuthenticated) throw new DownloadAuthRequiredError();
  if (getAccessToken()) return;
  await useAuthStore.getState().checkAndRefreshToken();
}

/** 模型下载令牌 cookie：令牌不进 URL（落浏览器历史/代理日志），导航与 fetch 请求
 * 经同源 cookie 自动携带（下载管理器同样带 cookie）。path 收窄到 /api/models。 */
const MODEL_DOWNLOAD_TOKEN_COOKIE = 'bh_dl';

function setModelDownloadTokenCookie(token: string) {
  const secure = window.location.protocol === 'https:' ? '; secure' : '';
  document.cookie = `${MODEL_DOWNLOAD_TOKEN_COOKIE}=${encodeURIComponent(token)}; path=/api/models; max-age=3600; samesite=lax${secure}`;
}

export async function createModelDownloadUrl(
  modelId: string,
  format = 'original',
  options: { noRecord?: boolean } = {},
): Promise<{ url: string; token: string }> {
  await requireDownloadAuth();

  // noRecord 走令牌请求体（服务端核实确有历史下载记录后写入令牌），
  // 不再以 URL 查询参数传给下载端点——查询参数通道已服务端废除
  const { data } = await client.post('/downloads/model-token', {
    modelId,
    format,
    ...(options.noRecord ? { noRecord: true } : {}),
  });
  const created = unwrapApiData<{ token: string }>(data);
  if (!created?.token) throw new Error(tDownload('browserDownload.createTokenFailed', '创建下载令牌失败'));

  // 令牌写 cookie（导航下载通道），URL 保持干净；token 另行返回给 fetch 取流走
  // x-download-token 头（共享 cookie 会被并发下载覆盖，fetch 必须自带独立令牌）
  setModelDownloadTokenCookie(created.token);
  const params = new URLSearchParams({ format });
  return {
    url: `/api/models/${encodeURIComponent(modelId)}/download?${params.toString()}`,
    token: created.token,
  };
}

export async function downloadModelFile(
  modelId: string,
  format = 'original',
  options: { noRecord?: boolean } = {},
): Promise<void> {
  const preparedWindow = prepareBrowserDownload();
  try {
    const { url, token } = await createModelDownloadUrl(modelId, format, options);
    await downloadBrowserFile(url, {
      preparedWindow,
      downloadToken: token,
      // iOS UC 系按扩展名分流：模型文件（CAD/三维格式）才走页内分享管线。
      // 合成名仅作门控提示，真实文件名以响应 Content-Disposition 为准。
      gateFileName: format === 'gltf' ? 'model.glb' : 'model.step',
    });
  } catch (error) {
    cancelPreparedBrowserDownload(preparedWindow);
    throw error;
  }
}

export async function createModelDrawingUrl(modelId: string, drawingId?: string): Promise<string> {
  await requireDownloadAuth();

  const { data } = await client.post('/downloads/drawing-token', { modelId, drawingId });
  const created = unwrapApiData<{ url: string }>(data);
  if (!created?.url) throw new Error(tDownload('browserDownload.createDrawingTokenFailed', '创建图纸访问令牌失败'));
  return created.url;
}

/** 下载 PDF 图纸为文件（?download=1 → attachment），与查看（inline 预览）共用同一短令牌通道 */
export async function downloadModelDrawing(modelId: string, drawingId?: string): Promise<void> {
  const preparedWindow = prepareBrowserDownload();
  try {
    const url = await createModelDrawingUrl(modelId, drawingId);
    if (!url.startsWith('/api/') && !url.startsWith(window.location.origin)) {
      throw new Error('Invalid download URL');
    }
    const downloadUrl = `${url}${url.includes('?') ? '&' : '?'}download=1`;
    await downloadBrowserFile(downloadUrl, { preparedWindow });
  } catch (error) {
    cancelPreparedBrowserDownload(preparedWindow);
    throw error;
  }
}

export async function openModelDrawing(modelId: string, drawingId?: string): Promise<void> {
  const opened = prepareBrowserDocument(tDownload('browserDownload.openingDrawing', '正在打开图纸...'));
  try {
    const url = await createModelDrawingUrl(modelId, drawingId);
    if (!url.startsWith('/api/') && !url.startsWith(window.location.origin)) {
      throw new Error('Invalid download URL');
    }
    openBrowserDocument(url, {
      preparedWindow: opened,
      title: tDownload('browserDownload.pdfDrawing', 'PDF 图纸'),
      fallbackUrl: `${window.location.pathname}${window.location.search}${window.location.hash}`,
      // 安卓厂商内核渲染不了 inline PDF，走站内 pdf.js 查看器
      pdf: true,
    });
  } catch (error) {
    cancelPreparedBrowserDownload(opened);
    throw error;
  }
}

export const downloadsApi = {
  list: async (): Promise<DownloadHistoryItem[]> => {
    const { data: resp } = await client.get('/downloads');
    const data = unwrapApiData<DownloadHistoryResponse>(resp);
    if (Array.isArray(data)) return data;
    if (Array.isArray(data?.data)) return data.data;
    return [];
  },

  deleteOne: async (id: string) => {
    await client.delete(`/downloads/${id}`);
  },

  batchDelete: async (ids: string[]) => {
    await client.post('/downloads/batch-delete', { ids });
  },

  batchDownload: async (ids: string[]): Promise<{ fileCount: number }> => {
    return downloadBatchZip({
      url: apiUrl('/batch-download'),
      fields: { source: 'downloads', ids },
      legacyUrl: apiUrl('/downloads/batch-download'),
      legacyFields: { ids },
      fallbackFileCount: ids.length,
      fallbackFileName: batchZipName('downloads', ids.length),
    });
  },

  clearAll: async () => {
    await client.delete('/downloads/clear');
  },

  adminStats: async (search = ''): Promise<DownloadAdminStats> => {
    const { data: resp } = await client.get('/admin/downloads/stats', {
      params: { search: search || undefined },
    });
    return unwrapApiData<DownloadAdminStats>(resp);
  },

  adminRecords: async (search = '', page = 1, pageSize = 20): Promise<DownloadAdminRecordsPage> => {
    const { data: resp } = await client.get('/admin/downloads/records', {
      params: { search: search || undefined, page, page_size: pageSize },
    });
    return unwrapApiData<DownloadAdminRecordsPage>(resp);
  },

  /** Download file via direct link (no blob in memory) */
  downloadFile: async (modelId: string, format?: string) => {
    await downloadModelFile(modelId, format || 'original', { noRecord: true });
  },
};
