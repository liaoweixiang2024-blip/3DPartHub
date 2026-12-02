import { getInvisibleCategoryIds } from '../services/categoryAccess.js';
import { MODEL_STATUS } from '../services/modelStatus.js';
import { cacheGetOrSet, TTL } from './cache.js';
import { prisma } from './prisma.js';

export type ModelMatchValue = { id: string; thumbnailUrl: string | null };

type MatchIndexEntry = [string, ModelMatchValue];

/**
 * Normalize a string for fuzzy matching:
 * - lowercase, remove spaces, treat _ and / as equivalent
 */
function normalizePN(s: string): string {
  return s.toLowerCase().replace(/\s+/g, '').replace(/[/]/g, '_');
}

/**
 * Build a match map: for each selection product modelNo, find the matching model.
 * Matches against model.name (exact, after normalization; 「中文名_型号」的型号尾段也建了键).
 * When multiple versions exist in a group, prefers the primary.
 *
 * 注意：只做精确匹配。此前的「包含兜底」（型号段互为子串即可匹配）在同号不同物的
 * 家族/变体/尺寸间大量错配，例如：TKN-PC4-01（铜快拧）↔ 白色直快插_PC4-01（塑料
 * 快插）、BZHF-W-1 ↔ BZHF-W-1/2（口径不同）、QG-W-20L-B-11 ↔ QG-W-20L（变体不同）、
 * KP5404-25 ↔ KP5404-25-DC24V（电压配置不同）——差一段就是不同的东西，
 * 宁可不配（结果卡不显示 3D 缩略图）不可错配。
 */
export async function buildModelMatchMap(modelNos: string[]) {
  const result = new Map<string, ModelMatchValue>();

  if (modelNos.length === 0) return result;

  const { value: matchIndex } = await cacheGetOrSet<MatchIndexEntry[]>(
    'cache:models:match-index:v5',
    TTL.MODEL_MATCH_INDEX,
    buildModelMatchIndex,
    { lockTtlMs: 30_000, waitTimeoutMs: 20_000, pollMs: 50 },
  );

  const normMap = new Map<string, ModelMatchValue>(matchIndex);

  for (const raw of modelNos) {
    const exact = normMap.get(normalizePN(raw));
    if (exact) result.set(raw, exact);
  }

  return result;
}

/**
 * 按请求方可见性过滤匹配结果：受限分类下的模型不进响应——匹配值虽只有 id/缩略图，
 * 但受限模型的「存在、型号、外观」同样不该对无权访客泄露（模型详情/下载本就 404，
 * 匹配结果不能成为旁路）。viewer 传当前请求身份（匿名传 null），就地删除并返回 map。
 */
export async function filterModelMatchByVisibility(
  map: Map<string, ModelMatchValue>,
  viewer: { role?: string | null; userId?: string | null } | null = {},
): Promise<Map<string, ModelMatchValue>> {
  if (map.size === 0) return map;
  const invisibleCategories = await getInvisibleCategoryIds(viewer?.role ?? null, viewer?.userId ?? null);
  if (invisibleCategories.size === 0) return map;
  const matchedIds = Array.from(new Set(Array.from(map.values()).map((m) => m.id)));
  const restrictedModels = await prisma.model.findMany({
    where: { id: { in: matchedIds }, categoryId: { in: Array.from(invisibleCategories) } },
    select: { id: true },
  });
  if (restrictedModels.length === 0) return map;
  const restrictedIds = new Set(restrictedModels.map((m) => m.id));
  for (const [key, value] of map) {
    if (restrictedIds.has(value.id)) map.delete(key);
  }
  return map;
}

async function buildModelMatchIndex(): Promise<MatchIndexEntry[]> {
  const allModels = await prisma.model.findMany({
    // 只索引已完成模型：未完成/下架模型本就不可见不可下载，进索引会把
    // id+缩略图泄露到匿名分享页/公开向导页的匹配结果里
    where: { status: MODEL_STATUS.COMPLETED },
    select: { id: true, name: true, thumbnailUrl: true, groupId: true },
  });

  // Collect groupIds to find primary models
  const groupIds = new Set(allModels.map((m) => m.groupId).filter(Boolean) as string[]);
  const primaryIds = new Set<string>();
  if (groupIds.size > 0) {
    const groups = await prisma.modelGroup.findMany({
      where: { id: { in: Array.from(groupIds) } },
      select: { id: true, primaryId: true },
    });
    for (const g of groups) {
      if (g.primaryId) primaryIds.add(g.primaryId);
    }
  }

  // Build normalized lookup: normalized name → ALL matching models
  const normBuckets = new Map<string, { id: string; thumbnailUrl: string | null; isPrimary: boolean }[]>();
  const addBucket = (nk: string, m: { id: string; thumbnailUrl: string | null }) => {
    if (!nk) return;
    if (!normBuckets.has(nk)) normBuckets.set(nk, []);
    normBuckets.get(nk)!.push({ id: m.id, thumbnailUrl: m.thumbnailUrl, isPrimary: primaryIds.has(m.id) });
  };
  for (const m of allModels) {
    const nk = normalizePN(m.name);
    addBucket(nk, m);
    // 站内命名规约「中文名_型号」（如 白色联管直通_PU8）：型号段单独立 key，
    // 选型产品的 PU8 才能精确命中（匹配只走精确，见 buildModelMatchMap 注释）。
    // 型号段取「第一个 _ 之后」的整段：型号里的 / 在文件名中被清洗成 _（SLF-3/8 → 不锈钢内牙弯头_SLF-3_8），
    // 按全部 _ 切分会把尾段切碎成 "8"；最后一个 _ 段同时保留，兼容历史「A_B_C 只以 C 为型号」的命名
    const segments = nk.split('_');
    if (segments.length > 1) {
      const tail = segments.slice(1).join('_');
      if (tail) addBucket(tail, m);
      const last = segments[segments.length - 1];
      if (last && last !== tail) addBucket(last, m);
    }
  }

  // Flatten: pick primary if available, else first
  const normMap = new Map<string, { id: string; thumbnailUrl: string | null }>();
  for (const [nk, bucket] of normBuckets) {
    const primary = bucket.find((b) => b.isPrimary);
    const selected = primary ?? bucket[0];
    normMap.set(nk, { id: selected.id, thumbnailUrl: selected.thumbnailUrl });
  }
  return Array.from(normMap.entries());
}
