import type { QuantityUnit } from '@dafan/shared/types';
import { canConvertUnit } from '../modules/units.js';
import { cleanNotes, isFreeUnit, toBackendUnitEnum, validDishPrice } from './ai-cards.js';
import type {
  AiActionCard,
  KitchenContext,
  KitchenDinerContext,
  KitchenIngredientContext,
  KitchenStoreContext,
  KitchenToolContext,
} from './types.js';

const PIN_KEY = 'dafan_google2_pin_token';

interface RuntimeWindow {
  BentoService?: {
    pantry?: { data?: Array<Record<string, unknown>>; reload?: () => Promise<unknown> };
    tools?: { data?: Array<Record<string, unknown>>; reload?: () => Promise<unknown> };
    stores?: { data?: Array<Record<string, unknown>>; reload?: () => Promise<unknown> };
    recipes?: { data?: Array<Record<string, unknown>>; reload?: () => Promise<unknown> };
    shopping?: { data?: Array<Record<string, unknown>>; reload?: () => Promise<unknown> };
  };
  DafanDinerAdapter?: {
    listAllDiners?: () => Array<Record<string, unknown>>;
    activeDiners?: () => Array<Record<string, unknown>>;
    tokens?: (value: string | null | undefined) => string[];
  };
  DafanFormDrafts?: {
    save?: (key: string, data: unknown) => void;
  };
  BentoModal?: {
    open?: (name: string, payload?: unknown) => void;
  };
  DafanApiClient?: {
    request?: (path: string, options?: RequestInit) => Promise<unknown>;
  };
  setOrderSegment?: (seg: string) => void;
  showToast?: (msg: string, icon?: string) => void;
  syncOrderDraftDot?: () => void;
}

function runtimeWin(): RuntimeWindow {
  return (typeof window !== 'undefined' ? window : {}) as unknown as RuntimeWindow;
}

function splitTokens(raw: unknown): string[] {
  const s = String(raw ?? '').trim();
  if (!s) return [];
  return s
    .split(/[、,，;；\s]+/)
    .map((w) => w.trim())
    .filter(Boolean);
}

function calcDaysLeft(rawDate: unknown): number | null {
  if (typeof rawDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(rawDate.trim())) return null;
  const parts = rawDate.trim().split('-').map(Number);
  const target = new Date(parts[0]!, parts[1]! - 1, parts[2]!);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((target.getTime() - today.getTime()) / 86_400_000);
}

function localDateOffset(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + Math.round(days));
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function readLiveKitchenContext(): KitchenContext {
  const w = runtimeWin();
  const pantryRaw = Array.isArray(w.BentoService?.pantry?.data)
    ? w.BentoService!.pantry!.data!
    : [];
  const toolsRaw = Array.isArray(w.BentoService?.tools?.data) ? w.BentoService!.tools!.data! : [];
  const storesRaw = Array.isArray(w.BentoService?.stores?.data)
    ? w.BentoService!.stores!.data!
    : [];
  const dinersRaw =
    w.DafanDinerAdapter?.activeDiners?.() ??
    w.DafanDinerAdapter?.listAllDiners?.()?.filter((d) => d.active !== false) ??
    [];

  const ingredients: KitchenIngredientContext[] = pantryRaw.map((item) => {
    const qty = Number(item.stock ?? item.quantity ?? 0) || 0;
    const daysLeft =
      typeof item.expireDaysLeft === 'number'
        ? item.expireDaysLeft
        : calcDaysLeft(item.expireDate ?? item.expiryDate);
    return {
      id: String(item.id || ''),
      name: String(item.name || ''),
      qty,
      unit: typeof item.unit === 'string' ? item.unit : null,
      amountText: typeof item.amountText === 'string' ? item.amountText : null,
      daysLeft,
      category: typeof item.category === 'string' ? item.category : null,
    };
  });

  const inStock = ingredients.filter((x) => x.qty > 0);
  const expiring = inStock.filter(
    (x) => x.daysLeft !== null && x.daysLeft !== undefined && x.daysLeft <= 3,
  );

  const tools: KitchenToolContext[] = toolsRaw.map((t) => ({
    id: String(t.id || ''),
    name: String(t.name || ''),
    owned: t.owned !== false && t.available !== false,
  }));
  const ownedTools = tools.filter((t) => t.owned);

  const diners: KitchenDinerContext[] = dinersRaw.map((d) => {
    const words = [
      ...splitTokens(d.allergyText),
      ...splitTokens(d.tabooText),
      ...splitTokens(d.dislikesText),
    ];
    return {
      id: String(d.id || ''),
      name: String(d.name || ''),
      active: d.active !== false,
      avoid: Array.from(new Set(words)),
    };
  });
  const avoidSet = new Set<string>();
  for (const d of diners) {
    if (!d.active) continue;
    for (const word of d.avoid) avoidSet.add(word);
  }

  const stores: KitchenStoreContext[] = storesRaw.map((s) => {
    const isTakeout = Boolean(s.supportsTakeout) && !s.supportsDineIn;
    const menuItems = Array.isArray(s.menuItems)
      ? (s.menuItems as Array<Record<string, unknown>>).map((m) => ({
          name: String(m.name || ''),
          price: typeof m.price === 'number' ? m.price : null,
        }))
      : [];
    return {
      id: String(s.id || ''),
      name: String(s.name || ''),
      type: isTakeout ? 'TAKEOUT' : 'DINE_IN',
      fav: Boolean(s.favorite),
      avgPrice:
        typeof s.price === 'number'
          ? s.price
          : typeof s.averageCost === 'number'
            ? s.averageCost
            : null,
      notes: typeof s.notes === 'string' ? s.notes : null,
      allergens: splitTokens(s.tagsText),
      dishes: menuItems,
    };
  });

  return {
    inStock,
    expiring,
    ownedTools,
    avoid: [...avoidSet],
    ingredients,
    tools,
    diners,
    stores,
  };
}

interface ApiHttpError extends Error {
  status?: number;
  code?: string;
}

export class CommitBatchPartialError extends Error {
  readonly committedIndices: number[];
  readonly completedCount: number;
  readonly remainingCount: number;

  constructor(
    message: string,
    committedIndices: number[],
    completedCount: number,
    remainingCount: number,
    cause?: unknown,
  ) {
    super(message);
    this.name = 'CommitBatchPartialError';
    this.committedIndices = committedIndices;
    this.completedCount = completedCount;
    this.remainingCount = remainingCount;
    if (cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = cause;
    }
  }
}

interface IngredientBatchRecord {
  quantity: number;
  unit: QuantityUnit;
  purchaseDate?: string | null;
  expiryDate?: string | null;
  location?: string | null;
  opened?: boolean;
  consumePriority?: boolean;
  notes?: string | null;
  deletedAt?: string | null;
}

interface IngredientRecord {
  id: string;
  name: string;
  imagePath?: string | null;
  category?: string | null;
  quantity: number;
  unit: QuantityUnit;
  purchaseDate?: string | null;
  expiryDate?: string | null;
  location?: string | null;
  minStock?: number | null;
  maxStock?: number | null;
  opened?: boolean;
  notes?: string | null;
  version: number;
  batches?: IngredientBatchRecord[];
  inventoryBatches?: IngredientBatchRecord[];
}

function normalizeIngredientName(raw: string): string {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function isVersionConflictError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { status?: number; code?: string };
  return rec.status === 409 || rec.code === 'VERSION_CONFLICT';
}

function createApiError(message: string, status?: number, code?: string): ApiHttpError {
  const err = new Error(message) as ApiHttpError;
  if (status !== undefined) err.status = status;
  if (code !== undefined) err.code = code;
  return err;
}

async function apiJson<T>(
  fetchImpl: typeof fetch | undefined,
  path: string,
  method: 'GET' | 'POST' | 'PUT',
  body?: unknown,
): Promise<T> {
  const w = runtimeWin();
  if (fetchImpl === undefined && typeof w.DafanApiClient?.request === 'function') {
    const apiPath = path.startsWith('/api/v1') ? path.slice('/api/v1'.length) : path;
    const init: RequestInit = { method };
    if (body !== undefined) init.body = JSON.stringify(body);
    return (await w.DafanApiClient.request(apiPath, init)) as T;
  }

  const fn = fetchImpl ?? globalThis.fetch.bind(globalThis);
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  try {
    const token = globalThis.localStorage?.getItem(PIN_KEY);
    if (token) headers['X-App-Pin-Token'] = token;
  } catch {
    // ignore storage errors
  }
  const url = path.startsWith('http') ? path : `/api/v1${path}`;
  const res = await fn(url, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const payload = (await res.json().catch(() => null)) as {
    data?: T;
    error?: { code?: string; message?: string };
    message?: string;
  } | null;
  if (!res.ok) {
    throw createApiError(
      payload?.error?.message || payload?.message || `保存失败（HTTP ${res.status}）`,
      res.status,
      payload?.error?.code,
    );
  }
  return (payload && 'data' in payload ? payload.data : payload) as T;
}

async function fetchAllIngredients(
  fetchImpl: typeof fetch | undefined,
): Promise<IngredientRecord[]> {
  const collected: IngredientRecord[] = [];
  const maxPages = 20;
  for (let page = 1; page <= maxPages; page += 1) {
    const res = await apiJson<
      IngredientRecord[] | { items?: IngredientRecord[]; page?: number; totalPages?: number }
    >(fetchImpl, `/ingredients?page=${page}&pageSize=100`, 'GET');
    if (Array.isArray(res)) {
      collected.push(...res);
      break;
    }
    const items = Array.isArray(res?.items) ? res.items : [];
    collected.push(...items);
    const totalPages = Number(res?.totalPages ?? 1);
    if (items.length < 100 || page >= totalPages) break;
  }
  return collected;
}

export interface CommitCardResult {
  summary: string;
  toastMessage: string;
  selectedNames?: string[];
  selection?: boolean[];
  committedIndices?: number[];
}

export async function commitActionCardToLocalApi(
  card: AiActionCard,
  fetchImpl?: typeof fetch,
): Promise<CommitCardResult> {
  const w = runtimeWin();

  if (card.kind === 'RECIPE') {
    const ingredients = card.ingredients.map((i) => {
      const free = isFreeUnit(i.unit) || isFreeUnit(i.amountText) || i.qty === null || !i.unit;
      const backendUnit = free ? null : (toBackendUnitEnum(i.unit) ?? 'PORTION');
      return {
        ingredientId: i.ingredientId || null,
        name: i.name,
        quantity: free ? null : i.qty,
        unit: free ? null : backendUnit,
        amountText: free ? (i.amountText === '少许' ? '少许' : '适量') : null,
      };
    });
    const steps = (
      card.steps.length ? card.steps : [{ text: '按步骤烹调出锅。', timerMinutes: null }]
    ).map((s) => ({
      content: s.text,
      title: null,
      timerMinutes: s.timerMinutes ?? null,
      imagePath: null,
    }));
    await apiJson(fetchImpl, '/recipes', 'POST', {
      name: card.name,
      category: '快手家常',
      cookingTimeMinutes: card.minutes,
      servings: 2,
      favorite: true,
      enabledForRecommendation: true,
      tags: ['厨房小搭'],
      toolIds: card.toolIds || [],
      ingredients,
      steps,
    });
    await w.BentoService?.recipes?.reload?.().catch(() => undefined);
    return {
      summary: card.name,
      toastMessage: `已将「${card.name}」存入私房菜谱`,
    };
  }

  if (card.kind === 'STORE') {
    const isTakeout = card.storeType === 'TAKEOUT';
    const menuItems = (card.dishes || []).map((d) => ({
      name: d.name,
      price: validDishPrice(d.price),
      isSignature: true,
      desc: null,
    }));
    const notesText = cleanNotes(card.notes || '');
    const metaNote = isTakeout && card.meta ? card.meta : '';
    const mergedNotes = [metaNote, notesText].filter(Boolean).join('；') || null;
    await apiJson(fetchImpl, '/stores', 'POST', {
      name: card.name,
      averageCost: card.avgPrice,
      supportsTakeout: isTakeout,
      supportsDineIn: !isTakeout,
      address: isTakeout ? null : card.address || null,
      notes: mergedNotes,
      favorite: true,
      recommendedDishes: menuItems.map((m) => m.name).join('、') || null,
      menuItems,
    });
    await w.BentoService?.stores?.reload?.().catch(() => undefined);
    return {
      summary: card.name,
      toastMessage: `已将「${card.name}」存入好店`,
    };
  }

  if (card.kind === 'FRIDGE_BATCH') {
    const selection = card.items.map((_, i) => Boolean(card.selected ? card.selected[i] : true));
    const targetIndices = card.items.map((_, i) => i).filter((i) => selection[i]);
    if (!targetIndices.length) throw new Error('请至少勾选一项食材');

    const doneSet = new Set<number>(
      Array.isArray(card.committedIndices)
        ? card.committedIndices.filter(
            (i) => Number.isInteger(i) && i >= 0 && i < card.items.length,
          )
        : [],
    );
    const pendingIndices = targetIndices.filter((i) => !doneSet.has(i));
    let newlyCommitted = 0;

    if (pendingIndices.length > 0) {
      const existingList = await fetchAllIngredients(fetchImpl);
      const upsertLocalSummary = (record: IngredientRecord) => {
        const idx = existingList.findIndex((x) => x.id === record.id);
        if (idx >= 0) existingList[idx] = record;
        else existingList.push(record);
      };

      const today = localDateOffset(0);
      try {
        for (const itemIdx of pendingIndices) {
          const it = card.items[itemIdx]!;
          const unit = (toBackendUnitEnum(it.unit) ?? 'PORTION') as QuantityUnit;
          const qty = Number(it.qty) > 0 ? Number(it.qty) : 1;
          const expiryDate = localDateOffset(it.daysLeft);
          const newBatch = {
            quantity: qty,
            unit,
            purchaseDate: today,
            expiryDate,
            location: null,
            opened: false,
            consumePriority: false,
            notes: null,
          };

          const normName = normalizeIngredientName(it.name);
          const byId = it.ingredientId
            ? existingList.find((x) => x.id === it.ingredientId)
            : undefined;
          const byNameCandidates = existingList.filter(
            (x) => normalizeIngredientName(x.name) === normName,
          );
          const match =
            (byId && canConvertUnit(unit, byId.unit) ? byId : undefined) ??
            byNameCandidates.find((x) => Number(x.quantity) > 0 && canConvertUnit(unit, x.unit)) ??
            byNameCandidates.find((x) => canConvertUnit(unit, x.unit)) ??
            (byId && !(Number(byId.quantity) > 0) ? byId : undefined) ??
            byNameCandidates.find((x) => !(Number(x.quantity) > 0)) ??
            byId ??
            byNameCandidates[0];

          let merged = false;
          if (match) {
            const detail = await apiJson<IngredientRecord>(
              fetchImpl,
              `/ingredients/${encodeURIComponent(match.id)}`,
              'GET',
            );
            const rawBatches = Array.isArray(detail.batches)
              ? detail.batches
              : Array.isArray(detail.inventoryBatches)
                ? detail.inventoryBatches
                : [];
            const activeBatches = rawBatches.filter((b) => !b.deletedAt && Number(b.quantity) > 0);
            const hasStock = activeBatches.length > 0 || Number(detail.quantity) > 0;

            if (!hasStock) {
              const updated = await apiJson<IngredientRecord>(
                fetchImpl,
                `/ingredients/${encodeURIComponent(detail.id)}`,
                'PUT',
                {
                  version: detail.version,
                  name: detail.name,
                  imagePath: detail.imagePath ?? null,
                  category: detail.category ?? it.category ?? '其他',
                  unit,
                  minStock: detail.minStock ?? null,
                  maxStock: detail.maxStock ?? null,
                  notes: detail.notes ?? null,
                  batches: [newBatch],
                },
              );
              upsertLocalSummary(updated);
              merged = true;
            } else if (
              canConvertUnit(unit, detail.unit) &&
              activeBatches.every((b) => canConvertUnit(b.unit, detail.unit))
            ) {
              const preserved = activeBatches.length
                ? activeBatches.map((b) => ({
                    quantity: Number(b.quantity),
                    unit: b.unit,
                    purchaseDate: b.purchaseDate ?? null,
                    expiryDate: b.expiryDate ?? null,
                    location: b.location ?? null,
                    opened: Boolean(b.opened),
                    consumePriority: Boolean(b.consumePriority),
                    notes: b.notes ?? null,
                  }))
                : [
                    {
                      quantity: Number(detail.quantity),
                      unit: detail.unit,
                      purchaseDate: detail.purchaseDate ?? null,
                      expiryDate: detail.expiryDate ?? null,
                      location: detail.location ?? null,
                      opened: Boolean(detail.opened),
                      consumePriority: false,
                      notes: null,
                    },
                  ];
              const updated = await apiJson<IngredientRecord>(
                fetchImpl,
                `/ingredients/${encodeURIComponent(detail.id)}`,
                'PUT',
                {
                  version: detail.version,
                  name: detail.name,
                  imagePath: detail.imagePath ?? null,
                  category: detail.category ?? it.category ?? '其他',
                  unit: detail.unit,
                  minStock: detail.minStock ?? null,
                  maxStock: detail.maxStock ?? null,
                  notes: detail.notes ?? null,
                  batches: [...preserved, newBatch],
                },
              );
              upsertLocalSummary(updated);
              merged = true;
            }
          }

          if (!merged) {
            const created = await apiJson<IngredientRecord>(fetchImpl, '/ingredients', 'POST', {
              name: it.name,
              category: it.category || '其他',
              unit,
              minStock: null,
              maxStock: null,
              notes: null,
              batches: [newBatch],
            });
            upsertLocalSummary(created);
          }

          doneSet.add(itemIdx);
          newlyCommitted += 1;
        }
      } catch (err) {
        if (newlyCommitted > 0) {
          await w.BentoService?.pantry?.reload?.().catch(() => undefined);
        }
        const committedIndices = [...doneSet].sort((a, b) => a - b);
        const completedCount = targetIndices.filter((i) => doneSet.has(i)).length;
        if (completedCount === 0 && committedIndices.length === 0) {
          throw err;
        }
        const remainingCount = targetIndices.length - completedCount;
        const detailMsg = err instanceof Error ? err.message : '保存失败';
        throw new CommitBatchPartialError(
          `已完成 ${completedCount} 项，剩余 ${remainingCount} 项可继续存入（${detailMsg}）`,
          committedIndices,
          completedCount,
          remainingCount,
          err,
        );
      }

      await w.BentoService?.pantry?.reload?.().catch(() => undefined);
    }

    const chosen = targetIndices.map((i) => card.items[i]!);
    const names = chosen.map((x) => x.name);
    return {
      summary: names.join('、'),
      toastMessage: `已存入 ${chosen.length} 项食材到冰箱`,
      selectedNames: names,
      selection,
      committedIndices: [...doneSet].sort((a, b) => a - b),
    };
  }

  // SHOPPING_BATCH
  const selection = card.items.map((_, i) => Boolean(card.selected ? card.selected[i] : true));
  const targetIndices = card.items.map((_, i) => i).filter((i) => selection[i]);
  if (!targetIndices.length) throw new Error('请至少勾选一项待买食材');

  const doneSet = new Set<number>(
    Array.isArray(card.committedIndices)
      ? card.committedIndices.filter((i) => Number.isInteger(i) && i >= 0 && i < card.items.length)
      : [],
  );
  const pendingIndices = targetIndices.filter((i) => !doneSet.has(i));
  let newlyCommitted = 0;

  if (pendingIndices.length > 0) {
    const fetchActiveList = async (): Promise<{ id: string; version: number }> => {
      const activeLists = await apiJson<Array<{ id: string; version: number }>>(
        fetchImpl,
        '/shopping-lists?status=ACTIVE',
        'GET',
      );
      if (Array.isArray(activeLists) && activeLists.length) return activeLists[0]!;
      return apiJson<{ id: string; version: number }>(fetchImpl, '/shopping-lists', 'POST', {
        name: '购物补货清单',
      });
    };

    let list = await fetchActiveList();
    try {
      for (const itemIdx of pendingIndices) {
        const it = card.items[itemIdx]!;
        const free =
          isFreeUnit(it.unit) || isFreeUnit(it.amountText) || it.qty === null || !it.unit;
        const backendUnit = free ? null : toBackendUnitEnum(it.unit);
        const makeBody = (version: number): Record<string, unknown> => {
          const body: Record<string, unknown> = {
            version,
            ingredientName: it.name,
            sourceType: 'MANUAL',
            sourceId: null,
            completed: false,
            category: it.category || '其他',
          };
          if (!free && backendUnit && Number(it.qty) > 0) {
            body.quantity = Number(it.qty);
            body.unit = backendUnit;
            body.amountText = null;
          } else {
            body.quantity = null;
            body.unit = null;
            body.amountText = it.amountText || '适量';
          }
          return body;
        };

        try {
          list = await apiJson<{ id: string; version: number }>(
            fetchImpl,
            `/shopping-lists/${encodeURIComponent(list.id)}/items`,
            'POST',
            makeBody(list.version),
          );
        } catch (err) {
          if (!isVersionConflictError(err)) throw err;
          const refreshed = await apiJson<Array<{ id: string; version: number }>>(
            fetchImpl,
            '/shopping-lists?status=ACTIVE',
            'GET',
          );
          const fresh = Array.isArray(refreshed)
            ? (refreshed.find((x) => x.id === list.id) ?? refreshed[0])
            : undefined;
          if (!fresh) throw err;
          list = fresh;
          list = await apiJson<{ id: string; version: number }>(
            fetchImpl,
            `/shopping-lists/${encodeURIComponent(list.id)}/items`,
            'POST',
            makeBody(list.version),
          );
        }

        doneSet.add(itemIdx);
        newlyCommitted += 1;
      }
    } catch (err) {
      if (newlyCommitted > 0) {
        await w.BentoService?.shopping?.reload?.().catch(() => undefined);
      }
      const committedIndices = [...doneSet].sort((a, b) => a - b);
      const completedCount = targetIndices.filter((i) => doneSet.has(i)).length;
      if (completedCount === 0 && committedIndices.length === 0) {
        throw err;
      }
      const remainingCount = targetIndices.length - completedCount;
      const detailMsg = err instanceof Error ? err.message : '保存失败';
      throw new CommitBatchPartialError(
        `已完成 ${completedCount} 项，剩余 ${remainingCount} 项可继续加入（${detailMsg}）`,
        committedIndices,
        completedCount,
        remainingCount,
        err,
      );
    }

    await w.BentoService?.shopping?.reload?.().catch(() => undefined);
  }

  const chosen = targetIndices.map((i) => card.items[i]!);
  const names = chosen.map((x) => x.name);
  return {
    summary: names.join('、'),
    toastMessage: `已将 ${chosen.length} 项加入备料清单`,
    selectedNames: names,
    selection,
    committedIndices: [...doneSet].sort((a, b) => a - b),
  };
}

export function openActionCardInForm(card: AiActionCard): void {
  const w = runtimeWin();
  if (card.kind === 'RECIPE') {
    const draft = {
      name: card.name,
      category: '快手家常',
      time: String(card.minutes),
      difficulty: '简单',
      toolIds: (card.toolIds || []).slice(),
      ingredients: card.ingredients.map((i) => {
        const free = isFreeUnit(i.unit) || isFreeUnit(i.amountText) || i.qty === null || !i.unit;
        return {
          name: i.name,
          qty: free ? '' : String(i.qty),
          unit: free
            ? i.amountText === '少许'
              ? '少许'
              : '适量'
            : (toBackendUnitEnum(i.unit) ?? 'GRAM'),
          ingredientId: i.ingredientId || '',
        };
      }),
      steps: card.steps.map((s, idx) => ({
        title: `第 ${idx + 1} 步`,
        desc: s.text,
        timer: s.timerMinutes !== null ? String(s.timerMinutes) : '',
      })),
    };
    w.DafanFormDrafts?.save?.('recipe_new', draft);
    w.syncOrderDraftDot?.();
    w.BentoModal?.open?.('recipeForm', null);
    w.showToast?.('已写入新建菜谱草稿，可在表单中细调', 'info');
    return;
  }

  if (card.kind === 'STORE') {
    const isTakeout = card.storeType === 'TAKEOUT';
    const draftKey = isTakeout ? 'store_new_TAKEOUT' : 'store_new_DINE_IN';
    w.setOrderSegment?.(isTakeout ? 'takeout' : 'dinein');
    const draft = {
      name: card.name,
      category: '特色正餐',
      price: String(card.avgPrice),
      phone: '',
      hours: '',
      address: isTakeout ? '' : card.address || '',
      dineIn: !isTakeout,
      takeout: isTakeout,
      notes: cleanNotes(card.notes || ''),
      dishes: card.dishes.map((d) => ({
        name: d.name,
        price: d.price !== null ? String(d.price) : '',
        isSig: true,
      })),
    };
    w.DafanFormDrafts?.save?.(draftKey, draft);
    w.syncOrderDraftDot?.();
    w.BentoModal?.open?.('storeForm', null);
    w.showToast?.('已写入新建好店草稿，可在表单中细调', 'info');
  }
}

/** 对话上传图片离屏 Canvas 压缩：最长边 <=1280 JPEG 0.75 + 96px JPEG 0.6 缩略图。 */
export function compressChatImageFile(file: File): Promise<{
  dataUrl: string;
  thumbDataUrl: string;
  width: number;
  height: number;
}> {
  return new Promise((resolve, reject) => {
    if (!file) {
      reject(new Error('未选择图片'));
      return;
    }
    const type = String(file.type || '').toLowerCase();
    const name = String(file.name || '').toLowerCase();
    const okType =
      ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'].includes(type) ||
      (!type && /\.(jpe?g|png|webp)$/.test(name));
    if (!okType) {
      reject(new Error('仅支持 JPG / PNG / WebP 图片'));
      return;
    }
    if (file.size > 12 * 1024 * 1024) {
      reject(new Error('图片过大（限 12MB 内）'));
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取图片失败，请重试'));
    reader.onload = () => {
      const src = String(reader.result || '');
      if (!/^data:image\//i.test(src)) {
        reject(new Error('不支持的文件内容'));
        return;
      }
      const img = new Image();
      img.onerror = () => reject(new Error('图片解析失败，请换一张试试'));
      img.onload = () => {
        try {
          const w = img.naturalWidth || img.width || 0;
          const h = img.naturalHeight || img.height || 0;
          if (!w || !h) {
            reject(new Error('图片尺寸无效'));
            return;
          }
          const scale = Math.min(1, 1280 / Math.max(w, h));
          const tw = Math.max(1, Math.round(w * scale));
          const th = Math.max(1, Math.round(h * scale));
          const canvas = document.createElement('canvas');
          canvas.width = tw;
          canvas.height = th;
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            reject(new Error('浏览器不可用图片压缩能力'));
            return;
          }
          ctx.fillStyle = '#FFFFFF';
          ctx.fillRect(0, 0, tw, th);
          ctx.drawImage(img, 0, 0, tw, th);
          const dataUrl = canvas.toDataURL('image/jpeg', 0.75);
          if (!/^data:image\/jpeg;base64,/i.test(dataUrl)) {
            reject(new Error('图片压缩失败，请换一张试试'));
            return;
          }
          const tScale = Math.min(1, 96 / Math.max(w, h));
          const ttw = Math.max(1, Math.round(w * tScale));
          const tth = Math.max(1, Math.round(h * tScale));
          const tCanvas = document.createElement('canvas');
          tCanvas.width = ttw;
          tCanvas.height = tth;
          const tCtx = tCanvas.getContext('2d');
          if (tCtx) {
            tCtx.fillStyle = '#FFFFFF';
            tCtx.fillRect(0, 0, ttw, tth);
            tCtx.drawImage(img, 0, 0, ttw, tth);
          }
          let thumbDataUrl = tCtx ? tCanvas.toDataURL('image/jpeg', 0.6) : '';
          if (!/^data:image\/jpeg;base64,/i.test(thumbDataUrl)) thumbDataUrl = '';
          resolve({ dataUrl, thumbDataUrl, width: tw, height: th });
        } catch {
          reject(new Error('图片压缩失败，请换一张试试'));
        }
      };
      img.src = src;
    };
    reader.readAsDataURL(file);
  });
}
