import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CommitBatchPartialError,
  commitActionCardToLocalApi,
  createAiChatViewController,
  createAiConfigModalController,
  createKitchenAiClient,
  normalizeCard,
  type AiFridgeBatchCard,
  type AiShoppingBatchCard,
  type KitchenContext,
} from '../src/ai/index.js';
import { openDatabase, type DatabaseHandle } from '../src/db/database.js';
import { registerDomainRoutes } from '../src/local-api/domains.js';
import { createLocalApiFetch, createLocalApiRouter } from '../src/local-api/router.js';
import { createSettingsService } from '../src/modules/settings/service.js';
import type { AiStreamClientBridge } from '../src/native/ai-stream.js';
import { createMemoryAppSecurity } from '../src/native/app-security.js';
import { createPinSession } from '../src/native/pin-session.js';
import { createMiniDocument, mount } from './helpers/mini-dom.js';
import { createNodeSqliteDriver } from './helpers/node-sqlite-driver.js';
import { loadGoogle2Adapter } from './local-api-adapter-harness.js';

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

function installWindowStub(
  doc: ReturnType<typeof createMiniDocument>,
  extra: Record<string, unknown> = {},
) {
  const prevWin = (globalThis as { window?: unknown }).window;
  const prevDoc = (globalThis as { document?: unknown }).document;
  const prevRaf = (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
  const winStub: Record<string, unknown> = {
    document: doc,
    showToast: vi.fn(),
    DafanIcons: { mount: vi.fn() },
    matchMedia: () => ({ matches: false }),
    ...extra,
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
  return {
    winStub,
    restore() {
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
    },
  };
}

describe('T-014 动作卡入库：DafanApiClient 委托、防重名合并、409 重试与断点续传', () => {
  let db: DatabaseHandle;
  let apiFetch: typeof fetch;
  let prevWin: unknown;

  beforeEach(async () => {
    prevWin = (globalThis as { window?: unknown }).window;
    const now = () => new Date('2026-12-27T12:00:00.000Z');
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
    apiFetch = createLocalApiFetch({
      router,
      nativeFetch: async () => new Response('unexpected', { status: 500 }),
    });
  });

  afterEach(async () => {
    await db.close();
    if (prevWin === undefined) delete (globalThis as { window?: unknown }).window;
    else
      Object.defineProperty(globalThis, 'window', {
        value: prevWin,
        configurable: true,
        writable: true,
      });
  });

  it('省略 fetchImpl 时优先委托 window.DafanApiClient.request', async () => {
    const requestMock = vi.fn(async (path: string, init?: RequestInit) => {
      const res = await apiFetch(`/api/v1${path}`, init);
      const json = (await res.json()) as { data?: unknown };
      return json.data;
    });
    Object.defineProperty(globalThis, 'window', {
      value: { DafanApiClient: { request: requestMock } },
      configurable: true,
      writable: true,
    });

    const card = normalizeCard({
      kind: 'RECIPE',
      name: '小搭葱油面',
      minutes: 10,
      ingredients: [{ name: '挂面', qty: 150, unit: 'g' }],
      steps: [{ text: '拌匀即食', timerMinutes: 3 }],
    })!;

    const result = await commitActionCardToLocalApi(card);
    expect(result.summary).toBe('小搭葱油面');
    expect(requestMock).toHaveBeenCalledWith(
      '/recipes',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('FRIDGE_BATCH 合并既有食材（同单位、可换算单位、0 库存切换单位、跨维度新建）', async () => {
    // 1) 番茄 300g（在库）→ 同名追加 0.5kg（可换算为 500g，总计 800g，仅 1 行主表）
    await apiFetch('/api/v1/ingredients', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: '番茄',
        category: '蔬菜',
        unit: 'GRAM',
        batches: [{ quantity: 300, unit: 'GRAM', expiryDate: '2026-12-30' }],
      }),
    });
    // 2) 土豆 0 个（0 库存）→ 合并并切换单位为 GRAM（500g），仅 1 行主表
    await apiFetch('/api/v1/ingredients', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: '土豆',
        category: '蔬菜',
        unit: 'PIECE',
        batches: [{ quantity: 0, unit: 'PIECE' }],
      }),
    });
    // 3) 牛奶 2 盒（在库，非质量/体积维度）→ 追加 500ml 跨维度无法换算，新建主表行
    await apiFetch('/api/v1/ingredients', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: '牛奶',
        category: '蛋奶豆制',
        unit: 'BOX',
        batches: [{ quantity: 2, unit: 'BOX' }],
      }),
    });

    const card = normalizeCard({
      kind: 'FRIDGE_BATCH',
      title: '合并测试',
      items: [
        { name: '番茄', qty: 0.5, unit: 'kg', daysLeft: 5 },
        { name: '土豆', qty: 500, unit: 'g', daysLeft: 10 },
        { name: '牛奶', qty: 500, unit: 'ml', daysLeft: 4 },
        { name: '西兰花', qty: 250, unit: 'g', daysLeft: 3 },
      ],
    }) as AiFridgeBatchCard;

    const res = await commitActionCardToLocalApi(card, apiFetch);
    expect(res.committedIndices).toEqual([0, 1, 2, 3]);

    const rows = await db.query<{ name: string; quantity: number; unit: string }>(
      'SELECT "name", "quantity", "unit" FROM "Ingredient" WHERE "deletedAt" IS NULL ORDER BY "name", "unit"',
    );
    const tomatoes = rows.filter((r) => r.name === '番茄');
    expect(tomatoes).toHaveLength(1);
    expect(tomatoes[0]).toMatchObject({ quantity: 800, unit: 'GRAM' });

    const potatoes = rows.filter((r) => r.name === '土豆');
    expect(potatoes).toHaveLength(1);
    expect(potatoes[0]).toMatchObject({ quantity: 500, unit: 'GRAM' });

    const milks = rows.filter((r) => r.name === '牛奶');
    expect(milks).toHaveLength(2);
    expect(milks.map((m) => m.unit)).toEqual(['BOX', 'MILLILITER']);

    const broccolis = rows.filter((r) => r.name === '西兰花');
    expect(broccolis).toHaveLength(1);
    expect(broccolis[0]).toMatchObject({ quantity: 250, unit: 'GRAM' });
  });

  it('P1-1 FRIDGE_BATCH 带库存上下文 normalizeCard（ingredientId 指向 BOX）仍优先合并可换算行', async () => {
    // 场景 A：冰箱已有 牛奶 2盒 (BOX) + 牛奶 500ml (MILLILITER)
    const boxMilk = (
      (
        await (
          await apiFetch('/api/v1/ingredients', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              name: '牛奶',
              category: '蛋奶豆制',
              unit: 'BOX',
              batches: [{ quantity: 2, unit: 'BOX' }],
            }),
          })
        ).json()
      ).data as { id: string }
    ).id;
    await apiFetch('/api/v1/ingredients', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: '牛奶',
        category: '蛋奶豆制',
        unit: 'MILLILITER',
        batches: [{ quantity: 500, unit: 'MILLILITER' }],
      }),
    });

    const cardA = normalizeCard(
      {
        kind: 'FRIDGE_BATCH',
        title: '牛奶补货A',
        items: [{ name: '牛奶', qty: 500, unit: 'ml', daysLeft: 5 }],
      },
      {
        context: {
          ingredients: [
            { id: boxMilk, name: '牛奶', qty: 2, unit: '盒' },
            { id: 'ml-later', name: '牛奶', qty: 500, unit: 'ml' },
          ],
        },
      },
    ) as AiFridgeBatchCard;
    // 验证 matchStockId 确实将 ingredientId 绑到了不可换算的 BOX 行
    expect(cardA.items[0]?.ingredientId).toBe(boxMilk);

    await commitActionCardToLocalApi(cardA, apiFetch);
    const milkRowsA = await db.query<{ unit: string; quantity: number }>(
      'SELECT "unit", "quantity" FROM "Ingredient" WHERE "name" = \'牛奶\' AND "deletedAt" IS NULL ORDER BY "unit"',
    );
    expect(milkRowsA).toHaveLength(2);
    expect(milkRowsA).toEqual([
      { unit: 'BOX', quantity: 2 },
      { unit: 'MILLILITER', quantity: 1000 },
    ]);

    // 场景 B：仅有 燕麦奶 2盒 (BOX)，同张卡连续存 500ml 与 1L → 两条合并为 1 行 1500ml（共 2 行）
    const oatBox = (
      (
        await (
          await apiFetch('/api/v1/ingredients', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              name: '燕麦奶',
              category: '蛋奶豆制',
              unit: 'BOX',
              batches: [{ quantity: 2, unit: 'BOX' }],
            }),
          })
        ).json()
      ).data as { id: string }
    ).id;
    const cardB = normalizeCard(
      {
        kind: 'FRIDGE_BATCH',
        title: '燕麦奶补货B',
        items: [
          { name: '燕麦奶', qty: 500, unit: 'ml', daysLeft: 4 },
          { name: '燕麦奶', qty: 1, unit: 'L', daysLeft: 6 },
        ],
      },
      { context: { ingredients: [{ id: oatBox, name: '燕麦奶', qty: 2, unit: '盒' }] } },
    ) as AiFridgeBatchCard;
    expect(cardB.items[0]?.ingredientId).toBe(oatBox);
    expect(cardB.items[1]?.ingredientId).toBe(oatBox);

    await commitActionCardToLocalApi(cardB, apiFetch);
    const oatRows = await db.query<{ unit: string; quantity: number }>(
      'SELECT "unit", "quantity" FROM "Ingredient" WHERE "name" = \'燕麦奶\' AND "deletedAt" IS NULL ORDER BY "unit"',
    );
    expect(oatRows).toHaveLength(2);
    expect(oatRows).toEqual([
      { unit: 'BOX', quantity: 2 },
      { unit: 'MILLILITER', quantity: 1500 },
    ]);
  });

  it('P2-1 FRIDGE_BATCH 与 SHOPPING_BATCH 首项即失败（0 项成功）直接重抛原错误', async () => {
    const cancelErr = new Error('用户已取消 PIN 解锁');
    const alwaysFailFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (
        (init?.method === 'POST' && url.endsWith('/ingredients')) ||
        (init?.method === 'POST' && /\/shopping-lists\/[^/]+\/items$/.test(url))
      ) {
        throw cancelErr;
      }
      return apiFetch(input, init);
    };

    const fridgeCard = normalizeCard({
      kind: 'FRIDGE_BATCH',
      title: '首项失败冰箱',
      items: [{ name: '白萝卜', qty: 300, unit: 'g', daysLeft: 7 }],
    }) as AiFridgeBatchCard;
    await expect(commitActionCardToLocalApi(fridgeCard, alwaysFailFetch)).rejects.toBe(cancelErr);

    const shopCard = normalizeCard({
      kind: 'SHOPPING_BATCH',
      title: '首项失败备料',
      items: [{ name: '白砂糖', qty: 1, unit: '袋' }],
    }) as AiShoppingBatchCard;
    await expect(commitActionCardToLocalApi(shopCard, alwaysFailFetch)).rejects.toBe(cancelErr);
  });

  it('真实 google2-adapter DafanApiClient：401 PIN 解锁重试 & 409 ApiError 版本刷新重试', async () => {
    const pinDoc = createMiniDocument();
    const modalRoot = mount(pinDoc, 'modalPinUnlock', 'div');
    modalRoot.classList.add('hidden');
    const form = mount(pinDoc, 'google2PinUnlockForm', 'form');
    const input = mount(pinDoc, 'google2PinInput', 'input');
    mount(pinDoc, 'google2PinError', 'div');
    mount(pinDoc, 'google2PinSubmit', 'button');
    mount(pinDoc, 'google2PinCancel', 'button');
    (pinDoc as unknown as { readyState: string }).readyState = 'loading';
    (pinDoc as unknown as { querySelector: () => null }).querySelector = () => null;
    (pinDoc as unknown as { querySelectorAll: () => never[] }).querySelectorAll = () => [];
    (pinDoc as unknown as { body: null }).body = null;
    (pinDoc as unknown as { head: null }).head = null;
    (pinDoc as unknown as { documentElement: null }).documentElement = null;
    (input as unknown as { focus: () => void }).focus = vi.fn();

    let unlocked = false;
    let injectShopConflict = true;
    const seenTokens: string[] = [];
    const adapterFetch: typeof fetch = async (inputArg, init) => {
      const url =
        typeof inputArg === 'string'
          ? inputArg
          : inputArg instanceof URL
            ? inputArg.href
            : inputArg.url;
      const headers = new Headers(init?.headers);
      const token = headers.get('X-App-Pin-Token') || '';
      if (url.endsWith('/api/v1/settings/pin/verify')) {
        unlocked = true;
        return new Response(
          JSON.stringify({ success: true, data: { valid: true, token: 'pin-token-fresh-123' } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (init?.method === 'POST' && url.endsWith('/api/v1/recipes')) {
        seenTokens.push(token);
        if (!unlocked || token !== 'pin-token-fresh-123') {
          return new Response(
            JSON.stringify({
              success: false,
              error: { code: 'UNAUTHORIZED', message: '请先解锁 PIN' },
            }),
            { status: 401, headers: { 'content-type': 'application/json' } },
          );
        }
      }
      if (
        init?.method === 'POST' &&
        /\/api\/v1\/shopping-lists\/[^/]+\/items$/.test(url) &&
        injectShopConflict
      ) {
        injectShopConflict = false;
        return new Response(
          JSON.stringify({
            success: false,
            error: { code: 'VERSION_CONFLICT', message: '版本冲突' },
          }),
          { status: 409, headers: { 'content-type': 'application/json' } },
        );
      }
      return apiFetch(url.replace(/^http:\/\/localhost/, ''), init);
    };

    const harness = loadGoogle2Adapter({ fetch: adapterFetch, document: pinDoc });
    Object.defineProperty(globalThis, 'window', {
      value: harness.window,
      configurable: true,
      writable: true,
    });

    // (a) 401 UNAUTHORIZED -> 唤起真实 #modalPinUnlock -> 提交 PIN -> 带新 token 重试成功
    const recipeCard = normalizeCard({
      kind: 'RECIPE',
      name: '小搭验证菜',
      minutes: 8,
      ingredients: [{ name: '鸡蛋', qty: 2, unit: '个' }],
      steps: [{ text: '煎熟', timerMinutes: 2 }],
    })!;
    const recipePromise = commitActionCardToLocalApi(recipeCard);
    await new Promise((r) => setTimeout(r, 20));
    expect(modalRoot.classList.contains('hidden')).toBe(false);
    input.value = '1234';
    form.dispatch('submit');
    const recipeResult = await recipePromise;
    expect(recipeResult.summary).toBe('小搭验证菜');
    expect(seenTokens).toEqual(['', 'pin-token-fresh-123']);
    expect(modalRoot.classList.contains('hidden')).toBe(true);

    // (b) SHOPPING_BATCH 委托真实 DafanApiClient 遇 409 ApiError 自动刷新 version 并重试成功
    const shopCard = normalizeCard({
      kind: 'SHOPPING_BATCH',
      title: '适配器409清单',
      items: [{ name: '小葱', qty: 1, unit: '份' }],
    }) as AiShoppingBatchCard;
    const shopResult = await commitActionCardToLocalApi(shopCard);
    expect(injectShopConflict).toBe(false);
    expect(shopResult.committedIndices).toEqual([0]);
    const rows = await db.query<{ ingredientNameSnapshot: string }>(
      'SELECT "ingredientNameSnapshot" FROM "ShoppingListItem"',
    );
    expect(rows.map((r) => r.ingredientNameSnapshot)).toEqual(['小葱']);
  });

  it('SHOPPING_BATCH 遇 409 VERSION_CONFLICT 自动刷新 version 并重试一次', async () => {
    let injectedConflict = false;
    const wrappedFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (
        init?.method === 'POST' &&
        /\/shopping-lists\/[^/]+\/items$/.test(url) &&
        !injectedConflict
      ) {
        injectedConflict = true;
        return new Response(
          JSON.stringify({
            success: false,
            error: { code: 'VERSION_CONFLICT', message: '版本冲突' },
          }),
          { status: 409, headers: { 'content-type': 'application/json' } },
        );
      }
      return apiFetch(input, init);
    };

    const card = normalizeCard({
      kind: 'SHOPPING_BATCH',
      title: '冲突重试清单',
      items: [
        { name: '大葱', qty: 1, unit: '份' },
        { name: '生姜', amountText: '少许' },
      ],
    }) as AiShoppingBatchCard;

    const res = await commitActionCardToLocalApi(card, wrappedFetch);
    expect(injectedConflict).toBe(true);
    expect(res.committedIndices).toEqual([0, 1]);

    const items = await db.query<{ ingredientNameSnapshot: string }>(
      'SELECT "ingredientNameSnapshot" FROM "ShoppingListItem" ORDER BY "sortOrder" ASC',
    );
    expect(items.map((x) => x.ingredientNameSnapshot)).toEqual(['大葱', '生姜']);
  });

  it('FRIDGE_BATCH 与 SHOPPING_BATCH 中途失败后重试跳过已成功项不重复写入', async () => {
    // 1) FRIDGE_BATCH: 第 2 项失败，重试时跳过第 1 项
    let fridgePostCount = 0;
    const flakyFridgeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (init?.method === 'POST' && url.endsWith('/ingredients')) {
        fridgePostCount += 1;
        if (fridgePostCount === 2) {
          return new Response(JSON.stringify({ error: { message: '磁盘忙' } }), {
            status: 500,
            headers: { 'content-type': 'application/json' },
          });
        }
      }
      return apiFetch(input, init);
    };
    const fridgeCard = normalizeCard({
      kind: 'FRIDGE_BATCH',
      title: '断点入库',
      items: [
        { name: '胡萝卜', qty: 200, unit: 'g', daysLeft: 6 },
        { name: '芹菜', qty: 300, unit: 'g', daysLeft: 4 },
      ],
    }) as AiFridgeBatchCard;

    let caughtFridge: unknown;
    try {
      await commitActionCardToLocalApi(fridgeCard, flakyFridgeFetch);
    } catch (err) {
      caughtFridge = err;
    }
    expect(caughtFridge).toBeInstanceOf(CommitBatchPartialError);
    const fErr = caughtFridge as CommitBatchPartialError;
    expect(fErr.committedIndices).toEqual([0]);
    expect(fErr.completedCount).toBe(1);
    expect(fErr.remainingCount).toBe(1);
    expect(fErr.message).toContain('已完成 1 项');
    expect(fErr.message).toContain('剩余 1 项');

    fridgeCard.committedIndices = fErr.committedIndices;
    await commitActionCardToLocalApi(fridgeCard, apiFetch);
    const carrots = await db.query<{ quantity: number }>(
      'SELECT "quantity" FROM "Ingredient" WHERE "name" = \'胡萝卜\' AND "deletedAt" IS NULL',
    );
    const celery = await db.query<{ quantity: number }>(
      'SELECT "quantity" FROM "Ingredient" WHERE "name" = \'芹菜\' AND "deletedAt" IS NULL',
    );
    expect(carrots).toHaveLength(1);
    expect(carrots[0]?.quantity).toBe(200);
    expect(celery).toHaveLength(1);
    expect(celery[0]?.quantity).toBe(300);

    // 2) SHOPPING_BATCH: 第 2 项失败，重试时跳过第 1 项
    let shopPostCount = 0;
    const flakyShopFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (init?.method === 'POST' && /\/shopping-lists\/[^/]+\/items$/.test(url)) {
        shopPostCount += 1;
        if (shopPostCount === 2) {
          return new Response(JSON.stringify({ error: { message: '写入中断' } }), {
            status: 500,
            headers: { 'content-type': 'application/json' },
          });
        }
      }
      return apiFetch(input, init);
    };
    const shopCard = normalizeCard({
      kind: 'SHOPPING_BATCH',
      title: '断点备料',
      items: [
        { name: '生抽', qty: 1, unit: '瓶' },
        { name: '老抽', qty: 1, unit: '瓶' },
      ],
    }) as AiShoppingBatchCard;

    let caughtShop: unknown;
    try {
      await commitActionCardToLocalApi(shopCard, flakyShopFetch);
    } catch (err) {
      caughtShop = err;
    }
    expect(caughtShop).toBeInstanceOf(CommitBatchPartialError);
    const sErr = caughtShop as CommitBatchPartialError;
    expect(sErr.committedIndices).toEqual([0]);
    shopCard.committedIndices = sErr.committedIndices;
    await commitActionCardToLocalApi(shopCard, apiFetch);

    const shopRows = await db.query<{ ingredientNameSnapshot: string }>(
      'SELECT "ingredientNameSnapshot" FROM "ShoppingListItem" ORDER BY "sortOrder" ASC',
    );
    expect(shopRows.map((r) => r.ingredientNameSnapshot)).toEqual(['生抽', '老抽']);
  });
});

describe('T-014 CLEARTEXT 中文提示、配置弹窗代次守卫与流式不抢上滑', () => {
  it('formatApiError / fetchModels / testConnection 识别 CLEARTEXT 明文错误并给出中文提示', async () => {
    const cleartextErr = new Error(
      'CLEARTEXT communication to 192.168.1.2 not permitted by network security policy',
    );
    const bridge: AiStreamClientBridge = {
      streamChat: vi.fn(async () => {
        throw cleartextErr;
      }),
      requestJson: vi.fn(async () => {
        throw cleartextErr;
      }),
      abortAll: vi.fn(async () => 0),
    };
    const client = createKitchenAiClient({ streamBridge: bridge, readContext: () => EMPTY_CTX });

    const formatted = client.formatApiError(cleartextErr);
    expect(formatted).toContain('http://');
    expect(formatted).toContain('https://');
    expect(formatted).toContain('HTTPS');

    const modelsRes = await client.fetchModels({
      baseUrl: 'http://192.168.1.2:11434/v1',
      apiKey: 'sk-local',
    });
    expect(modelsRes.ok).toBe(false);
    expect(modelsRes.message).toContain('HTTPS');

    const testRes = await client.testConnection({
      baseUrl: 'http://192.168.1.2:11434/v1',
      apiKey: 'sk-local',
      model: 'qwen',
    });
    expect(testRes.ok).toBe(false);
    expect(testRes.message).toContain('HTTPS');
  });

  it('#modalAiConfig 旧 fetchModels / testConnection 晚到回调不得覆盖新请求按钮与结果', async () => {
    const doc = createMiniDocument();
    mount(doc, 'modalAiConfig', 'div');
    const baseInput = mount(doc, 'aiCfgBaseUrl', 'input') as unknown as HTMLInputElement;
    const keyInput = mount(doc, 'aiCfgKey', 'input') as unknown as HTMLInputElement;
    const modelInput = mount(doc, 'aiCfgModel', 'input') as unknown as HTMLInputElement;
    mount(doc, 'aiCfgKeyToggle', 'button');
    const fetchBtn = mount(doc, 'aiCfgFetchBtn', 'button') as unknown as HTMLButtonElement;
    const testBtn = mount(doc, 'aiCfgTestBtn', 'button') as unknown as HTMLButtonElement;
    mount(doc, 'aiCfgClearBtn', 'button');
    mount(doc, 'aiCfgSaveBtn', 'button');
    mount(doc, 'aiCfgModelList', 'div');
    const resultEl = mount(doc, 'aiCfgTestResult', 'div');

    baseInput.value = 'https://gw.example.com/v1';
    keyInput.value = 'sk-test';
    modelInput.value = 'm-1';

    const winEnv = installWindowStub(doc);
    try {
      const fetchDeferreds: Array<(v: unknown) => void> = [];
      const testDeferreds: Array<(v: unknown) => void> = [];
      const client = {
        DEFAULT_BASE_URL: 'https://api.openai.com/v1',
        getConfig: () => ({
          baseUrl: 'https://gw.example.com/v1',
          apiKey: 'sk-test',
          model: 'm-1',
          fetchedModels: [],
        }),
        saveConfig: vi.fn(),
        clearConfig: () => ({
          baseUrl: 'https://api.openai.com/v1',
          apiKey: '',
          model: '',
          fetchedModels: [],
        }),
        isValidBaseUrl: () => true,
        fetchModels: vi.fn(
          () =>
            new Promise((resolve) => {
              fetchDeferreds.push(resolve);
            }),
        ),
        testConnection: vi.fn(
          () =>
            new Promise((resolve) => {
              testDeferreds.push(resolve);
            }),
        ),
      };

      const modal = createAiConfigModalController({
        client: client as unknown as ReturnType<typeof createKitchenAiClient>,
        onConfigChanged: vi.fn(),
        toast: vi.fn(),
      });
      modal.setup();

      // 发起第 1 次 fetch，abort 后发起第 2 次 fetch；第 1 次晚到不应复位第 2 次的禁用态
      fetchBtn.click();
      expect(fetchBtn.disabled).toBe(true);
      modal.abortRequests();
      expect(fetchBtn.disabled).toBe(false);
      expect(fetchBtn.textContent).toBe('获取模型');

      fetchBtn.click();
      expect(fetchBtn.disabled).toBe(true);
      expect(fetchBtn.textContent).toBe('获取中…');

      // 第 1 次旧请求晚到完成
      fetchDeferreds[0]!({ ok: true, models: ['stale-model'], filtered: false });
      await new Promise((r) => setTimeout(r, 10));
      expect(fetchBtn.disabled).toBe(true);
      expect(fetchBtn.textContent).toBe('获取中…');
      expect(resultEl.textContent).toBe('正在获取模型…');

      // 第 2 次新请求完成 -> 正常恢复
      fetchDeferreds[1]!({ ok: true, models: ['fresh-model'], filtered: false });
      await new Promise((r) => setTimeout(r, 10));
      expect(fetchBtn.disabled).toBe(false);
      expect(fetchBtn.textContent).toBe('获取模型');
      expect(resultEl.textContent).toContain('获取到 1 个模型');

      // 同理验证 testBtn .finally 代次守卫
      testBtn.click();
      modal.abortRequests();
      testBtn.click();
      expect(testBtn.disabled).toBe(true);
      testDeferreds[0]!({ ok: false, message: 'stale fail' });
      await new Promise((r) => setTimeout(r, 10));
      expect(testBtn.disabled).toBe(true);
      expect(testBtn.textContent).toBe('测试中…');
      testDeferreds[1]!({ ok: true, message: '连接成功 · 12 ms' });
      await new Promise((r) => setTimeout(r, 10));
      expect(testBtn.disabled).toBe(false);
      expect(testBtn.textContent).toBe('测试连接');
      expect(resultEl.textContent).toContain('连接成功');
    } finally {
      winEnv.restore();
    }
  });

  it('AI 流式输出 scrollToBottom 使用 instant 且用户上滑超过 72px 时不被抢回底部', async () => {
    const doc = createMiniDocument();
    mount(doc, 'aiChatRoot', 'div');
    mount(doc, 'page-ai', 'section');
    const msgsEl = mount(doc, 'aiMessages', 'div') as unknown as {
      scrollHeight: number;
      clientHeight: number;
      scrollTop: number;
      scrollTo: ReturnType<typeof vi.fn>;
    };
    mount(doc, 'aiInput', 'textarea');
    mount(doc, 'aiSendBtn', 'button');
    mount(doc, 'aiPendingRow', 'div');

    msgsEl.scrollHeight = 1000;
    msgsEl.clientHeight = 400;
    msgsEl.scrollTop = 0;
    msgsEl.scrollTo = vi.fn(({ top }: { top: number; behavior?: string }) => {
      msgsEl.scrollTop = top;
    });

    const winEnv = installWindowStub(doc);
    try {
      let emitDelta!: (delta: string) => void;
      let finishStream!: () => void;
      const client = {
        getKitchenContext: () => EMPTY_CTX,
        getConfig: () => ({ baseUrl: '', apiKey: '', model: '', fetchedModels: [] }),
        // T-015：未配置发送前会被统一拦截；本用例验证流式滚动，需模拟已配置态
        isConfigured: () => true,
        parseStreamBuffer: (raw: string) => ({ text: raw, cards: [], pendingCard: false }),
        formatApiError: (e: unknown) => String(e),
        streamChat: vi.fn(
          ({ onDelta }: { onDelta: (d: string) => void }) =>
            new Promise<{ aborted: boolean; text: string }>((resolve) => {
              emitDelta = onDelta;
              finishStream = () => resolve({ aborted: false, text: '你好呀世界' });
            }),
        ),
      };

      const controller = createAiChatViewController(
        client as unknown as ReturnType<typeof createKitchenAiClient>,
      );
      controller.wire();
      await controller.whenReady();

      const sendPromise = controller.sendMessage('测试流式滚动', null);
      await new Promise((r) => setTimeout(r, 10));
      // 新消息发送后必须 instant 滚到底部
      expect(msgsEl.scrollTo).toHaveBeenCalledWith({ top: 1000, behavior: 'instant' });
      msgsEl.scrollTo.mockClear();

      // 用户距底 <= 72px（600 - 550 = 50px <= 72px）-> 正常跟随
      msgsEl.scrollTop = 550;
      emitDelta('你好');
      expect(msgsEl.scrollTo).toHaveBeenCalledWith({ top: 1000, behavior: 'instant' });
      msgsEl.scrollTo.mockClear();

      // 用户上滑超过 72px（600 - 400 = 200px > 72px）-> 新 delta 不得强拉回底部
      msgsEl.scrollTop = 400;
      emitDelta('呀世界');
      expect(msgsEl.scrollTo).not.toHaveBeenCalled();

      // 流式结束时仍保持上滑位置不抢回底部
      finishStream();
      await sendPromise;
      expect(msgsEl.scrollTo).not.toHaveBeenCalled();
    } finally {
      winEnv.restore();
    }
  });
});
