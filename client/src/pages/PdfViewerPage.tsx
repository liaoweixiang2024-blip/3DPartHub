import { useMemo } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import Icon from '../components/shared/Icon';
import PdfCanvas from '../components/shared/PdfCanvas';
import { useDocumentTitle } from '../hooks/useDocumentTitle';

/**
 * 站内 PDF 查看器（安卓专用分流，见 browserDownload.ts openBrowserDocument）。
 * 安卓厂商内核不带 PDF 渲染插件，inline PDF 直接导航白屏；此页用 pdf.js canvas 渲染。
 * 路由公共无鉴权：?url= 仅接受同源地址，文件本身的访问控制由短令牌 URL 自带。
 */
export default function PdfViewerPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const rawUrl = params.get('url') || '';
  const title = params.get('title') || t('browserDownload.pdfDrawing', { defaultValue: 'PDF 图纸' });
  useDocumentTitle(title);

  // 仅同源地址（/api 相对路径或同 origin 绝对路径），镜像 downloads.ts 的下载 URL 口径
  const safeUrl = useMemo(() => {
    if (!rawUrl) return '';
    if (rawUrl.startsWith('/api/')) return rawUrl;
    try {
      const parsed = new URL(rawUrl, window.location.origin);
      return parsed.origin === window.location.origin ? parsed.toString() : '';
    } catch {
      return '';
    }
  }, [rawUrl]);

  const downloadHref = useMemo(
    () => (safeUrl ? `${safeUrl}${safeUrl.includes('?') ? '&' : '?'}download=1` : ''),
    [safeUrl],
  );

  const handleExit = () => {
    // 新窗打开的场景直接关窗；关不掉（直接访问/独立标签）则回退上一页或首页
    try {
      window.close();
    } catch {
      // ignore
    }
    window.setTimeout(() => {
      if (window.closed) return;
      if (window.history.length > 1) navigate(-1);
      else window.location.assign('/');
    }, 120);
  };

  if (!safeUrl) {
    return (
      <div className="flex h-dvh flex-col items-center justify-center bg-surface px-6 text-center">
        <Icon name="error" size={44} className="text-error" />
        <p className="mt-3 text-sm text-on-surface">{t('pdfViewer.invalidUrl', { defaultValue: '无效的文件地址' })}</p>
        <button
          type="button"
          className="mt-4 h-10 rounded-full bg-primary px-5 text-sm font-semibold text-on-primary"
          onClick={() => window.location.assign('/')}
        >
          {t('pdfViewer.backHome', { defaultValue: '返回首页' })}
        </button>
      </div>
    );
  }

  return (
    <div className="flex h-dvh flex-col bg-surface-container-highest">
      <div
        className="flex shrink-0 items-center gap-2 border-b border-outline-variant/40 px-2 py-2"
        style={{ paddingTop: 'calc(env(safe-area-inset-top, 0px) + 8px)' }}
      >
        <button
          type="button"
          className="flex h-9 shrink-0 items-center gap-1 rounded-full bg-surface px-3 text-sm font-semibold text-on-surface"
          onClick={handleExit}
        >
          <Icon name="arrow_back" size={18} />
          {t('browserDownload.exit', { defaultValue: '退出' })}
        </button>
        <div className="min-w-0 flex-1 truncate text-center text-sm font-bold text-on-surface">{title}</div>
        <button
          type="button"
          className="flex h-9 shrink-0 items-center gap-1 rounded-full bg-surface px-3 text-sm font-semibold text-on-surface"
          onClick={() => window.open(safeUrl, '_blank', 'noopener')}
        >
          <Icon name="open_in_new" size={18} />
          {t('pdfViewer.openRaw', { defaultValue: '原文件' })}
        </button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col">
        <PdfCanvas src={safeUrl} downloadHref={downloadHref} className="bg-surface-container-highest" />
      </div>
    </div>
  );
}
