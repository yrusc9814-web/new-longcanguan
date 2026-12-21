import { expect, it } from 'vitest';
import {
  RETAINED_ENDPOINTS,
  RETIRED_ENDPOINTS,
  V3_EXTENSION_ENDPOINTS,
} from '../src/contracts/endpoints.js';
import {
  FREE_MEAL_PLAN_DATE,
  decodeStoreSelection,
  encodeStoreSelection,
  isFreeMealPlanDate,
  mergeStoreSelectionCustomNames,
} from '../src/contracts/meal-plan-v3.js';

it('对照固定提交中裁定剔除的 30 条路由', () => {
  const keys = RETIRED_ENDPOINTS.map(({ method, path }) => `${method} ${path}`);
  expect(keys.sort()).toEqual([
    'DELETE /api/v1/diners/:id',
    'DELETE /api/v1/shopping-lists/:id',
    'DELETE /api/v1/uploads/images/:id',
    'GET /api/v1/calendar',
    'GET /api/v1/deleted-items',
    'GET /api/v1/diners/:id',
    'GET /api/v1/favorites',
    'GET /api/v1/ingredients/:id/logs',
    'GET /api/v1/inventory/logs',
    'GET /api/v1/plans/:id',
    'GET /api/v1/recommendations/history',
    'GET /api/v1/search',
    'GET /api/v1/settings/access-qr',
    'GET /api/v1/stores/candidates',
    'GET /api/v1/tools/:id',
    'POST /api/v1/consumption/confirm-from-recipe',
    'POST /api/v1/consumption/preview-from-recipe',
    'POST /api/v1/deleted-items/:id/restore',
    'POST /api/v1/ingredients/:id/adjust',
    'POST /api/v1/plans/:id/cancel',
    'POST /api/v1/recommendations/:id/accept',
    'POST /api/v1/recommendations/:id/add-to-plan',
    'POST /api/v1/recommendations/:id/added-to-plan',
    'POST /api/v1/recommendations/meal-set',
    'POST /api/v1/records/:id/confirm-consumption',
    'POST /api/v1/records/:id/consumption-preview',
    'POST /api/v1/records/:id/favorite',
    'POST /api/v1/settings/onboarding',
    'POST /api/v1/shopping-lists/generate',
    'PUT /api/v1/shopping-lists/:id',
  ]);
});

it('V3_EXTENSION_ENDPOINTS 独立导出且与 61 保留 / 30 退役基准零冲突', () => {
  expect(RETAINED_ENDPOINTS).toHaveLength(61);
  expect(RETIRED_ENDPOINTS).toHaveLength(30);
  const extKeys = V3_EXTENSION_ENDPOINTS.map(({ method, path }) => `${method} ${path}`);
  expect(extKeys).toEqual(['POST /api/v1/recommendations/shortlist', 'GET /api/v1/taste-stats']);
  const baseline = new Set(
    [...RETAINED_ENDPOINTS, ...RETIRED_ENDPOINTS].map(({ method, path }) => `${method} ${path}`),
  );
  for (const key of extKeys) expect(baseline.has(key)).toBe(false);
});

it('v3 哨兵日与 StoreSelection 编解码支持结构化往返、纯文本回退与招牌菜并集合并', () => {
  expect(isFreeMealPlanDate(FREE_MEAL_PLAN_DATE)).toBe(true);
  expect(isFreeMealPlanDate('2026-12-21')).toBe(false);

  const encoded = encodeStoreSelection({
    channel: 'TAKEOUT',
    pickedDishes: ['深井烧鹅', ' 烧鹅饭 ', '深井烧鹅', ''],
  });
  expect(encoded).toBe('{"v":1,"channel":"TAKEOUT","pickedDishes":["深井烧鹅","烧鹅饭"]}');
  expect(decodeStoreSelection(encoded)).toEqual({
    channel: 'TAKEOUT',
    pickedDishes: ['深井烧鹅', '烧鹅饭'],
    rawText: null,
  });

  // 历史纯文本与异常 JSON 优雅回退，不抛错。
  expect(decodeStoreSelection('经典烤鸭')).toEqual({
    channel: null,
    pickedDishes: ['经典烤鸭'],
    rawText: '经典烤鸭',
  });
  expect(decodeStoreSelection('{broken')).toEqual({
    channel: null,
    pickedDishes: ['{broken'],
    rawText: '{broken',
  });

  // 合并同店招牌菜去重并集。
  const merged = mergeStoreSelectionCustomNames(
    encodeStoreSelection({ channel: 'DINE_IN', pickedDishes: ['烧鹅'] }),
    encodeStoreSelection({ channel: 'TAKEOUT', pickedDishes: ['烧鹅', '叉烧'] }),
  );
  expect(decodeStoreSelection(merged)).toEqual({
    channel: 'DINE_IN',
    pickedDishes: ['烧鹅', '叉烧'],
    rawText: null,
  });
});
