import { createHash } from 'node:crypto';

export const MAX_SEARCH_LENGTH = 200;
export const MAX_SEARCH_TERMS = 12;
export const MAX_MODEL_PAGE_SIZE = 200;
export const MAX_MODEL_PAGE = 1000;

const CONTROL_CHARS = /[\u0000-\u001F\u007F]/g;
const WHITESPACE = /\s+/g;
const MAX_SEARCH_ALIASES_PER_TERM = 48;
// 多词搜索的别名合计上限：12 个词各自触顶能拼出近 5000 个条件的语句，数据库规划它要吃几十 MB 内存。
// 正常的 12 词搜索（每词 5 个别名）合计 60 个，不受影响。
const MAX_SEARCH_ALIASES_TOTAL = 64;

const PIPE_SIZE_ALIAS_GROUPS = [
  ['1/8', '1／8', '1_8', '1分'],
  ['1/4', '1／4', '1_4', '1分半', '2分'],
  ['3/8', '3／8', '3_8', '3分'],
  ['1/2', '1／2', '1_2', '1.2寸', '4分'],
  ['5/8', '5／8', '5_8', '5分'],
  ['3/4', '3／4', '3_4', '3.4寸', '6分'],
  ['7/8', '7／8', '7_8', '7分'],
  ['1寸', '8分', '1英寸', '1in', '1"'],
] as const;

const SIZE_MULTIPLY_ALIAS_GROUP = ['*', 'x', 'X', '×', '叉'] as const;
const SEARCH_ALIAS_GROUPS = [...PIPE_SIZE_ALIAS_GROUPS, SIZE_MULTIPLY_ALIAS_GROUP] as const;

function firstQueryValue(value: unknown): unknown {
  return Array.isArray(value) ? value[0] : value;
}

function replaceAllLiteral(value: string, search: string, replacement: string) {
  return value.split(search).join(replacement);
}

function pushLimited(set: Set<string>, value: string) {
  if (set.size >= MAX_SEARCH_ALIASES_PER_TERM) return;
  const normalized = value.trim();
  if (normalized) set.add(normalized);
}

export function normalizeSearchParam(value: unknown, maxLength = MAX_SEARCH_LENGTH): string {
  const raw = firstQueryValue(value);
  if (typeof raw !== 'string') return '';
  const normalized = raw.replace(CONTROL_CHARS, ' ').replace(WHITESPACE, ' ').trim();
  return Array.from(normalized).slice(0, maxLength).join('');
}

export function numericQuery(value: unknown, fallback: number, min: number, max: number): number {
  const raw = firstQueryValue(value);
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

export function enumQuery<T extends string>(value: unknown, fallback: T, allowed: readonly T[]): T {
  const raw = firstQueryValue(value);
  if (typeof raw !== 'string') return fallback;
  return allowed.includes(raw as T) ? (raw as T) : fallback;
}

export function searchCacheToken(search: string): string {
  if (!search) return '';
  return createHash('sha256').update(search).digest('hex').slice(0, 20);
}

export function getSearchTerms(search: string): string[] {
  return search
    .split(WHITESPACE)
    .map((term) => term.trim())
    .filter(Boolean)
    .slice(0, MAX_SEARCH_TERMS);
}

export function getSearchTermAliases(term: string): string[] {
  const normalized = term.trim();
  if (!normalized) return [];
  const aliases = new Set<string>([normalized]);

  for (const group of SEARCH_ALIAS_GROUPS) {
    const currentAliases = Array.from(aliases);
    const sortedGroup = [...group].sort((a, b) => b.length - a.length);
    for (const current of currentAliases) {
      for (const source of sortedGroup) {
        if (source === 'x' || source === 'X') {
          for (const replacement of group) {
            if (replacement === source) continue;
            const next = replaceMultiplyLetter(current, source, replacement);
            if (next !== null) pushLimited(aliases, next);
          }
          continue;
        }
        if (!current.includes(source)) continue;
        for (const replacement of group) {
          if (replacement === source) continue;
          pushLimited(aliases, replaceAllLiteral(current, source, replacement));
        }
      }
    }
  }

  return Array.from(aliases).slice(0, MAX_SEARCH_ALIASES_PER_TERM);
}

// 字母 x/X 只在两侧都不挨着字母时才是乘号（独立成词，或紧邻数字如 10X20）：
// 型号里的 X（JCX-1/8）不是乘号，按乘号展开会让一个词膨胀出二十种写法。
function replaceMultiplyLetter(text: string, letter: string, replacement: string): string | null {
  const pattern = new RegExp(`(^|[\\s\\d])${letter}(?=[\\s\\d]|$)`, 'g');
  return pattern.test(text) ? text.replace(pattern, (_match, before: string) => before + replacement) : null;
}

const SEARCH_TEXT_COLUMNS = [
  'name',
  'originalName',
  'description',
  'partNumber',
  'category',
  'dimensions',
  'format',
  'originalFormat',
] as const;

export function modelTextSearchCondition(term: string, budget?: { left: number }): Record<string, unknown> {
  const allAliases = getSearchTermAliases(term);
  // 每个词至少保留原词：预算耗尽后，后面的词不再展开别名
  const allowed = budget ? Math.max(1, Math.min(allAliases.length, budget.left)) : allAliases.length;
  if (budget) budget.left -= allowed;
  const termAliases = allAliases.slice(0, allowed);
  const contains = (alias: string) => ({ contains: alias, mode: 'insensitive' as const });
  const nameMatches = { OR: termAliases.map((alias) => ({ name: contains(alias) })) };
  return {
    OR: [
      ...termAliases.flatMap((alias) => SEARCH_TEXT_COLUMNS.map((column) => ({ [column]: contains(alias) }))),
      // 关联表每个只出现一次，别名并进关联条件。逐别名各写一次会让语句带出几十个连接，
      // 数据库规划这类语句又慢又吃内存（实测单条峰值数百 MB），撞到容器内存上限会打断全部连接。
      { drawings: { some: nameMatches } },
      { categoryRef: { is: nameMatches } },
      { group: { is: nameMatches } },
    ],
  };
}

export function modelTextSearchWhere(search: string): Record<string, unknown> | null {
  const terms = getSearchTerms(search);
  if (!terms.length) return null;
  if (terms.length === 1) return modelTextSearchCondition(terms[0]);
  const budget = { left: MAX_SEARCH_ALIASES_TOTAL };
  return { AND: terms.map((term) => modelTextSearchCondition(term, budget)) };
}
