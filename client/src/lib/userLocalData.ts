/* 按账号隔离的本地数据。这些 localStorage 键不带账号标识，换账号登录、退出登录后并不会
   自动失效——共用设备时，下一位使用者会读到上一位的选型草稿、收藏与询价联系人。 */

export const INQUIRY_CONTACT_TEMPLATE_KEY_PREFIX = 'inquiry-contact-template';

/** 选型向导草稿（分组/已选参数/搜索词） */
export const SELECTION_WIZARD_SNAPSHOT_KEY = 'selection:wizard-snapshot';

/** 收藏 store 的持久化键（zustand persist） */
export const FAVORITES_STORAGE_KEY = 'favorites-storage';

/* 本地数据当前归属的账号：有值=该账号的数据；空串=已退出登录；键不存在=从未记录（升级前） */
const DATA_OWNER_KEY = 'auth-local-data-owner';

type ScopedStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>;

export function inquiryContactTemplateKey(userId?: string | null): string {
  return userId ? `${INQUIRY_CONTACT_TEMPLATE_KEY_PREFIX}:${userId}` : INQUIRY_CONTACT_TEMPLATE_KEY_PREFIX;
}

function isUserScopedKey(key: string) {
  return (
    key === FAVORITES_STORAGE_KEY ||
    key === SELECTION_WIZARD_SNAPSHOT_KEY ||
    key.startsWith(`${INQUIRY_CONTACT_TEMPLATE_KEY_PREFIX}:`) ||
    key === INQUIRY_CONTACT_TEMPLATE_KEY_PREFIX
  );
}

function removeUserScopedKeys(storage: ScopedStorage): void {
  const doomed: string[] = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (key && isUserScopedKey(key)) doomed.push(key);
  }
  for (const key of doomed) storage.removeItem(key);
}

/** 账号变化时同步本地数据：退出登录、或换了账号，就清掉上一位的。返回是否执行了清理。
 *  退出登录后再登录不清（这期间的数据是本机匿名使用留下的）；但键不存在（升级前从未
 *  记录）时出现登录账号要清一次——旧版本留下的全局数据无法判断归属。 */
export function syncUserScopedLocalData(
  userId: string | null | undefined,
  storage: ScopedStorage = window.localStorage,
): boolean {
  let owner: string | null;
  try {
    owner = storage.getItem(DATA_OWNER_KEY);
  } catch {
    return false;
  }
  const next = userId ?? null;
  if (next === owner || (next === null && owner === '')) return false;

  const keepExistingData = (next === null && owner === null) || (next !== null && owner === '');
  try {
    if (!keepExistingData) removeUserScopedKeys(storage);
    storage.setItem(DATA_OWNER_KEY, next ?? '');
  } catch {
    // 隐私模式 / 存储被禁用：本地数据本来就是尽力而为
  }
  return !keepExistingData;
}
