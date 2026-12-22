import { createHash } from 'node:crypto';
import { strToU8, unzipSync, zipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  FREE_MEAL_PLAN_DATE,
  decodeStoreSelection,
  encodeStoreSelection,
} from '@dafan/shared/contracts';
import type {
  RecommendationShortlistDto,
  ShoppingListDto,
  TasteStatsDto,
} from '@dafan/shared/types';

import { openDatabase, type DatabaseHandle } from '../src/db/database.js';
import { registerDomainRoutes } from '../src/local-api/domains.js';
import { createLocalApiRouter, type LocalApiRouter } from '../src/local-api/router.js';
import {
  BACKUP_SCHEMA_VERSION,
  exportBackup,
  restoreBackup,
  type BackupManifest,
} from '../src/modules/backup/service.js';
import { matchesDinerRestrictions } from '../src/modules/diner-rules.js';
import { createSettingsService } from '../src/modules/settings/service.js';
import { createMemoryAppSecurity } from '../src/native/app-security.js';
import {
  createNotificationScheduler,
  type LocalNotificationSchemaInput,
  type LocalNotificationsBridge,
} from '../src/native/notifications.js';
import { createPinSession } from '../src/native/pin-session.js';
import { createMemoryUploadsFiles } from '../src/native/upload-files.js';
import { createNodeSqliteDriver } from './helpers/node-sqlite-driver.js';

// 2026-11-25 为周三（周一 2026-11-23 ~ 周日 2026-11-29）。
const NOW = new Date(2026, 10, 25, 12, 0, 0);
const TODAY = '2026-11-25';

let db: DatabaseHandle;
let router: LocalApiRouter;

beforeEach(async () => {
  db = await openDatabase({
    driver: createNodeSqliteDriver({ path: ':memory:' }),
    now: () => NOW,
  });
  const millis = () => NOW.getTime();
  const security = createMemoryAppSecurity(millis);
  const session = createPinSession(security, millis);
  const settings = createSettingsService(
    async () => db,
    session,
    () => NOW,
  );
  await settings.initialize();
  router = createLocalApiRouter({
    now: () => NOW,
    isPinTokenValid: session.isValid,
    async readGateState() {
      const state = await security.getGateState();
      return { pinRequired: state.pinRequired, pendingWipe: state.lockedPendingWipe };
    },
  });
  registerDomainRoutes(router, async () => db, settings);
});

afterEach(async () => {
  await db.close();
});

async function api<T = Record<string, unknown>>(
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; data?: T; error?: { code: string; message: string } }> {
  const response = await router.handle(
    new Request(`https://localhost/api/v1${path}`, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
  const json = (await response.json()) as {
    data?: T;
    error?: { code: string; message: string };
  };
  return { status: response.status, ...json };
}

describe('M1 契约：店铺纯外卖清地址、STORE+customName、哨兵提醒与冲突合并', () => {
  it('纯外卖新建/切换均清 address=null，双栖店保留地址', async () => {
    const pureTakeout = await api<{ id: string; address: string | null }>('POST', '/stores', {
      name: '外卖烧腊',
      supportsTakeout: true,
      supportsDineIn: false,
      address: '不应保留的地址',
    });
    expect(pureTakeout.status).toBe(201);
    expect(pureTakeout.data?.address).toBeNull();

    const dual = await api<{ id: string; address: string | null; version: number }>(
      'POST',
      '/stores',
      {
        name: '双栖小馆',
        supportsTakeout: true,
        supportsDineIn: true,
        address: '淮海路 100 号',
      },
    );
    expect(dual.status).toBe(201);
    expect(dual.data?.address).toBe('淮海路 100 号');

    // 部分更新把双栖店切为纯外卖：事务内按合并后最终双标清地址。
    const switched = await api<{ address: string | null }>('PUT', `/stores/${dual.data!.id}`, {
      version: dual.data!.version,
      supportsDineIn: false,
    });
    expect(switched.status).toBe(200);
    expect(switched.data?.address).toBeNull();
  });

  it('STORE 同时携带 storeId + customName 通过计划创建、完成与整餐打卡，超长 1000 拦截', async () => {
    const store = await api<{ id: string }>('POST', '/stores', {
      name: '深井烧腊',
      supportsDineIn: true,
    });
    const customName = encodeStoreSelection({
      channel: 'DINE_IN',
      pickedDishes: ['深井烧鹅', '叉烧饭'],
    });
    const plan = await api<{
      id: string;
      version: number;
      items: Array<{ itemType: string; storeId: string | null; customName: string | null }>;
    }>('POST', '/plans', {
      planDate: FREE_MEAL_PLAN_DATE,
      mealType: 'DINNER',
      dinerCount: 2,
      items: [{ itemType: 'STORE', storeId: store.data!.id, customName }],
    });
    expect(plan.status).toBe(201);
    expect(plan.data?.items[0]).toMatchObject({
      itemType: 'STORE',
      storeId: store.data!.id,
      customName,
    });

    const completed = await api<{ record: { items: Array<{ customName: string | null }> } }>(
      'POST',
      `/plans/${plan.data!.id}/complete`,
      { version: plan.data!.version },
    );
    expect(completed.status).toBe(200);
    expect(completed.data?.record.items[0]?.customName).toBe(customName);

    const directRecord = await api<{ items: Array<{ customName: string | null }> }>(
      'POST',
      '/records',
      {
        recordDate: TODAY,
        mealType: 'LUNCH',
        sourceType: 'DINE_IN',
        items: [{ itemType: 'STORE', storeId: store.data!.id, customName }],
      },
    );
    expect(directRecord.status).toBe(201);
    expect(directRecord.data?.items[0]?.customName).toBe(customName);

    const tooLong = await api('POST', '/plans', {
      planDate: '2026-11-26',
      mealType: 'LUNCH',
      dinerCount: 1,
      items: [{ itemType: 'STORE', storeId: store.data!.id, customName: 'x'.repeat(1001) }],
    });
    expect(tooLong.status).toBe(400);
  });

  it('PUT /plans/:id mergeConflict 合并 RECIPE/STORE(并集招牌菜)/不同 CUSTOM 且不丢项，已完成目标仍 409', async () => {
    const recipe = await api<{ id: string }>('POST', '/recipes', { name: '番茄炒蛋' });
    const store = await api<{ id: string }>('POST', '/stores', {
      name: '烤鸭店',
      supportsDineIn: true,
    });
    const d1 = await api<{ id: string }>('POST', '/diners', { name: '小甲' });
    const d2 = await api<{ id: string }>('POST', '/diners', { name: '小乙' });

    const target = await api<{ id: string; version: number }>('POST', '/plans', {
      planDate: '2026-11-28',
      mealType: 'DINNER',
      dinerCount: 1,
      notes: '目标备注',
      dinerIds: [d1.data!.id],
      items: [
        {
          itemType: 'STORE',
          storeId: store.data!.id,
          customName: encodeStoreSelection({ channel: 'DINE_IN', pickedDishes: ['烤鸭'] }),
        },
        { itemType: 'CUSTOM', customName: '自煮阳春面' },
      ],
    });
    const free = await api<{ id: string; version: number }>('POST', '/plans', {
      planDate: FREE_MEAL_PLAN_DATE,
      mealType: 'DINNER',
      dinerCount: 2,
      notes: '来源备注',
      dinerIds: [d2.data!.id],
      items: [
        { itemType: 'RECIPE', recipeId: recipe.data!.id },
        {
          itemType: 'STORE',
          storeId: store.data!.id,
          customName: encodeStoreSelection({
            channel: 'DINE_IN',
            pickedDishes: ['烤鸭', '鸭架汤'],
          }),
        },
        { itemType: 'CUSTOM', customName: '楼下煎饼' },
      ],
    });

    // 默认不合并仍返回 409。
    const conflictResp = await api('PUT', `/plans/${free.data!.id}`, {
      version: free.data!.version,
      planDate: '2026-11-28',
      mealType: 'DINNER',
    });
    expect(conflictResp.status).toBe(409);

    // mergeConflict 非布尔返回 400。
    const badBool = await api('PUT', `/plans/${free.data!.id}`, {
      version: free.data!.version,
      planDate: '2026-11-28',
      mealType: 'DINNER',
      mergeConflict: 'yes',
    });
    expect(badBool.status).toBe(400);

    // mergeConflict: true 原子合并并软删源计划。
    const merged = await api<{
      id: string;
      notes: string | null;
      diners: Array<{ id: string }>;
      items: Array<{ itemType: string; customName: string | null; sortOrder: number }>;
    }>('PUT', `/plans/${free.data!.id}`, {
      version: free.data!.version,
      planDate: '2026-11-28',
      mealType: 'DINNER',
      mergeConflict: true,
    });
    expect(merged.status).toBe(200);
    expect(merged.data?.id).toBe(target.data!.id);
    expect(merged.data?.notes).toBe('目标备注\n来源备注');
    expect(merged.data?.diners.map((d) => d.id).sort()).toEqual([d1.data!.id, d2.data!.id].sort());
    expect(merged.data?.items).toHaveLength(4);
    expect(merged.data?.items.map((item) => item.sortOrder)).toEqual([0, 1, 2, 3]);
    const storeItem = merged.data!.items.find((item) => item.itemType === 'STORE')!;
    expect(decodeStoreSelection(storeItem.customName).pickedDishes).toEqual(['烤鸭', '鸭架汤']);
    expect(
      merged
        .data!.items.filter((item) => item.itemType === 'CUSTOM')
        .map((item) => item.customName),
    ).toEqual(['自煮阳春面', '楼下煎饼']);

    // 已完成目标仍拒绝合并（409）。
    const finished = await api<{ plan: { version: number } }>(
      'POST',
      `/plans/${target.data!.id}/complete`,
      { version: 2 },
    );
    expect(finished.status).toBe(200);
    const another = await api<{ id: string; version: number }>('POST', '/plans', {
      planDate: FREE_MEAL_PLAN_DATE,
      mealType: 'DINNER',
      dinerCount: 1,
      items: [{ itemType: 'CUSTOM', customName: '夜宵' }],
    });
    const blocked = await api('PUT', `/plans/${another.data!.id}`, {
      version: another.data!.version,
      planDate: '2026-11-28',
      mealType: 'DINNER',
      mergeConflict: true,
    });
    expect(blocked.status).toBe(409);
  });

  it('原生通知调度器双重拦截 9999-12-31 哨兵并在回到哨兵时撤销旧闹钟', async () => {
    const scheduled: LocalNotificationSchemaInput[] = [];
    const cancelled: number[] = [];
    const bridge: LocalNotificationsBridge = {
      checkPermissions: async () => ({ display: 'granted' }),
      requestPermissions: async () => ({ display: 'granted' }),
      createChannel: async () => undefined,
      schedule: async ({ notifications }) => {
        scheduled.push(...notifications);
      },
      cancel: async ({ notifications }) => {
        cancelled.push(...notifications.map((n) => n.id));
      },
    };
    const scheduler = createNotificationScheduler({
      bridge,
      now: () => NOW.getTime(),
      appVisible: () => true,
    });

    // planDate 哨兵或 triggerAt >= 9999 年均不排程。
    expect(
      await scheduler.schedulePlanReminder({
        planId: 'p-free',
        planDate: FREE_MEAL_PLAN_DATE,
        triggerAt: NOW.getTime() + 60_000,
        title: '提醒',
        body: '待吃',
      }),
    ).toBe(false);
    expect(
      await scheduler.schedulePlanReminder({
        planId: 'p-9999',
        triggerAt: Date.UTC(9999, 11, 31, 11, 0, 0),
        title: '提醒',
        body: '待吃',
      }),
    ).toBe(false);
    expect(scheduled).toHaveLength(0);

    // 先设真实时间，后切回哨兵：syncPlanReminders 自动撤销旧通知。
    await scheduler.syncPlanReminders([
      {
        planId: 'p-real',
        planDate: '2026-11-26',
        triggerAt: NOW.getTime() + 3600_000,
        title: '提醒',
        body: '明天吃',
      },
    ]);
    expect(scheduled).toHaveLength(1);
    await scheduler.syncPlanReminders(
      [
        {
          planId: 'p-real',
          planDate: FREE_MEAL_PLAN_DATE,
          triggerAt: NOW.getTime() + 3600_000,
          title: '提醒',
          body: '自由池',
        },
      ],
      { knownPlanIds: ['p-real'] },
    );
    expect(cancelled).toHaveLength(1);
  });
});

describe('M1 契约：备料 userOverride、库存兜底、混搭推荐、美味统计与备份', () => {
  it('shopping：勾选 completed/改 sortOrder 不锁定，改内容自动置锁；replenish-recipe 支持 PLAN 并跳过手改行', async () => {
    const lists = await api<ShoppingListDto[]>('GET', '/shopping-lists');
    expect(lists.status).toBe(200);
    const listId = lists.data![0]!.id;
    let version = lists.data![0]!.version;

    // 1. PLAN 来源首次补货
    const r1 = await api<ShoppingListDto>('POST', `/shopping-lists/${listId}/replenish-recipe`, {
      version,
      sourceType: 'PLAN',
      planId: 'plan-free-1',
      items: [
        { ingredientName: '番茄', quantity: 200, unit: 'GRAM', category: '蔬菜' },
        { ingredientName: '鸡蛋', quantity: 4, unit: 'PIECE', category: '蛋奶' },
      ],
    });
    expect(r1.status).toBe(200);
    version = r1.data!.version;
    const tomato = r1.data!.items.find((i) => i.ingredientName === '番茄')!;
    const egg = r1.data!.items.find((i) => i.ingredientName === '鸡蛋')!;
    expect(tomato).toMatchObject({
      sourceType: 'PLAN',
      sourceId: 'plan-free-1',
      userOverride: false,
    });

    // 2. 单独勾选 completed 与改 sortOrder 不自动锁 userOverride
    const toggled = await api<ShoppingListDto>('PUT', `/shopping-list-items/${egg.id}`, {
      version,
      completed: true,
      sortOrder: 5,
    });
    expect(toggled.status).toBe(200);
    version = toggled.data!.version;
    expect(toggled.data!.items.find((i) => i.id === egg.id)?.userOverride).toBe(false);

    // 3. 改回未完成，随后修改番茄数量 -> 自动置 userOverride = true
    const untoggled = await api<ShoppingListDto>('PUT', `/shopping-list-items/${egg.id}`, {
      version,
      completed: false,
    });
    version = untoggled.data!.version;
    const edited = await api<ShoppingListDto>('PUT', `/shopping-list-items/${tomato.id}`, {
      version,
      quantity: 500,
      unit: 'GRAM',
    });
    expect(edited.status).toBe(200);
    version = edited.data!.version;
    expect(edited.data!.items.find((i) => i.id === tomato.id)).toMatchObject({
      quantity: 500,
      userOverride: true,
    });

    // 4. 再次同 PLAN 补货：番茄被跳过保留 500g，鸡蛋更新为 6 个
    const r2 = await api<ShoppingListDto>('POST', `/shopping-lists/${listId}/replenish-recipe`, {
      version,
      sourceType: 'PLAN',
      sourceId: 'plan-free-1',
      items: [
        { ingredientName: '番茄', quantity: 100, unit: 'GRAM' },
        { ingredientName: '鸡蛋', quantity: 6, unit: 'PIECE' },
      ],
    });
    expect(r2.status).toBe(200);
    version = r2.data!.version;
    expect(r2.data!.items.find((i) => i.id === tomato.id)?.quantity).toBe(500);
    expect(r2.data!.items.find((i) => i.id === egg.id)?.quantity).toBe(6);

    // 5. 整批全部被 userOverride 跳过时，不空推版本
    const r3 = await api<ShoppingListDto>('POST', `/shopping-lists/${listId}/replenish-recipe`, {
      version,
      sourceType: 'PLAN',
      sourceId: 'plan-free-1',
      items: [{ ingredientName: '番茄', quantity: 50, unit: 'GRAM' }],
    });
    expect(r3.status).toBe(200);
    expect(r3.data!.version).toBe(version);
  });

  it('inventory：ingredientId==null 仅精确同名唯一活库存命中，禁止子串/重名/过期与 OTHER 伪单位', async () => {
    // 唯一活库存：大番茄 1kg；重名活库存：豆腐 ×2；过期库存：旧青菜；伪单位库存：黑椒 OTHER；异组库存：鸡蛋 2 PIECE
    await api('POST', '/ingredients', {
      name: '大番茄',
      unit: 'KILOGRAM',
      batches: [{ quantity: 1, unit: 'KILOGRAM' }],
    });
    await api('POST', '/ingredients', {
      name: '豆腐',
      unit: 'GRAM',
      batches: [{ quantity: 300, unit: 'GRAM' }],
    });
    await api('POST', '/ingredients', {
      name: '豆腐',
      unit: 'GRAM',
      batches: [{ quantity: 200, unit: 'GRAM' }],
    });
    await api('POST', '/ingredients', {
      name: '旧青菜',
      unit: 'GRAM',
      batches: [{ quantity: 300, unit: 'GRAM', expiryDate: '2026-11-20' }],
    });
    await api('POST', '/ingredients', {
      name: '黑椒',
      unit: 'OTHER',
      batches: [{ quantity: 5, unit: 'OTHER' }],
    });
    await api('POST', '/ingredients', {
      name: '鸡蛋',
      unit: 'PIECE',
      batches: [{ quantity: 2, unit: 'PIECE' }],
    });

    const rMatch = await api<{ id: string }>('POST', '/recipes', {
      name: '番茄汤',
      ingredients: [{ name: '大番茄', quantity: 500, unit: 'GRAM', optional: false }],
    });
    const rSub = await api<{ id: string }>('POST', '/recipes', {
      name: '子串不误配',
      ingredients: [{ name: '番茄', quantity: 100, unit: 'GRAM', optional: false }],
    });
    const rDup = await api<{ id: string }>('POST', '/recipes', {
      name: '重名不猜测',
      ingredients: [{ name: '豆腐', quantity: 100, unit: 'GRAM', optional: false }],
    });
    const rExpired = await api<{ id: string }>('POST', '/recipes', {
      name: '过期不误配',
      ingredients: [{ name: '旧青菜', quantity: 100, unit: 'GRAM', optional: false }],
    });
    const rOther = await api<{ id: string }>('POST', '/recipes', {
      name: '伪单位拦截',
      ingredients: [{ name: '黑椒', quantity: 2, unit: 'OTHER', optional: false }],
    });
    const rUnitMismatch = await api<{ id: string }>('POST', '/recipes', {
      name: '异组单位拦截',
      ingredients: [{ name: '鸡蛋', quantity: 200, unit: 'GRAM', optional: false }],
    });

    const rec = await api<{
      items: Array<{
        recipe: { id: string };
        completion: number;
        missingIngredients: Array<{ reason: string }>;
      }>;
    }>('POST', '/kitchen/recommend', { mode: 'ALLOW_PURCHASE' });
    expect(rec.status).toBe(200);
    const byId = new Map(rec.data!.items.map((item) => [item.recipe.id, item]));
    expect(byId.get(rMatch.data!.id)?.completion).toBe(100);
    expect(byId.get(rSub.data!.id)?.completion).toBe(0);
    expect(byId.get(rDup.data!.id)?.completion).toBe(0);
    expect(byId.get(rExpired.data!.id)?.completion).toBe(0);
    expect(byId.get(rOther.data!.id)?.completion).toBe(0);
    expect(byId.get(rOther.data!.id)?.missingIngredients[0]?.reason).toBe('库存单位不可换算');
    expect(byId.get(rUnitMismatch.data!.id)?.completion).toBe(0);
    expect(byId.get(rUnitMismatch.data!.id)?.missingIngredients[0]?.reason).toBe(
      '库存单位不可换算',
    );
  });

  it('全字段单向忌口 + POST /recommendations/shortlist（三桶均衡、双栖不重、透出 missingTools、轮换回绕）', async () => {
    expect(matchesDinerRestrictions({ fields: ['牛'] }, ['牛腩'])).toBe(false);
    expect(matchesDinerRestrictions({ fields: ['番茄牛腩'] }, ['牛腩'])).toBe(true);
    expect(matchesDinerRestrictions({ tags: ['川菜,辣'] }, ['辣'])).toBe(true);

    const diner = await api<{ id: string }>('POST', '/diners', {
      name: '不吃烧鹅和牛腩',
      tabooText: '烧鹅、牛腩',
    });
    const brokenTool = await api<{ id: string }>('POST', '/tools', {
      name: '空气炸锅',
      status: 'MISSING',
    });
    const expiringIng = await api<{ id: string }>('POST', '/ingredients', {
      name: '牛',
      unit: 'GRAM',
      batches: [{ quantity: 300, unit: 'GRAM', expiryDate: '2026-11-26' }],
    });

    // 1. 短名食材「牛」不被「牛腩」反向误伤；缺厨具菜谱不被隐藏而是透出 missingTools
    const rOk = await api<{ id: string }>('POST', '/recipes', {
      name: '香煎牛肉',
      ingredients: [
        { ingredientId: expiringIng.data!.id, name: '牛', quantity: 200, unit: 'GRAM' },
      ],
      toolIds: [{ toolId: brokenTool.data!.id, name: '空气炸锅', required: true }],
    });
    await api('POST', '/recipes', {
      name: '红烧肉',
      ingredients: [{ name: '牛腩块', quantity: 200, unit: 'GRAM' }],
    });

    // 2. 店铺：外卖好店、双栖老店（应只归入 DINE_IN 单桶）、招牌菜含「烧鹅」的店（应被忌口拦截）
    const sTakeout = await api<{ id: string }>('POST', '/stores', {
      name: '轻食外卖',
      supportsTakeout: true,
      supportsDineIn: false,
      rating: 4.5,
    });
    const sDual = await api<{ id: string }>('POST', '/stores', {
      name: '老字号小馆',
      supportsTakeout: true,
      supportsDineIn: true,
      rating: 4.8,
    });
    await api('POST', '/stores', {
      name: '粤式茶餐厅',
      supportsDineIn: true,
      menuItems: [{ name: '深井烧鹅', price: 48 }],
    });

    const first = await api<RecommendationShortlistDto>('POST', '/recommendations/shortlist', {
      dinerIds: [diner.data!.id],
      limit: 4,
    });
    expect(first.status).toBe(200);
    expect(first.data?.totalPoolCount).toBe(3);
    expect(first.data?.wrapped).toBe(false);
    const items = first.data!.items;
    expect(items).toHaveLength(3);
    expect(items.map((item) => item.bucket)).toEqual(['RECIPE', 'TAKEOUT', 'DINE_IN']);
    const recipeCard = items.find((item) => item.resultId === rOk.data!.id)!;
    expect(recipeCard.missingTools).toEqual(['空气炸锅']);
    expect(recipeCard.expiringIngredients).toEqual(['牛']);
    expect(items.filter((item) => item.resultId === sDual.data!.id)).toHaveLength(1);
    expect(items.find((item) => item.resultId === sDual.data!.id)?.bucket).toBe('DINE_IN');
    expect(items.find((item) => item.resultId === sTakeout.data!.id)?.bucket).toBe('TAKEOUT');

    // 全部排除时自动回绕防死锁，且 totalPoolCount 仍为排除前总数 3。
    const wrapped = await api<RecommendationShortlistDto>('POST', '/recommendations/shortlist', {
      dinerIds: [diner.data!.id],
      excludeKeys: items.map((item) => item.key),
      limit: 4,
    });
    expect(wrapped.status).toBe(200);
    expect(wrapped.data?.totalPoolCount).toBe(3);
    expect(wrapped.data?.wrapped).toBe(true);
    expect(wrapped.data?.items).toHaveLength(3);
  });

  it('GET /taste-stats 真实聚合本周周一～周日、排行、未尝清单与 1~6 图照片墙，零热量/花费/饱腹感', async () => {
    const rTried = await api<{ id: string }>('POST', '/recipes', {
      name: '番茄炒蛋',
      favorite: true,
    });
    const rUntried = await api<{ id: string }>('POST', '/recipes', {
      name: '糖醋排骨',
      favorite: true,
    });
    const sTried = await api<{ id: string }>('POST', '/stores', {
      name: '巷口面馆',
      supportsDineIn: true,
    });
    const sUntried = await api<{ id: string }>('POST', '/stores', {
      name: '外卖炸鸡',
      supportsTakeout: true,
    });

    // 注册 4 张上传图片并写入 1 条多图 CONFIRMED 打卡 + 1 条探店记录 + 1 条 DRAFT（不应计入）
    const stamp = NOW.toISOString();
    const photos = ['/uploads/p1.webp', '/uploads/p2.webp', '/uploads/p3.webp', '/uploads/p4.webp'];
    await db.withWriteTransaction(async (tx) => {
      for (let i = 0; i < photos.length; i += 1) {
        await tx.run(
          `INSERT INTO "UploadAsset" ("id","filename","storagePath","mimeType","sizeBytes","sha256","createdAt","updatedAt")
           VALUES (?,?,?,?,?,?,?,?)`,
          [
            `u${i}`,
            `p${i + 1}.webp`,
            `p${i + 1}.webp`,
            'image/webp',
            100,
            `${i}`.repeat(64),
            stamp,
            stamp,
          ],
        );
      }
    });

    const homeRec = await api('POST', '/records', {
      recordDate: TODAY,
      mealType: 'LUNCH',
      sourceType: 'HOMEMADE',
      status: 'CONFIRMED',
      photos,
      notes: '香喷喷',
      items: [{ itemType: 'RECIPE', recipeId: rTried.data!.id }],
    });
    expect(homeRec.status).toBe(201);

    const storeRec = await api('POST', '/records', {
      recordDate: '2026-11-23', // 本周一
      mealType: 'DINNER',
      sourceType: 'DINE_IN',
      status: 'CONFIRMED',
      items: [{ itemType: 'STORE', storeId: sTried.data!.id }],
    });
    expect(storeRec.status).toBe(201);

    await api('POST', '/records', {
      recordDate: TODAY,
      mealType: 'BREAKFAST',
      sourceType: 'HOMEMADE',
      status: 'DRAFT',
      items: [{ itemType: 'RECIPE', recipeId: rUntried.data!.id }],
    });

    const statsResp = await api<TasteStatsDto>('GET', '/taste-stats');
    expect(statsResp.status).toBe(200);
    const stats = statsResp.data!;
    expect(stats.weekRange).toEqual({ start: '2026-11-23', end: '2026-11-29' });
    expect(stats.homeCookCount).toBe(1);
    expect(stats.eatOutCount).toBe(1);
    expect(stats.totalMeals).toBe(2);
    expect(stats.triedRecipeCount).toBe(1);
    expect(stats.totalRecipeCount).toBe(2);
    expect(stats.triedStoreCount).toBe(1);
    expect(stats.totalStoreCount).toBe(2);
    expect(stats.topRecipes).toEqual([expect.objectContaining({ id: rTried.data!.id, count: 1 })]);
    expect(stats.topStores).toEqual([expect.objectContaining({ id: sTried.data!.id, count: 1 })]);
    expect(stats.untriedRecipes.map((r) => r.id)).toEqual([rUntried.data!.id]);
    expect(stats.untriedStores.map((s) => s.id)).toEqual([sUntried.data!.id]);
    expect(stats.weekBars).toHaveLength(7);
    expect(stats.weekBars[0]).toMatchObject({
      date: '2026-11-23',
      label: '周一',
      eatOutCount: 1,
      total: 1,
    });
    expect(stats.weekBars[2]).toMatchObject({
      date: TODAY,
      label: '周三',
      isToday: true,
      homeCount: 1,
      total: 1,
    });
    expect(stats.photoRecordCount).toBe(1);
    expect(stats.photoTotalCount).toBe(4);
    expect(stats.photoWall).toHaveLength(1);
    expect(stats.photoWall[0]).toMatchObject({ coverPhoto: '/uploads/p1.webp', photos });

    // 严禁出现卡路里/花费/饱腹感字段。
    const serialized = JSON.stringify(stats);
    expect(serialized).not.toMatch(/calories|satiety|costSummary|totalCost/i);
  });

  it('BACKUP_SCHEMA_VERSION=2：支持 v2 旧备份无损导入 v3，且 v3 备份保留 userOverride 与 6 图无损往返', async () => {
    expect(BACKUP_SCHEMA_VERSION).toBe(2);
    const files = createMemoryUploadsFiles();
    const lists = await api<ShoppingListDto[]>('GET', '/shopping-lists');
    const listId = lists.data![0]!.id;
    const added = await api<ShoppingListDto>('POST', `/shopping-lists/${listId}/items`, {
      version: lists.data![0]!.version,
      ingredientName: '土豆',
      quantity: 3,
      unit: 'PIECE',
      userOverride: true,
    });
    expect(added.status).toBe(200);

    const stamp = NOW.toISOString();
    const sixPhotos = Array.from({ length: 6 }, (_, i) => `/uploads/b${i + 1}.webp`);
    await db.withWriteTransaction(async (tx) => {
      for (let i = 0; i < 6; i += 1) {
        const name = `b${i + 1}.webp`;
        await files.writeFile({ path: name, data: new Uint8Array([1, 2, 3, i]) });
        await tx.run(
          `INSERT INTO "UploadAsset" ("id","filename","storagePath","mimeType","sizeBytes","sha256","createdAt","updatedAt")
           VALUES (?,?,?,?,?,?,?,?)`,
          [`bu${i}`, name, name, 'image/webp', 4, `${i + 1}`.repeat(64), stamp, stamp],
        );
      }
    });
    const rec = await api('POST', '/records', {
      recordDate: TODAY,
      mealType: 'DINNER',
      sourceType: 'HOMEMADE',
      photos: sixPhotos,
      items: [{ itemType: 'CUSTOM', customName: '六图家宴' }],
    });
    expect(rec.status).toBe(201);

    const buildRestoreRequest = (bytes: Uint8Array) => {
      const form = new FormData();
      form.append('file', new Blob([bytes.slice()], { type: 'application/zip' }), 'backup.zip');
      return new Request('https://localhost/api/v1/backups/restore', {
        method: 'POST',
        headers: { 'X-High-Risk-Token': 'ok' },
        body: form,
      });
    };

    // 1. v3 导出 → 恢复到全新 v3 库：保留 userOverride = 1 与 6 图
    const exported = await exportBackup(db, { now: () => NOW, files });
    const v3Bytes = new Uint8Array(await exported.blob.arrayBuffer());
    const db2 = await openDatabase({
      driver: createNodeSqliteDriver({ path: ':memory:' }),
      now: () => NOW,
    });
    const files2 = createMemoryUploadsFiles();
    try {
      await restoreBackup(
        db2,
        buildRestoreRequest(v3Bytes),
        { consumeHighRiskToken: () => undefined, lockPin: async () => undefined },
        { files: files2 },
      );
      const restoredItems = await db2.query<{
        ingredientNameSnapshot: string;
        userOverride: number;
      }>('SELECT "ingredientNameSnapshot","userOverride" FROM "ShoppingListItem"');
      expect(restoredItems).toEqual([{ ingredientNameSnapshot: '土豆', userOverride: 1 }]);
      const restoredPhotos = await db2.query<{ photosJson: string }>(
        'SELECT "photosJson" FROM "MealRecord"',
      );
      expect(JSON.parse(restoredPhotos[0]!.photosJson)).toEqual(sixPhotos);
    } finally {
      await db2.close();
    }

    // 2. 构造 v2 备份 ZIP（剥离 ShoppingListItem.userOverride 列并重算 manifest sha256）→ 导入 v3 库默认 userOverride = 0
    const unpacked = unzipSync(v3Bytes);
    const itemsKey = 'db/ShoppingListItem.json';
    const rawItems = JSON.parse(new TextDecoder().decode(unpacked[itemsKey]!)) as Array<
      Record<string, unknown>
    >;
    const v2Items = rawItems.map((row) => {
      const copy = { ...row };
      delete copy.userOverride;
      return copy;
    });
    const v2ItemsBytes = strToU8(JSON.stringify(v2Items));
    const manifest = JSON.parse(
      new TextDecoder().decode(unpacked['manifest.json']!),
    ) as BackupManifest;
    const v2Manifest: BackupManifest = {
      ...manifest,
      files: {
        ...manifest.files,
        [itemsKey]: {
          size: v2ItemsBytes.byteLength,
          sha256: createHash('sha256').update(v2ItemsBytes).digest('hex'),
        },
      },
    };
    const v2Zip = zipSync({
      ...unpacked,
      [itemsKey]: v2ItemsBytes,
      'manifest.json': strToU8(JSON.stringify(v2Manifest)),
    });
    const db3 = await openDatabase({
      driver: createNodeSqliteDriver({ path: ':memory:' }),
      now: () => NOW,
    });
    const files3 = createMemoryUploadsFiles();
    try {
      await restoreBackup(
        db3,
        buildRestoreRequest(v2Zip),
        { consumeHighRiskToken: () => undefined, lockPin: async () => undefined },
        { files: files3 },
      );
      const restoredItems = await db3.query<{
        ingredientNameSnapshot: string;
        userOverride: number;
      }>('SELECT "ingredientNameSnapshot","userOverride" FROM "ShoppingListItem"');
      expect(restoredItems).toEqual([{ ingredientNameSnapshot: '土豆', userOverride: 0 }]);
    } finally {
      await db3.close();
    }
  });
});
