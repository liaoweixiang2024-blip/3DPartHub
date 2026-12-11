import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { AdminButton } from './AdminControls';
import Icon from './Icon';
import { APP_PAGE_DESCRIPTION_CLASS, APP_PAGE_TITLE_TRUNCATE_CLASS, mergeClassName } from './PagePrimitives';
import { PageRefreshIndicator } from './PageRefreshFallback';

export interface AdminStatItem {
  label: ReactNode;
  value: ReactNode;
  icon?: string;
  tone?: 'primary' | 'success' | 'warning' | 'danger' | 'info' | 'neutral';
  onClick?: () => void;
}

interface AdminManagementPageProps {
  title: ReactNode;
  meta?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  headerNavigation?: ReactNode;
  stats?: AdminStatItem[];
  toolbar?: ReactNode;
  /** 工具栏吸顶：内容滚动时固定在顶部（如前台图库的分类筛选行） */
  toolbarSticky?: boolean;
  /** 标题卡+工具栏整块吸顶：滚动时标题不消失，与菜单一起冻结（如螺纹工具页） */
  headerSticky?: boolean;
  children: ReactNode;
  className?: string;
  contentClassName?: string;
}

interface AdminToolbarProps {
  children: ReactNode;
  className?: string;
}

interface AdminContentPanelProps {
  children: ReactNode;
  className?: string;
  scroll?: boolean;
}

interface AdminEmptyStateProps {
  icon: string;
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  className?: string;
}

interface AdminErrorStateProps {
  title?: ReactNode;
  description?: ReactNode;
  retryLabel?: ReactNode;
  onRetry?: () => void;
  className?: string;
}

interface AdminLoadingStateProps {
  variant?: 'table' | 'list' | 'cards' | 'dashboard';
  rows?: number;
  media?: boolean;
  className?: string;
  label?: string;
  tableColumns?: string;
  tableCells?: Array<'checkbox' | 'chip' | 'title' | 'mediaTitle' | 'text' | 'action' | 'actions'>;
}

interface AdminDetailHeaderProps {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  onBack?: () => void;
  children?: ReactNode;
}

const toneClasses: Record<NonNullable<AdminStatItem['tone']>, string> = {
  primary: 'bg-primary-container/12 text-primary-container',
  success: 'bg-emerald-500/12 text-emerald-400',
  warning: 'bg-amber-500/12 text-amber-400',
  danger: 'bg-error-container/20 text-error',
  info: 'bg-blue-500/12 text-blue-400',
  neutral: 'bg-surface-container-high text-on-surface-variant',
};

export function AdminPageHero({
  title,
  meta,
  description,
  actions,
  headerNavigation,
}: Omit<AdminManagementPageProps, 'toolbar' | 'children' | 'className' | 'contentClassName'>) {
  return (
    <section className="app-page-hero shrink-0 rounded-xl border border-outline-variant/15 bg-surface-container-low px-4 py-2.5 md:px-5">
      <div className="app-page-hero-inner flex min-h-[54px] items-center justify-between gap-3">
        <div
          className={`app-page-heading min-w-0 ${
            headerNavigation ? 'md:max-w-[min(22rem,34%)] md:flex-none md:pr-2' : 'flex-1'
          }`}
        >
          <div className="app-page-title-row flex min-h-6 min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
            <h1 className={APP_PAGE_TITLE_TRUNCATE_CLASS}>{title}</h1>
            {meta ? (
              <span className="app-page-meta shrink-0 rounded-md border border-outline-variant/15 bg-surface-container px-2 py-0.5 text-[11px] font-medium text-on-surface-variant">
                {meta}
              </span>
            ) : null}
          </div>
          {description ? (
            <p className={mergeClassName(APP_PAGE_DESCRIPTION_CLASS, 'mt-0.5 line-clamp-1')}>{description}</p>
          ) : null}
        </div>
        {headerNavigation || actions ? (
          <div
            className={`app-page-actions flex min-w-0 items-center justify-end gap-2 ${
              headerNavigation ? 'flex-1' : 'shrink-0 md:flex-wrap'
            }`}
          >
            {headerNavigation ? (
              <div className="app-page-header-nav hidden min-w-0 flex-1 justify-end md:flex">{headerNavigation}</div>
            ) : null}
            {actions ? (
              <div className="app-page-action-list flex shrink-0 items-center justify-end gap-2 md:flex-wrap">
                {actions}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}

export function AdminDetailHeader({ title, description, actions, onBack, children }: AdminDetailHeaderProps) {
  return (
    <section className="shrink-0 border-b border-outline-variant/10 bg-surface-container px-4 py-2.5">
      <div className="flex min-h-9 min-w-0 items-center gap-3">
        {onBack ? (
          <button
            type="button"
            onClick={onBack}
            className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-on-surface-variant transition-colors hover:bg-surface-container-high hover:text-on-surface"
            aria-label=""
          >
            <Icon name="arrow_back" size={20} />
          </button>
        ) : null}
        <div className="min-w-0 flex-1">
          <h1 className={APP_PAGE_TITLE_TRUNCATE_CLASS}>{title}</h1>
          {description ? (
            <div className={mergeClassName(APP_PAGE_DESCRIPTION_CLASS, 'mt-0.5 min-w-0')}>{description}</div>
          ) : null}
        </div>
        {actions ? <div className="flex shrink-0 items-center justify-end gap-2">{actions}</div> : null}
      </div>
      {children ? <div className="mt-3 flex flex-wrap items-center gap-2">{children}</div> : null}
    </section>
  );
}

export function AdminStatsGrid({ stats }: { stats: AdminStatItem[] }) {
  return (
    <div className="app-stats-grid grid shrink-0 grid-cols-2 gap-2 md:grid-cols-4 xl:grid-cols-[repeat(auto-fit,minmax(150px,1fr))]">
      {stats.map((item, index) => {
        const content = (
          <>
            {item.icon ? (
              <span
                className={`grid h-7 w-7 shrink-0 place-items-center rounded-md ${toneClasses[item.tone || 'primary']}`}
              >
                <Icon name={item.icon} size={15} />
              </span>
            ) : null}
            <span className="min-w-0">
              <span className="block truncate text-sm font-semibold leading-tight text-on-surface">{item.value}</span>
              <span className="block truncate text-[10px] text-on-surface-variant">{item.label}</span>
            </span>
          </>
        );
        const className = `app-stat-card flex min-h-[54px] items-center gap-2.5 rounded-xl border border-outline-variant/15 bg-surface-container-low px-3 py-2.5 text-left ${
          item.onClick ? 'transition-colors hover:border-outline-variant/25 hover:bg-surface-container' : ''
        }`;
        return item.onClick ? (
          <button key={index} type="button" onClick={item.onClick} className={className}>
            {content}
          </button>
        ) : (
          <div key={index} className={className}>
            {content}
          </div>
        );
      })}
    </div>
  );
}

export function AdminToolbar({ children, className }: AdminToolbarProps) {
  return (
    <div
      className={mergeClassName(
        'app-page-toolbar shrink-0 rounded-xl border border-outline-variant/15 bg-surface-container-low px-3 py-2',
        className,
      )}
    >
      {children}
    </div>
  );
}

/**
 * ⚠️ 本组件渲染为普通 block <section>，scroll 模式只给 min-h-0 flex-1 overflow-hidden、
 * **不加 display:flex**。若内层滚动容器靠 flex-1 撑高（overflow-y-auto + flex-1），
 * 调用方必须显式传 className="flex h-full min-h-0 flex-col"，否则 flex-1 在 block
 * 父级里失效 → 滚动永不触发 → 内容被 overflow-hidden 裁死（AuditLogPage 移动端翻车实例）。
 * 内层用 h-full + overflow-auto 的写法（DownloadAdminPage 模式）则无需传 flex。
 */
export function AdminContentPanel({ children, className, scroll = false }: AdminContentPanelProps) {
  return (
    <section
      className={mergeClassName(
        `app-content-panel rounded-xl border border-outline-variant/15 bg-surface-container-low ${scroll ? 'min-h-0 flex-1 overflow-hidden' : ''}`,
        className,
      )}
    >
      {children}
    </section>
  );
}

export function AdminEmptyState({ icon, title, description, action, className }: AdminEmptyStateProps) {
  return (
    <div
      className={mergeClassName(
        // 绝对定位铺满内容区、顶部按视口比例锚定：位置不受上方 tabs/工具栏（流内兄弟）与
        // 描述文案行数影响，全站切换页面时空状态图标位置固定一致（内容区已挂 relative）。
        // 覆盖层本身 pointer-events-none：纯展示，不拦截流内兄弟（tabs/筛选行）的点击；仅 action 恢复交互
        'pointer-events-none absolute inset-0 flex min-h-[360px] flex-col items-center justify-start px-4 pt-[16dvh] text-center',
        className,
      )}
    >
      <span className="grid h-16 w-16 place-items-center rounded-2xl border border-outline-variant/15 bg-surface-container text-on-surface-variant/45">
        <Icon name={icon} size={34} />
      </span>
      <h2 className="mt-4 text-sm font-semibold text-on-surface">{title}</h2>
      {description ? (
        <p className="mt-1 max-w-sm text-xs leading-relaxed text-on-surface-variant">{description}</p>
      ) : null}
      {action ? <div className="pointer-events-auto mt-5 flex items-center justify-center">{action}</div> : null}
    </div>
  );
}

export function AdminErrorState({ title, description, retryLabel, onRetry, className }: AdminErrorStateProps) {
  const { t } = useTranslation();
  const visibleTitle = title ?? t('adminState.loadFailed');
  const visibleDescription = description ?? t('adminState.loadFailedDescription');
  const visibleRetryLabel = retryLabel ?? t('adminState.reload');
  return (
    <AdminEmptyState
      icon="error"
      title={visibleTitle}
      description={visibleDescription}
      className={className}
      action={
        onRetry ? (
          <AdminButton onClick={onRetry} icon="refresh" variant="primary">
            {visibleRetryLabel}
          </AdminButton>
        ) : null
      }
    />
  );
}

export function AdminLoadingState({ className, label }: AdminLoadingStateProps) {
  const { t } = useTranslation();
  return (
    <div className={mergeClassName('flex min-h-[320px] flex-1', className)}>
      <PageRefreshIndicator label={label ?? t('adminState.loading')} />
    </div>
  );
}

export function AdminManagementPage({
  title,
  meta,
  description,
  actions,
  headerNavigation,
  stats,
  toolbar,
  toolbarSticky,
  headerSticky,
  children,
  className,
  contentClassName,
}: AdminManagementPageProps) {
  const heroNode = (
    <AdminPageHero
      title={title}
      meta={meta}
      description={description}
      actions={actions}
      headerNavigation={headerNavigation}
      stats={stats}
    />
  );
  const statsNode = stats?.length ? <AdminStatsGrid stats={stats} /> : null;
  const toolbarNode = toolbar ? (
    <AdminToolbar className={toolbarSticky ? 'sticky top-0 z-20 !rounded-t-none shadow-sm' : undefined}>
      {toolbar}
    </AdminToolbar>
  ) : null;

  return (
    <div
      style={toolbarSticky || headerSticky ? { height: 'auto', flexShrink: 0 } : undefined}
      className={['app-page flex h-full min-h-0 flex-col gap-3 md:gap-4', className].filter(Boolean).join(' ')}
    >
      {headerSticky ? (
        /* 整块冻结：背景与滚动容器底色一致（移动端 surface / 桌面 surface-dim），
           盖住卡片间隙防止滚动内容透出；z-40 压过表头粘性层的 20/30。
           不加投影：常驻阴影会在浅色模式下把标题卡+统计+工具栏框出一个矩形
           （背景与页面同色的纯描边效果，深色模式下黑阴影不可见）。
           顶部呼吸间距放在块内（pt-4），使用方需同步去掉滚动容器包装层的顶部
           内边距（pt-0），使静止位=吸顶位——标题/工具栏从滚动第一像素起零位移。
           data-sticky-header：滚动定位补偿用（如选型页把当前步骤滚到吸顶头下方，
           否则步骤标题/首排选项卡会被整块吞掉——头高约 176px≈一整排图片卡） */
        <div
          data-sticky-header
          className="sticky top-0 z-40 flex flex-col gap-3 bg-surface pt-4 pb-3 md:gap-4 md:bg-surface-dim md:pb-4"
        >
          {heroNode}
          {statsNode}
          {toolbarNode}
        </div>
      ) : (
        <>
          {heroNode}
          {statsNode}
          {toolbarNode}
        </>
      )}
      <div
        className={[
          'app-page-content relative flex flex-col',
          toolbarSticky || headerSticky ? null : 'min-h-0 flex-1',
          contentClassName,
        ]
          .filter(Boolean)
          .join(' ')}
      >
        {children}
      </div>
    </div>
  );
}
