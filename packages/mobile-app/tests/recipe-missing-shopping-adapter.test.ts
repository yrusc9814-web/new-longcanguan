import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

import { ADAPTER_PATH } from './local-api-adapter-harness.js';

/**
 * 菜谱补货适配器回归（AC2 / DF-05 + DF-06 后半 + DF-23）：
 * 用 Node vm 加载真实 `public/google2-adapter.js`，通过
 * `DafanDomainAdapter.replaceRecipeService` 挂载受控 recipes service，
 * 执行真实生产源码的 `service.addMissingIngredientsToShopping`。
 *
 * 覆盖三类缺陷：
 * - DF-23：选配（optional）配料不进入默认补货清单。
 * - DF-05：过期批次不计入可用库存（批次明细 / 汇总字段两种形态）。
 * - DF-06：同食材多行需求合并为一条补货项（可换算同维度才相加）。
 */

const adapterSource = readFileSync(ADAPTER_PATH, 'utf8');

interface ReplenishItem {
  ingredientId: string | null;
  ingredientName: string;
  quantity: number | null;
  unit: string | null;
  amountText: string | null;
}

interface Harness {
  readonly recipesService: {
    data: Record<string, unknown>[];
    addMissingIngredientsToShopping: (id: string) => Promise<unknown>;
  };
  readonly windowStub: Record<string, unknown>;
  readonly replenishCalls: Array<{ recipeId: string; items: ReplenishItem[] }>;
}

/** 加载真实 adapter 并挂载受控 recipes/shopping/pantry service。 */
function loadAdapterHarness(
  pantry: Record<string, unknown>[],
  replenish: (recipeId: string, items: ReplenishItem[]) => void,
): Harness {
  const windowStub: Record<string, unknown> = { location: { origin: 'http://localhost' } };
  const storage = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, String(value)),
    removeItem: (key: string) => storage.delete(key),
  };
  const documentStub = {
    readyState: 'loading',
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, appendChild() {} }),
    body: null,
    head: null,
    documentElement: null,
  };
  const context: Record<string, unknown> = {
    window: windowStub,
    document: documentStub,
    localStorage,
    fetch: async () => new Response(JSON.stringify({ success: true, data: null }), { status: 200 }),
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
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
  };
  vm.createContext(context);
  vm.runInContext(adapterSource, context, { filename: 'google2-adapter.js' });

  const domainAdapter = windowStub.DafanDomainAdapter as
    { replaceRecipeService: (service: unknown) => unknown } | undefined;
  if (!domainAdapter) throw new Error('adapter 未导出 DafanDomainAdapter');

  const recipesService: Record<string, unknown> = {
    data: [] as Record<string, unknown>[],
  };

  // replaceRecipeService 直接把 addMissingIngredientsToShopping 等方法挂到传入的 service 上。
  domainAdapter.replaceRecipeService(recipesService);
  recipesService.getById = (id: string) =>
    (recipesService.data as Record<string, unknown>[]).find((x) => x.id === id) ?? null;

  // adapter 内部读取 window.BentoService.shopping / pantry，挂载受控实现。
  const replenishCalls: Array<{ recipeId: string; items: ReplenishItem[] }> = [];
  windowStub.BentoService = {
    ...(windowStub.BentoService as Record<string, unknown>),
    pantry: { data: pantry },
    shopping: {
      replenishRecipe: (recipeId: string, items: ReplenishItem[]) => {
        replenishCalls.push({ recipeId, items });
        replenish(recipeId, items);
        return Promise.resolve(true);
      },
    },
  };
  const recipes = recipesService.addMissingIngredientsToShopping;
  if (typeof recipes !== 'function') {
    throw new Error('replaceRecipeService 未挂载 addMissingIngredientsToShopping');
  }
  return {
    recipesService: recipesService as unknown as Harness['recipesService'],
    windowStub,
    replenishCalls,
  };
}

/** today 取真实日期（adapter 用 localDateKey(0)），批次过期日按相对天数生成。 */
function dateKey(daysFromToday: number): string {
  const date = new Date();
  date.setDate(date.getDate() + daysFromToday);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function makeRecipe(id: string, ingredients: Record<string, unknown>[]): Record<string, unknown> {
  return { id, name: `菜谱${id}`, ingredients };
}

describe('addMissingIngredientsToShopping：DF-23 选配跳过 / DF-05 过期批次 / DF-06 同食材合并', () => {
  it('a) DF-05 全过期批次：stock 汇总 >0 也必须全量补货', async () => {
    const pantry = [
      {
        id: 'ing1',
        name: '鸡蛋',
        unitKey: 'GRAM',
        stock: 200,
        batches: [
          { id: 'b1', quantity: 120, unit: 'GRAM', expiryDate: dateKey(-3), deletedAt: null },
          { id: 'b2', quantity: 80, unit: 'GRAM', expiryDate: dateKey(-1), deletedAt: null },
        ],
      },
    ];
    const harness = loadAdapterHarness(pantry, () => undefined);
    harness.recipesService.data = [
      makeRecipe('r1', [{ name: '鸡蛋', ingredientId: 'ing1', quantity: 100, unit: 'GRAM' }]),
    ];
    await harness.recipesService.addMissingIngredientsToShopping('r1');
    expect(harness.replenishCalls, '全过期批次必须补货，不得跳过').toHaveLength(1);
    expect(harness.replenishCalls[0]?.items).toEqual([
      {
        ingredientId: 'ing1',
        ingredientName: '鸡蛋',
        quantity: 100,
        unit: 'GRAM',
        amountText: null,
      },
    ]);
  });

  it('a) DF-05 仅汇总字段 expireDaysLeft=-1（stock>0）同样全量补货', async () => {
    const pantry = [
      { id: 'ing1', name: '牛奶', unitKey: 'MILLILITER', stock: 500, expireDaysLeft: -1 },
    ];
    const harness = loadAdapterHarness(pantry, () => undefined);
    harness.recipesService.data = [
      makeRecipe('r1', [{ name: '牛奶', ingredientId: 'ing1', quantity: 250, unit: 'MILLILITER' }]),
    ];
    await harness.recipesService.addMissingIngredientsToShopping('r1');
    expect(harness.replenishCalls, '汇总字段过期也必须补货').toHaveLength(1);
    expect(harness.replenishCalls[0]?.items[0]?.quantity).toBe(250);
  });

  it('a) DF-05 混合批次：活批 50g + 过期批 200g，需求 100g → 只补 50g', async () => {
    const pantry = [
      {
        id: 'ing1',
        name: '五花肉',
        unitKey: 'GRAM',
        stock: 250,
        batches: [
          { id: 'b1', quantity: 50, unit: 'GRAM', expiryDate: dateKey(2), deletedAt: null },
          { id: 'b2', quantity: 200, unit: 'GRAM', expiryDate: dateKey(-2), deletedAt: null },
        ],
      },
    ];
    const harness = loadAdapterHarness(pantry, () => undefined);
    harness.recipesService.data = [
      makeRecipe('r1', [{ name: '五花肉', ingredientId: 'ing1', quantity: 100, unit: 'GRAM' }]),
    ];
    await harness.recipesService.addMissingIngredientsToShopping('r1');
    expect(harness.replenishCalls).toHaveLength(1);
    expect(harness.replenishCalls[0]?.items).toEqual([
      {
        ingredientId: 'ing1',
        ingredientName: '五花肉',
        quantity: 50,
        unit: 'GRAM',
        amountText: null,
      },
    ]);
  });

  it('a) DF-05 活批充足：不生成补货项且不调用 replenishRecipe', async () => {
    const pantry = [
      {
        id: 'ing1',
        name: '鸡蛋',
        unitKey: 'GRAM',
        stock: 300,
        batches: [
          { id: 'b1', quantity: 300, unit: 'GRAM', expiryDate: dateKey(5), deletedAt: null },
        ],
      },
    ];
    const harness = loadAdapterHarness(pantry, () => undefined);
    harness.recipesService.data = [
      makeRecipe('r1', [{ name: '鸡蛋', ingredientId: 'ing1', quantity: 100, unit: 'GRAM' }]),
    ];
    await harness.recipesService.addMissingIngredientsToShopping('r1');
    expect(harness.replenishCalls, '库存充足不得补货').toHaveLength(0);
  });

  it('b) DF-06 同食材两行（相同 ingredientId）：100g+120g vs 150g 库存 → 1 条 quantity=70', async () => {
    const pantry = [{ id: 'ing1', name: '土豆', unitKey: 'GRAM', stock: 150 }];
    const harness = loadAdapterHarness(pantry, () => undefined);
    harness.recipesService.data = [
      makeRecipe('r1', [
        { name: '土豆', ingredientId: 'ing1', quantity: 100, unit: 'GRAM' },
        { name: '土豆', ingredientId: 'ing1', quantity: 120, unit: 'GRAM' },
      ]),
    ];
    await harness.recipesService.addMissingIngredientsToShopping('r1');
    expect(harness.replenishCalls).toHaveLength(1);
    expect(harness.replenishCalls[0]?.items, '同食材两行必须合并为一条').toHaveLength(1);
    expect(harness.replenishCalls[0]?.items[0]).toMatchObject({
      ingredientId: 'ing1',
      ingredientName: '土豆',
      quantity: 70,
      unit: 'GRAM',
    });
  });

  it('b) DF-06 同食材两行 vs 0 库存 → 1 条 quantity=220 全量补货', async () => {
    const pantry = [{ id: 'ing1', name: '土豆', unitKey: 'GRAM', stock: 0 }];
    const harness = loadAdapterHarness(pantry, () => undefined);
    harness.recipesService.data = [
      makeRecipe('r1', [
        { name: '土豆', ingredientId: 'ing1', quantity: 100, unit: 'GRAM' },
        { name: '土豆', ingredientId: 'ing1', quantity: 120, unit: 'GRAM' },
      ]),
    ];
    await harness.recipesService.addMissingIngredientsToShopping('r1');
    expect(harness.replenishCalls).toHaveLength(1);
    expect(harness.replenishCalls[0]?.items).toHaveLength(1);
    expect(harness.replenishCalls[0]?.items[0]).toMatchObject({
      quantity: 220,
      unit: 'GRAM',
      amountText: null,
    });
  });

  it('b) DF-06 同食材两行 vs 300g 库存 → 0 条、replenishRecipe 不被调用', async () => {
    const pantry = [{ id: 'ing1', name: '土豆', unitKey: 'GRAM', stock: 300 }];
    const harness = loadAdapterHarness(pantry, () => undefined);
    harness.recipesService.data = [
      makeRecipe('r1', [
        { name: '土豆', ingredientId: 'ing1', quantity: 100, unit: 'GRAM' },
        { name: '土豆', ingredientId: 'ing1', quantity: 120, unit: 'GRAM' },
      ]),
    ];
    await harness.recipesService.addMissingIngredientsToShopping('r1');
    expect(harness.replenishCalls, '总需求 220g < 库存 300g，不得补货').toHaveLength(0);
  });

  it('b) DF-06 跨单位可换算合并：100g + 0.12kg → 总需求 220g', async () => {
    const pantry = [{ id: 'ing1', name: '土豆', unitKey: 'GRAM', stock: 150 }];
    const harness = loadAdapterHarness(pantry, () => undefined);
    harness.recipesService.data = [
      makeRecipe('r1', [
        { name: '土豆', ingredientId: 'ing1', quantity: 100, unit: 'GRAM' },
        { name: '土豆', ingredientId: 'ing1', quantity: 0.12, unit: 'KILOGRAM' },
      ]),
    ];
    await harness.recipesService.addMissingIngredientsToShopping('r1');
    expect(harness.replenishCalls).toHaveLength(1);
    expect(harness.replenishCalls[0]?.items[0]).toMatchObject({ quantity: 70, unit: 'GRAM' });
  });

  it('b) DF-06 不可换算维度不合并：100g + 2个 → 两条独立补货项', async () => {
    const pantry = [
      { id: 'ing1', name: '土豆', unitKey: 'GRAM', stock: 0 },
      { id: 'ing2', name: '土豆', unitKey: 'PIECE', stock: 0 },
    ];
    const harness = loadAdapterHarness(pantry, () => undefined);
    harness.recipesService.data = [
      makeRecipe('r1', [
        { name: '土豆', ingredientId: 'ing1', quantity: 100, unit: 'GRAM' },
        { name: '土豆', ingredientId: 'ing2', quantity: 2, unit: 'PIECE' },
      ]),
    ];
    await harness.recipesService.addMissingIngredientsToShopping('r1');
    expect(harness.replenishCalls).toHaveLength(1);
    expect(harness.replenishCalls[0]?.items, '维度不同不得强行相加').toHaveLength(2);
  });

  it('c) DF-23 选配食材库存为 0 也不补货，必选食材正常补货', async () => {
    const pantry = [
      { id: 'ing1', name: '香菜', unitKey: 'GRAM', stock: 0 },
      { id: 'ing2', name: '土豆', unitKey: 'GRAM', stock: 0 },
    ];
    const harness = loadAdapterHarness(pantry, () => undefined);
    harness.recipesService.data = [
      makeRecipe('r1', [
        { name: '香菜', ingredientId: 'ing1', quantity: 10, unit: 'GRAM', optional: true },
        { name: '土豆', ingredientId: 'ing2', quantity: 200, unit: 'GRAM' },
      ]),
    ];
    await harness.recipesService.addMissingIngredientsToShopping('r1');
    expect(harness.replenishCalls).toHaveLength(1);
    expect(harness.replenishCalls[0]?.items, '选配不得进入默认补货清单').toHaveLength(1);
    expect(harness.replenishCalls[0]?.items[0]).toMatchObject({
      ingredientId: 'ing2',
      ingredientName: '土豆',
      quantity: 200,
    });
  });

  it('c) DF-23 optional:1 同样跳过；同时过期批次口径继续生效', async () => {
    const pantry = [
      { id: 'ing1', name: '葱花', unitKey: 'GRAM', stock: 0 },
      {
        id: 'ing2',
        name: '牛肉',
        unitKey: 'GRAM',
        stock: 500,
        batches: [
          { id: 'b1', quantity: 500, unit: 'GRAM', expiryDate: dateKey(-1), deletedAt: null },
        ],
      },
    ];
    const harness = loadAdapterHarness(pantry, () => undefined);
    harness.recipesService.data = [
      makeRecipe('r1', [
        { name: '葱花', ingredientId: 'ing1', quantity: 5, unit: 'GRAM', optional: 1 },
        { name: '牛肉', ingredientId: 'ing2', quantity: 300, unit: 'GRAM' },
      ]),
    ];
    await harness.recipesService.addMissingIngredientsToShopping('r1');
    expect(harness.replenishCalls).toHaveLength(1);
    const items = harness.replenishCalls[0]?.items ?? [];
    expect(items, '只有必选的过期牛肉进入补货清单').toHaveLength(1);
    expect(items[0]).toMatchObject({ ingredientId: 'ing2', quantity: 300 });
  });
});
