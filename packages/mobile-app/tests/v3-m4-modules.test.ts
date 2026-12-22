import { beforeEach, describe, expect, it, vi } from 'vitest';

import { openDatabase, type DatabaseHandle } from '../src/db/database.js';
import {
  createLocalApiFetch,
  createLocalApiRouter,
  type LocalApiRouter,
} from '../src/local-api/index.js';
import { registerIngredients } from '../src/modules/ingredients/index.js';
import { registerMealPlans } from '../src/modules/meal-plans/index.js';
import { registerMealRecords } from '../src/modules/meal-records/index.js';
import { registerRecipes } from '../src/modules/recipes/index.js';
import { registerRecipeCookCheckin } from '../src/modules/recipes/cook-checkin.js';
import { registerRecommendations } from '../src/modules/recommendations/index.js';
import { registerShopping } from '../src/modules/shopping/index.js';
import { registerStores } from '../src/modules/stores/index.js';
import { registerTools } from '../src/modules/tools/index.js';
import { createFormDraftStore, DRAFT_STORAGE_PREFIX } from '../src/native/draft-store.js';
import {
  applyExifCanvasTransform,
  computeResizedDimensions,
  parseJpegExifOrientation,
} from '../src/native/image-prep.js';
import { createNodeSqliteDriver } from './helpers/node-sqlite-driver.js';
import { loadGoogle2Adapter } from './local-api-adapter-harness.js';

const NOW = new Date('2026-11-21T08:00:00.000Z');
const TODAY = '2026-11-21';

function buildSyntheticExifJpeg(orientation: number, littleEndian = true): Uint8Array {
  const buf = new ArrayBuffer(64);
  const view = new DataView(buf);
  view.setUint16(0, 0xffd8, false); // SOI
  view.setUint16(2, 0xffe1, false); // APP1
  view.setUint16(4, 40, false); // length
  // "Exif\0\0"
  view.setUint32(6, 0x45786966, false);
  view.setUint16(10, 0x0000, false);
  const tiff = 12;
  view.setUint16(tiff, littleEndian ? 0x4949 : 0x4d4d, false);
  view.setUint16(tiff + 2, 0x002a, littleEndian);
  view.setUint32(tiff + 4, 8, littleEndian); // IFD0 offset
  const ifd0 = tiff + 8;
  view.setUint16(ifd0, 1, littleEndian); // 1 tag
  view.setUint16(ifd0 + 2, 0x0112, littleEndian); // Orientation tag
  view.setUint16(ifd0 + 4, 3, littleEndian); // SHORT
  view.setUint32(ifd0 + 6, 1, littleEndian); // count
  view.setUint16(ifd0 + 10, orientation, littleEndian);
  return new Uint8Array(buf);
}

describe('M4 image-prep.ts 单元测试（EXIF 朝向 + 高清缩放）', () => {
  it('正确解析 Little-Endian (II) 与 Big-Endian (MM) EXIF Orientation 1..8，非 JPEG 兜底 1', () => {
    for (const o of [1, 3, 6, 8]) {
      expect(parseJpegExifOrientation(buildSyntheticExifJpeg(o, true))).toBe(o);
      expect(parseJpegExifOrientation(buildSyntheticExifJpeg(o, false))).toBe(o);
    }
    const pngHeader = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(parseJpegExifOrientation(pngHeader)).toBe(1);
    expect(parseJpegExifOrientation(new Uint8Array(4))).toBe(1);
  });

  it('按 maxEdge = 1920 等比缩放 5000×3800 与竖图 2400×4000，支持 EXIF 轴交换且小图不放大', () => {
    expect(computeResizedDimensions(5000, 3800, 1920)).toEqual({
      width: 1920,
      height: 1459,
      scaled: true,
    });
    expect(computeResizedDimensions(2400, 4000, 1920)).toEqual({
      width: 1152,
      height: 1920,
      scaled: true,
    });
    expect(computeResizedDimensions(4000, 2400, 1920, 6)).toEqual({
      width: 1152,
      height: 1920,
      scaled: true,
    });
    expect(computeResizedDimensions(800, 600, 1920)).toEqual({
      width: 800,
      height: 600,
      scaled: false,
    });
  });

  it('applyExifCanvasTransform 为 90°/180°/270° 旋转施加正确矩阵变换', () => {
    const transform = vi.fn();
    const ctx = { transform } as unknown as CanvasRenderingContext2D;
    applyExifCanvasTransform(ctx, 6, 200, 400);
    expect(transform).toHaveBeenLastCalledWith(0, 1, -1, 0, 200, 0);
    applyExifCanvasTransform(ctx, 3, 400, 200);
    expect(transform).toHaveBeenLastCalledWith(-1, 0, 0, -1, 400, 200);
    applyExifCanvasTransform(ctx, 8, 200, 400);
    expect(transform).toHaveBeenLastCalledWith(0, -1, 1, 0, 0, 400);
  });
});

describe('M4 draft-store.ts 单元测试（本机草稿持久化 + 配额兜底 + 全清）', () => {
  it('支持 save/get/has/clear/clearAll 且与非草稿键隔离', () => {
    const bag = new Map<string, string>();
    const storage = {
      get length() {
        return bag.size;
      },
      key: (i: number) => Array.from(bag.keys())[i] ?? null,
      getItem: (k: string) => bag.get(k) ?? null,
      setItem: (k: string, v: string) => {
        bag.set(k, v);
      },
      removeItem: (k: string) => {
        bag.delete(k);
      },
    };
    bag.set('unrelated_key', 'keep');
    const store = createFormDraftStore(storage);
    store.save('recipe_new', { name: '番茄牛腩' });
    store.save('shop_new', { name: '小葱' });
    expect(store.has('recipe_new')).toBe(true);
    expect(store.get<{ name: string }>('recipe_new')?.name).toBe('番茄牛腩');
    expect(bag.has(`${DRAFT_STORAGE_PREFIX}recipe_new`)).toBe(true);
    expect(store.listKeys().sort()).toEqual(['recipe_new', 'shop_new']);

    store.clear('recipe_new');
    expect(store.has('recipe_new')).toBe(false);
    store.clearAll();
    expect(store.listKeys()).toEqual([]);
    expect(bag.get('unrelated_key')).toBe('keep');
  });

  it('QuotaExceededError 时安全降级内存兜底不抛异常', () => {
    const throwingStorage = {
      length: 0,
      key: () => null,
      getItem: () => null,
      setItem: () => {
        throw new DOMException('quota exceeded', 'QuotaExceededError');
      },
      removeItem: () => undefined,
    };
    const store = createFormDraftStore(throwingStorage);
    expect(() => store.save('ing_new', { name: '鸡蛋' })).not.toThrow();
    expect(store.get<{ name: string }>('ing_new')?.name).toBe('鸡蛋');
    store.clearAll();
    expect(store.get('ing_new')).toBeNull();
  });
});

describe('M4 真实 Local API + google2-adapter 端到端集成', () => {
  let db: DatabaseHandle;
  let router: LocalApiRouter;

  beforeEach(async () => {
    db = await openDatabase({
      driver: createNodeSqliteDriver({ path: ':memory:' }),
      now: () => NOW,
    });
    router = createLocalApiRouter({
      readGateState: () => ({ pendingWipe: false, pinRequired: false }),
      now: () => NOW,
    });
    const getDatabase = async () => db;
    registerIngredients(router, getDatabase);
    registerTools(router, getDatabase);
    registerRecipes(router, getDatabase);
    registerStores(router, getDatabase);
    registerMealPlans(router, getDatabase);
    registerMealRecords(router, getDatabase);
    registerRecipeCookCheckin(router, getDatabase);
    registerShopping(router, getDatabase);
    registerRecommendations(router, getDatabase);
  });

  it('M4-1/2/3 全闭环：自由多菜待吃、冲突合并排期、手改保护补料、整餐6图+FEFO扣库、纯外卖零地址与删工具刷新', async () => {
    const localFetch = createLocalApiFetch({ router, origin: 'http://localhost' });
    const adapter = loadGoogle2Adapter({ fetch: localFetch, origin: 'http://localhost' });
    const domain = adapter.window.DafanDomainAdapter as {
      replacePantryService(s: Record<string, unknown>): Promise<unknown>;
      replaceToolService(s: Record<string, unknown>): Promise<unknown>;
      replaceRecipeService(s: Record<string, unknown>): Promise<unknown>;
      replaceStoreService(s: Record<string, unknown>): Promise<unknown>;
      replacePlanService(s: Record<string, unknown>): Promise<unknown>;
      replaceRecordService(s: Record<string, unknown>): Promise<unknown>;
      replaceShoppingService(s: Record<string, unknown>): Promise<unknown>;
    };
    const pantry: Record<string, unknown> & { data: Array<Record<string, unknown>> } = { data: [] };
    const tools: Record<string, unknown> & { data: Array<Record<string, unknown>> } = { data: [] };
    const recipes: Record<string, unknown> & { data: Array<Record<string, unknown>> } = {
      data: [],
    };
    const stores: Record<string, unknown> & { data: Array<Record<string, unknown>> } = { data: [] };
    const plans: Record<string, unknown> & { data: Array<Record<string, unknown>> } = { data: [] };
    const records: Record<string, unknown> & { data: Array<Record<string, unknown>> } = {
      data: [],
    };
    const shopping: Record<string, unknown> & { data: Array<Record<string, unknown>> } = {
      data: [],
    };

    domain.replacePantryService(pantry);
    domain.replaceToolService(tools);
    domain.replaceRecipeService(recipes);
    domain.replaceStoreService(stores);
    domain.replacePlanService(plans);
    domain.replaceRecordService(records);
    domain.replaceShoppingService(shopping);
    adapter.window.BentoService = { pantry, tools, recipes, stores, plans, records, shopping };
    const drafts = createFormDraftStore(null);
    adapter.window.DafanFormDrafts = drafts;

    // 1. 种子数据：1 个冰箱食材（番茄 300g）、1 件厨具、2 道菜谱、1 家纯外卖、1 家堂食
    const ing = await (pantry.save as (x: Record<string, unknown>) => Promise<{ id: string }>)({
      name: '番茄',
      category: '蔬菜',
      stock: 300,
      unit: 'g',
      expireDaysLeft: 2,
    });
    const tool = await (tools.save as (x: Record<string, unknown>) => Promise<{ id: string }>)({
      name: '铸铁锅',
      category: '慢炖',
      status: '状态良好',
    });
    const r1 = await (recipes.save as (x: Record<string, unknown>) => Promise<{ id: string }>)({
      name: '番茄炒蛋',
      category: '快手家常',
      cookTimeMinutes: 15,
      ingredients: [
        {
          ingredientId: ing.id,
          name: '番茄',
          quantity: 200,
          unit: 'GRAM',
          amount: '200g',
          optional: false,
          isPrimary: true,
        },
      ],
      steps: [{ stepIndex: 1, title: '快炒', content: '下锅快炒出锅', timerMinutes: 3 }],
      toolIds: [{ toolId: tool.id, name: '铸铁锅', required: true }],
    });
    const r2 = await (recipes.save as (x: Record<string, unknown>) => Promise<{ id: string }>)({
      name: '番茄鸡蛋汤',
      category: '滋补靓汤',
      cookTimeMinutes: 10,
      ingredients: [
        {
          ingredientId: ing.id,
          name: '番茄',
          quantity: 150,
          unit: 'GRAM',
          amount: '150g',
          optional: false,
          isPrimary: true,
        },
      ],
      steps: [{ stepIndex: 1, title: '煮汤', content: '水开下番茄蛋花', timerMinutes: 5 }],
    });
    // 纯外卖即使传入 address，适配器必须强制置 null，映射为空串
    const takeoutStore = await (
      stores.save as (x: Record<string, unknown>) => Promise<{ id: string; address: string }>
    )({
      name: '深夜卤味外卖',
      category: '特色正餐',
      price: 38,
      supportsTakeout: true,
      supportsDineIn: false,
      address: '不应保留的地址',
      menuItems: [
        { name: '招牌鸭脖', price: 28, isSignature: true },
        { name: '卤藕片', price: 12, isSignature: false },
      ],
    });
    expect(takeoutStore.address).toBe('');
    const dineInStore = await (
      stores.save as (x: Record<string, unknown>) => Promise<{ id: string; address: string }>
    )({
      name: '巷口小馆',
      category: '川湘小厨',
      price: 68,
      supportsTakeout: false,
      supportsDineIn: true,
      address: '建国路88号',
      menuItems: [{ name: '水煮鱼', price: 78, isSignature: true }],
    });
    expect(dineInStore.address).toBe('建国路88号');

    // 2. 自由待吃餐单（9999-12-31）：加 2 道菜 + 1 家外卖并点选 2 道招牌菜
    const toggle = plans.togglePendingItem as (
      input: Record<string, unknown>,
    ) => Promise<Record<string, unknown> | null>;
    await toggle({ itemType: 'RECIPE', recipeId: r1.id });
    await toggle({ itemType: 'RECIPE', recipeId: r2.id });
    await toggle({
      itemType: 'STORE',
      storeId: takeoutStore.id,
      channel: 'TAKEOUT',
      dishName: '招牌鸭脖',
    });
    await toggle({
      itemType: 'STORE',
      storeId: takeoutStore.id,
      channel: 'TAKEOUT',
      dishName: '卤藕片',
    });

    const active = (plans.getActivePendingMeal as () => Record<string, unknown>)();
    expect(active.date).toBe('9999-12-31');
    expect(active.isFreePending).toBe(true);
    expect(active.planItems).toHaveLength(3);
    const storeItem = (active.planItems as Array<Record<string, unknown>>).find(
      (i) => i.storeId === takeoutStore.id,
    );
    expect(storeItem?.pickedDishes).toEqual(['招牌鸭脖', '卤藕片']);

    // 3. 备料手改保护 + replenishPlan
    await (shopping.add as (x: Record<string, unknown>) => Promise<unknown>)({
      name: '番茄',
      category: '蔬菜',
      amount: '500g',
    });
    const manualShop = shopping.data.find((x) => x.name === '番茄') as { id: string };
    expect(manualShop?.id).toBeTruthy();
    await (shopping.updateItem as (id: string, u: Record<string, unknown>) => Promise<unknown>)(
      manualShop.id,
      { ingredientName: '番茄', category: '蔬菜', quantity: 600, unit: 'GRAM' },
    );
    await (shopping.reload as () => Promise<unknown>)();
    expect(shopping.data.find((x) => x.id === manualShop.id)?.userOverride).toBe(true);
    await (
      shopping.replenishPlan as (
        pid: string,
        items: Array<Record<string, unknown>>,
      ) => Promise<unknown>
    )(String(active.id), [
      {
        ingredientId: ing.id,
        ingredientName: '番茄',
        quantity: 50,
        unit: 'GRAM',
        category: '蔬菜',
      },
      { ingredientName: '小葱', quantity: 1, unit: 'BAG', category: '蔬菜' },
    ]);
    expect(shopping.data.find((x) => x.id === manualShop.id)?.amount).toBe('600g');
    expect(shopping.data.some((x) => x.name === '小葱')).toBe(true);

    // 4. 可选排期 mergeConflict：先建今天晚餐计划，再把自由待吃改期到今天晚餐 → 自动无损合并
    await (plans.add as (p: Record<string, unknown>) => Promise<boolean>)({
      date: TODAY,
      slot: '晚餐',
      time: '19:00',
      targetType: 'store',
      targetId: dineInStore.id,
      silent: true,
    });
    const merged = await (
      plans.updatePendingSchedule as (
        pid: string,
        opts: Record<string, unknown>,
      ) => Promise<Record<string, unknown>>
    )(String(active.id), { date: TODAY, slot: '晚餐', time: '18:30', mergeConflict: true });
    expect(merged.date).toBe(TODAY);
    expect((merged.planItems as unknown[]).length).toBeGreaterThanOrEqual(4);

    // 5. 整餐开饭打卡（6 张注册图 + 合并 FEFO 实扣：需求 350g 被实时库存 300g 封顶扣至 0）
    const sixPhotos: string[] = [];
    const stamp = NOW.toISOString();
    await db.withWriteTransaction(async (tx) => {
      for (let i = 1; i <= 6; i += 1) {
        const fname = `meal-p${i}.webp`;
        await tx.run(
          `INSERT INTO "UploadAsset" ("id","filename","storagePath","mimeType","sizeBytes","sha256","createdAt","updatedAt")
           VALUES (?,?,?,?,?,?,?,?)`,
          [`asset-${i}`, fname, fname, 'image/webp', 1024, String(i).repeat(64), stamp, stamp],
        );
        sixPhotos.push(`/uploads/${fname}`);
      }
    });
    await (
      plans.finishPendingMeal as (pid: string, opts: Record<string, unknown>) => Promise<unknown>
    )(String(merged.id), {
      photos: sixPhotos,
      notes: '整餐太满足啦',
      deductStock: true,
      deductions: [{ ingredientId: ing.id, deductInStockUnit: 350, stockUnit: 'GRAM' }],
    });
    expect(records.data.length).toBeGreaterThanOrEqual(1);
    const mealRec = records.data.find((r) => Array.isArray(r.photos) && r.photos.length === 6);
    expect(mealRec).toBeTruthy();
    expect(pantry.data.find((p) => p.id === ing.id)?.stock).toBe(0);

    // 6. 三足鼎立 shortlist 接口轮换不死锁
    const shortlistAdapter = adapter.window.DafanShortlistAdapter as {
      fetchShortlist(
        opts: Record<string, unknown>,
      ): Promise<{ items: Array<{ key: string }>; wrapped: boolean }>;
    };
    const batch1 = await shortlistAdapter.fetchShortlist({ excludeKeys: [], limit: 4 });
    expect(batch1.items.length).toBeGreaterThanOrEqual(3);
    const batch2 = await shortlistAdapter.fetchShortlist({
      excludeKeys: batch1.items.map((x) => x.key),
      limit: 4,
    });
    expect(batch2.items.length).toBeGreaterThan(0);

    // 7. 删除工具自动刷新菜谱 + 删除菜谱级联清理草稿
    drafts.save(`edit_RECIPE_${r1.id}`, { name: '草稿' });
    await (tools.delete as (id: string) => Promise<void>)(tool.id);
    expect(tools.data.some((t) => t.id === tool.id)).toBe(false);
    await (recipes.delete as (id: string) => Promise<void>)(r1.id);
    expect(drafts.has(`edit_RECIPE_${r1.id}`)).toBe(false);
  });
});
