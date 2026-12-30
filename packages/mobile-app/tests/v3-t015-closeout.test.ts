import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AI_CHAT_FALLBACK_KEY,
  createAiChatStorage,
  createAiChatViewController,
  createKitchenAiClient,
  guessShopCategory,
  parseStreamBuffer,
  renderMarkdownInto,
  saveConfig,
  type AiActionCard,
  type AiChatConversation,
  type AiChatMessage,
  type KitchenContext,
} from '../src/ai/index.js';
import { openDatabase, type DatabaseHandle } from '../src/db/database.js';
import { registerDomainRoutes } from '../src/local-api/domains.js';
import { createLocalApiFetch, createLocalApiRouter } from '../src/local-api/router.js';
import {
  inferCategoryByName,
  isValidCustomCategoryName,
  normalizeIngredientCategory,
} from '../src/modules/ingredients/categories.js';
import { registerIngredients } from '../src/modules/ingredients/index.js';
import { createSettingsService } from '../src/modules/settings/service.js';
import { registerShopping } from '../src/modules/shopping/index.js';
import { AiStreamHttpError, type AiStreamClientBridge } from '../src/native/ai-stream.js';
import { createMemoryAppSecurity } from '../src/native/app-security.js';
import { createPinSession } from '../src/native/pin-session.js';
import { createMiniDocument, mount, type MiniElement } from './helpers/mini-dom.js';
import { createNodeSqliteDriver } from './helpers/node-sqlite-driver.js';

const ADAPTER_PATH = resolve(import.meta.dirname, '..', 'public', 'google2-adapter.js');
const INDEX_HTML_PATH = resolve(import.meta.dirname, '..', 'index.html');

/** 从 index.html 精确截取指定函数源码（用于 vm/new Function 执行真实页面逻辑做单测）。 */
function readIndexHtmlFunction(name: string): string {
  const html = readFileSync(INDEX_HTML_PATH, 'utf8');
  const start = html.indexOf(`    function ${name}(`);
  if (start < 0) throw new Error(`index.html 未找到函数 ${name}`);
  const end = html.indexOf('\n    }\n', start);
  if (end < 0) throw new Error(`index.html 未找到函数 ${name} 的闭合位置`);
  return html.slice(start, end + '\n    }'.length);
}

const EMPTY_CTX: KitchenContext = {
  inStock: [],
  expiring: [],
  ownedTools: [],
  avoid: [],
  ingredients: [],
  tools: [],
  diners: [],
  stores: [],
};

function installMemoryLocalStorage() {
  const store = new Map<string, string>();
  const mockStorage: Storage = {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return [...store.keys()][index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
  Object.defineProperty(globalThis, 'localStorage', {
    value: mockStorage,
    configurable: true,
    writable: true,
  });
  return { store, mockStorage };
}

interface CaptureLogItem {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
  status: number;
}

function createApiHarness() {
  const now = () => new Date('2026-12-30T08:00:00.000Z');
  let db: DatabaseHandle;
  let apiFetch: typeof fetch;
  const requests: CaptureLogItem[] = [];

  async function setup() {
    db = await openDatabase({ driver: createNodeSqliteDriver({ path: ':memory:' }), now });
    const security = createMemoryAppSecurity(() => now().getTime());
    const pinSession = createPinSession(security, () => now().getTime());
    const settings = createSettingsService(async () => db, pinSession, now);
    await settings.initialize();
    const router = createLocalApiRouter({
      now,
      isPinTokenValid: pinSession.isValid,
      async readGateState() {
        const g = await security.getGateState();
        return { pinRequired: g.pinRequired, pendingWipe: g.lockedPendingWipe };
      },
    });
    registerDomainRoutes(router, async () => db, settings);
    const rawFetch = createLocalApiFetch({
      router,
      nativeFetch: async () => new Response('unexpected', { status: 500 }),
    });
    apiFetch = async (input, init) => {
      const response = await rawFetch(input, init);
      let body: Record<string, unknown> | null = null;
      if (init?.body && typeof init.body === 'string') {
        try {
          body = JSON.parse(init.body) as Record<string, unknown>;
        } catch {
          body = null;
        }
      }
      requests.push({
        method: String(init?.method || 'GET').toUpperCase(),
        path: typeof input === 'string' ? input : input.toString(),
        body,
        status: response.status,
      });
      return response;
    };
    return { db, apiFetch, requests, now };
  }

  return {
    setup,
    get db() {
      return db;
    },
    get apiFetch() {
      return apiFetch;
    },
    requests,
  };
}

function mountAdapterWithLocalApi(apiFetch: typeof fetch) {
  const doc = createMiniDocument();
  const toastSpy = vi.fn();
  const openSpy = vi.fn();
  const closeSpy = vi.fn();
  const busHandlers = new Map<string, Array<() => void>>();
  const windowStub: Record<string, unknown> = {
    location: { origin: 'https://localhost' },
    BentoService: {
      stores: { data: [] },
      recipes: { data: [] },
      shopping: { data: [] },
      pantry: { data: [] },
      plans: { data: [] },
      records: { data: [] },
      tools: { data: [] },
    },
    BentoModal: { open: openSpy, close: closeSpy, closeAll: closeSpy },
    BentoBus: {
      emit(name: string) {
        for (const handler of busHandlers.get(name) ?? []) handler();
      },
      on(name: string, handler: () => void) {
        const list = busHandlers.get(name) ?? [];
        list.push(handler);
        busHandlers.set(name, list);
      },
    },
    showToast: toastSpy,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return true;
    },
  };
  const context: Record<string, unknown> = {
    window: windowStub,
    document: doc,
    localStorage: {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => undefined,
    },
    fetch: apiFetch,
    location: windowStub.location,
    console,
    URL,
    URLSearchParams,
    Request,
    Response,
    Headers,
    FormData,
    Blob,
    File,
    AbortController,
    JSON,
    Math,
    Date,
    Promise,
    Error,
    TypeError,
    Number,
    String,
    Boolean,
    Object,
    Array,
    Map,
    Set,
    RegExp,
    Intl,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
  };
  vm.createContext(context);
  vm.runInContext(readFileSync(ADAPTER_PATH, 'utf8'), context, { filename: 'google2-adapter.js' });
  const domain = windowStub.DafanDomainAdapter as {
    replacePantryService: (service: Record<string, unknown>) => Promise<unknown>;
    wireLegacyEntryPoints: () => void;
  };
  const ingredientAdapter = windowStub.DafanIngredientAdapter as {
    normalizeIngredientCategory: (value: unknown, name?: unknown) => string;
    isValidCustomIngredientCategoryName: (value: unknown) => boolean;
    deriveIngredientIcon: (icon: unknown, category: unknown, name: unknown) => string;
  };
  return { windowStub, doc, toastSpy, openSpy, closeSpy, domain, ingredientAdapter, busHandlers };
}

interface AiViewFixtureOptions {
  configured?: boolean;
  streamChat?: (opts: {
    onDelta?: (delta: string) => void;
    onReasoningDelta?: (delta: string) => void;
  }) => Promise<{ aborted: boolean; text: string }>;
  request?: (path: string, init?: RequestInit) => Promise<unknown>;
}

/** AI 对话控制器 + mini DOM/window 夹具（A3 提交锁 / B2 空会话复用与切会话持久化共用）。 */
function createAiViewFixture(options: AiViewFixtureOptions = {}) {
  const doc = createMiniDocument();
  for (const id of [
    'aiChatRoot',
    'page-ai',
    'aiMessages',
    'aiInput',
    'aiSendBtn',
    'aiPendingRow',
    'aiConfigGuide',
    'aiConfigGuideBtn',
    'aiKeyBtn',
    'aiHistoryBtn',
    'aiHistoryPanel',
    'aiHistoryList',
    'aiHistoryNotice',
    'aiHistoryCloseBtn',
    'aiHistoryBackdrop',
    'aiNewChatBtn',
  ]) {
    mount(doc, id, id === 'aiInput' ? 'textarea' : id === 'page-ai' ? 'section' : 'div');
  }
  (doc as unknown as { readyState: string }).readyState = 'complete';
  const prevWin = (globalThis as { window?: unknown }).window;
  const prevDoc = (globalThis as { document?: unknown }).document;
  const prevRaf = (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
  const toastSpy = vi.fn();
  const requestSpy = vi.fn(options.request ?? (async () => ({})));
  const winStub = {
    document: doc,
    showToast: toastSpy,
    DafanIcons: { mount: vi.fn() },
    BentoModal: { open: vi.fn(), close: vi.fn() },
    matchMedia: () => ({ matches: false }),
    DafanApiClient: { request: requestSpy },
  };
  Object.defineProperty(globalThis, 'window', {
    value: winStub,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'document', {
    value: doc,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'requestAnimationFrame', {
    value: (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    },
    configurable: true,
    writable: true,
  });
  const configured = options.configured !== false;
  const client = {
    getKitchenContext: () => EMPTY_CTX,
    getConfig: () =>
      configured
        ? { baseUrl: 'https://gw.example/v1', apiKey: 'sk-test', model: 'm-1', fetchedModels: [] }
        : { baseUrl: '', apiKey: '', model: '', fetchedModels: [] },
    isConfigured: () => configured,
    parseStreamBuffer: (raw: string, final: boolean) => parseStreamBuffer(raw, final),
    formatApiError: (e: unknown) => String(e),
    streamChat: options.streamChat ?? vi.fn(async () => ({ aborted: false, text: '' })),
  };
  const controller = createAiChatViewController(
    client as unknown as ReturnType<typeof createKitchenAiClient>,
  );
  const restore = () => {
    if (prevWin === undefined) delete (globalThis as { window?: unknown }).window;
    else
      Object.defineProperty(globalThis, 'window', {
        value: prevWin,
        configurable: true,
        writable: true,
      });
    if (prevDoc === undefined) delete (globalThis as { document?: unknown }).document;
    else
      Object.defineProperty(globalThis, 'document', {
        value: prevDoc,
        configurable: true,
        writable: true,
      });
    if (prevRaf === undefined)
      delete (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
    else
      Object.defineProperty(globalThis, 'requestAnimationFrame', {
        value: prevRaf,
        configurable: true,
        writable: true,
      });
  };
  return { controller, doc, winStub, toastSpy, requestSpy, restore };
}

function walkMini(root: MiniElement, visit: (node: MiniElement) => void): void {
  visit(root);
  for (const child of root.children) walkMini(child, visit);
}

function collectMini(root: MiniElement, predicate: (node: MiniElement) => boolean): MiniElement[] {
  const out: MiniElement[] = [];
  walkMini(root, (node) => {
    if (predicate(node)) out.push(node);
  });
  return out;
}

describe('T-015 模块 7：自定义食材分类统一契约', () => {
  it('内置 7 类、合法自定义分类原样保留、旧别名与原型链危害键安全兜底', () => {
    expect(normalizeIngredientCategory('蔬菜', '土豆')).toBe('蔬菜');
    expect(normalizeIngredientCategory('水果', '苹果')).toBe('水果');
    expect(normalizeIngredientCategory('宝宝辅食', '米粉')).toBe('宝宝辅食');
    expect(normalizeIngredientCategory('零食', '小饼干')).toBe('零食');
    expect(normalizeIngredientCategory('', '牛奶')).toBe('蛋奶豆制');
    expect(normalizeIngredientCategory(null, '牛奶')).toBe('蛋奶豆制');
    expect(normalizeIngredientCategory('   ', null)).toBe('其他');
    expect(normalizeIngredientCategory('调味品', '空瓶')).toBe('调味');
    expect(normalizeIngredientCategory('肉类', '某肉')).toBe('肉禽');
    // Map 索引消除原型链隐患：constructor / __proto__ 绝不会返回对象/函数
    expect(normalizeIngredientCategory('constructor', '番茄')).toBe('蔬菜');
    expect(normalizeIngredientCategory('__proto__', '番茄')).toBe('蔬菜');
    expect(typeof normalizeIngredientCategory('constructor', '番茄')).toBe('string');
    // 保留词/超长/控制符不允许作为自定义分类
    expect(isValidCustomCategoryName('all')).toBe(false);
    expect(isValidCustomCategoryName('全部')).toBe(false);
    expect(isValidCustomCategoryName('超级无敌长分类名超过十二个字')).toBe(false);
    expect(isValidCustomCategoryName('水果\u0007')).toBe(false);
    expect(isValidCustomCategoryName('水果')).toBe(true);
    expect(normalizeIngredientCategory('超级无敌长分类名超过十二个字', '番茄')).toBe('蔬菜');
  });

  it('guessShopCategory 复用 7 类名称推断：牛奶/鸡蛋归蛋奶豆制、豆类蔬菜不误伤、土豆/毛豆先归蔬菜', () => {
    expect(inferCategoryByName('牛奶')).toBe('蛋奶豆制');
    expect(guessShopCategory('牛奶')).toBe('蛋奶豆制');
    expect(guessShopCategory('鸡蛋')).toBe('蛋奶豆制');
    expect(guessShopCategory('豆腐')).toBe('蛋奶豆制');
    expect(guessShopCategory('土豆')).toBe('蔬菜');
    expect(guessShopCategory('豆角')).toBe('蔬菜');
    expect(guessShopCategory('毛豆')).toBe('蔬菜');
    expect(guessShopCategory('大虾')).toBe('水产');
    expect(guessShopCategory('鲈鱼')).toBe('水产');
    expect(guessShopCategory('牛腩')).toBe('肉禽');
    expect(guessShopCategory('鸡胸肉')).toBe('肉禽');
    expect(guessShopCategory('酱油')).toBe('调味');
  });
});

describe('T-015 模块 1：冰箱步进器真实 SQLite 增量批次保护', () => {
  let harness: ReturnType<typeof createApiHarness>;

  beforeEach(async () => {
    harness = createApiHarness();
    await harness.setup();
  });

  afterEach(async () => {
    await harness.db.close();
  });

  async function seedIngredient(body: Record<string, unknown>): Promise<string> {
    const res = await harness.apiFetch('/api/v1/ingredients', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(201);
    const payload = (await res.json()) as { data: { id: string } };
    return payload.data.id;
  }

  it('+ 走原生目标数量增量：省略 batches 与 4 项批次元数据，保留旧批次 ID/封面对照，连点按队列串行', async () => {
    const milkId = await seedIngredient({
      name: '牛奶',
      category: '蛋奶豆制',
      unit: 'MILLILITER',
      imagePath: '/uploads/milk-cover.webp',
      minStock: 100,
      maxStock: 2000,
      notes: '低温鲜奶',
      batches: [
        {
          quantity: 200,
          unit: 'MILLILITER',
          purchaseDate: '2026-12-28',
          expiryDate: '2027-01-05',
          location: '冷藏室',
          opened: true,
          consumePriority: true,
        },
        {
          quantity: 300,
          unit: 'MILLILITER',
          purchaseDate: '2026-12-29',
          expiryDate: '2027-01-08',
          location: '冷藏室',
          opened: false,
          consumePriority: false,
        },
      ],
    });
    const beforeBatches = await harness.db.query<{
      id: string;
      purchaseDate: string | null;
      expiryDate: string | null;
      location: string | null;
      opened: number;
      quantity: number;
    }>(
      'SELECT "id","purchaseDate","expiryDate","location","opened","quantity" FROM "InventoryBatch" WHERE "ingredientId" = ? AND "deletedAt" IS NULL ORDER BY "id"',
      [milkId],
    );
    expect(beforeBatches).toHaveLength(2);

    const potatoId = await seedIngredient({
      name: '土豆',
      category: '蔬菜',
      unit: 'GRAM',
      batches: [
        {
          quantity: 200,
          unit: 'GRAM',
          expiryDate: '2027-01-02',
          location: '果蔬保鲜',
          opened: false,
        },
        {
          quantity: 300,
          unit: 'GRAM',
          expiryDate: '2027-01-04',
          location: '果蔬保鲜',
          opened: false,
        },
      ],
    });
    const beforePotatoBatches = await harness.db.query<{ id: string }>(
      'SELECT "id" FROM "InventoryBatch" WHERE "ingredientId" = ? AND "deletedAt" IS NULL ORDER BY "id"',
      [potatoId],
    );

    const adapter = mountAdapterWithLocalApi(harness.apiFetch);
    const service = adapter.windowStub.BentoService as {
      pantry: {
        data: Array<Record<string, unknown>>;
        reload: () => Promise<unknown>;
        getById: (id: string) => Record<string, unknown> | undefined;
        adjustStock: (id: string, direction: number) => Promise<Record<string, unknown>>;
      };
    };
    adapter.domain.replacePantryService(service.pantry as unknown as Record<string, unknown>);
    await service.pantry.reload();

    const mappedMilk = service.pantry.getById(milkId)!;
    expect(mappedMilk.category).toBe('蛋奶豆制');
    expect(mappedMilk.imagePath).toBe('/uploads/milk-cover.webp');
    expect(mappedMilk.icon).toBe('🥛');

    harness.requests.length = 0;
    const incremented = await service.pantry.adjustStock(milkId, 1);
    expect(incremented.stock).toBe(550);
    expect(incremented.version).toBe(2);
    expect(adapter.closeSpy).not.toHaveBeenCalled();

    const putReq = harness.requests.find(
      (r) => r.method === 'PUT' && r.path.startsWith('/api/v1/ingredients/'),
    )!;
    expect(putReq).toBeDefined();
    const putBody = putReq.body!;
    expect(putBody).toMatchObject({
      name: '牛奶',
      category: '蛋奶豆制',
      unit: 'MILLILITER',
      imagePath: '/uploads/milk-cover.webp',
      minStock: 100,
      maxStock: 2000,
      notes: '低温鲜奶',
      version: 1,
      quantity: 550,
    });
    // 严禁显式省略项被带入 PUT（连空数组都不传）
    expect('batches' in putBody).toBe(false);
    expect('purchaseDate' in putBody).toBe(false);
    expect('expiryDate' in putBody).toBe(false);
    expect('location' in putBody).toBe(false);
    expect('opened' in putBody).toBe(false);
    // 派生 item.icon（🥛）绝不覆盖原上传封面
    expect(putBody.imagePath).not.toBe('🥛');

    const afterBatches = await harness.db.query<{
      id: string;
      purchaseDate: string | null;
      expiryDate: string | null;
      location: string | null;
      opened: number;
      quantity: number;
    }>(
      'SELECT "id","purchaseDate","expiryDate","location","opened","quantity" FROM "InventoryBatch" WHERE "ingredientId" = ? AND "deletedAt" IS NULL ORDER BY "id"',
      [milkId],
    );
    expect(afterBatches).toHaveLength(3);
    for (const old of beforeBatches) {
      const kept = afterBatches.find((b) => b.id === old.id);
      expect(kept, `旧批次 ${old.id} 必须原样保留`).toBeDefined();
      expect(kept).toMatchObject({
        purchaseDate: old.purchaseDate,
        expiryDate: old.expiryDate,
        location: old.location,
        opened: old.opened,
        quantity: old.quantity,
      });
    }
    const addedBatch = afterBatches.find((b) => !beforeBatches.some((old) => old.id === b.id))!;
    expect(addedBatch.quantity).toBe(50);
    expect(addedBatch.location).toBe('冷藏室');
    const logs = await harness.db.query<{ changeType: string; changeQuantity: number }>(
      'SELECT "changeType","changeQuantity" FROM "InventoryLog" WHERE "ingredientId" = ? AND "notes" = ?',
      [milkId, '食材编辑同步库存'],
    );
    expect(logs.some((l) => l.changeType === 'ADJUST' && l.changeQuantity === 50)).toBe(true);
    const outbox = await harness.db.query<{ payloadJson: string | null }>(
      'SELECT "payloadJson" FROM "sync_outbox" WHERE "entityId" = ? ORDER BY rowid DESC LIMIT 1',
      [milkId],
    );
    expect(outbox[0]?.payloadJson || '').not.toContain('replacedBatches');

    // 连点 + +：同一食材按 id 串行排队，第二发读取最新缓存（version 2 / quantity 600）
    harness.requests.length = 0;
    const p1 = service.pantry.adjustStock(potatoId, 1);
    const p2 = service.pantry.adjustStock(potatoId, 1);
    await Promise.all([p1, p2]);
    const puts = harness.requests.filter((r) => r.method === 'PUT');
    expect(puts).toHaveLength(2);
    expect(puts[0]!.body).toMatchObject({ version: 1, quantity: 550 });
    expect(puts[1]!.body).toMatchObject({ version: 2, quantity: 600 });
    expect(puts.every((r) => !('batches' in r.body!))).toBe(true);
    expect(service.pantry.getById(potatoId)!.stock).toBe(600);

    // + - +：每次重新读取最新缓存并正确增减
    await service.pantry.adjustStock(potatoId, 1);
    expect(service.pantry.getById(potatoId)!.stock).toBe(650);
    await service.pantry.adjustStock(potatoId, -1);
    expect(service.pantry.getById(potatoId)!.stock).toBe(600);
    await service.pantry.adjustStock(potatoId, 1);
    expect(service.pantry.getById(potatoId)!.stock).toBe(650);

    // 原有土豆批次 ID 仍全部保留（增量补批/扣减不替换批次）
    const afterPotatoIds = await harness.db.query<{ id: string }>(
      'SELECT "id" FROM "InventoryBatch" WHERE "ingredientId" = ? ORDER BY "id"',
      [potatoId],
    );
    for (const old of beforePotatoBatches) {
      expect(afterPotatoIds.some((row) => row.id === old.id)).toBe(true);
    }
  }, 30000);

  it('减号走 consume 不弹详情、减至 0 清零；真实 409 刷新缓存并保留冲突错误', async () => {
    const scallionId = await seedIngredient({
      name: '小葱',
      category: '蔬菜',
      unit: 'GRAM',
      batches: [
        {
          quantity: 50,
          unit: 'GRAM',
          expiryDate: '2027-01-03',
          location: '果蔬保鲜',
          opened: false,
        },
      ],
    });
    const adapter = mountAdapterWithLocalApi(harness.apiFetch);
    const service = adapter.windowStub.BentoService as {
      pantry: {
        data: Array<Record<string, unknown>>;
        reload: () => Promise<unknown>;
        getById: (id: string) => Record<string, unknown> | undefined;
        adjustStock: (id: string, direction: number) => Promise<Record<string, unknown>>;
      };
    };
    adapter.domain.replacePantryService(service.pantry as unknown as Record<string, unknown>);
    await service.pantry.reload();

    harness.requests.length = 0;
    const depleted = await service.pantry.adjustStock(scallionId, -1);
    expect(depleted.stock).toBe(0);
    expect(adapter.openSpy).not.toHaveBeenCalled();
    const consumeReq = harness.requests.find((r) => r.path.endsWith('/consume'))!;
    expect(consumeReq.body).toMatchObject({ mode: 'ALL', ingredientVersion: 1 });

    // 真实 409：外部先改库存推进版本，再按陈旧缓存执行 +，队列必须刷新缓存并抛出 409
    const externalPut = await harness.apiFetch(`/api/v1/ingredients/${scallionId}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: '小葱',
        category: '蔬菜',
        unit: 'GRAM',
        version: 2,
        quantity: 100,
      }),
    });
    expect(externalPut.status).toBe(200);
    let conflict: unknown = null;
    try {
      await service.pantry.adjustStock(scallionId, 1);
    } catch (err) {
      conflict = err;
    }
    expect(conflict).toBeTruthy();
    expect((conflict as { status?: number }).status).toBe(409);
    // 冲突后缓存已刷新到最新版本/数量（诊断可见），且不误弹详情窗
    const refreshed = service.pantry.getById(scallionId)!;
    expect(refreshed.version).toBe(3);
    expect(refreshed.stock).toBe(100);
    expect(adapter.openSpy).not.toHaveBeenCalled();
  }, 30000);

  it('勾选入库合并已有食材时优先保留既有自定义分类，新建食材才采纳购物项分类', async () => {
    await seedIngredient({
      name: '宝宝米糊',
      category: '宝宝辅食',
      unit: 'GRAM',
      batches: [{ quantity: 100, unit: 'GRAM' }],
    });

    const nowIso = '2026-12-30T08:00:00.000Z';
    await harness.db.withWriteTransaction(async (tx) => {
      await tx.run(
        `INSERT INTO "ShoppingList" ("id","name","status","notes","version","deletedAt","createdAt","updatedAt")
         VALUES ('t15-list','补货清单','ACTIVE',NULL,1,NULL,?,?)`,
        [nowIso, nowIso],
      );
      await tx.run(
        `INSERT INTO "ShoppingListItem"
          ("id","shoppingListId","ingredientId","ingredientNameSnapshot","quantity","unit","amountText","category","sourceType","sourceId","completed","sortOrder","notes","createdAt","updatedAt")
         VALUES ('t15-item-1','t15-list',NULL,'宝宝米糊',200,'GRAM',NULL,'蔬菜','MANUAL',NULL,0,0,NULL,?,?)`,
        [nowIso, nowIso],
      );
      await tx.run(
        `INSERT INTO "ShoppingListItem"
          ("id","shoppingListId","ingredientId","ingredientNameSnapshot","quantity","unit","amountText","category","sourceType","sourceId","completed","sortOrder","notes","createdAt","updatedAt")
         VALUES ('t15-item-2','t15-list',NULL,'奇异果',2,'PIECE',NULL,'水果','MANUAL',NULL,0,1,NULL,?,?)`,
        [nowIso, nowIso],
      );
    });

    const router = createLocalApiRouter({
      readGateState: () => ({ pendingWipe: false, pinRequired: false }),
    });
    registerIngredients(router, async () => harness.db);
    registerShopping(router, async () => harness.db);
    const res = await router.handle(
      new Request('http://localhost/api/v1/shopping-lists/t15-list/check-in', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          version: 1,
          operationId: 'op-t15-merge',
          itemIds: ['t15-item-1', 't15-item-2'],
        }),
      }),
    );
    expect(res.status).toBe(200);

    const merged = await harness.db.query<{
      name: string;
      category: string | null;
      quantity: number;
    }>(
      'SELECT "name","category","quantity" FROM "Ingredient" WHERE "deletedAt" IS NULL ORDER BY "name"',
    );
    const baby = merged.find((row) => row.name === '宝宝米糊')!;
    expect(baby.category).toBe('宝宝辅食');
    expect(baby.quantity).toBe(300);
    const kiwi = merged.find((row) => row.name === '奇异果')!;
    expect(kiwi.category).toBe('水果');
  });

  it('adapter 分类归一与未知自定义分类图标兜底 🧺 与后端完全一致', () => {
    const adapter = mountAdapterWithLocalApi(harness.apiFetch);
    expect(adapter.ingredientAdapter.normalizeIngredientCategory('水果', '苹果')).toBe('水果');
    expect(adapter.ingredientAdapter.normalizeIngredientCategory('宝宝辅食', '米粉')).toBe(
      '宝宝辅食',
    );
    expect(adapter.ingredientAdapter.normalizeIngredientCategory('constructor', '番茄')).toBe(
      '蔬菜',
    );
    expect(adapter.ingredientAdapter.normalizeIngredientCategory('', '牛奶')).toBe('蛋奶豆制');
    expect(
      adapter.ingredientAdapter.deriveIngredientIcon(null, '未知自定义分类', '某神秘食材'),
    ).toBe('🧺');
  });

  it('A1 小数步进对齐 6 位精度：0.501kg 减 0.5kg 余 0.001kg 不清零，1.234kg 加 0.5kg=1.734kg，0.504L/1.234567kg 同口径', async () => {
    const sugarId = await seedIngredient({
      name: '白砂糖',
      category: '调味',
      unit: 'KILOGRAM',
      batches: [{ quantity: 0.501, unit: 'KILOGRAM' }],
    });
    const oilId = await seedIngredient({
      name: '花生油',
      category: '主食粮油',
      unit: 'LITER',
      batches: [{ quantity: 0.504, unit: 'LITER' }],
    });
    const flourId = await seedIngredient({
      name: '低筋面粉',
      category: '主食粮油',
      unit: 'KILOGRAM',
      batches: [{ quantity: 1.234, unit: 'KILOGRAM' }],
    });
    const riceId = await seedIngredient({
      name: '黑米',
      category: '主食粮油',
      unit: 'KILOGRAM',
      batches: [{ quantity: 1.234567, unit: 'KILOGRAM' }],
    });
    const saltId = await seedIngredient({
      name: '精盐',
      category: '调味',
      unit: 'KILOGRAM',
      batches: [{ quantity: 0.5, unit: 'KILOGRAM' }],
    });
    const adapter = mountAdapterWithLocalApi(harness.apiFetch);
    const service = adapter.windowStub.BentoService as {
      pantry: {
        data: Array<Record<string, unknown>>;
        reload: () => Promise<unknown>;
        adjustStock: (id: string, direction: number) => Promise<Record<string, unknown>>;
      };
    };
    adapter.domain.replacePantryService(service.pantry as unknown as Record<string, unknown>);
    await service.pantry.reload();
    harness.requests.length = 0;

    const sugarAfter = await service.pantry.adjustStock(sugarId, -1);
    expect(sugarAfter.stock).toBeCloseTo(0.001, 9);
    expect(sugarAfter.version).toBe(2);
    const sugarReq = harness.requests.find((r) =>
      r.path.endsWith(`/ingredients/${sugarId}/consume`),
    )!;
    expect(sugarReq.body).toMatchObject({
      mode: 'QUANTITY',
      ingredientVersion: 1,
      quantity: 0.5,
      unit: 'KILOGRAM',
    });
    const sugarBatches = await harness.db.query<{ quantity: number }>(
      'SELECT "quantity" FROM "InventoryBatch" WHERE "ingredientId" = ? AND "deletedAt" IS NULL',
      [sugarId],
    );
    expect(sugarBatches).toHaveLength(1);
    expect(sugarBatches[0]!.quantity).toBeCloseTo(0.001, 9);
    const sugarRows = await harness.db.query<{ quantity: number }>(
      'SELECT "quantity" FROM "Ingredient" WHERE "id" = ?',
      [sugarId],
    );
    expect(sugarRows[0]!.quantity).toBeCloseTo(0.001, 9);

    const oilAfter = await service.pantry.adjustStock(oilId, -1);
    expect(oilAfter.stock).toBeCloseTo(0.004, 9);
    const oilReq = harness.requests.find((r) => r.path.endsWith(`/ingredients/${oilId}/consume`))!;
    expect(oilReq.body).toMatchObject({ mode: 'QUANTITY', quantity: 0.5, unit: 'LITER' });

    const flourAfter = await service.pantry.adjustStock(flourId, 1);
    expect(flourAfter.stock).toBeCloseTo(1.734, 9);
    const flourPut = harness.requests.find(
      (r) => r.method === 'PUT' && r.path.endsWith(`/ingredients/${flourId}`),
    )!;
    expect(flourPut.body).toMatchObject({ version: 1, quantity: 1.734 });

    const riceAfter = await service.pantry.adjustStock(riceId, 1);
    expect(riceAfter.stock).toBeCloseTo(1.734567, 9);
    const ricePut = harness.requests.find(
      (r) => r.method === 'PUT' && r.path.endsWith(`/ingredients/${riceId}`),
    )!;
    expect(ricePut.body).toMatchObject({ version: 1, quantity: 1.734567 });

    // 恰好 0.5kg 减 0.5kg 仍走 ALL 清零（1e-9 阈值不误伤）
    const saltAfter = await service.pantry.adjustStock(saltId, -1);
    expect(saltAfter.stock).toBe(0);
    const saltReq = harness.requests.find((r) =>
      r.path.endsWith(`/ingredients/${saltId}/consume`),
    )!;
    expect(saltReq.body).toMatchObject({ mode: 'ALL', ingredientVersion: 1 });
  }, 30000);

  it('A2 consume 409 刷新并入返回 Promise 链：队列后续 + 等待 getByIdRemote 完成并按新版本加量，不重复 Toast', async () => {
    const gingerId = await seedIngredient({
      name: '生姜',
      category: '蔬菜',
      unit: 'GRAM',
      batches: [{ quantity: 500, unit: 'GRAM' }],
    });
    const adapter = mountAdapterWithLocalApi(harness.apiFetch);
    const service = adapter.windowStub.BentoService as {
      pantry: {
        data: Array<Record<string, unknown>>;
        reload: () => Promise<unknown>;
        getById: (id: string) => Record<string, unknown> | undefined;
        getByIdRemote: (id: string) => Promise<unknown>;
        adjustStock: (id: string, direction: number) => Promise<Record<string, unknown>>;
      };
    };
    adapter.domain.replacePantryService(service.pantry as unknown as Record<string, unknown>);
    await service.pantry.reload();

    // 外部先把数据库推进到 version 2 / 600g，适配器缓存仍是 version 1 / 500g
    const ext = await harness.apiFetch(`/api/v1/ingredients/${gingerId}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: '生姜',
        category: '蔬菜',
        unit: 'GRAM',
        version: 1,
        quantity: 600,
      }),
    });
    expect(ext.status).toBe(200);

    const originalGetRemote = service.pantry.getByIdRemote;
    let remoteCalls = 0;
    let remoteDone = false;
    service.pantry.getByIdRemote = async (id: string) => {
      remoteCalls += 1;
      await new Promise((r) => setTimeout(r, 120));
      const res = await originalGetRemote(id);
      remoteDone = true;
      return res;
    };
    harness.requests.length = 0;
    adapter.toastSpy.mockClear();

    const minus = service.pantry.adjustStock(gingerId, -1);
    const plus = service.pantry.adjustStock(gingerId, 1);
    const settled = await Promise.allSettled([minus, plus]);
    expect(settled[0].status).toBe('rejected');
    if (settled[0].status === 'rejected') {
      expect((settled[0].reason as { status?: number }).status).toBe(409);
    }
    expect(settled[1].status).toBe('fulfilled');
    if (settled[1].status === 'fulfilled') {
      expect(settled[1].value.stock).toBe(650);
      expect(settled[1].value.version).toBe(3);
    }
    expect(remoteCalls).toBe(1);
    expect(remoteDone).toBe(true);

    // 顺序：减量 409 → 刷新缓存 GET（延迟返回后才轮到 +）→ 加量 PUT(version 2)
    const consumeIdx = harness.requests.findIndex((r) => r.path.endsWith('/consume'));
    const getIdx = harness.requests.findIndex(
      (r, i) => i > consumeIdx && r.method === 'GET' && r.path.endsWith(`/ingredients/${gingerId}`),
    );
    const putIdx = harness.requests.findIndex(
      (r, i) => i > consumeIdx && r.method === 'PUT' && r.path.endsWith(`/ingredients/${gingerId}`),
    );
    expect(consumeIdx).toBeGreaterThanOrEqual(0);
    expect(getIdx).toBeGreaterThan(consumeIdx);
    expect(putIdx).toBeGreaterThan(getIdx);
    expect(harness.requests[consumeIdx]!.status).toBe(409);
    expect(harness.requests[putIdx]!.body).toMatchObject({ version: 2, quantity: 650 });
    expect(harness.requests.filter((r) => r.path.endsWith('/consume'))).toHaveLength(1);
    expect(
      harness.requests.filter(
        (r) => r.method === 'PUT' && r.path.endsWith(`/ingredients/${gingerId}`),
      ),
    ).toHaveLength(1);
    // 冲突提示只一次（不产生重复 Toast）
    const conflictToasts = adapter.toastSpy.mock.calls.filter((call) =>
      String(call[0]).includes('数据已在其他设备修改'),
    );
    expect(conflictToasts).toHaveLength(1);
  }, 30000);

  it('B3 编辑食材未改图标：原 imagePath=null 改名后数据库仍为 null，不写死派生 Emoji', async () => {
    const mushroomId = await seedIngredient({
      name: '鲜香菇',
      category: '蔬菜',
      unit: 'GRAM',
      imagePath: null,
      batches: [{ quantity: 200, unit: 'GRAM' }],
    });
    const beforeRows = await harness.db.query<{ imagePath: string | null }>(
      'SELECT "imagePath" FROM "Ingredient" WHERE "id" = ?',
      [mushroomId],
    );
    expect(beforeRows[0]!.imagePath).toBeNull();

    const adapter = mountAdapterWithLocalApi(harness.apiFetch);
    const service = adapter.windowStub.BentoService as {
      pantry: {
        data: Array<Record<string, unknown>>;
        reload: () => Promise<unknown>;
        getById: (id: string) => Record<string, unknown> | undefined;
      };
    };
    adapter.domain.replacePantryService(service.pantry as unknown as Record<string, unknown>);
    await service.pantry.reload();
    const existing = service.pantry.getById(mushroomId)!;
    expect(existing.imagePath).toBeNull();
    // 派生展示图标存在（由名称/分类推导），但不得被写死进 imagePath
    expect(typeof existing.icon).toBe('string');

    const modal = adapter.windowStub.BentoModal as Record<string, unknown>;
    modal.handleIngredientFormSubmit = () => {};
    adapter.domain.wireLegacyEntryPoints();
    expect(typeof modal.handleIngredientFormSubmit).toBe('function');

    const doc = adapter.doc;
    const field = (id: string, tag: string, value: string) => {
      const node = mount(doc, id, tag) as unknown as MiniElement;
      node.value = value;
      return node;
    };
    field('formIngId', 'input', mushroomId);
    field('formIngName', 'input', '鲜香菇（改名）');
    field('formIngCategory', 'select', '蔬菜');
    const iconField = field('formIngIcon', 'select', String(existing.icon));
    iconField.dataset.initialIcon = String(existing.icon);
    iconField.dataset.originalImagePath = '';
    field('formIngStockNum', 'input', '200');
    field('formIngStockUnit', 'input', 'g');
    field('formIngMinStock', 'input', '');
    field('formIngExpireDays', 'input', '');
    field('formIngPurchaseDate', 'input', '');
    field('formIngExpireDate', 'input', '');
    field('formIngLocation', 'input', '');
    mount(doc, 'modalIngredientForm', 'div');

    const submit = modal.handleIngredientFormSubmit as (event: {
      preventDefault: () => void;
    }) => Promise<void>;
    await submit({ preventDefault() {} });
    await new Promise((r) => setTimeout(r, 20));

    const putReq = harness.requests.find(
      (r) => r.method === 'PUT' && r.path.endsWith(`/ingredients/${mushroomId}`),
    );
    expect(putReq, '编辑提交必须发起 PUT').toBeTruthy();
    expect(putReq!.body).toMatchObject({ name: '鲜香菇（改名）', imagePath: null });
    const afterRows = await harness.db.query<{ name: string; imagePath: string | null }>(
      'SELECT "name","imagePath" FROM "Ingredient" WHERE "id" = ?',
      [mushroomId],
    );
    expect(afterRows[0]!.name).toBe('鲜香菇（改名）');
    expect(afterRows[0]!.imagePath).toBeNull();
  }, 30000);

  it('A4 自定义分类校验三端一致：ALL/__custom__/__proto__/constructor/零宽字符提交即拒绝，归一化层不静默改写也不撞哨兵', async () => {
    const adapter = mountAdapterWithLocalApi(harness.apiFetch);
    const modal = adapter.windowStub.BentoModal as Record<string, unknown>;
    modal.handleIngredientFormSubmit = () => {};
    modal.handleShoppingFormSubmit = () => {};
    adapter.domain.wireLegacyEntryPoints();
    expect(typeof modal.handleIngredientFormSubmit).toBe('function');
    expect(typeof modal.handleShoppingFormSubmit).toBe('function');

    const doc = adapter.doc;
    const field = (id: string, tag: string, value: string) => {
      const node = mount(doc, id, tag) as unknown as MiniElement;
      node.value = value;
      return node;
    };
    field('formIngId', 'input', '');
    field('formIngName', 'input', '番茄');
    field('formIngCategory', 'select', '__custom__');
    const ingCustom = field('formIngCategoryCustom', 'input', '');
    field('formShopId', 'input', '');
    field('formShopName', 'input', '牛奶');
    field('formShopCategory', 'select', '__custom__');
    const shopCustom = field('formShopCategoryCustom', 'input', '');
    harness.requests.length = 0;

    const invalidNames = [
      'ALL',
      '__custom__',
      '__proto__',
      'constructor',
      'Prototype',
      '全部',
      '水果\u200b',
      '水\ufeff果',
      '水果\u202e',
      'x'.repeat(13),
    ];
    const ingredientSubmit = modal.handleIngredientFormSubmit as (event: {
      preventDefault: () => void;
    }) => Promise<void>;
    const shoppingSubmit = modal.handleShoppingFormSubmit as (event: {
      preventDefault: () => void;
    }) => Promise<void>;
    for (const bad of invalidNames) {
      ingCustom.value = bad;
      adapter.toastSpy.mockClear();
      await ingredientSubmit({ preventDefault() {} });
      expect(adapter.toastSpy, `食材提交应拒绝「${bad}」`).toHaveBeenCalled();
      expect(String(adapter.toastSpy.mock.calls[0]![0])).toContain('自定义分类名');
      expect(adapter.toastSpy.mock.calls[0]![0]).not.toContain('食材已录入');

      shopCustom.value = bad;
      adapter.toastSpy.mockClear();
      await shoppingSubmit({ preventDefault() {} });
      expect(adapter.toastSpy, `待买提交应拒绝「${bad}」`).toHaveBeenCalled();
      expect(String(adapter.toastSpy.mock.calls[0]![0])).toContain('自定义分类名');
    }
    // 非法自定义分类绝不落库/静默洗回内置类
    expect(harness.requests).toHaveLength(0);

    // 归一化层（后端 TS 与适配器一致）：非法值一律回退按名称推断，不保留哨兵/保留词，也不抛错
    for (const bad of invalidNames.slice(0, 9)) {
      expect(isValidCustomCategoryName(bad), `category.ts 拒绝「${bad}」`).toBe(false);
      expect(
        adapter.ingredientAdapter.isValidCustomIngredientCategoryName(bad),
        `adapter 拒绝「${bad}」`,
      ).toBe(false);
      expect(normalizeIngredientCategory(bad, '番茄')).toBe('蔬菜');
      expect(adapter.ingredientAdapter.normalizeIngredientCategory(bad, '番茄')).toBe('蔬菜');
      expect(normalizeIngredientCategory(bad, '')).toBe('其他');
      expect(adapter.ingredientAdapter.normalizeIngredientCategory(bad, '')).toBe('其他');
    }
    // 合法自定义分类照常保留（含中文/英文）
    expect(isValidCustomCategoryName('水果')).toBe(true);
    expect(adapter.ingredientAdapter.isValidCustomIngredientCategoryName('水果')).toBe(true);
    expect(normalizeIngredientCategory('水果', '苹果')).toBe('水果');
    expect(adapter.ingredientAdapter.normalizeIngredientCategory('水果', '苹果')).toBe('水果');
    // __custom__ 哨兵值不会成为分类名
    expect(normalizeIngredientCategory('__custom__', '牛奶')).toBe('蛋奶豆制');
    expect(adapter.ingredientAdapter.normalizeIngredientCategory('__custom__', '牛奶')).toBe(
      '蛋奶豆制',
    );
  }, 30000);

  it('B1 减量 409 错误带 _dafanToasted 标记，列表页 adjustInventoryStock 不重复 Toast', async () => {
    const onionId = await seedIngredient({
      name: '洋葱',
      category: '蔬菜',
      unit: 'GRAM',
      batches: [{ quantity: 200, unit: 'GRAM' }],
    });
    const adapter = mountAdapterWithLocalApi(harness.apiFetch);
    const service = adapter.windowStub.BentoService as {
      pantry: {
        data: Array<Record<string, unknown>>;
        reload: () => Promise<unknown>;
        getById: (id: string) => Record<string, unknown> | undefined;
        adjustStock: (id: string, direction: number) => Promise<Record<string, unknown>>;
      };
    };
    adapter.domain.replacePantryService(service.pantry as unknown as Record<string, unknown>);
    await service.pantry.reload();

    // 外部推进版本，制造真实 409
    const ext = await harness.apiFetch(`/api/v1/ingredients/${onionId}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: '洋葱',
        category: '蔬菜',
        unit: 'GRAM',
        version: 1,
        quantity: 300,
      }),
    });
    expect(ext.status).toBe(200);
    adapter.toastSpy.mockClear();

    let conflictError: unknown = null;
    try {
      await service.pantry.adjustStock(onionId, -1);
    } catch (error) {
      conflictError = error;
    }
    expect(conflictError).toBeTruthy();
    expect((conflictError as { status?: number }).status).toBe(409);
    expect((conflictError as { _dafanToasted?: boolean })._dafanToasted).toBe(true);
    const adapterToasts = adapter.toastSpy.mock.calls.filter((call) =>
      String(call[0]).includes('数据已在其他设备修改'),
    );
    expect(adapterToasts).toHaveLength(1);

    // 真实页面 adjustInventoryStock（从 index.html 截取）：已标记错误不再重复 showToast
    const adjustSource = readIndexHtmlFunction('adjustInventoryStock');
    const pageToastSpy = vi.fn();
    const fakePantry = {
      getById: () => ({ id: onionId }),
      adjustStock: vi.fn(async () => {
        throw conflictError;
      }),
    };
    const adjustInventoryStock = new Function(
      'BentoService',
      'showToast',
      `${adjustSource}\nreturn adjustInventoryStock;`,
    )({ pantry: fakePantry }, pageToastSpy) as (itemId: string, direction: number) => void;
    adjustInventoryStock(onionId, -1);
    await new Promise((r) => setTimeout(r, 20));
    expect(pageToastSpy, 'consume 已 Toast 的 409 不得在页面层重复提示').not.toHaveBeenCalled();

    // 未打标错误（如 + 走 PUT 失败）仍必须由页面层提示一次
    fakePantry.adjustStock = vi.fn(async () => {
      throw Object.assign(new Error('网络不可用'), { status: 409 });
    });
    adjustInventoryStock(onionId, 1);
    await new Promise((r) => setTimeout(r, 20));
    expect(pageToastSpy).toHaveBeenCalledTimes(1);
    expect(pageToastSpy).toHaveBeenCalledWith('网络不可用', 'error');
  }, 30000);
});

describe('T-015 模块 3：AI 推理流分流、Markdown 渲染、存储降级合并与发送前拦截', () => {
  let memStorage: ReturnType<typeof installMemoryLocalStorage>;

  beforeEach(() => {
    memStorage = installMemoryLocalStorage();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('SSE reasoning_content 与正文彻底分流：不进 onDelta/动作卡/返回文本，动作卡照常解析', async () => {
    saveConfig({ baseUrl: 'https://gw.example/v1', apiKey: 'sk-test', model: 'm-1' });
    const bridge: AiStreamClientBridge = {
      streamChat: vi.fn(async ({ onChunk }) => {
        onChunk('data: {"choices":[{"delta":{"reasoning_content":"先分析冰箱库存"}}]}\n\n');
        onChunk('data: {"choices":[{"delta":{"reasoning":"，再想做法"}}]}\n\n');
        onChunk('data: {"choices":[{"delta":{"content":"- **加粗推荐** 番茄炒蛋\\n\\n"}}]}\n\n');
        onChunk(
          'data: {"choices":[{"delta":{"content":"<<<ACTION_CARD>>>{\\"kind\\":\\"RECIPE\\",\\"name\\":\\"番茄炒蛋\\",\\"minutes\\":12,\\"ingredients\\":[{\\"name\\":\\"番茄\\",\\"qty\\":200,\\"unit\\":\\"g\\"}],\\"steps\\":[{\\"text\\":\\"炒熟\\",\\"timerMinutes\\":3}]}<<<END_CARD>>>"}}]}\n\n',
        );
        onChunk('data: [DONE]\n\n');
        return { status: 200, contentType: 'text/event-stream', aborted: false };
      }),
      requestJson: vi.fn(),
      abortAll: vi.fn(async () => 0),
    };
    const client = createKitchenAiClient({ streamBridge: bridge, readContext: () => EMPTY_CTX });
    const deltas: string[] = [];
    const reasoningDeltas: string[] = [];
    const result = await client.streamChat({
      currentText: '今晚吃什么',
      onDelta: (delta) => deltas.push(delta),
      onReasoningDelta: (delta) => reasoningDeltas.push(delta),
    });
    expect(reasoningDeltas.join('')).toBe('先分析冰箱库存，再想做法');
    expect(deltas.join('')).not.toContain('先分析');
    expect(result.text).not.toContain('先分析');
    expect(result.text).toContain('**加粗推荐**');
    const parsed = parseStreamBuffer(result.text, true);
    expect(parsed.text).toContain('**加粗推荐**');
    expect(parsed.cards).toHaveLength(1);
    expect(parsed.cards[0]).toMatchObject({ kind: 'RECIPE', name: '番茄炒蛋' });

    // 非流式整包 JSON 的 message.reasoning_content 同样分流
    const nonStreamBridge: AiStreamClientBridge = {
      streamChat: vi.fn(async () => ({
        status: 200,
        contentType: 'application/json',
        aborted: false,
      })),
      requestJson: vi.fn(async () => ({
        status: 200,
        ok: true,
        contentType: 'application/json',
        body: JSON.stringify({
          choices: [{ message: { reasoning_content: '整包推理', content: '整包正文' } }],
        }),
      })),
      abortAll: vi.fn(async () => 0),
    };
    // 桥接需通过 onChunk 输出整包内容：直接走 requestJson 模拟无法触发 onChunk，改为 streamChat 回调
    const singleBridge: AiStreamClientBridge = {
      ...nonStreamBridge,
      streamChat: vi.fn(async ({ onChunk }) => {
        onChunk(
          JSON.stringify({
            choices: [{ message: { reasoning_content: '整包推理', content: '整包正文' } }],
          }),
        );
        return { status: 200, contentType: 'application/json', aborted: false };
      }),
    };
    const client2 = createKitchenAiClient({
      streamBridge: singleBridge,
      readContext: () => EMPTY_CTX,
    });
    const reasoning2: string[] = [];
    const deltas2: string[] = [];
    const res2 = await client2.streamChat({
      currentText: '测试',
      onDelta: (d) => deltas2.push(d),
      onReasoningDelta: (d) => reasoning2.push(d),
    });
    expect(reasoning2.join('')).toBe('整包推理');
    expect(deltas2.join('')).toBe('整包正文');
    expect(res2.text).toBe('整包正文');
  });

  it('formatApiError 精确区分 401/403、429、5xx、断网、超时与中止，未配置流式抛明确中文错误', async () => {
    const bridge: AiStreamClientBridge = {
      streamChat: vi.fn(),
      requestJson: vi.fn(),
      abortAll: vi.fn(async () => 0),
    };
    const client = createKitchenAiClient({ streamBridge: bridge, readContext: () => EMPTY_CTX });
    expect(client.formatApiError(new AiStreamHttpError(401, 'HTTP_401', 'invalid key'))).toContain(
      'API Key 无效',
    );
    expect(client.formatApiError(new AiStreamHttpError(403, 'HTTP_403', 'forbidden'))).toContain(
      'API Key 无效',
    );
    expect(client.formatApiError(new AiStreamHttpError(429, 'HTTP_429', 'slow down'))).toContain(
      '请求过于频繁',
    );
    expect(client.formatApiError(new AiStreamHttpError(502, 'HTTP_502', 'bad gateway'))).toContain(
      '服务暂时不可用',
    );
    const abortErr = new Error('aborted');
    abortErr.name = 'AbortError';
    expect(client.formatApiError(abortErr)).toBe('已停止');
    expect(client.formatApiError(new TypeError('Failed to fetch'))).toContain('网络');
    expect(
      client.formatApiError(new AiStreamHttpError(0, 'NETWORK_ERROR', 'connect timed out')),
    ).toContain('超时');
    // 未配置时 streamChat 直接明确报错，不再调用本地假聊天
    await expect(client.streamChat({ currentText: '你好' })).rejects.toThrow(
      '请先点击右上角钥匙配置 AI 接口密钥和模型',
    );
    expect(bridge.streamChat).not.toHaveBeenCalled();
  });

  it('renderMarkdownInto 纯 DOM 渲染：标题/列表/加粗/斜体/代码/分割线/原始 HTML 纯文本，未闭合安全降级', () => {
    const doc = createMiniDocument();
    const prevDoc = (globalThis as { document?: unknown }).document;
    Object.defineProperty(globalThis, 'document', {
      value: doc,
      configurable: true,
      writable: true,
    });
    try {
      const container = mount(doc, 'md-host', 'div') as unknown as MiniElement;
      renderMarkdownInto(
        container as unknown as HTMLElement,
        [
          '### 小标题',
          '- **加粗标题** 和 `行内代码`',
          '- *斜体* 与普通文本',
          '',
          '1. 第一步',
          '2. 第二步',
          '',
          '---',
          '',
          '原始 <script>alert(1)</script> <img src=x onerror=alert(1)>',
        ].join('\n'),
      );

      const collect = (root: MiniElement): MiniElement[] => {
        const out: MiniElement[] = [];
        const walk = (node: MiniElement) => {
          out.push(node);
          node.children.forEach(walk);
        };
        walk(root);
        return out;
      };
      const nodes = collect(container);
      const tags = nodes.map((n) => n.tagName);
      expect(tags).toContain('H3');
      expect(tags).toContain('UL');
      expect(tags).toContain('OL');
      expect(tags).toContain('STRONG');
      expect(tags).toContain('EM');
      expect(tags).toContain('CODE');
      expect(tags).toContain('HR');
      // 原始 HTML 只作为纯文本节点存在，绝无 SCRIPT / IMG 元素被创建
      expect(tags).not.toContain('SCRIPT');
      expect(tags).not.toContain('IMG');
      const text = container.textContent;
      expect(text).toContain('加粗标题');
      expect(text).not.toContain('**');
      expect(text).toContain('原始 <script>alert(1)</script>');
      expect(text).toContain('<img src=x onerror=alert(1)>');
      const strong = nodes.find((n) => n.tagName === 'STRONG')!;
      expect(strong.textContent).toBe('加粗标题');

      // 流式中途未闭合标记：按原文本降级，不吞字
      const partial = mount(doc, 'md-partial', 'div') as unknown as MiniElement;
      renderMarkdownInto(partial as unknown as HTMLElement, '**尚未闭合 的加粗与 `未闭合代码');
      expect(partial.textContent).toBe('**尚未闭合 的加粗与 `未闭合代码');
      expect(partial.children.some((c) => c.tagName === 'STRONG' || c.tagName === 'CODE')).toBe(
        false,
      );
    } finally {
      if (prevDoc === undefined) delete (globalThis as { document?: unknown }).document;
      else
        Object.defineProperty(globalThis, 'document', {
          value: prevDoc,
          configurable: true,
          writable: true,
        });
    }
  });

  it('AI 会话存储：IDB 多会话 + 较新 localStorage 单会话降级快照按 conv.id 合并并保留旧会话；删除墓碑防复活', async () => {
    // 极简 fake IndexedDB（kv 单 store）
    const kv = new Map<string, unknown>();
    let dbBroken = false;
    const makeDb = () => ({
      objectStoreNames: { contains: () => true },
      createObjectStore: () => ({}),
      close: () => {},
      transaction: () => {
        const tx: {
          oncomplete?: () => void;
          onerror?: () => void;
          onabort?: () => void;
          objectStore: () => {
            get: (key: string) => unknown;
            put: (value: unknown, key: string) => void;
          };
        } = {
          objectStore: () => ({
            get: (key: string) => {
              const req: { result?: unknown; onsuccess?: () => void } = {};
              queueMicrotask(() => {
                req.result = kv.get(key);
                req.onsuccess?.();
              });
              return req;
            },
            put: (value: unknown, key: string) => {
              kv.set(key, value);
            },
          }),
        };
        queueMicrotask(() => tx.oncomplete?.());
        return tx;
      },
    });
    vi.stubGlobal('indexedDB', {
      open: () => {
        const req: {
          result?: unknown;
          onupgradeneeded?: () => void;
          onsuccess?: () => void;
          onerror?: () => void;
        } = {};
        if (dbBroken) {
          queueMicrotask(() => req.onerror?.());
          return req;
        }
        req.result = makeDb();
        queueMicrotask(() => {
          req.onupgradeneeded?.();
          req.onsuccess?.();
        });
        return req;
      },
      deleteDatabase: () => {
        const req: { onsuccess?: () => void } = {};
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
    });

    const convA = (updatedAt: number) => ({
      id: 'conv-a',
      title: '会话 A',
      createdAt: 1,
      updatedAt,
      messages: [{ id: 'm-a1', role: 'user' as const, text: '旧问题', ts: updatedAt }],
    });
    const convB = {
      id: 'conv-b',
      title: '会话 B',
      createdAt: 1,
      updatedAt: 200,
      messages: [{ id: 'm-b1', role: 'user' as const, text: '保留的旧会话', ts: 200 }],
    };

    // 1) IDB 正常：保存多会话快照 [A(100), B(200)]
    const storage1 = createAiChatStorage();
    await storage1.save([convA(100), convB], 'conv-b');

    // 2) IDB 故障：单会话降级写入 localStorage（仅 active conv A，更新到 300）
    dbBroken = true;
    const storage2 = createAiChatStorage();
    await storage2.save([convA(300)], 'conv-a');
    dbBroken = false;
    expect(memStorage.store.has(AI_CHAT_FALLBACK_KEY)).toBe(true);

    // 3) 恢复 IDB 后再读：按 conv.id 合并，A 采用较新降级快照(300)，B 保留，并告知降级
    const storage3 = createAiChatStorage();
    const merged = await storage3.load();
    expect(merged.degradedFallback).toBe(true);
    expect(merged.activeId).toBe('conv-a');
    expect(merged.conversations.map((c) => c.id).sort()).toEqual(['conv-a', 'conv-b']);
    expect(merged.conversations.find((c) => c.id === 'conv-a')!.updatedAt).toBe(300);
    expect(merged.conversations.find((c) => c.id === 'conv-b')!.messages[0]!.text).toBe(
      '保留的旧会话',
    );

    // 4) 删除墓碑：已删会话的旧快照（IDB / fallback）不得复活
    storage3.rememberDeletedConversation('conv-b');
    const storage4 = createAiChatStorage();
    const afterDelete = await storage4.load();
    expect(afterDelete.conversations.map((c) => c.id)).toEqual(['conv-a']);
  });

  it('AI 输入未配置拦截与欢迎胶囊：保留草稿/不写历史/不生成，展示引导卡并可一键去配置', async () => {
    const doc = createMiniDocument();
    for (const id of [
      'aiChatRoot',
      'page-ai',
      'aiMessages',
      'aiInput',
      'aiSendBtn',
      'aiPendingRow',
      'aiConfigGuide',
      'aiConfigGuideBtn',
      'aiKeyBtn',
      'aiHistoryBtn',
      'aiHistoryPanel',
      'aiHistoryList',
      'aiHistoryNotice',
      'aiHistoryCloseBtn',
      'aiHistoryBackdrop',
      'aiNewChatBtn',
    ]) {
      mount(doc, id, id === 'aiInput' ? 'textarea' : id === 'page-ai' ? 'section' : 'div');
    }
    (doc as unknown as { readyState: string }).readyState = 'complete';
    const prevWin = (globalThis as { window?: unknown }).window;
    const prevDoc = (globalThis as { document?: unknown }).document;
    const prevRaf = (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
    const modalOpen = vi.fn();
    const streamChat = vi.fn();
    const winStub: Record<string, unknown> = {
      document: doc,
      showToast: vi.fn(),
      DafanIcons: { mount: vi.fn() },
      BentoModal: { open: modalOpen, close: vi.fn() },
      matchMedia: () => ({ matches: false }),
    };
    Object.defineProperty(globalThis, 'window', {
      value: winStub,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'document', {
      value: doc,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'requestAnimationFrame', {
      value: (cb: FrameRequestCallback) => {
        cb(0);
        return 1;
      },
      configurable: true,
      writable: true,
    });
    try {
      const client = {
        getKitchenContext: () => EMPTY_CTX,
        getConfig: () => ({ baseUrl: '', apiKey: '', model: '', fetchedModels: [] }),
        isConfigured: () => false,
        parseStreamBuffer: (raw: string) => ({ text: raw, cards: [], pendingCard: false }),
        formatApiError: (e: unknown) => String(e),
        streamChat,
      };
      const controller = createAiChatViewController(
        client as unknown as ReturnType<typeof createKitchenAiClient>,
      );
      controller.wire();
      await controller.whenReady();

      const input = doc.getElementById('aiInput') as unknown as MiniElement;
      const sendBtn = doc.getElementById('aiSendBtn') as unknown as MiniElement;
      const guide = doc.getElementById('aiConfigGuide') as unknown as MiniElement;
      guide.classList.add('hidden');
      input.value = '我的草稿文字';
      input.dispatch('input');
      sendBtn.click();
      await new Promise((r) => setTimeout(r, 10));
      expect(guide.classList.contains('hidden')).toBe(false);
      expect(input.value).toBe('我的草稿文字');
      expect(streamChat).not.toHaveBeenCalled();
      expect(controller._getState().conversations).toHaveLength(0);
      expect(controller._getState().generating).toBe(false);

      const guideBtn = doc.getElementById('aiConfigGuideBtn') as unknown as MiniElement;
      guideBtn.click();
      expect(modalOpen).toHaveBeenCalledWith('aiConfig');

      // 欢迎胶囊点击同样走发送前拦截
      const messages = doc.getElementById('aiMessages') as unknown as MiniElement;
      const welcome = messages.children[0]!;
      const suggestRow = welcome.children[2]!;
      const firstSuggestion = suggestRow.children[0]!;
      firstSuggestion.click();
      await new Promise((r) => setTimeout(r, 10));
      expect(streamChat).not.toHaveBeenCalled();
      expect(controller._getState().conversations).toHaveLength(0);
      expect(guide.classList.contains('hidden')).toBe(false);

      // 当前会话为空时连点 + 新对话 不堆积空会话
      const newBtn = doc.getElementById('aiNewChatBtn') as unknown as MiniElement;
      newBtn.click();
      newBtn.click();
      newBtn.click();
      expect(controller._getState().conversations).toHaveLength(1);
    } finally {
      if (prevWin === undefined) delete (globalThis as { window?: unknown }).window;
      else
        Object.defineProperty(globalThis, 'window', {
          value: prevWin,
          configurable: true,
          writable: true,
        });
      if (prevDoc === undefined) delete (globalThis as { document?: unknown }).document;
      else
        Object.defineProperty(globalThis, 'document', {
          value: prevDoc,
          configurable: true,
          writable: true,
        });
      if (prevRaf === undefined)
        delete (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
      else
        Object.defineProperty(globalThis, 'requestAnimationFrame', {
          value: prevRaf,
          configurable: true,
          writable: true,
        });
    }
  });

  it('A3 动作卡提交锁：慢保存期间切去 B 再切回 A 重建按钮仍禁用不可二次提交，落定后视图变已存入且只写一次接口', async () => {
    const resolvers: Array<(value: unknown) => void> = [];
    const recipeCardJson = JSON.stringify({
      kind: 'RECIPE',
      name: '番茄炒蛋',
      minutes: 12,
      ingredients: [{ name: '番茄', qty: 200, unit: 'g' }],
      steps: [{ text: '炒熟', timerMinutes: null }],
    });
    const fixture = createAiViewFixture({
      configured: true,
      request: () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        }),
      streamChat: async ({ onDelta }) => {
        onDelta?.('推荐一道菜<<<ACTION_CARD>>>' + recipeCardJson + '<<<END_CARD>>>');
        return { aborted: false, text: '' };
      },
    });
    const { controller, doc, winStub, requestSpy } = fixture;
    try {
      controller.wire();
      await controller.whenReady();
      await controller.sendMessage('推荐番茄炒蛋');
      let st = controller._getState();
      const convA = st.conversations[0]!;
      expect(convA.messages.at(-1)!.cards).toHaveLength(1);

      const findCommitBtn = () => {
        const host = doc.getElementById('aiMessages')!;
        const btns = collectMini(host, (n) => n.className === 'lip-btn-primary ai-card-btn');
        return btns[0] ?? null;
      };
      const btn1 = findCommitBtn()!;
      expect(btn1.textContent).toBe('存入菜谱');
      btn1.click();
      await Promise.resolve();
      expect(requestSpy).toHaveBeenCalledTimes(1);
      expect(btn1.disabled).toBe(true);
      expect(btn1.textContent).toBe('保存中…');

      // 切去新会话 B，再经历史面板切回 A 触发卡片 DOM 重建
      controller.newChat();
      st = controller._getState();
      expect(st.conversations).toHaveLength(2);
      const convB = st.conversations.find((c) => c.id !== convA.id)!;
      expect(st.activeId).toBe(convB.id);

      doc.getElementById('aiHistoryBtn')!.click();
      const mainA = collectMini(
        doc.getElementById('aiHistoryList')!,
        (n) => n.className.includes('ai-history-main') && n.textContent.includes('推荐番茄炒蛋'),
      )[0]!;
      expect(mainA, '历史面板应含会话 A').toBeTruthy();
      mainA.click();
      await Promise.resolve();
      st = controller._getState();
      expect(st.activeId).toBe(convA.id);

      const btn2 = findCommitBtn()!;
      expect(btn2, '切回 A 后卡片应重新挂载').toBeTruthy();
      expect(btn2.disabled, '提交中重建的按钮必须保持禁用').toBe(true);
      expect(btn2.textContent).toBe('保存中…');
      btn2.click();
      btn2.dispatch('click');
      expect(requestSpy, '提交中切回后点击不得二次提交').toHaveBeenCalledTimes(1);

      // 慢请求成功落定：视图刷新为已存入，卡片 committed=true
      resolvers.shift()!({});
      await new Promise((r) => setTimeout(r, 20));
      st = controller._getState();
      const cardAfter = st.conversations.find((c) => c.id === convA.id)!.messages.at(-1)!
        .cards![0]!;
      expect(cardAfter.committed).toBe(true);
      expect(cardAfter.committedSummary).toBe('番茄炒蛋');
      const btnAfter = findCommitBtn()!;
      expect(btnAfter.disabled).toBe(true);
      expect(btnAfter.textContent).toContain('已存入');
      expect(requestSpy).toHaveBeenCalledTimes(1);

      // 来源会话被删除后落定：仅释放锁，不回写 UI、不弹成功提示
      controller.newChat(); // 复用已有空会话 B
      st = controller._getState();
      expect(st.activeId).toBe(convB.id);
      await controller.sendMessage('第二张卡');
      st = controller._getState();
      const convB2 = st.conversations.find((c) => c.id === convB.id)!;
      const cardB = convB2.messages.at(-1)!.cards![0]!;
      const beforeCalls = requestSpy.mock.calls.length;
      const btnB = findCommitBtn()!;
      btnB.click();
      await Promise.resolve();
      expect(requestSpy.mock.calls.length).toBe(beforeCalls + 1);

      if (doc.getElementById('aiHistoryPanel')!.classList.contains('hidden')) {
        doc.getElementById('aiHistoryBtn')!.click();
      }
      const list = doc.getElementById('aiHistoryList')!;
      const rowB = collectMini(list, (n) => n.dataset.convId === convB.id)[0]!;
      expect(rowB, '历史面板应含会话 B 行').toBeTruthy();
      const delB = collectMini(rowB, (n) => n.className.includes('ai-history-delete'))[0]!;
      delB.click();
      await Promise.resolve();
      st = controller._getState();
      expect(st.conversations.some((c) => c.id === convB.id)).toBe(false);

      winStub.showToast.mockClear();
      resolvers.shift()!({});
      await new Promise((r) => setTimeout(r, 20));
      st = controller._getState();
      expect(st.conversations.some((c) => c.id === convB.id)).toBe(false);
      expect(st.conversations.map((c) => c.id)).toEqual([convA.id]);
      expect(st.activeId).toBe(convA.id);
      expect(winStub.showToast).not.toHaveBeenCalled();
      expect(cardB.committed).not.toBe(true);
      expect(findCommitBtn()!.textContent).toContain('已存入');
    } finally {
      fixture.restore();
    }
  }, 30000);

  it('B2 新建对话复用任意已有空会话（A→空B→切回A→再新建仍复用 B）+ 切会话持久化 activeId', async () => {
    vi.stubGlobal('indexedDB', undefined);
    const fixture = createAiViewFixture({
      configured: true,
      streamChat: async () => ({ aborted: false, text: '好的' }),
    });
    const { controller, doc } = fixture;
    try {
      controller.wire();
      await controller.whenReady();
      await controller.sendMessage('第一条');
      const convA = controller._getState().conversations[0]!;
      expect(controller._getState().activeId).toBe(convA.id);

      controller.newChat();
      let st = controller._getState();
      expect(st.conversations).toHaveLength(2);
      const emptyId = st.activeId!;
      expect(emptyId).not.toBe(convA.id);
      expect(st.conversations.find((c) => c.id === emptyId)!.messages).toHaveLength(0);
      // 连点新建不堆积
      controller.newChat();
      controller.newChat();
      st = controller._getState();
      expect(st.conversations).toHaveLength(2);
      expect(st.conversations.filter((c) => c.messages.length === 0)).toHaveLength(1);
      expect(st.activeId).toBe(emptyId);

      const switchTo = async (title: string) => {
        doc.getElementById('aiHistoryBtn')!.click();
        const list = doc.getElementById('aiHistoryList')!;
        const target = collectMini(
          list,
          (n) => n.className.includes('ai-history-main') && n.textContent.includes(title),
        )[0];
        expect(target, `历史面板存在「${title}」行`).toBeTruthy();
        target!.click();
      };

      // A → 切回 A → 再点新建：复用已存在的空会话 B，而不是再建空 C
      await switchTo('第一条');
      st = controller._getState();
      expect(st.activeId).toBe(convA.id);
      // 切会话后持久化 activeId（Node 下 IDB 不可用 → 走 localStorage 降级快照）
      await new Promise((r) => setTimeout(r, 30));
      const snapRaw = memStorage.store.get(AI_CHAT_FALLBACK_KEY) || '';
      expect(snapRaw, '切会话后必须落盘').not.toBe('');
      const snap = JSON.parse(snapRaw) as {
        activeId?: string;
        conversations?: Array<{ id: string }>;
      };
      expect(snap.activeId).toBe(convA.id);
      expect(snap.conversations?.map((c) => c.id)).toEqual([convA.id]);

      controller.newChat();
      st = controller._getState();
      expect(st.conversations).toHaveLength(2);
      expect(st.conversations.filter((c) => c.messages.length === 0)).toHaveLength(1);
      expect(st.activeId).toBe(emptyId);

      // 再循环一轮：切回 A 后新建仍复用同一个空会话 B
      await switchTo('第一条');
      controller.newChat();
      st = controller._getState();
      expect(st.conversations).toHaveLength(2);
      expect(st.conversations.filter((c) => c.messages.length === 0).map((c) => c.id)).toEqual([
        emptyId,
      ]);
      expect(st.activeId).toBe(emptyId);
    } finally {
      fixture.restore();
    }
  }, 30000);

  it('B1 同 ID 会话按 msg.id 合并（50 条 IDB + 降级快照 40 条含 2 条新增 → 52 条）+ 墓碑按 ID 确定生效 + 写回后清理降级快照', async () => {
    const kv = new Map<string, unknown>();
    let dbBroken = false;
    const makeDb = () => ({
      objectStoreNames: { contains: () => true },
      createObjectStore: () => ({}),
      close: () => {},
      transaction: () => {
        const tx: {
          oncomplete?: () => void;
          onerror?: () => void;
          onabort?: () => void;
          objectStore: () => {
            get: (key: string) => unknown;
            put: (value: unknown, key: string) => void;
          };
        } = {
          objectStore: () => ({
            get: (key: string) => {
              const req: { result?: unknown; onsuccess?: () => void } = {};
              queueMicrotask(() => {
                req.result = kv.get(key);
                req.onsuccess?.();
              });
              return req;
            },
            put: (value: unknown, key: string) => {
              kv.set(key, value);
            },
          }),
        };
        queueMicrotask(() => tx.oncomplete?.());
        return tx;
      },
    });
    vi.stubGlobal('indexedDB', {
      open: () => {
        const req: {
          result?: unknown;
          onupgradeneeded?: () => void;
          onsuccess?: () => void;
          onerror?: () => void;
        } = {};
        if (dbBroken) {
          queueMicrotask(() => req.onerror?.());
          return req;
        }
        req.result = makeDb();
        queueMicrotask(() => {
          req.onupgradeneeded?.();
          req.onsuccess?.();
        });
        return req;
      },
      deleteDatabase: () => {
        const req: { onsuccess?: () => void } = {};
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
    });

    const batchCard = (id: string): AiActionCard => ({
      kind: 'FRIDGE_BATCH',
      id,
      title: '批量入库',
      items: [
        {
          name: '番茄',
          qty: 2,
          unit: '个',
          amountText: null,
          category: '蔬菜',
          daysLeft: 2,
          totalDays: 7,
          ingredientId: null,
        },
        {
          name: '鸡蛋',
          qty: 6,
          unit: '个',
          amountText: null,
          category: '蛋奶豆制',
          daysLeft: 4,
          totalDays: 10,
          ingredientId: null,
        },
      ],
      selected: [true, true],
    });
    const longText = '长文本'.repeat(2000);
    const primaryMessages: AiChatMessage[] = [];
    for (let i = 0; i < 50; i += 1) {
      const msg: AiChatMessage = {
        id: 'm' + i,
        role: i % 2 === 0 ? 'user' : 'assistant',
        text: '消息 ' + i,
        ts: 100 + i,
      };
      if (i === 6) {
        msg.hasImage = true;
        msg.imageThumb = 'data:image/jpeg;base64,AAAA';
      }
      if (i === 10) {
        const earlyCard = batchCard('card-early') as Extract<
          AiActionCard,
          { kind: 'FRIDGE_BATCH' }
        >;
        earlyCard.committed = true;
        earlyCard.committedSummary = '早期已存 1 项';
        earlyCard.committedIndices = [0];
        msg.text = '早期带卡片消息';
        msg.cards = [earlyCard];
      }
      if (i === 20) {
        msg.text = '重叠带卡片消息';
        msg.cards = [batchCard('card-merge')];
      }
      if (i === 45) msg.text = longText;
      primaryMessages.push(msg);
    }
    const primaryConv: AiChatConversation = {
      id: 'conv-a',
      title: '旧标题',
      createdAt: 1,
      updatedAt: 1000,
      messages: primaryMessages,
    };
    const storage1 = createAiChatStorage();
    await storage1.save([primaryConv], 'conv-a');
    const dbKey = Array.from(kv.keys())[0]!;

    // 降级快照：携带最近 40 条（serialize 截最近 40 条 + 截断正文到 5000 + 无缩略图）+ 2 条新消息
    const fallbackSourceMessages: AiChatMessage[] = primaryMessages.slice(10).map((m) => {
      if (m.id === 'm20') {
        const mergedCard = batchCard('card-merge') as Extract<
          AiActionCard,
          { kind: 'FRIDGE_BATCH' }
        >;
        mergedCard.committed = true;
        mergedCard.committedSummary = '已存 2 项';
        mergedCard.committedIndices = [0, 1];
        mergedCard.committedSelection = [true, true];
        return { ...m, cards: [mergedCard] };
      }
      return { ...m };
    });
    const newMessages: AiChatMessage[] = [
      { id: 'm50', role: 'user', text: '新增问题', ts: 9000 },
      { id: 'm51', role: 'assistant', text: '新增回答', ts: 9001 },
    ];
    const fallbackUpdated = Date.now() + 60_000;
    const fallbackSource: AiChatConversation = {
      id: 'conv-a',
      title: '新标题',
      createdAt: 1,
      updatedAt: fallbackUpdated,
      messages: [...fallbackSourceMessages, ...newMessages],
    };
    dbBroken = true;
    const storage2 = createAiChatStorage();
    await storage2.save([fallbackSource], 'conv-a');
    dbBroken = false;
    expect(memStorage.store.has(AI_CHAT_FALLBACK_KEY)).toBe(true);
    const fbSnapRaw = JSON.parse(memStorage.store.get(AI_CHAT_FALLBACK_KEY)!) as {
      conversations: Array<{ messages: AiChatMessage[] }>;
    };
    expect(fbSnapRaw.conversations[0]!.messages).toHaveLength(40);

    const merged = await createAiChatStorage().load();
    expect(merged.degradedFallback).toBe(true);
    expect(merged.conversations).toHaveLength(1);
    const conv = merged.conversations[0]!;
    expect(conv.title).toBe('新标题');
    expect(conv.updatedAt).toBe(fallbackUpdated);
    expect(conv.messages).toHaveLength(52);
    expect(conv.messages.map((m) => m.id)).toEqual(Array.from({ length: 52 }, (_, i) => 'm' + i));
    expect(conv.messages[6]!.imageThumb).toBe('data:image/jpeg;base64,AAAA');
    const earlyCard = conv.messages[10]!.cards![0] as Extract<
      AiActionCard,
      { kind: 'FRIDGE_BATCH' }
    >;
    expect(earlyCard.committed).toBe(true);
    expect(earlyCard.committedIndices).toEqual([0]);
    expect(conv.messages[45]!.text).toHaveLength(6000);
    const mergedCard = conv.messages[20]!.cards![0] as Extract<
      AiActionCard,
      { kind: 'FRIDGE_BATCH' }
    >;
    expect(mergedCard.committed).toBe(true);
    expect(mergedCard.committedSummary).toBe('已存 2 项');
    expect(mergedCard.committedIndices).toEqual([0, 1]);
    expect(mergedCard.committedSelection).toEqual([true, true]);
    expect(conv.messages[50]!.text).toBe('新增问题');
    expect(conv.messages[51]!.text).toBe('新增回答');

    // 写回 IDB 成功后清理过期的 localStorage 降级快照
    expect(memStorage.store.has(AI_CHAT_FALLBACK_KEY)).toBe(false);
    const reloaded = await createAiChatStorage().load();
    expect(reloaded.degradedFallback).toBe(false);
    expect(reloaded.conversations[0]!.messages).toHaveLength(52);

    // 删除墓碑按 conv.id 确定生效：即使会话 updatedAt 在未来（时钟回拨/时钟偏差）也必须过滤
    const storage3 = createAiChatStorage();
    storage3.rememberDeletedConversation('conv-a');
    const afterTomb = await createAiChatStorage().load();
    expect(afterTomb.conversations).toEqual([]);
    expect(afterTomb.activeId).toBeNull();

    // 损坏的 IDB 快照（conversations 元素缺非空 id）被 isValidSnapshot 拒绝，回退到合法降级快照恢复
    kv.set(dbKey, {
      version: 1,
      gen: 0,
      rev: Date.now() + 5,
      activeId: 'conv-bad',
      conversations: [{ id: '', messages: [] }],
    });
    memStorage.store.set(
      AI_CHAT_FALLBACK_KEY,
      JSON.stringify({
        version: 1,
        gen: 0,
        rev: Date.now() + 10,
        activeId: 'conv-fb',
        conversations: [
          {
            id: 'conv-fb',
            title: '降级可用',
            createdAt: 1,
            updatedAt: Date.now() + 100_000,
            messages: [{ id: 'fb-m1', role: 'user', text: '降级消息', ts: 1 }],
          },
        ],
      }),
    );
    const recovered = await createAiChatStorage().load();
    expect(recovered.degradedFallback).toBe(true);
    expect(recovered.conversations.map((c) => c.id)).toEqual(['conv-fb']);
    expect(recovered.conversations[0]!.messages[0]!.text).toBe('降级消息');
  }, 30000);

  it('A1-a idbGet 读取失败时绝不盲写覆盖未读 IDB，保留 localStorage 降级快照待下次恢复', async () => {
    let putCount = 0;
    const makeDb = () => ({
      objectStoreNames: { contains: () => true },
      createObjectStore: () => ({}),
      close: () => {},
      transaction: () => {
        const tx: {
          oncomplete?: () => void;
          onerror?: () => void;
          onabort?: () => void;
          objectStore: () => {
            get: (key: string) => unknown;
            put: (value: unknown, key: string) => void;
          };
        } = {
          objectStore: () => ({
            get: () => {
              const req: { error?: Error; onsuccess?: () => void; onerror?: () => void } = {};
              queueMicrotask(() => {
                req.error = new Error('IndexedDB read failed');
                req.onerror?.();
              });
              return req;
            },
            put: () => {
              putCount += 1;
            },
          }),
        };
        queueMicrotask(() => tx.oncomplete?.());
        return tx;
      },
    });
    vi.stubGlobal('indexedDB', {
      open: () => {
        const req: {
          result?: unknown;
          onupgradeneeded?: () => void;
          onsuccess?: () => void;
          onerror?: () => void;
        } = {};
        req.result = makeDb();
        queueMicrotask(() => {
          req.onupgradeneeded?.();
          req.onsuccess?.();
        });
        return req;
      },
      deleteDatabase: () => {
        const req: { onsuccess?: () => void } = {};
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
    });
    const fbJson = JSON.stringify({
      version: 1,
      gen: 0,
      rev: 10,
      activeId: 'conv-fb',
      conversations: [
        {
          id: 'conv-fb',
          title: '降级快照',
          createdAt: 1,
          updatedAt: 50,
          messages: [{ id: 'fb-m1', role: 'user', text: '只存在降级快照的消息', ts: 1 }],
        },
      ],
    });
    memStorage.store.set(AI_CHAT_FALLBACK_KEY, fbJson);

    const res = await createAiChatStorage().load();
    expect(res.degradedFallback).toBe(true);
    expect(res.conversations.map((c) => c.id)).toEqual(['conv-fb']);
    expect(res.conversations[0]!.messages[0]!.text).toBe('只存在降级快照的消息');
    expect(putCount, 'idbGet 失败时绝不调用 idbSet 盲写覆盖未读 IDB').toBe(0);
    expect(memStorage.store.get(AI_CHAT_FALLBACK_KEY)).toBe(fbJson);
  }, 30000);

  it('A1-b 时钟回拨（fbSnap rev/updatedAt 均小于 IDB）仍合并降级快照新增消息，写回 IDB 后清理降级快照', async () => {
    const kv = new Map<string, unknown>();
    let putCount = 0;
    const makeDb = () => ({
      objectStoreNames: { contains: () => true },
      createObjectStore: () => ({}),
      close: () => {},
      transaction: () => {
        const tx: {
          oncomplete?: () => void;
          onerror?: () => void;
          onabort?: () => void;
          objectStore: () => {
            get: (key: string) => unknown;
            put: (value: unknown, key: string) => void;
          };
        } = {
          objectStore: () => ({
            get: (key: string) => {
              const req: { result?: unknown; onsuccess?: () => void } = {};
              queueMicrotask(() => {
                req.result = kv.get(key);
                req.onsuccess?.();
              });
              return req;
            },
            put: (value: unknown, key: string) => {
              putCount += 1;
              kv.set(key, value);
            },
          }),
        };
        queueMicrotask(() => tx.oncomplete?.());
        return tx;
      },
    });
    vi.stubGlobal('indexedDB', {
      open: () => {
        const req: {
          result?: unknown;
          onupgradeneeded?: () => void;
          onsuccess?: () => void;
          onerror?: () => void;
        } = {};
        req.result = makeDb();
        queueMicrotask(() => {
          req.onupgradeneeded?.();
          req.onsuccess?.();
        });
        return req;
      },
      deleteDatabase: () => {
        const req: { onsuccess?: () => void } = {};
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
    });

    const primaryConv: AiChatConversation = {
      id: 'conv-a',
      title: 'IDB 旧会话',
      createdAt: 1,
      updatedAt: 1000,
      messages: [
        { id: 'm1', role: 'user', text: 'IDB 消息', ts: 1 },
        { id: 'm2', role: 'assistant', text: 'IDB 回复', ts: 2 },
      ],
    };
    await createAiChatStorage().save([primaryConv], 'conv-a');
    expect(kv.size).toBe(1);
    const putAfterSave = putCount;

    // 时钟回拨：fbSnap 的 rev=1 / updatedAt=50 均远小于 IDB（rev=Date.now / updatedAt=1000），
    // 但它带有 IDB 中不存在的新增消息 m3，必须仍被合并而不是被 snapshotRank 丢弃
    memStorage.store.set(
      AI_CHAT_FALLBACK_KEY,
      JSON.stringify({
        version: 1,
        gen: 0,
        rev: 1,
        activeId: 'conv-a',
        conversations: [
          {
            id: 'conv-a',
            title: '降级快照（旧时间）',
            createdAt: 1,
            updatedAt: 50,
            messages: [
              { id: 'm1', role: 'user', text: 'IDB 消息', ts: 1 },
              { id: 'm2', role: 'assistant', text: 'IDB 回复', ts: 2 },
              { id: 'm3', role: 'user', text: '时钟回拨时的新增消息', ts: 3 },
            ],
          },
        ],
      }),
    );

    const merged = await createAiChatStorage().load();
    expect(merged.degradedFallback).toBe(true);
    expect(merged.conversations).toHaveLength(1);
    const conv = merged.conversations[0]!;
    expect(conv.messages.map((m) => m.id)).toEqual(['m1', 'm2', 'm3']);
    expect(conv.messages[2]!.text).toBe('时钟回拨时的新增消息');
    // 主快照 updatedAt 较新 → 保留主快照标题与时间
    expect(conv.title).toBe('IDB 旧会话');
    expect(conv.updatedAt).toBe(1000);
    // 写回 IDB（put 增加）并清理降级快照
    expect(putCount).toBe(putAfterSave + 1);
    expect(memStorage.store.has(AI_CHAT_FALLBACK_KEY)).toBe(false);
    const reloaded = await createAiChatStorage().load();
    expect(reloaded.degradedFallback).toBe(false);
    expect(reloaded.conversations[0]!.messages.map((m) => m.id)).toEqual(['m1', 'm2', 'm3']);
  }, 30000);

  it('B2 批量动作卡慢保存期间切会话切回后，重建的条目复选框全部保持禁用', async () => {
    const resolvers: Array<() => void> = [];
    const batchCardJson = JSON.stringify({
      kind: 'FRIDGE_BATCH',
      title: '补货入库',
      items: [
        { name: '番茄', qty: 2, unit: '个', daysLeft: 2, totalDays: 7, category: '蔬菜' },
        { name: '鸡蛋', qty: 6, unit: '个', daysLeft: 4, totalDays: 10, category: '蛋奶豆制' },
      ],
    });
    let holdFirst = true;
    const requestPaths: string[] = [];
    const fixture = createAiViewFixture({
      configured: true,
      request: (path) => {
        requestPaths.push(path);
        if (holdFirst) {
          holdFirst = false;
          return new Promise((resolve) => {
            resolvers.push(() => resolve({ items: [], page: 1, totalPages: 1 }));
          });
        }
        return Promise.resolve({
          id: 'ing-new-' + requestPaths.length,
          name: '食材',
          version: 1,
        });
      },
      streamChat: async ({ onDelta }) => {
        onDelta?.('冰箱补货<<<ACTION_CARD>>>' + batchCardJson + '<<<END_CARD>>>');
        return { aborted: false, text: '' };
      },
    });
    const { controller, doc, requestSpy } = fixture;
    try {
      controller.wire();
      await controller.whenReady();
      await controller.sendMessage('补货');
      let st = controller._getState();
      const convA = st.conversations[0]!;
      const batchCard = convA.messages.at(-1)!.cards![0]!;
      expect(batchCard.kind).toBe('FRIDGE_BATCH');
      expect((batchCard as { items: unknown[] }).items).toHaveLength(2);

      const findCommitBtn = () =>
        collectMini(
          doc.getElementById('aiMessages')!,
          (n) => n.className === 'lip-btn-primary ai-card-btn',
        )[0] ?? null;
      const findCheckboxes = () =>
        collectMini(
          doc.getElementById('aiMessages')!,
          (n) => n.tagName === 'INPUT' && n.type === 'checkbox',
        );
      const btn = findCommitBtn()!;
      expect(btn.textContent).toContain('一键存入冰箱 (2)');
      const beforeBoxes = findCheckboxes();
      expect(beforeBoxes).toHaveLength(2);
      expect(beforeBoxes.every((c) => c.disabled === false)).toBe(true);

      btn.click();
      await Promise.resolve();
      expect(requestSpy).toHaveBeenCalledTimes(1);
      expect(btn.disabled).toBe(true);
      expect(btn.textContent).toBe('保存中…');

      // 切去新会话 B 再切回 A，触发批量卡片 DOM 重建
      controller.newChat();
      doc.getElementById('aiHistoryBtn')!.click();
      const mainA = collectMini(
        doc.getElementById('aiHistoryList')!,
        (n) => n.className.includes('ai-history-main') && n.textContent.includes('补货'),
      )[0]!;
      expect(mainA, '历史面板应含批量会话').toBeTruthy();
      mainA.click();
      await Promise.resolve();
      expect(controller._getState().activeId).toBe(convA.id);

      const rebuiltBoxes = findCheckboxes();
      expect(rebuiltBoxes, '切回 A 后应重建 2 个条目复选框').toHaveLength(2);
      expect(
        rebuiltBoxes.every((c) => c.disabled === true),
        '保存中重建的复选框必须保持禁用',
      ).toBe(true);
      const rebuiltBtn = findCommitBtn()!;
      expect(rebuiltBtn.disabled).toBe(true);
      expect(rebuiltBtn.textContent).toBe('保存中…');

      // 放行挂起的首笔请求后，后续创建请求立即完成，卡片落定为已存入
      resolvers.shift()!();
      await new Promise((r) => setTimeout(r, 30));
      st = controller._getState();
      const cardAfter = st.conversations.find((c) => c.id === convA.id)!.messages.at(-1)!
        .cards![0]!;
      expect(cardAfter.committed).toBe(true);
      expect((cardAfter as { committedIndices?: number[] }).committedIndices).toEqual([0, 1]);
      expect(findCheckboxes().every((c) => c.disabled === true)).toBe(true);
      expect(findCommitBtn()!.textContent).toContain('已存入');
    } finally {
      fixture.restore();
    }
  }, 30000);
});
