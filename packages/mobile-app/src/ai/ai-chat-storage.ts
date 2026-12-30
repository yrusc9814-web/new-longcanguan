import { makeAiId, normalizeCard, type CardNormalizeContext } from './ai-cards.js';
import type { AiActionCard, AiChatConversation, AiChatMessage } from './types.js';

export const AI_CHAT_DB_NAME = 'dafan_v3_ai_chat_db';
const DB_STORE = 'kv';
const DB_KEY = 'chat_state_v1';
export const AI_CHAT_FALLBACK_KEY = 'dafan_v3_ai_chat_fallback_v1';
export const AI_CHAT_COMMITTED_KEY = 'dafan_v3_ai_committed_v1';
export const AI_CHAT_CLEARED_KEY = 'dafan_v3_ai_chat_cleared_v1';
export const AI_CHAT_DELETED_KEY = 'dafan_v3_ai_chat_deleted_convs_v1';

export interface StoredChatSnapshot {
  version: number;
  gen: number;
  rev: number;
  activeId: string | null;
  conversations: AiChatConversation[];
}

export interface CommittedTombstone {
  summary: string;
  selection?: boolean[];
  itemNames?: string[];
  ts: number;
}

export function sanitizeChatThumb(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (!/^data:image\/jpeg;base64,[A-Za-z0-9+/=\s]+$/i.test(s)) return '';
  if (s.length > 12000) return '';
  return s;
}

function getStorage(): Storage | null {
  try {
    return typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

export function readCommittedTombstones(): Record<string, CommittedTombstone> {
  const storage = getStorage();
  if (!storage) return {};
  try {
    const raw = storage.getItem(AI_CHAT_COMMITTED_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object'
      ? (parsed as Record<string, CommittedTombstone>)
      : {};
  } catch {
    return {};
  }
}

/** 会话删除墓碑：{convId: deletedAtMs}，避免 localStorage 旧快照或旧 IndexedDB 快照复活已删会话。 */
export function readDeletedConversations(): Record<string, number> {
  const storage = getStorage();
  if (!storage) return {};
  try {
    const raw = storage.getItem(AI_CHAT_DELETED_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [id, ts] of Object.entries(parsed as Record<string, unknown>)) {
      const value = Number(ts);
      if (id && Number.isFinite(value) && value > 0) out[id] = value;
    }
    return out;
  } catch {
    return {};
  }
}

export function rememberDeletedConversation(id: string): void {
  const convId = String(id ?? '').trim();
  if (!convId) return;
  const storage = getStorage();
  if (!storage) return;
  try {
    const map = readDeletedConversations();
    map[convId] = Math.max(Date.now(), (map[convId] ?? 0) + 1);
    // 仅保留最近 180 天的墓碑，避免长期无限膨胀
    const cutoff = Date.now() - 180 * 24 * 60 * 60 * 1000;
    for (const key of Object.keys(map)) {
      if ((map[key] ?? 0) < cutoff) delete map[key];
    }
    storage.setItem(AI_CHAT_DELETED_KEY, JSON.stringify(map));
  } catch {
    // ignore quota errors
  }
}

export function applyCommittedTombstones(conversations: AiChatConversation[]): void {
  const map = readCommittedTombstones();
  if (!Object.keys(map).length) return;
  for (const conv of conversations) {
    for (const msg of conv.messages || []) {
      for (const card of msg.cards || []) {
        const rec = map[card.id];
        if (!rec) continue;
        card.committed = true;
        if (rec.summary !== undefined) card.committedSummary = String(rec.summary);
        if (
          Array.isArray(rec.selection) &&
          (card.kind === 'FRIDGE_BATCH' || card.kind === 'SHOPPING_BATCH')
        ) {
          card.committedSelection = rec.selection.map(Boolean);
          card.selected = rec.selection.map(Boolean);
        }
        if (Array.isArray(rec.itemNames)) card.committedItemNames = rec.itemNames.map(String);
      }
    }
  }
}

export function rememberCommittedCard(
  card: AiActionCard,
  conversations: readonly AiChatConversation[],
): void {
  if (!card?.id) return;
  const storage = getStorage();
  if (!storage) return;
  try {
    const map = readCommittedTombstones();
    map[card.id] = {
      summary: card.committedSummary || '',
      selection: Array.isArray(card.committedSelection)
        ? card.committedSelection.map(Boolean)
        : undefined,
      itemNames: Array.isArray(card.committedItemNames)
        ? card.committedItemNames.slice()
        : undefined,
      ts: Date.now(),
    };
    const validIds = new Set<string>();
    for (const conv of conversations) {
      for (const msg of conv.messages || []) {
        for (const c of msg.cards || []) {
          if (c?.id) validIds.add(c.id);
        }
      }
    }
    for (const key of Object.keys(map)) {
      if (!validIds.has(key)) delete map[key];
    }
    storage.setItem(AI_CHAT_COMMITTED_KEY, JSON.stringify(map));
  } catch {
    // ignore quota errors
  }
}

function normalizeStoredMessage(raw: unknown, ctx?: CardNormalizeContext): AiChatMessage | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const role = obj.role === 'assistant' ? 'assistant' : obj.role === 'user' ? 'user' : null;
  if (!role) return null;
  const out: AiChatMessage = {
    id: String(obj.id || makeAiId('msg')),
    role,
    text: String(obj.text ?? ''),
    ts: Number(obj.ts) || 0,
    hasImage: Boolean(obj.hasImage),
    stopped: Boolean(obj.stopped),
  };
  const thumb = sanitizeChatThumb(obj.imageThumb);
  if (thumb) out.imageThumb = thumb;
  if (Array.isArray(obj.cards) && obj.cards.length) {
    out.cards = obj.cards
      .map((rc) => {
        const c = normalizeCard(rc, { preserveId: true, context: ctx });
        if (!c) return null;
        const rco = rc && typeof rc === 'object' ? (rc as Record<string, unknown>) : null;
        if (rco && rco.committed === true) {
          c.committed = true;
          c.committedSummary = String(rco.committedSummary || '');
          if (
            Array.isArray(rco.committedSelection) &&
            (c.kind === 'FRIDGE_BATCH' || c.kind === 'SHOPPING_BATCH')
          ) {
            c.committedSelection = rco.committedSelection.map(Boolean);
            c.selected = rco.committedSelection.map(Boolean);
          }
          if (Array.isArray(rco.committedItemNames)) {
            c.committedItemNames = rco.committedItemNames.map(String);
          }
        }
        if (
          rco &&
          Array.isArray(rco.committedIndices) &&
          (c.kind === 'FRIDGE_BATCH' || c.kind === 'SHOPPING_BATCH')
        ) {
          const valid = Array.from(
            new Set(
              rco.committedIndices.filter(
                (i): i is number =>
                  typeof i === 'number' && Number.isInteger(i) && i >= 0 && i < c.items.length,
              ),
            ),
          ).sort((a, b) => a - b);
          if (valid.length) c.committedIndices = valid;
        }
        return c;
      })
      .filter((c): c is AiActionCard => Boolean(c));
  }
  return out;
}

export function normalizeStoredState(
  raw: unknown,
  ctx?: CardNormalizeContext,
): { conversations: AiChatConversation[]; activeId: string | null } | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const list = Array.isArray(obj.conversations) ? obj.conversations : [];
  const deletedIds = new Set(Object.keys(readDeletedConversations()));
  const conversations: AiChatConversation[] = list
    .map((c) => {
      const rec = c && typeof c === 'object' ? (c as Record<string, unknown>) : {};
      return {
        id: String(rec.id || makeAiId('chat')),
        title: String(rec.title || ''),
        createdAt: Number(rec.createdAt) || Date.now(),
        updatedAt: Number(rec.updatedAt) || Date.now(),
        messages: (Array.isArray(rec.messages) ? rec.messages : [])
          .map((m) => normalizeStoredMessage(m, ctx))
          .filter((m): m is AiChatMessage => Boolean(m)),
      };
    })
    // 删除墓碑：会话 ID 唯一不可复用，命中即确定过滤（不受系统时钟回拨影响）
    .filter((conv) => !deletedIds.has(conv.id));
  const activeId =
    typeof obj.activeId === 'string' && conversations.some((c) => c.id === obj.activeId)
      ? obj.activeId
      : conversations.length
        ? conversations[conversations.length - 1]!.id
        : null;
  const seenCardIds = new Set<string>();
  for (const conv of conversations) {
    for (const msg of conv.messages) {
      for (const card of msg.cards || []) {
        if (!card.id || seenCardIds.has(card.id)) card.id = makeAiId('card');
        seenCardIds.add(card.id);
      }
    }
  }
  applyCommittedTombstones(conversations);
  return { conversations, activeId };
}

export function createAiChatStorage() {
  let idbUnavailable = false;
  let storageEpoch = 0;
  let storageGen = 0;
  let snapshotRev = 0;
  let lastLoadedRev = 0;
  let saveChain: Promise<void> = Promise.resolve();
  let openDb: IDBDatabase | null = null;

  try {
    storageGen = Math.max(
      0,
      Math.floor(Number(getStorage()?.getItem(AI_CHAT_CLEARED_KEY) || 0) || 0),
    );
  } catch {
    storageGen = 0;
  }
  let knownStorageGen = storageGen;

  function getStorageGen(): number {
    let stored = 0;
    try {
      stored = Number(getStorage()?.getItem(AI_CHAT_CLEARED_KEY) || 0) || 0;
    } catch {
      stored = 0;
    }
    return Math.max(storageGen, stored);
  }

  function nextRev(): number {
    snapshotRev = Math.max(Date.now(), snapshotRev + 1, lastLoadedRev + 1);
    return snapshotRev;
  }

  function closeOpenDb(): void {
    if (openDb) {
      try {
        openDb.close();
      } catch {
        // ignore
      }
      openDb = null;
    }
  }

  function idbOpen(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const factory = (globalThis as { indexedDB?: IDBFactory }).indexedDB;
      if (!factory || typeof factory.open !== 'function') {
        reject(new Error('IndexedDB unavailable'));
        return;
      }
      let req: IDBOpenDBRequest;
      try {
        req = factory.open(AI_CHAT_DB_NAME, 1);
      } catch (err) {
        reject(err);
        return;
      }
      req.onupgradeneeded = () => {
        try {
          const db = req.result;
          if (!db.objectStoreNames.contains(DB_STORE)) db.createObjectStore(DB_STORE);
        } catch {
          // ignore
        }
      };
      req.onsuccess = () => {
        openDb = req.result;
        openDb.onversionchange = () => closeOpenDb();
        resolve(req.result);
      };
      req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
      req.onblocked = () => reject(new Error('IndexedDB blocked'));
    });
  }

  function idbGet(): Promise<unknown> {
    return idbOpen().then(
      (db) =>
        new Promise((resolve, reject) => {
          try {
            const tx = db.transaction(DB_STORE, 'readonly');
            const req = tx.objectStore(DB_STORE).get(DB_KEY);
            req.onsuccess = () => resolve(req.result ?? null);
            req.onerror = () => reject(req.error || new Error('IndexedDB read failed'));
            tx.oncomplete = () => closeOpenDb();
            tx.onerror = () => closeOpenDb();
          } catch (err) {
            closeOpenDb();
            reject(err);
          }
        }),
    );
  }

  function idbSet(value: StoredChatSnapshot): Promise<void> {
    return idbOpen().then(
      (db) =>
        new Promise((resolve, reject) => {
          try {
            const tx = db.transaction(DB_STORE, 'readwrite');
            tx.objectStore(DB_STORE).put(value, DB_KEY);
            tx.oncomplete = () => {
              closeOpenDb();
              resolve();
            };
            tx.onerror = () => {
              closeOpenDb();
              reject(tx.error || new Error('IndexedDB write failed'));
            };
            tx.onabort = () => {
              closeOpenDb();
              reject(tx.error || new Error('IndexedDB aborted'));
            };
          } catch (err) {
            closeOpenDb();
            reject(err);
          }
        }),
    );
  }

  function idbWipe(): Promise<void> {
    closeOpenDb();
    return new Promise((resolve) => {
      const factory = (globalThis as { indexedDB?: IDBFactory }).indexedDB;
      if (!factory || typeof factory.deleteDatabase !== 'function') {
        resolve();
        return;
      }
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      try {
        const req = factory.deleteDatabase(AI_CHAT_DB_NAME);
        req.onsuccess = done;
        req.onerror = done;
        req.onblocked = done;
        globalThis.setTimeout(done, 400);
      } catch {
        done();
      }
    });
  }

  function serialize(
    conversations: readonly AiChatConversation[],
    activeId: string | null,
    forFallback: boolean,
  ): StoredChatSnapshot {
    const convs = forFallback
      ? conversations.filter((c) => c.id === activeId).slice(0, 1)
      : conversations;
    return {
      version: 1,
      gen: getStorageGen(),
      rev: nextRev(),
      activeId,
      conversations: convs.map((conv) => ({
        id: conv.id,
        title: conv.title || '',
        createdAt: conv.createdAt || Date.now(),
        updatedAt: conv.updatedAt || Date.now(),
        messages: (conv.messages || []).slice(forFallback ? -40 : 0).map((m) => {
          const fullText = String(m.text ?? '');
          const out: AiChatMessage = {
            id: m.id,
            role: m.role,
            text: forFallback ? fullText.slice(0, 5000) : fullText,
            ts: m.ts || 0,
            hasImage: Boolean(m.hasImage),
            stopped: Boolean(m.stopped),
          };
          // 严禁把图片数据（含缩略图）写入 localStorage 兜底
          if (!forFallback) {
            const thumb = sanitizeChatThumb(m.imageThumb);
            if (thumb) out.imageThumb = thumb;
          }
          if (Array.isArray(m.cards) && m.cards.length) {
            out.cards = JSON.parse(JSON.stringify(m.cards)) as AiActionCard[];
          }
          return out;
        }),
      })),
    };
  }

  function fallbackWrite(snapInput: StoredChatSnapshot): void {
    const storage = getStorage();
    if (!storage) return;
    try {
      const snap = JSON.parse(JSON.stringify(snapInput)) as StoredChatSnapshot;
      let json = JSON.stringify(snap);
      if (json.length > 120000) {
        for (const conv of snap.conversations) {
          for (const m of conv.messages) {
            if (m.cards?.length) {
              const summary = m.cards
                .map((c) => {
                  const label =
                    c.kind === 'RECIPE'
                      ? '菜谱'
                      : c.kind === 'STORE'
                        ? '好店'
                        : c.kind === 'FRIDGE_BATCH'
                          ? '冰箱批量'
                          : '备料批量';
                  const title = 'name' in c ? c.name : c.title;
                  return `[${label}] ${title}${c.committed ? ' ✓已存入' : ''}`;
                })
                .join('\n');
              m.text = `${m.text ? `${m.text}\n` : ''}${summary}`.slice(0, 5000);
              delete m.cards;
            }
          }
        }
        json = JSON.stringify(snap);
      }
      const conv = snap.conversations[0];
      if (json.length > 120000 && conv) {
        while (conv.messages.length > 1 && json.length > 120000) {
          conv.messages.shift();
          json = JSON.stringify(snap);
        }
      }
      if (json.length <= 120000) storage.setItem(AI_CHAT_FALLBACK_KEY, json);
    } catch {
      // ignore quota errors
    }
  }

  function isValidSnapshot(raw: unknown): raw is StoredChatSnapshot {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
    const obj = raw as Record<string, unknown>;
    const storedGen = Number(obj.gen) || 0;
    if (storedGen < getStorageGen()) return false;
    // 基本结构校验：conversations 可以是缺省/数组，但数组元素必须是带非空字符串 id 与数组 messages 的对象，
    // 避免损坏/伪造快照进入合并路径后引发整份历史恢复失败。
    const convs = obj.conversations;
    if (convs !== undefined && !Array.isArray(convs)) return false;
    if (Array.isArray(convs)) {
      for (const c of convs) {
        if (!c || typeof c !== 'object' || Array.isArray(c)) return false;
        const rec = c as Record<string, unknown>;
        if (typeof rec.id !== 'string' || !rec.id.trim()) return false;
        if (rec.messages !== undefined && !Array.isArray(rec.messages)) return false;
      }
    }
    const clearedAt = Number(getStorage()?.getItem(AI_CHAT_CLEARED_KEY) || 0) || 0;
    if (clearedAt) {
      const convs = Array.isArray(obj.conversations) ? obj.conversations : [];
      const latest = convs.reduce((m: number, c: unknown) => {
        const u =
          c && typeof c === 'object' ? Number((c as { updatedAt?: unknown }).updatedAt) || 0 : 0;
        return Math.max(m, u);
      }, 0);
      if (latest <= clearedAt) return false;
    }
    return true;
  }

  function snapshotRank(raw: StoredChatSnapshot): number {
    const latest = (raw.conversations || []).reduce(
      (m, c) => Math.max(m, Number(c.updatedAt) || 0),
      0,
    );
    return Math.max(Number(raw.rev) || 0, latest);
  }

  async function load(ctx?: CardNormalizeContext): Promise<{
    conversations: AiChatConversation[];
    activeId: string | null;
    degradedFallback: boolean;
  }> {
    const epoch = storageEpoch;
    let idbRaw: unknown = null;
    let fbRaw: unknown = null;
    let fbRawText: string | null = null;
    try {
      idbRaw = await idbGet();
    } catch {
      idbUnavailable = true;
    }
    try {
      fbRawText = getStorage()?.getItem(AI_CHAT_FALLBACK_KEY) ?? null;
      if (fbRawText) fbRaw = JSON.parse(fbRawText);
    } catch {
      fbRaw = null;
      fbRawText = null;
    }
    if (epoch !== storageEpoch) {
      return { conversations: [], activeId: null, degradedFallback: false };
    }
    const idbSnap = isValidSnapshot(idbRaw) ? idbRaw : null;
    const fbSnap = isValidSnapshot(fbRaw) ? fbRaw : null;
    let merged: StoredChatSnapshot | null = null;
    let degradedFallback = false;
    if (idbSnap && fbSnap) {
      if (snapshotRank(fbSnap) > snapshotRank(idbSnap)) {
        // 同时存在 IndexedDB 多会话快照与较新的 localStorage 单会话降级快照：
        // 按 conv.id 合并（以较新快照更新当前会话），完整保留 IndexedDB 中的其他历史会话。
        merged = mergeSnapshots(idbSnap, fbSnap);
        degradedFallback = true;
      } else {
        merged = idbSnap;
        degradedFallback = idbUnavailable;
      }
    } else if (fbSnap) {
      merged = fbSnap;
      degradedFallback = true;
    } else if (idbSnap) {
      merged = idbSnap;
      degradedFallback = idbUnavailable;
    }
    if (merged) lastLoadedRev = Math.max(lastLoadedRev, Number(merged.rev) || 0);
    knownStorageGen = getStorageGen();
    const state = normalizeStoredState(merged, ctx) ?? { conversations: [], activeId: null };
    // 降级恢复成功写回 IndexedDB 后，再清理本次读到的过期 localStorage 降级快照；
    // 若写回失败，或期间降级快照已被更新（字符串已变），保留原快照供下次启动继续恢复。
    if (merged && degradedFallback && epoch === storageEpoch) {
      const writeBack: StoredChatSnapshot = {
        version: 1,
        gen: getStorageGen(),
        rev: nextRev(),
        activeId: state.activeId ?? merged.activeId ?? null,
        conversations: JSON.parse(JSON.stringify(state.conversations)) as AiChatConversation[],
      };
      try {
        await idbSet(writeBack);
        lastLoadedRev = Math.max(lastLoadedRev, writeBack.rev);
        const storage = getStorage();
        if (
          epoch === storageEpoch &&
          storage &&
          fbRawText != null &&
          storage.getItem(AI_CHAT_FALLBACK_KEY) === fbRawText
        ) {
          storage.removeItem(AI_CHAT_FALLBACK_KEY);
        }
      } catch {
        // 写回失败保留降级快照，下次启动继续尝试合并
      }
    }
    return { ...state, degradedFallback };
  }

  function save(
    conversations: readonly AiChatConversation[],
    activeId: string | null,
    onStale?: () => void,
  ): Promise<void> {
    const epoch = storageEpoch;
    const latestGen = getStorageGen();
    if (latestGen > knownStorageGen) {
      knownStorageGen = latestGen;
      onStale?.();
      return Promise.resolve();
    }
    knownStorageGen = latestGen;
    const snap = serialize(conversations, activeId, false);
    const fbSnap = serialize(conversations, activeId, true);
    saveChain = saveChain
      .then(async () => {
        if (epoch !== storageEpoch) return;
        const curGen = getStorageGen();
        if (curGen > knownStorageGen) {
          knownStorageGen = curGen;
          onStale?.();
          return;
        }
        try {
          if (idbUnavailable) throw new Error('idb unavailable');
          await idbSet(snap);
        } catch {
          idbUnavailable = true;
          if (epoch === storageEpoch && getStorageGen() <= knownStorageGen) fallbackWrite(fbSnap);
        }
      })
      .catch(() => undefined);
    return saveChain;
  }

  function clearAll(): Promise<void> {
    storageEpoch += 1;
    storageGen = Math.max(Date.now(), getStorageGen() + 1);
    knownStorageGen = storageGen;
    closeOpenDb();
    const storage = getStorage();
    try {
      storage?.setItem(AI_CHAT_CLEARED_KEY, String(storageGen));
      storage?.removeItem(AI_CHAT_FALLBACK_KEY);
      storage?.removeItem(AI_CHAT_COMMITTED_KEY);
      storage?.removeItem(AI_CHAT_DELETED_KEY);
    } catch {
      // ignore
    }
    saveChain = saveChain
      .then(async () => {
        try {
          storage?.removeItem(AI_CHAT_FALLBACK_KEY);
          storage?.removeItem(AI_CHAT_COMMITTED_KEY);
          storage?.removeItem(AI_CHAT_DELETED_KEY);
        } catch {
          // ignore
        }
        await idbWipe();
      })
      .catch(() => undefined);
    return saveChain;
  }

  return {
    load,
    save,
    clearAll,
    closeOpenDb,
    rememberCommittedCard,
    rememberDeletedConversation,
  };
}

/** 合并两张卡片列表：结构取主快照（IDB 完整版），仅对已提交状态做单向合并，绝不回退。 */
function mergeActionCardLists(
  primaryCards: AiActionCard[] | undefined,
  fallbackCards: AiActionCard[] | undefined,
): AiActionCard[] | undefined {
  const pList = Array.isArray(primaryCards) ? primaryCards : [];
  const fList = Array.isArray(fallbackCards) ? fallbackCards : [];
  if (!pList.length && !fList.length) return undefined;
  const fById = new Map<string, AiActionCard>();
  for (const card of fList) if (card && card.id) fById.set(card.id, card);
  const out: AiActionCard[] = [];
  const seen = new Set<string>();
  for (const p of pList) {
    if (!p || !p.id) continue;
    seen.add(p.id);
    const f = fById.get(p.id);
    out.push(f ? mergeActionCardCommittedState(p, f) : p);
  }
  for (const f of fList) {
    if (!f || !f.id || seen.has(f.id)) continue;
    seen.add(f.id);
    out.push(f);
  }
  return out;
}

function mergeBooleanLists(primary?: boolean[], fallback?: boolean[]): boolean[] | undefined {
  if (!Array.isArray(primary) && !Array.isArray(fallback)) return undefined;
  if (!Array.isArray(primary)) return fallback!.slice();
  if (!Array.isArray(fallback)) return primary.slice();
  const length = Math.max(primary.length, fallback.length);
  return Array.from({ length }, (_, index) => Boolean(primary[index]) || Boolean(fallback[index]));
}

function mergeActionCardCommittedState(
  primary: AiActionCard,
  fallback: AiActionCard,
): AiActionCard {
  const merged = { ...primary } as AiActionCard;
  if (fallback.committed === true) merged.committed = true;
  const primarySummary =
    typeof primary.committedSummary === 'string' ? primary.committedSummary : '';
  const fallbackSummary =
    typeof fallback.committedSummary === 'string' ? fallback.committedSummary : '';
  if (fallbackSummary.length > primarySummary.length) merged.committedSummary = fallbackSummary;
  const selection = mergeBooleanLists(primary.committedSelection, fallback.committedSelection);
  if (selection) merged.committedSelection = selection;
  const primaryNames = Array.isArray(primary.committedItemNames) ? primary.committedItemNames : [];
  const fallbackNames = Array.isArray(fallback.committedItemNames)
    ? fallback.committedItemNames
    : [];
  const names = primaryNames.length >= fallbackNames.length ? primaryNames : fallbackNames;
  if (names.length) merged.committedItemNames = names.slice();
  if (merged.kind === 'FRIDGE_BATCH' || merged.kind === 'SHOPPING_BATCH') {
    const itemCount = Array.isArray(merged.items) ? merged.items.length : 0;
    const validIndices = (list: number[] | undefined): number[] =>
      Array.isArray(list)
        ? list.filter(
            (i) =>
              typeof i === 'number' &&
              Number.isInteger(i) &&
              i >= 0 &&
              (itemCount === 0 || i < itemCount),
          )
        : [];
    const primaryIndices =
      primary.kind === merged.kind
        ? validIndices((primary as { committedIndices?: number[] }).committedIndices)
        : [];
    const fallbackIndices =
      fallback.kind === merged.kind
        ? validIndices((fallback as { committedIndices?: number[] }).committedIndices)
        : [];
    const indexSet = new Set<number>([...primaryIndices, ...fallbackIndices]);
    if (indexSet.size) merged.committedIndices = Array.from(indexSet).sort((a, b) => a - b);
    const primarySelected =
      primary.kind === merged.kind ? (primary as { selected?: boolean[] }).selected : undefined;
    const fallbackSelected =
      fallback.kind === merged.kind ? (fallback as { selected?: boolean[] }).selected : undefined;
    if (!primarySelected && fallbackSelected) merged.selected = fallbackSelected.slice();
  }
  return merged;
}

function mergeChatMessage(primary: AiChatMessage, fallback: AiChatMessage): AiChatMessage {
  const primaryText = String(primary.text ?? '');
  const fallbackText = String(fallback.text ?? '');
  const text = primaryText.length >= fallbackText.length ? primaryText : fallbackText;
  const thumb = sanitizeChatThumb(primary.imageThumb) || sanitizeChatThumb(fallback.imageThumb);
  const cards = mergeActionCardLists(primary.cards, fallback.cards);
  const merged: AiChatMessage = {
    ...primary,
    text,
    hasImage: Boolean(primary.hasImage || fallback.hasImage),
    stopped: Boolean(primary.stopped || fallback.stopped),
    ts: Number(primary.ts) || Number(fallback.ts) || 0,
  };
  if (thumb) merged.imageThumb = thumb;
  else delete merged.imageThumb;
  if (cards && cards.length) merged.cards = cards;
  else delete merged.cards;
  return merged;
}

/** 按 msg.id 合并消息：保留主快照完整历史，重叠消息取更长正文/合法缩略图/完整卡片，追加降级快照新增消息。 */
function mergeMessageLists(
  primaryMessages: AiChatMessage[] | undefined,
  fallbackMessages: AiChatMessage[] | undefined,
): AiChatMessage[] {
  const pList = Array.isArray(primaryMessages) ? primaryMessages : [];
  const fList = Array.isArray(fallbackMessages) ? fallbackMessages : [];
  const fById = new Map<string, AiChatMessage>();
  for (const m of fList) if (m && m.id) fById.set(m.id, m);
  const out: AiChatMessage[] = [];
  const seen = new Set<string>();
  for (const p of pList) {
    if (!p) continue;
    if (!p.id) {
      out.push(p);
      continue;
    }
    seen.add(p.id);
    const f = fById.get(p.id);
    out.push(f ? mergeChatMessage(p, f) : p);
  }
  for (const f of fList) {
    if (!f || !f.id || seen.has(f.id)) continue;
    seen.add(f.id);
    out.push(f);
  }
  return out;
}

function mergeConversation(
  primary: AiChatConversation,
  fallback: AiChatConversation,
): AiChatConversation {
  const primaryUpdated = Number(primary.updatedAt) || 0;
  const fallbackUpdated = Number(fallback.updatedAt) || 0;
  const fallbackNewer = fallbackUpdated >= primaryUpdated;
  const title = fallbackNewer
    ? fallback.title || primary.title || ''
    : primary.title || fallback.title || '';
  return {
    id: primary.id,
    title: String(title),
    createdAt: Number(primary.createdAt) || Number(fallback.createdAt) || 0,
    updatedAt: Math.max(primaryUpdated, fallbackUpdated),
    messages: mergeMessageLists(primary.messages, fallback.messages),
  };
}

/** 合并多会话 IndexedDB 快照与较新的单会话 localStorage 降级快照（同 ID 会话按 msg.id 合并，绝不整包覆盖）。 */
function mergeSnapshots(
  primary: StoredChatSnapshot,
  fallback: StoredChatSnapshot,
): StoredChatSnapshot {
  const byId = new Map<string, AiChatConversation>();
  for (const conv of primary.conversations || []) {
    if (conv && typeof conv.id === 'string' && conv.id) byId.set(conv.id, conv);
  }
  for (const conv of fallback.conversations || []) {
    if (!conv || typeof conv.id !== 'string' || !conv.id) continue;
    const existing = byId.get(conv.id);
    // 同 ID 会话不再用裁剪后的降级快照整包覆盖 IDB 完整会话，而是按 msg.id 合并
    byId.set(conv.id, existing ? mergeConversation(existing, conv) : conv);
  }
  const conversations = Array.from(byId.values());
  const activeId =
    typeof fallback.activeId === 'string' && byId.has(fallback.activeId)
      ? fallback.activeId
      : typeof primary.activeId === 'string' && byId.has(primary.activeId)
        ? primary.activeId
        : null;
  return {
    version: 1,
    gen: Math.max(Number(primary.gen) || 0, Number(fallback.gen) || 0),
    rev: Math.max(Number(primary.rev) || 0, Number(fallback.rev) || 0),
    activeId,
    conversations,
  };
}
