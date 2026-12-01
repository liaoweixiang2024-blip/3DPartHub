import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { PDFDocumentProxy, PDFDocumentLoadingTask, RenderTask } from 'pdfjs-dist/legacy/build/pdf.mjs';
import Icon from './Icon';
import { triggerBrowserDownload } from '../../lib/browserDownload';

type PdfjsLib = typeof import('pdfjs-dist/legacy/build/pdf.mjs');

// 模块级单例：pdfjs 与 worker 只加载一次（懒 chunk，仅安卓无 PDF 内核的浏览器会走到）。
// worker 用 ?url 资产引用：Vite 产出同源静态文件，天然满足 CSP worker-src 'self'。
let pdfjsPromise: Promise<PdfjsLib> | null = null;

async function loadPdfjs(): Promise<PdfjsLib> {
  if (!pdfjsPromise) {
    pdfjsPromise = (async () => {
      const [pdfjs, workerMod] = await Promise.all([
        import('pdfjs-dist/legacy/build/pdf.mjs'),
        import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'),
      ]);
      pdfjs.GlobalWorkerOptions.workerSrc = workerMod.default;
      return pdfjs;
    })();
  }
  return pdfjsPromise;
}

interface PdfCanvasProps {
  /** PDF 文档地址（同源 URL；短令牌自包含，无需 cookie） */
  src: string;
  /** 失败态「下载 PDF」按钮的地址（省略则不显示该按钮） */
  downloadHref?: string;
  className?: string;
}

/**
 * 站内 PDF 渲染（pdf.js legacy 构建 + canvas）。
 * 安卓厂商浏览器内核普遍不带 PDF 渲染插件（U4/小米/华为/OPPO/vivo/微信 X5，
 * Chrome 安卓国内也无 Google 预览服务），inline PDF 直接导航会白屏——
 * 纯 canvas 渲染不依赖内核任何 PDF 能力，一招覆盖全部国产内核。
 * 不渲染 textLayer（纯 canvas 与文本层解耦，图纸场景无需选择文本）。
 */
export default function PdfCanvas({ src, downloadHref, className = '' }: PdfCanvasProps) {
  const { t } = useTranslation();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const pdfDocRef = useRef<PDFDocumentProxy | null>(null);
  const loadingTaskRef = useRef<PDFDocumentLoadingTask | null>(null);
  const renderTaskRef = useRef<RenderTask | null>(null);
  const [pageNum, setPageNum] = useState(1);
  const [numPages, setNumPages] = useState(0);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);

  // 打开文档（src 变化时重开）。v6 起销毁统一走 loadingTask.destroy()
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setFailed(false);
    setPageNum(1);
    setNumPages(0);
    (async () => {
      try {
        const pdfjs = await loadPdfjs();
        const previousTask = loadingTaskRef.current;
        const task = pdfjs.getDocument({ url: src });
        loadingTaskRef.current = task;
        const doc = await task.promise;
        if (cancelled) {
          void task.destroy();
          return;
        }
        // 新文档就绪后销毁上一份（src 切换场景）
        previousTask?.destroy();
        pdfDocRef.current = doc;
        setNumPages(doc.numPages);
        setLoading(false);
      } catch {
        if (!cancelled) {
          setLoading(false);
          setFailed(true);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [src]);

  // 卸载清理：取消进行中的渲染并销毁文档
  useEffect(
    () => () => {
      renderTaskRef.current?.cancel();
      loadingTaskRef.current?.destroy();
      loadingTaskRef.current = null;
      pdfDocRef.current = null;
    },
    [],
  );

  const renderPage = useCallback(async (pageNo: number) => {
    const doc = pdfDocRef.current;
    const canvas = canvasRef.current;
    if (!doc || !canvas) return;
    try {
      const page = await doc.getPage(pageNo);
      const containerWidth = containerRef.current?.clientWidth || window.innerWidth - 32;
      const base = page.getViewport({ scale: 1 });
      const cssScale = Math.max(0.1, containerWidth / base.width);
      // 高分屏按 dpr 提升物理像素密度，钳制到 2 防 canvas 尺寸爆炸
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const viewport = page.getViewport({ scale: cssScale * dpr });
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      canvas.style.width = `${Math.round(viewport.width / dpr)}px`;
      canvas.style.height = `${Math.round(viewport.height / dpr)}px`;
      // 翻页竞态：先取消上一次渲染再开新任务（v6 渲染签名直接传 canvas）
      renderTaskRef.current?.cancel();
      const task = page.render({ canvas, viewport });
      renderTaskRef.current = task;
      await task.promise;
    } catch (error) {
      // RenderingCancelledException（翻页竞态取消）是正常控制流，静默；
      // 其余渲染失败（内核 canvas 能力缺失等）必须显式报错——不能留一张白画布
      if ((error as { name?: string })?.name !== 'RenderingCancelledException') {
        setFailed(true);
      }
    }
  }, []);

  // 页码/加载态变化时渲染当前页
  useEffect(() => {
    if (!loading && !failed) void renderPage(pageNum);
  }, [pageNum, loading, failed, renderPage]);

  // 容器尺寸变化（横竖屏/窗口缩放）后重渲当前页
  useEffect(() => {
    if (loading || failed) return;
    let timer = 0;
    const onResize = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void renderPage(pageNum), 200);
    };
    window.addEventListener('resize', onResize);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('resize', onResize);
    };
  }, [loading, failed, pageNum, renderPage]);

  if (failed) {
    return (
      <div className={`flex min-h-0 flex-1 items-center justify-center p-6 ${className}`}>
        <div className="w-full max-w-sm rounded-2xl bg-surface-container p-6 text-center">
          <Icon name="error" size={40} className="mx-auto text-error" />
          <p className="mt-3 text-sm text-on-surface">{t('pdfViewer.loadFailed', { defaultValue: 'PDF 加载失败' })}</p>
          <div className="mt-4 flex flex-col gap-2">
            <button
              type="button"
              className="h-10 rounded-full bg-primary px-4 text-sm font-semibold text-on-primary"
              onClick={() => window.open(src, '_blank', 'noopener')}
            >
              {t('pdfViewer.openInNewWindow', { defaultValue: '在新窗口打开' })}
            </button>
            {downloadHref ? (
              <button
                type="button"
                className="h-10 rounded-full border border-outline-variant px-4 text-sm font-semibold text-on-surface"
                onClick={() => triggerBrowserDownload(downloadHref)}
              >
                {t('pdfViewer.downloadPdf', { defaultValue: '下载 PDF' })}
              </button>
            ) : null}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className={`relative flex min-h-0 w-full flex-1 flex-col items-center overflow-auto ${className}`}
    >
      {loading ? (
        <div className="flex flex-1 items-center justify-center p-10">
          <Icon name="progress_activity" size={40} className="animate-spin text-primary" />
        </div>
      ) : (
        <canvas ref={canvasRef} className="mx-auto block max-w-full" />
      )}
      {!loading && numPages > 1 ? (
        <div className="sticky bottom-3 z-10 mx-auto mb-3 mt-2 flex items-center gap-1 rounded-full bg-surface-container px-2 py-1 shadow-lg">
          <button
            type="button"
            aria-label={t('pdfViewer.prevPage', { defaultValue: '上一页' })}
            className="flex h-9 w-9 items-center justify-center rounded-full text-on-surface disabled:opacity-30"
            disabled={pageNum <= 1}
            onClick={() => setPageNum((n) => Math.max(1, n - 1))}
          >
            <Icon name="chevron_left" size={20} />
          </button>
          <span className="min-w-14 text-center text-sm font-semibold text-on-surface">
            {t('pdfViewer.pageOf', {
              defaultValue: '第 {{page}} / {{total}} 页',
              page: pageNum,
              total: numPages,
            })}
          </span>
          <button
            type="button"
            aria-label={t('pdfViewer.nextPage', { defaultValue: '下一页' })}
            className="flex h-9 w-9 items-center justify-center rounded-full text-on-surface disabled:opacity-30"
            disabled={pageNum >= numPages}
            onClick={() => setPageNum((n) => Math.min(numPages, n + 1))}
          >
            <Icon name="chevron_right" size={20} />
          </button>
        </div>
      ) : null}
    </div>
  );
}
