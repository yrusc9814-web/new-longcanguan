export const DRAFT_STORAGE_PREFIX = 'dafan_v3_draft_';

export interface FormDraftStore {
  save(key: string, payload: unknown): boolean;
  get<T = Record<string, unknown>>(key: string): T | null;
  has(key: string): boolean;
  clear(key: string): void;
  clearAll(): void;
  listKeys(): string[];
}

function normalizeDraftKey(raw: string): string {
  return String(raw || '').trim();
}

export function createFormDraftStore(
  storage: Pick<
    Storage,
    'getItem' | 'setItem' | 'removeItem' | 'length' | 'key'
  > | null = typeof localStorage !== 'undefined' ? localStorage : null,
): FormDraftStore {
  const memoryFallback = new Map<string, string>();

  const fullKey = (key: string) => `${DRAFT_STORAGE_PREFIX}${key}`;

  return {
    save(rawKey, payload) {
      const key = normalizeDraftKey(rawKey);
      if (!key) return false;
      let serialized = '';
      try {
        serialized = JSON.stringify(payload);
      } catch {
        return false;
      }
      memoryFallback.set(key, serialized);
      try {
        storage?.setItem(fullKey(key), serialized);
        return true;
      } catch {
        // QuotaExceededError 或受限隐私模式：保留内存兜底，绝不抛未捕获异常
        return false;
      }
    },

    get<T = Record<string, unknown>>(rawKey: string): T | null {
      const key = normalizeDraftKey(rawKey);
      if (!key) return null;
      let raw: string | null = null;
      try {
        raw = storage?.getItem(fullKey(key)) ?? null;
      } catch {
        raw = null;
      }
      if (raw === null) {
        raw = memoryFallback.get(key) ?? null;
      }
      if (!raw) return null;
      try {
        return JSON.parse(raw) as T;
      } catch {
        return null;
      }
    },

    has(rawKey) {
      return this.get(rawKey) !== null;
    },

    clear(rawKey) {
      const key = normalizeDraftKey(rawKey);
      if (!key) return;
      memoryFallback.delete(key);
      try {
        storage?.removeItem(fullKey(key));
      } catch {
        // ignore
      }
    },

    clearAll() {
      memoryFallback.clear();
      if (!storage) return;
      try {
        const toRemove: string[] = [];
        for (let i = 0; i < storage.length; i += 1) {
          const k = storage.key(i);
          if (k && k.startsWith(DRAFT_STORAGE_PREFIX)) toRemove.push(k);
        }
        toRemove.forEach((k) => storage.removeItem(k));
      } catch {
        // ignore
      }
    },

    listKeys() {
      const keys = new Set<string>(memoryFallback.keys());
      if (storage) {
        try {
          for (let i = 0; i < storage.length; i += 1) {
            const k = storage.key(i);
            if (k && k.startsWith(DRAFT_STORAGE_PREFIX)) {
              keys.add(k.slice(DRAFT_STORAGE_PREFIX.length));
            }
          }
        } catch {
          // ignore
        }
      }
      return Array.from(keys);
    },
  };
}

export const formDraftStore: FormDraftStore = createFormDraftStore();
