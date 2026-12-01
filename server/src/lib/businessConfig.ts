import { config } from './config.js';
import { getAllSettings } from './settings.js';

export type StatusConfig = {
  value: string;
  label: string;
  color?: string;
  bg?: string;
  tab?: boolean;
  terminal?: boolean;
};

export type TicketClassificationConfig = {
  value: string;
  label: string;
  icon: string;
  desc: string;
  enabled?: boolean;
};

export type SupportStepConfig = {
  icon: string;
  title: string;
  desc: string;
};

export type NavItemConfig = {
  label: string;
  icon: string;
  path: string;
  enabled?: boolean;
  roles?: ('USER' | 'ADMIN')[];
};

export type UploadPolicy = {
  modelFormats: string[];
  modelMaxSizeMb: number;
  modelDrawingMaxSizeMb: number;
  batchArchiveMaxSizeMb: number;
  chunkSizeMb: number;
  chunkThresholdMb: number;
  optionImageMaxSizeMb: number;
  optionImageMimePattern: string;
  selectionPdfMaxSizeMb: number;
  selectionImportMaxSizeMb: number;
  selectionImportMaxRows: number;
  selectionImportMaxColumns: number;
  selectionTransferMaxSizeMb: number;
  productWallImageMaxSizeMb: number;
  productWallUploadMaxFiles: number;
  productWallArchiveExtractMaxFiles: number;
  ticketAttachmentMaxSizeMb: number;
  ticketAttachmentExts: string[];
  ticketAttachmentMaxCount: number;
};

export const DEFAULT_INQUIRY_STATUSES: StatusConfig[] = [
  { value: 'draft', label: '草稿', color: 'text-on-surface-variant', bg: 'bg-surface-container-highest' },
  { value: 'submitted', label: '待处理', color: 'text-blue-500', bg: 'bg-blue-500/10', tab: true },
  { value: 'quoted', label: '已回复', color: 'text-green-600', bg: 'bg-green-500/10', tab: true },
  {
    value: 'accepted',
    label: '已转销售',
    color: 'text-emerald-600',
    bg: 'bg-emerald-500/10',
    tab: true,
    terminal: true,
  },
  { value: 'rejected', label: '已关闭', color: 'text-red-500', bg: 'bg-red-500/10', tab: true, terminal: true },
  {
    value: 'cancelled',
    label: '已取消',
    color: 'text-on-surface-variant',
    bg: 'bg-surface-container-highest',
    terminal: true,
  },
];

const INQUIRY_STATUS_LABELS: Record<string, string> = {
  submitted: '待处理',
  quoted: '已回复',
  accepted: '已转销售',
  rejected: '已关闭',
};

function normalizeInquiryStatuses(items: StatusConfig[]) {
  return items.map((item) =>
    INQUIRY_STATUS_LABELS[item.value] ? { ...item, label: INQUIRY_STATUS_LABELS[item.value] } : item,
  );
}

export const DEFAULT_TICKET_STATUSES: StatusConfig[] = [
  { value: 'open', label: '待处理', color: 'text-primary-container', bg: 'bg-primary-container/10', tab: true },
  { value: 'waiting_user', label: '待回复', color: 'text-amber-600', bg: 'bg-amber-500/10', tab: true },
  { value: 'in_progress', label: '处理中', color: 'text-blue-500', bg: 'bg-blue-500/10', tab: true },
  { value: 'resolved', label: '已解决', color: 'text-green-500', bg: 'bg-green-500/10', tab: true },
  {
    value: 'closed',
    label: '已关闭',
    color: 'text-on-surface-variant',
    bg: 'bg-surface-container-highest',
    tab: true,
    terminal: true,
  },
];

export const DEFAULT_TICKET_CLASSIFICATIONS: TicketClassificationConfig[] = [
  { value: 'dimension', label: '尺寸修改', icon: 'straighten', desc: '调整模型尺寸参数', enabled: true },
  { value: 'material', label: '材料变更', icon: 'layers', desc: '更换材料属性', enabled: true },
  { value: 'novel', label: '新零件设计', icon: 'add', desc: '全新零件定制', enabled: true },
  { value: 'topology', label: '错误报告', icon: 'error', desc: '报告拓扑问题', enabled: true },
];

export const DEFAULT_SUPPORT_STEPS: SupportStepConfig[] = [
  { icon: 'assignment_add', title: '提交需求', desc: '描述您的定制要求' },
  { icon: 'build', title: '工程师评估', desc: '技术团队评估方案' },
  { icon: 'precision_manufacturing', title: '模型修改', desc: '执行定制化修改' },
  { icon: 'check_circle', title: '交付验收', desc: '确认最终模型' },
];

export const DEFAULT_NAV: NavItemConfig[] = [
  { label: '模型库', icon: 'dashboard', path: '/', enabled: true },
  { label: '产品选型', icon: 'tune', path: '/selection', enabled: true },
  { label: '产品图库', icon: 'image', path: '/product-wall', enabled: true },
  { label: '临时看图', icon: 'view_in_ar', path: '/temp-viewer', enabled: true },
  { label: '规格查询', icon: 'straighten', path: '/thread-size', enabled: true },
  { label: '我的收藏', icon: 'star', path: '/favorites', enabled: true },
  { label: '我的分享', icon: 'share', path: '/my-shares', enabled: true },
  { label: '下载历史', icon: 'download', path: '/downloads', enabled: true },
  { label: '我的询价', icon: 'request_quote', path: '/my-inquiries', enabled: true },
  { label: '我的工单', icon: 'assignment_add', path: '/my-tickets', enabled: true },
  { label: '技术支持', icon: 'support_agent', path: '/support', enabled: true },
  { label: '模型管理', icon: 'view_in_ar', path: '/admin/models', enabled: true, roles: ['ADMIN'] },
  { label: '分类管理', icon: 'folder', path: '/admin/categories', enabled: true, roles: ['ADMIN'] },
  { label: '选型管理', icon: 'tune', path: '/admin/selections', enabled: true, roles: ['ADMIN'] },
  { label: '询价管理', icon: 'receipt_long', path: '/admin/inquiries', enabled: true, roles: ['ADMIN'] },
  { label: '工单处理', icon: 'build', path: '/admin/tickets', enabled: true, roles: ['ADMIN'] },
  { label: '用户管理', icon: 'group', path: '/admin/users', enabled: true, roles: ['ADMIN'] },
  { label: '分享管理', icon: 'share', path: '/admin/shares', enabled: true, roles: ['ADMIN'] },
  { label: '下载统计', icon: 'download', path: '/admin/downloads', enabled: true, roles: ['ADMIN'] },
  { label: '操作日志', icon: 'schedule', path: '/admin/audit', enabled: true, roles: ['ADMIN'] },
  { label: '系统设置', icon: 'settings', path: '/admin/settings', enabled: true, roles: ['ADMIN'] },
];

export const DEFAULT_USER_NAV = DEFAULT_NAV.filter((item) => !isAdminOnly(item));
export const DEFAULT_ADMIN_NAV = DEFAULT_NAV;

export const DEFAULT_MOBILE_NAV: NavItemConfig[] = [
  { label: '首页', icon: 'dashboard', path: '/', enabled: true },
  { label: '选型', icon: 'tune', path: '/selection', enabled: true },
  { label: '收藏', icon: 'star', path: '/favorites', enabled: true },
  { label: '工单', icon: 'assignment_add', path: '/my-tickets', enabled: true },
  { label: '我的', icon: 'person', path: '/profile', enabled: true },
];

export const DEFAULT_UPLOAD_POLICY: UploadPolicy = {
  modelFormats: ['step', 'stp', 'iges', 'igs'],
  modelMaxSizeMb: Math.max(1, Math.round(config.maxFileSize / 1024 / 1024)),
  modelDrawingMaxSizeMb: Math.max(1, Math.round(config.maxFileSize / 1024 / 1024)),
  batchArchiveMaxSizeMb: 51200,
  chunkSizeMb: 5,
  chunkThresholdMb: 20,
  optionImageMaxSizeMb: 5,
  optionImageMimePattern: 'image\\/(png|jpe?g|gif|webp|svg\\+xml)',
  selectionPdfMaxSizeMb: 50,
  selectionImportMaxSizeMb: 5,
  selectionImportMaxRows: 10000,
  selectionImportMaxColumns: 200,
  selectionTransferMaxSizeMb: 200,
  productWallImageMaxSizeMb: 8,
  productWallUploadMaxFiles: 20,
  productWallArchiveExtractMaxFiles: 100,
  ticketAttachmentMaxSizeMb: 5,
  ticketAttachmentMaxCount: 5,
  ticketAttachmentExts: [
    '.jpg',
    '.jpeg',
    '.png',
    '.gif',
    '.webp',
    '.svg',
    '.bmp',
    '.pdf',
    '.doc',
    '.docx',
    '.xls',
    '.xlsx',
    '.ppt',
    '.pptx',
    '.txt',
    '.csv',
    '.zip',
    '.rar',
    '.7z',
    '.step',
    '.stp',
    '.iges',
    '.igs',
    '.stl',
  ],
};

const SUPPORTED_MODEL_UPLOAD_FORMATS = new Set(DEFAULT_UPLOAD_POLICY.modelFormats);

function stringList(value: unknown, fallback: string[] = []): string[] {
  if (Array.isArray(value)) return value.map((item) => String(item));
  if (typeof value === 'string') {
    return value
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return fallback;
}

export function normalizeUploadPolicy(policy: UploadPolicy): UploadPolicy {
  const modelFormats = Array.from(
    new Set(
      stringList(policy.modelFormats)
        .map((item) => item.toLowerCase())
        .filter((item) => SUPPORTED_MODEL_UPLOAD_FORMATS.has(item)),
    ),
  );
  const clamp = (value: unknown, fallback: number, min: number, max: number) => {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
  };
  return {
    ...policy,
    modelFormats: modelFormats.length ? modelFormats : DEFAULT_UPLOAD_POLICY.modelFormats,
    modelMaxSizeMb: clamp(policy.modelMaxSizeMb, DEFAULT_UPLOAD_POLICY.modelMaxSizeMb, 1, 102400),
    modelDrawingMaxSizeMb: clamp(policy.modelDrawingMaxSizeMb, DEFAULT_UPLOAD_POLICY.modelDrawingMaxSizeMb, 1, 102400),
    batchArchiveMaxSizeMb: clamp(policy.batchArchiveMaxSizeMb, DEFAULT_UPLOAD_POLICY.batchArchiveMaxSizeMb, 1, 102400),
    chunkSizeMb: clamp(policy.chunkSizeMb, DEFAULT_UPLOAD_POLICY.chunkSizeMb, 1, 1024),
    chunkThresholdMb: clamp(policy.chunkThresholdMb, DEFAULT_UPLOAD_POLICY.chunkThresholdMb, 1, 102400),
    optionImageMaxSizeMb: clamp(policy.optionImageMaxSizeMb, DEFAULT_UPLOAD_POLICY.optionImageMaxSizeMb, 1, 100),
    selectionPdfMaxSizeMb: clamp(policy.selectionPdfMaxSizeMb, DEFAULT_UPLOAD_POLICY.selectionPdfMaxSizeMb, 1, 200),
    selectionImportMaxSizeMb: clamp(
      policy.selectionImportMaxSizeMb,
      DEFAULT_UPLOAD_POLICY.selectionImportMaxSizeMb,
      1,
      100,
    ),
    selectionImportMaxRows: clamp(
      policy.selectionImportMaxRows,
      DEFAULT_UPLOAD_POLICY.selectionImportMaxRows,
      1,
      200000,
    ),
    selectionImportMaxColumns: clamp(
      policy.selectionImportMaxColumns,
      DEFAULT_UPLOAD_POLICY.selectionImportMaxColumns,
      1,
      1000,
    ),
    selectionTransferMaxSizeMb: clamp(
      policy.selectionTransferMaxSizeMb,
      DEFAULT_UPLOAD_POLICY.selectionTransferMaxSizeMb,
      1,
      2048,
    ),
    productWallImageMaxSizeMb: clamp(
      policy.productWallImageMaxSizeMb,
      DEFAULT_UPLOAD_POLICY.productWallImageMaxSizeMb,
      1,
      50,
    ),
    productWallUploadMaxFiles: clamp(
      policy.productWallUploadMaxFiles,
      DEFAULT_UPLOAD_POLICY.productWallUploadMaxFiles,
      1,
      50,
    ),
    productWallArchiveExtractMaxFiles: clamp(
      policy.productWallArchiveExtractMaxFiles,
      DEFAULT_UPLOAD_POLICY.productWallArchiveExtractMaxFiles,
      1,
      500,
    ),
    ticketAttachmentMaxSizeMb: clamp(
      policy.ticketAttachmentMaxSizeMb,
      DEFAULT_UPLOAD_POLICY.ticketAttachmentMaxSizeMb,
      1,
      100,
    ),
    ticketAttachmentMaxCount: clamp(
      policy.ticketAttachmentMaxCount,
      DEFAULT_UPLOAD_POLICY.ticketAttachmentMaxCount,
      1,
      20,
    ),
    ticketAttachmentExts: Array.from(
      new Set(
        stringList(policy.ticketAttachmentExts, DEFAULT_UPLOAD_POLICY.ticketAttachmentExts)
          .map((item) => String(item).trim().toLowerCase())
          .filter(Boolean)
          .map((item) => (item.startsWith('.') ? item : `.${item}`)),
      ),
    ),
  };
}

export function isAdminOnly(item: NavItemConfig): boolean {
  if (item.roles?.includes('ADMIN')) return true;
  return item.path.startsWith('/admin/');
}

function enabled<T extends { enabled?: boolean; path?: string }>(items: T[]): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    if (item.enabled === false) return false;
    if ('path' in item && typeof item.path === 'string') {
      if (seen.has(item.path)) return false;
      seen.add(item.path);
    }
    return true;
  });
}

function migrateLegacyNav(all: Record<string, unknown>): NavItemConfig[] | null {
  const navItems = jsonSetting<NavItemConfig[] | undefined>(all.nav_items, undefined);
  if (navItems) return navItems;

  const userItems = jsonSetting<NavItemConfig[] | undefined>(all.nav_user_items, undefined);
  const adminItems = jsonSetting<NavItemConfig[] | undefined>(all.nav_admin_items, undefined);
  if (!userItems && !adminItems) return null;

  const merged: NavItemConfig[] = [...(userItems || [])];
  const existingPaths = new Set(merged.map((i) => i.path));
  for (const item of adminItems || []) {
    if (!existingPaths.has(item.path)) {
      merged.push({ ...item, roles: ['ADMIN'] });
      existingPaths.add(item.path);
    }
  }
  return merged;
}

export const DEFAULT_SELECTION_THREAD_PRIORITY: Record<string, number> = {
  R: 0,
  RC: 0,
  G: 1,
  '': 2,
  NPT: 3,
  PT: 4,
  ZG: 4,
  M: 5,
};

export const DEFAULT_PAGE_SIZE_POLICY = {
  homeDefault: 20,
  homeMax: 200,
  homeOption1: 20,
  homeOption2: 40,
  homeOption3: 60,
  homeOption4: 120,
  selectionDefault: 50,
  selectionMax: 1000,
  selectionAdminRenderBatch: 120,
  selectionGeneratePreviewPageSize: 50,
  inquiryAdminDefault: 20,
  inquiryAdminMax: 100,
  ticketListMax: 50,
  notificationDefault: 20,
  notificationMax: 100,
  adminUserDefault: 20,
  adminUserMax: 100,
  shareAdminDefault: 20,
  shareAdminMax: 100,
  auditDefault: 50,
  auditMax: 100,
  userBatchDownloadMax: 100,
  adminBatchDownloadMax: 50,
};

export function jsonSetting<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string') return value && typeof value === 'object' ? (value as T) : fallback;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? (parsed as T) : fallback;
  } catch {
    return fallback;
  }
}

/**
 * 个体数值设置 → number（无效回退 fallback）。让 admin 可见的个体设置覆盖 upload_policy JSON。
 * （修复死设置：product_wall_max_* / ticket_attachment_max_mb 原先被忽略，UI 显示与实际不符。）
 */
function numPolicyField(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/** 个体扩展名设置（逗号分隔）→ string[]（空/无效回退 fallback）。 */
function parseExtsField(value: unknown, fallback: string[]): string[] {
  if (typeof value !== 'string') return fallback;
  const exts = Array.from(
    new Set(
      value
        .split(',')
        .map((item) => item.trim().toLowerCase())
        .filter(Boolean)
        .map((item) => (item.startsWith('.') ? item : `.${item}`)),
    ),
  );
  return exts.length ? exts : fallback;
}

export async function getBusinessConfig() {
  const all = await getAllSettings();
  return {
    inquiryStatuses: normalizeInquiryStatuses(
      jsonSetting<StatusConfig[]>(all.inquiry_statuses, DEFAULT_INQUIRY_STATUSES),
    ),
    ticketStatuses: jsonSetting<StatusConfig[]>(all.ticket_statuses, DEFAULT_TICKET_STATUSES),
    ticketClassifications: jsonSetting<TicketClassificationConfig[]>(
      all.ticket_classifications,
      DEFAULT_TICKET_CLASSIFICATIONS,
    ),
    supportProcessSteps: jsonSetting<SupportStepConfig[]>(all.support_process_steps, DEFAULT_SUPPORT_STEPS),
    navItems: enabled(migrateLegacyNav(all) || DEFAULT_NAV),
    navMobileItems: enabled(jsonSetting<NavItemConfig[]>(all.nav_mobile_items, DEFAULT_MOBILE_NAV)),
    uploadPolicy: normalizeUploadPolicy({
      ...DEFAULT_UPLOAD_POLICY,
      ...jsonSetting<Partial<UploadPolicy>>(all.upload_policy, {}),
      // admin 可见的个体设置为权威来源，覆盖 upload_policy JSON
      productWallImageMaxSizeMb: numPolicyField(
        all.product_wall_max_image_mb,
        DEFAULT_UPLOAD_POLICY.productWallImageMaxSizeMb,
      ),
      productWallUploadMaxFiles: numPolicyField(
        all.product_wall_max_batch_count,
        DEFAULT_UPLOAD_POLICY.productWallUploadMaxFiles,
      ),
      productWallArchiveExtractMaxFiles: numPolicyField(
        all.product_wall_max_zip_extract,
        DEFAULT_UPLOAD_POLICY.productWallArchiveExtractMaxFiles,
      ),
      ticketAttachmentMaxSizeMb: numPolicyField(
        all.ticket_attachment_max_mb,
        DEFAULT_UPLOAD_POLICY.ticketAttachmentMaxSizeMb,
      ),
      ticketAttachmentMaxCount: numPolicyField(
        all.ticket_attachment_max_count,
        DEFAULT_UPLOAD_POLICY.ticketAttachmentMaxCount,
      ),
      ticketAttachmentExts: parseExtsField(all.ticket_attachment_types, DEFAULT_UPLOAD_POLICY.ticketAttachmentExts),
    }),
    selectionEnableMatch: all.selection_enable_match !== false,
    selectionThreadPriority: {
      ...DEFAULT_SELECTION_THREAD_PRIORITY,
      ...jsonSetting<Record<string, number>>(all.selection_thread_priority, {}),
    },
    pageSizePolicy: clampPageSizePolicy({
      ...DEFAULT_PAGE_SIZE_POLICY,
      ...jsonSetting<Partial<typeof DEFAULT_PAGE_SIZE_POLICY>>(all.page_size_policy, {}),
    }),
  };
}

/**
 * v6.2.2：分页上限硬顶。旧默认 homeMax=10000 / selectionMax=50000（且可能已持久化进
 * page_size_policy 设置）允许匿名一次拉走全库模型元数据（选型 filter 单响应可达 5 万条，
 * 拖库 + 带宽放大）。站内合法最大单页是选型后台渲染批次 120，硬顶取其上方整数档：
 * 模型列表 200、选型 1000。管理端在硬顶内调小有效，调大无效（静默截到硬顶）。
 */
const PAGE_SIZE_HARD_CEILINGS = { homeMax: 200, selectionMax: 1000 } as const;

function clampPageSizePolicy(policy: typeof DEFAULT_PAGE_SIZE_POLICY): typeof DEFAULT_PAGE_SIZE_POLICY {
  const clampCeiling = (value: number, ceiling: number): number => {
    const parsed = Math.floor(Number(value));
    return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, ceiling) : ceiling;
  };
  return {
    ...policy,
    homeMax: clampCeiling(policy.homeMax, PAGE_SIZE_HARD_CEILINGS.homeMax),
    selectionMax: clampCeiling(policy.selectionMax, PAGE_SIZE_HARD_CEILINGS.selectionMax),
  };
}

export function labelFor(items: StatusConfig[] | TicketClassificationConfig[], value: string): string {
  return items.find((item) => item.value === value)?.label || value;
}
