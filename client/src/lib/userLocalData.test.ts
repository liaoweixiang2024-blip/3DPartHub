import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import {
  FAVORITES_STORAGE_KEY,
  INQUIRY_CONTACT_TEMPLATE_KEY_PREFIX,
  SELECTION_WIZARD_SNAPSHOT_KEY,
  inquiryContactTemplateKey,
  syncUserScopedLocalData,
} from './userLocalData';

function createStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    get length() {
      return map.size;
    },
    key: (index: number) => Array.from(map.keys())[index] ?? null,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
}

const USER_A_TEMPLATE_KEY = `${INQUIRY_CONTACT_TEMPLATE_KEY_PREFIX}:user-a`;

const PREVIOUS_USER_DATA = {
  [FAVORITES_STORAGE_KEY]: '{"state":{"favoriteIds":["m1","m2"]}}',
  [SELECTION_WIZARD_SNAPSHOT_KEY]: '{"v":1,"savedAt":1}',
  [USER_A_TEMPLATE_KEY]: '{"contactName":"张三","contactPhone":"13800000000"}',
  [INQUIRY_CONTACT_TEMPLATE_KEY_PREFIX]: '{"contactName":"李四"}',
  'auth-v2': '{"state":{"rememberMe":true}}',
  'selection:recent': '[]',
  i18nextLng: 'zh-CN',
};

function assertScopedDataCleared(storage: ReturnType<typeof createStorage>) {
  for (const key of [
    FAVORITES_STORAGE_KEY,
    SELECTION_WIZARD_SNAPSHOT_KEY,
    USER_A_TEMPLATE_KEY,
    INQUIRY_CONTACT_TEMPLATE_KEY_PREFIX,
  ]) {
    assert.equal(storage.getItem(key), null, key);
  }
  for (const key of ['auth-v2', 'selection:recent', 'i18nextLng']) {
    assert.equal(storage.getItem(key), PREVIOUS_USER_DATA[key as keyof typeof PREVIOUS_USER_DATA], key);
  }
}

/* 归属记录是模块内部键，测试通过先登录一次来建立「这些数据属于 user-a」的状态 */
function storageOwnedByUserA() {
  const storage = createStorage();
  assert.equal(syncUserScopedLocalData('user-a', storage), true);
  for (const [key, value] of Object.entries(PREVIOUS_USER_DATA)) storage.setItem(key, value);
  return storage;
}

describe('inquiryContactTemplateKey', () => {
  it('namespaces the template by account and keeps the legacy key when there is no account', () => {
    assert.equal(inquiryContactTemplateKey('user-a'), 'inquiry-contact-template:user-a');
    assert.equal(inquiryContactTemplateKey(undefined), 'inquiry-contact-template');
    assert.equal(inquiryContactTemplateKey(null), 'inquiry-contact-template');
  });
});

describe('syncUserScopedLocalData', () => {
  it('an anonymous visitor on a fresh browser keeps their own data', () => {
    const storage = createStorage({ [SELECTION_WIZARD_SNAPSHOT_KEY]: '{"v":1}' });
    assert.equal(syncUserScopedLocalData(null, storage), false);
    assert.equal(storage.getItem(SELECTION_WIZARD_SNAPSHOT_KEY), '{"v":1}');
  });

  it('a signed-in account with no ownership record wipes leftovers from before the upgrade', () => {
    const storage = createStorage(PREVIOUS_USER_DATA);
    assert.equal(syncUserScopedLocalData('user-b', storage), true);
    assertScopedDataCleared(storage);
  });

  it('logging out clears the account data and unrelated keys survive', () => {
    const storage = storageOwnedByUserA();
    assert.equal(syncUserScopedLocalData(null, storage), true);
    assertScopedDataCleared(storage);
  });

  it('logging in after a logout keeps what was created anonymously on this device', () => {
    const storage = createStorage();
    assert.equal(syncUserScopedLocalData('user-a', storage), true);
    assert.equal(syncUserScopedLocalData(null, storage), true);
    storage.setItem(SELECTION_WIZARD_SNAPSHOT_KEY, '{"v":1,"savedAt":5}');
    assert.equal(syncUserScopedLocalData('user-b', storage), false);
    assert.equal(storage.getItem(SELECTION_WIZARD_SNAPSHOT_KEY), '{"v":1,"savedAt":5}');
  });

  it('switching to another account clears the previous account data', () => {
    const storage = createStorage();
    assert.equal(syncUserScopedLocalData('user-a', storage), true);
    storage.setItem(FAVORITES_STORAGE_KEY, '{"state":{"favoriteIds":["m1"]}}');
    storage.setItem(USER_A_TEMPLATE_KEY, '{"contactName":"张三"}');
    assert.equal(syncUserScopedLocalData('user-b', storage), true);
    assert.equal(storage.getItem(FAVORITES_STORAGE_KEY), null);
    assert.equal(storage.getItem(USER_A_TEMPLATE_KEY), null);
  });

  it('the same account and a repeated anonymous call leave everything in place', () => {
    const storage = storageOwnedByUserA();
    assert.equal(syncUserScopedLocalData('user-a', storage), false);
    assert.equal(syncUserScopedLocalData('user-a', storage), false);
    assert.equal(storage.getItem(FAVORITES_STORAGE_KEY), PREVIOUS_USER_DATA[FAVORITES_STORAGE_KEY]);
    assert.equal(syncUserScopedLocalData(null, storage), true);
    storage.setItem(FAVORITES_STORAGE_KEY, '{}');
    assert.equal(syncUserScopedLocalData(null, storage), false);
    assert.equal(storage.getItem(FAVORITES_STORAGE_KEY), '{}');
  });

  it('does not throw when storage is unavailable', () => {
    const unavailable = () => {
      throw new Error('SecurityError');
    };
    const broken = { length: 0, key: () => null, getItem: unavailable, setItem: unavailable, removeItem: unavailable };
    assert.equal(syncUserScopedLocalData('user-a', broken), false);
  });
});
