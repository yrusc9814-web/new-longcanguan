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
  };
  const ingredientAdapter = windowStub.DafanIngredientAdapter as {
    normalizeIngredientCategory: (value: unknown, name?: unknown) => string;
    deriveIngredientIcon: (icon: unknown, category: unknown, name: unknown) => string;
  };
  return { windowStub, doc, toastSpy, openSpy, closeSpy, domain, ingredientAdapter, busHandlers };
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
});
