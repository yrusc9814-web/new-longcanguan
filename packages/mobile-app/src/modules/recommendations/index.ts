import type {
  MealType,
  QuantityUnit,
  RecommendationResultDto,
  RecommendationShortlistBucket,
  RecommendationShortlistDto,
  RecommendationShortlistItemDto,
} from '@dafan/shared/types';
import type { DatabaseClient } from '../../db/database.js';
import type { LocalApiRouter } from '../../local-api/router.js';
import { localDate, readObject, sqlBoolean, validationError } from '../common.js';
import {
  forbiddenWordsOf,
  matchesDinerRestrictions,
  type DinerRestrictionTexts,
} from '../diner-rules.js';
import {
  availableQuantity,
  loadStock,
  resolveRecipeIngredientStock,
} from '../inventory/recommend.js';
import { MEAL_TYPES } from '../stores/service.js';

type Source = 'RECIPE' | 'STORE';
type Acquisition = 'DINE_IN' | 'TAKEOUT';
type Candidate = RecommendationResultDto & {
  resultType: Source;
  resultId: string;
  score: number;
  mealRoles?: string[];
};

interface Input {
  mealType?: MealType;
  dinerIds: string[];
  sourceTypes: Source[];
  acquisitionModes: Acquisition[];
  inventoryOnly: boolean;
  favoriteOnly: boolean;
  excludeKeys: string[];
  repeatDays?: number;
}

function list<T extends string>(value: unknown, field: string, allowed?: readonly T[]): T[] {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    value.some((item) => typeof item !== 'string' || (allowed && !allowed.includes(item as T)))
  ) {
    throw validationError(`${field} 无效`);
  }
  return [...new Set(value as T[])];
}

function parseInput(body: Record<string, unknown>): Input {
  if (body.mealType !== undefined && !MEAL_TYPES.includes(body.mealType as MealType))
    throw validationError('mealType 无效');
  for (const field of ['inventoryOnly', 'favoriteOnly', 'allowPurchase']) {
    if (body[field] !== undefined && typeof body[field] !== 'boolean')
      throw validationError(`${field} 必须是布尔值`);
  }
  const repeatDays = body.repeatDays;
  if (
    repeatDays !== undefined &&
    (typeof repeatDays !== 'number' ||
      !Number.isInteger(repeatDays) ||
      repeatDays < 0 ||
      repeatDays > 365)
  ) {
    throw validationError('repeatDays 必须是 0 至 365 的整数');
  }
  return {
    mealType: body.mealType as MealType | undefined,
    dinerIds: list(body.dinerIds, 'dinerIds'),
    sourceTypes:
      body.sourceTypes === undefined
        ? ['RECIPE', 'STORE']
        : list(body.sourceTypes, 'sourceTypes', ['RECIPE', 'STORE']),
    acquisitionModes: list(body.acquisitionModes, 'acquisitionModes', ['DINE_IN', 'TAKEOUT']),
    inventoryOnly: body.inventoryOnly === true,
    favoriteOnly: body.favoriteOnly === true,
    excludeKeys: list(body.excludeKeys, 'excludeKeys'),
    repeatDays,
  };
}

interface RecipeRow {
  id: string;
  name: string;
  imagePath: string | null;
  cookingTimeMinutes: number | null;
  ingredientsText: string | null;
  notes: string | null;
  favorite: boolean | number;
}
interface IngredientRow {
  recipeId: string;
  ingredientId: string | null;
  ingredientNameSnapshot: string;
  quantity: number | null;
  unit: QuantityUnit | null;
  optional: boolean | number;
}
interface RecipeToolRow {
  recipeId: string;
  toolNameSnapshot: string;
  required: boolean | number;
  tool_id: string | null;
  tool_deletedAt: string | null;
  tool_quantity: number | null;
  tool_status: string | null;
}
interface RecipeTagRow {
  recipeId: string;
  name: string;
}
interface StoreMenuItemNameRow {
  storeId: string;
  name: string;
}

function groupBy<T>(rows: T[], keyOf: (row: T) => string) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  return groups;
}

async function recipeCandidates(
  db: DatabaseClient,
  input: Input,
  now: Date,
  words: string[],
  recent: Set<string>,
): Promise<Candidate[]> {
  const today = localDate(now);
  const [rows, ingredients, stock, roles, tags] = await Promise.all([
    db.query<RecipeRow>(
      `SELECT r."id", r."name", r."imagePath", r."cookingTimeMinutes", r."ingredientsText", r."notes", r."favorite"
      FROM "Recipe" r WHERE r."deletedAt" IS NULL AND r."enabledForRecommendation" = 1
       AND (? = 0 OR r."favorite" = 1)
       AND (? IS NULL OR EXISTS (SELECT 1 FROM "RecipeMealType" mt WHERE mt."recipeId" = r."id" AND mt."mealType" = ?))
       AND NOT EXISTS (SELECT 1 FROM "RecipeTool" rt LEFT JOIN "KitchenTool" t ON t."id" = rt."toolId"
        WHERE rt."recipeId" = r."id" AND rt."required" = 1 AND (t."id" IS NULL OR t."deletedAt" IS NOT NULL OR t."quantity" <= 0
          OR upper(COALESCE(t."status", '')) IN ('BROKEN', 'MISSING', 'UNAVAILABLE')))`,
      [input.favoriteOnly, input.mealType ?? null, input.mealType ?? null],
    ),
    db.query<IngredientRow>(`SELECT i.* FROM "RecipeIngredient" i JOIN "Recipe" r ON r."id" = i."recipeId"
      WHERE r."deletedAt" IS NULL AND r."enabledForRecommendation" = 1 ORDER BY i."sortOrder", i.rowid`),
    loadStock(db, today),
    db.query<{ recipeId: string; mealRole: string }>(
      'SELECT "recipeId", "mealRole" FROM "RecipeMealRole" ORDER BY rowid',
    ),
    db.query<RecipeTagRow>(
      `SELECT rt."recipeId", t."name" FROM "RecipeTag" rt JOIN "Tag" t ON t."id" = rt."tagId"
       WHERE t."deletedAt" IS NULL`,
    ),
  ]);
  const ingredientsByRecipe = groupBy(ingredients, (row) => row.recipeId);
  const rolesByRecipe = groupBy(roles, (row) => row.recipeId);
  const tagsByRecipe = groupBy(tags, (row) => row.recipeId);
  return rows.flatMap((row) => {
    const recipeIngredients = ingredientsByRecipe.get(row.id) ?? [];
    const recipeTags = (tagsByRecipe.get(row.id) ?? []).map((entry) => entry.name);
    if (
      matchesDinerRestrictions(
        {
          tags: recipeTags,
          fields: [
            row.name,
            row.ingredientsText,
            row.notes,
            ...recipeIngredients.map((item) => item.ingredientNameSnapshot),
          ],
        },
        words,
      )
    ) {
      return [];
    }
    const missingIngredients = recipeIngredients
      .filter((item) => {
        if (sqlBoolean(item.optional)) return false;
        const { quantity, unit } = item;
        const resolved = resolveRecipeIngredientStock(item, stock.byIngredient, stock.byExactName);
        if (!resolved.ingredientId || quantity === null || unit === null) return true;
        const available = availableQuantity(resolved.batches, unit);
        return !available.convertible || available.quantity < quantity;
      })
      .map((item) => item.ingredientNameSnapshot);
    if (input.inventoryOnly && missingIngredients.length) return [];
    return [
      {
        resultType: 'RECIPE',
        resultId: row.id,
        title: row.name,
        reason: missingIngredients.length
          ? `还缺 ${missingIngredients.length} 种食材`
          : '现有库存可以完成',
        missingIngredients,
        score:
          (sqlBoolean(row.favorite) ? 30 : 0) +
          (missingIngredients.length ? 0 : 25) -
          (recent.has(row.id) ? 40 : 0) +
          (recipeIngredients.length ? 5 : 0),
        mealRoles: (rolesByRecipe.get(row.id) ?? []).map((role) => role.mealRole),
      },
    ];
  });
}

async function storeCandidates(
  db: DatabaseClient,
  input: Input,
  words: string[],
  recent: Set<string>,
): Promise<Candidate[]> {
  const [rows, menuItems] = await Promise.all([
    db.query<{
      id: string;
      name: string;
      cuisine: string | null;
      recommendedDishes: string | null;
      avoidDishes: string | null;
      tagsText: string | null;
      notes: string | null;
      rating: number | null;
      favorite: boolean | number;
    }>(
      `SELECT s."id", s."name", s."cuisine", s."recommendedDishes", s."avoidDishes", s."tagsText", s."notes", s."rating", s."favorite"
       FROM "Store" s WHERE s."deletedAt" IS NULL AND (? = 0 OR s."favorite" = 1)
        AND (? IS NULL OR EXISTS (SELECT 1 FROM "StoreMealType" mt WHERE mt."storeId" = s."id" AND mt."mealType" = ?))
        AND (? = 0 OR (? = 1 AND s."supportsDineIn" = 1) OR (? = 1 AND s."supportsTakeout" = 1))`,
      [
        input.favoriteOnly,
        input.mealType ?? null,
        input.mealType ?? null,
        input.acquisitionModes.length,
        input.acquisitionModes.includes('DINE_IN'),
        input.acquisitionModes.includes('TAKEOUT'),
      ],
    ),
    db.query<StoreMenuItemNameRow>(
      `SELECT "storeId", "name" FROM "StoreMenuItem" ORDER BY "sortOrder" ASC, rowid ASC`,
    ),
  ]);
  const menuByStore = groupBy(menuItems, (row) => row.storeId);
  return rows
    .filter(
      (row) =>
        !matchesDinerRestrictions(
          {
            tags: [row.tagsText],
            fields: [
              row.name,
              row.cuisine,
              row.recommendedDishes,
              row.avoidDishes,
              row.notes,
              ...(menuByStore.get(row.id) ?? []).map((item) => item.name),
            ],
          },
          words,
        ),
    )
    .map((row) => ({
      resultType: 'STORE',
      resultId: row.id,
      title: row.name,
      reason: row.rating == null ? '符合本次用餐条件' : `评分 ${row.rating}`,
      missingIngredients: [],
      score:
        (sqlBoolean(row.favorite) ? 30 : 0) + (row.rating ?? 0) * 4 - (recent.has(row.id) ? 40 : 0),
    }));
}

function weightedCandidate(candidates: Candidate[]) {
  const top = candidates
    .sort((a, b) => b.score - a.score || a.title.localeCompare(b.title))
    .slice(0, 5);
  if (!top.length) return undefined;
  const floor = top.at(-1)!.score;
  const weights = top.map((candidate) => candidate.score - floor + 1);
  let sample = Math.random() * weights.reduce((sum, weight) => sum + weight, 0);
  return top.find((_candidate, index) => (sample -= weights[index]!) < 0) ?? top.at(-1);
}

async function recommend(db: DatabaseClient, input: Input, now: Date) {
  const [setting] =
    input.repeatDays === undefined
      ? await db.query<{ defaultRepeatDays: number }>(
          'SELECT "defaultRepeatDays" FROM "Settings" WHERE "id" = 1',
        )
      : [];
  const repeatDays = input.repeatDays ?? setting?.defaultRepeatDays ?? 0;
  const [diners, recent] = await Promise.all([
    input.dinerIds.length
      ? db.query<DinerRestrictionTexts>(
          `SELECT "allergyText", "tabooText", "dislikesText" FROM "Diner" WHERE "active" = 1 AND "id" IN (SELECT value FROM json_each(?))`,
          [JSON.stringify(input.dinerIds)],
        )
      : [],
    // repeatDays <= 0 表示关闭「近期已吃」扣分：窗口为空，绝不给 -40。
    repeatDays <= 0
      ? []
      : db.query<{ recipeId: string | null; storeId: string | null }>(
          `SELECT DISTINCT i."recipeId", i."storeId"
      FROM "MealRecordItem" i JOIN "MealRecord" m ON m."id" = i."mealRecordId"
      WHERE m."deletedAt" IS NULL AND m."status" = 'CONFIRMED' AND m."recordDate" >= ?`,
          [localDate(now, -repeatDays)],
        ),
  ]);
  const words = forbiddenWordsOf(diners);
  const [recipes, stores] = await Promise.all([
    input.sourceTypes.includes('RECIPE')
      ? recipeCandidates(
          db,
          input,
          now,
          words,
          new Set(recent.flatMap((row) => row.recipeId ?? [])),
        )
      : [],
    input.sourceTypes.includes('STORE')
      ? storeCandidates(db, input, words, new Set(recent.flatMap((row) => row.storeId ?? [])))
      : [],
  ]);
  const candidates = [...recipes, ...stores];
  // DF-07：先按 excludeKeys 过滤候选，再做加权抽样，避免 weightedCandidate 只取 top 5 时漏排。
  // key 兼容 recipe:<id> / store:<id> 与 shortlist 的 RECIPE:<id> / STORE:<id>（前缀大小写不敏感），
  // 按 resultType + resultId 精确匹配，不按 title 猜测。
  const excludeSet = new Set(
    input.excludeKeys.map((key) => {
      const separator = key.indexOf(':');
      if (separator < 0) return key;
      return `${key.slice(0, separator).toUpperCase()}${key.slice(separator)}`;
    }),
  );
  const filtered = candidates.filter(
    (candidate) => !excludeSet.has(`${candidate.resultType}:${candidate.resultId}`),
  );
  const selected = weightedCandidate(filtered);
  return { type: 'SINGLE', candidateCount: filtered.length, results: selected ? [selected] : [] };
}

interface ShortlistInput {
  readonly dinerIds: string[];
  readonly excludeKeys: string[];
  readonly limit: number;
  readonly favoriteOnly: boolean;
  readonly mealType?: MealType;
}

function parseShortlistInput(body: Record<string, unknown>): ShortlistInput {
  if (body.mealType !== undefined && !MEAL_TYPES.includes(body.mealType as MealType)) {
    throw validationError('mealType 无效');
  }
  if (body.favoriteOnly !== undefined && typeof body.favoriteOnly !== 'boolean') {
    throw validationError('favoriteOnly 必须是布尔值');
  }
  const limit = body.limit === undefined ? 4 : body.limit;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 20) {
    throw validationError('limit 必须是 1 至 20 的整数');
  }
  return {
    dinerIds: list(body.dinerIds, 'dinerIds'),
    excludeKeys: list(body.excludeKeys, 'excludeKeys'),
    limit,
    favoriteOnly: body.favoriteOnly === true,
    mealType: body.mealType as MealType | undefined,
  };
}

function sortShortlistItems(
  items: RecommendationShortlistItemDto[],
): RecommendationShortlistItemDto[] {
  return [...items].sort(
    (left, right) =>
      right.score - left.score ||
      left.title.localeCompare(right.title) ||
      left.resultId.localeCompare(right.resultId),
  );
}

function roundRobinPick(
  buckets: Readonly<
    Record<RecommendationShortlistBucket, readonly RecommendationShortlistItemDto[]>
  >,
  limit: number,
  pickedKeys: Set<string>,
): RecommendationShortlistItemDto[] {
  const order: readonly RecommendationShortlistBucket[] = ['RECIPE', 'TAKEOUT', 'DINE_IN'];
  const cursors: Record<RecommendationShortlistBucket, number> = {
    RECIPE: 0,
    TAKEOUT: 0,
    DINE_IN: 0,
  };
  const selected: RecommendationShortlistItemDto[] = [];
  let progressed = true;
  while (selected.length < limit && progressed) {
    progressed = false;
    for (const bucket of order) {
      if (selected.length >= limit) break;
      const pool = buckets[bucket];
      while (cursors[bucket] < pool.length && pickedKeys.has(pool[cursors[bucket]]!.key)) {
        cursors[bucket] += 1;
      }
      if (cursors[bucket] < pool.length) {
        const next = pool[cursors[bucket]]!;
        cursors[bucket] += 1;
        pickedKeys.add(next.key);
        selected.push(next);
        progressed = true;
      }
    }
  }
  return selected;
}

/**
 * v3.0 三足鼎立首屏混搭推荐：`POST /api/v1/recommendations/shortlist`。
 *
 * - 按 `{ RECIPE, TAKEOUT, DINE_IN }` 非空桶均衡混搭，双栖老店只归入 `DINE_IN` 单桶避免重复出卡；
 * - 私房菜接入 `<= 3 天` 临期加分，并将缺失必选厨具透出至 `missingTools`（不再静默隐藏）；
 * - `totalPoolCount` 为排除 `excludeKeys` 前的合格候选总数；`excludeKeys` 耗尽时自动回绕防死锁。
 */
async function shortlist(
  db: DatabaseClient,
  input: ShortlistInput,
  now: Date,
): Promise<RecommendationShortlistDto> {
  const today = localDate(now);
  const in24Hours = localDate(now, 1);
  const in3Days = localDate(now, 3);

  const [setting] = await db.query<{ defaultRepeatDays: number }>(
    'SELECT "defaultRepeatDays" FROM "Settings" WHERE "id" = 1',
  );
  const repeatDays = setting?.defaultRepeatDays ?? 0;

  const [
    diners,
    recent,
    recipeRows,
    recipeIngredients,
    recipeTools,
    recipeTags,
    stock,
    storeRows,
    storeMenuItems,
  ] = await Promise.all([
    input.dinerIds.length
      ? db.query<DinerRestrictionTexts>(
          `SELECT "allergyText", "tabooText", "dislikesText" FROM "Diner"
             WHERE "active" = 1 AND "id" IN (SELECT value FROM json_each(?))`,
          [JSON.stringify(input.dinerIds)],
        )
      : [],
    repeatDays <= 0
      ? []
      : db.query<{ recipeId: string | null; storeId: string | null }>(
          `SELECT DISTINCT i."recipeId", i."storeId"
             FROM "MealRecordItem" i JOIN "MealRecord" m ON m."id" = i."mealRecordId"
             WHERE m."deletedAt" IS NULL AND m."status" = 'CONFIRMED' AND m."recordDate" >= ?`,
          [localDate(now, -repeatDays)],
        ),
    db.query<RecipeRow>(
      `SELECT r."id", r."name", r."imagePath", r."cookingTimeMinutes", r."ingredientsText", r."notes", r."favorite"
         FROM "Recipe" r
         WHERE r."deletedAt" IS NULL AND r."enabledForRecommendation" = 1
           AND (? = 0 OR r."favorite" = 1)
           AND (? IS NULL OR EXISTS (SELECT 1 FROM "RecipeMealType" mt WHERE mt."recipeId" = r."id" AND mt."mealType" = ?))
         ORDER BY r.rowid ASC`,
      [input.favoriteOnly, input.mealType ?? null, input.mealType ?? null],
    ),
    db.query<IngredientRow>(
      `SELECT i.* FROM "RecipeIngredient" i JOIN "Recipe" r ON r."id" = i."recipeId"
         WHERE r."deletedAt" IS NULL AND r."enabledForRecommendation" = 1
         ORDER BY i."sortOrder", i.rowid`,
    ),
    db.query<RecipeToolRow>(
      `SELECT rt."recipeId", rt."toolNameSnapshot", rt."required",
                t."id" AS "tool_id", t."deletedAt" AS "tool_deletedAt",
                t."quantity" AS "tool_quantity", t."status" AS "tool_status"
         FROM "RecipeTool" rt JOIN "Recipe" r ON r."id" = rt."recipeId"
         LEFT JOIN "KitchenTool" t ON t."id" = rt."toolId"
         WHERE r."deletedAt" IS NULL AND r."enabledForRecommendation" = 1
         ORDER BY rt.rowid ASC`,
    ),
    db.query<RecipeTagRow>(
      `SELECT rt."recipeId", t."name" FROM "RecipeTag" rt JOIN "Tag" t ON t."id" = rt."tagId"
         WHERE t."deletedAt" IS NULL`,
    ),
    loadStock(db, today),
    db.query<{
      id: string;
      name: string;
      imagePath: string | null;
      cuisine: string | null;
      recommendedDishes: string | null;
      avoidDishes: string | null;
      tagsText: string | null;
      notes: string | null;
      rating: number | null;
      averageCost: number | null;
      supportsDineIn: boolean | number;
      supportsTakeout: boolean | number;
      favorite: boolean | number;
    }>(
      `SELECT s."id", s."name", s."imagePath", s."cuisine", s."recommendedDishes", s."avoidDishes",
                s."tagsText", s."notes", s."rating", s."averageCost",
                s."supportsDineIn", s."supportsTakeout", s."favorite"
         FROM "Store" s
         WHERE s."deletedAt" IS NULL AND (? = 0 OR s."favorite" = 1)
           AND (? IS NULL OR EXISTS (SELECT 1 FROM "StoreMealType" mt WHERE mt."storeId" = s."id" AND mt."mealType" = ?))
         ORDER BY s.rowid ASC`,
      [input.favoriteOnly, input.mealType ?? null, input.mealType ?? null],
    ),
    db.query<StoreMenuItemNameRow>(
      `SELECT "storeId", "name" FROM "StoreMenuItem" ORDER BY "sortOrder" ASC, rowid ASC`,
    ),
  ]);

  const words = forbiddenWordsOf(diners);
  const recentRecipeIds = new Set(recent.flatMap((row) => row.recipeId ?? []));
  const recentStoreIds = new Set(recent.flatMap((row) => row.storeId ?? []));
  const ingredientsByRecipe = groupBy(recipeIngredients, (row) => row.recipeId);
  const toolsByRecipe = groupBy(recipeTools, (row) => row.recipeId);
  const tagsByRecipe = groupBy(recipeTags, (row) => row.recipeId);
  const menuByStore = groupBy(storeMenuItems, (row) => row.storeId);

  const recipePool: RecommendationShortlistItemDto[] = [];
  for (const row of recipeRows) {
    const items = ingredientsByRecipe.get(row.id) ?? [];
    const tags = (tagsByRecipe.get(row.id) ?? []).map((entry) => entry.name);
    if (
      matchesDinerRestrictions(
        {
          tags,
          fields: [
            row.name,
            row.ingredientsText,
            row.notes,
            ...items.map((item) => item.ingredientNameSnapshot),
          ],
        },
        words,
      )
    ) {
      continue;
    }
    const missingIngredients: string[] = [];
    const expiringIngredients: string[] = [];
    let expiringBoost = 0;
    let structuredCount = 0;
    for (const item of items) {
      if (sqlBoolean(item.optional)) continue;
      const resolved = resolveRecipeIngredientStock(item, stock.byIngredient, stock.byExactName);
      if (item.quantity !== null && item.unit !== null) structuredCount += 1;
      if (!resolved.ingredientId || item.quantity === null || item.unit === null) {
        missingIngredients.push(item.ingredientNameSnapshot);
      } else {
        const available = availableQuantity(resolved.batches, item.unit);
        if (!available.convertible || available.quantity < item.quantity) {
          missingIngredients.push(item.ingredientNameSnapshot);
        }
      }
      if (resolved.batches.length > 0) {
        let bestForItem = 0;
        for (const batch of resolved.batches) {
          if (batch.expiryDate && batch.expiryDate >= today && batch.expiryDate <= in24Hours) {
            bestForItem = Math.max(bestForItem, 60);
          } else if (batch.expiryDate && batch.expiryDate >= today && batch.expiryDate <= in3Days) {
            bestForItem = Math.max(bestForItem, 35);
          }
          if (batch.consumePriority) bestForItem = Math.max(bestForItem, 40);
        }
        if (bestForItem > 0) {
          expiringBoost += bestForItem;
          if (!expiringIngredients.includes(item.ingredientNameSnapshot)) {
            expiringIngredients.push(item.ingredientNameSnapshot);
          }
        }
      }
    }
    const missingTools = (toolsByRecipe.get(row.id) ?? [])
      .filter(
        (link) =>
          sqlBoolean(link.required) &&
          (!link.tool_id ||
            link.tool_deletedAt !== null ||
            (link.tool_quantity ?? 0) <= 0 ||
            ['BROKEN', 'MISSING', 'UNAVAILABLE'].includes((link.tool_status ?? '').toUpperCase())),
      )
      .map((link) => link.toolNameSnapshot);

    const favorite = sqlBoolean(row.favorite);
    const ready = structuredCount > 0 && missingIngredients.length === 0;
    const score =
      expiringBoost +
      (favorite ? 20 : 0) +
      (ready ? 25 : 0) -
      (missingTools.length ? 10 : 0) -
      (recentRecipeIds.has(row.id) ? 30 : 0);

    const reason = expiringIngredients.length
      ? `优先消耗临期：${expiringIngredients.slice(0, 2).join('、')}`
      : missingTools.length
        ? `缺少厨具：${missingTools.slice(0, 2).join('、')}`
        : ready
          ? '冰箱现成食材即可完成'
          : missingIngredients.length
            ? `还缺 ${missingIngredients.length} 种食材`
            : '私房好味推荐';

    recipePool.push({
      key: `RECIPE:${row.id}`,
      bucket: 'RECIPE',
      resultType: 'RECIPE',
      resultId: row.id,
      title: row.name,
      imagePath: row.imagePath,
      favorite,
      score,
      reason,
      cookingTimeMinutes: row.cookingTimeMinutes,
      rating: null,
      averageCost: null,
      missingIngredients,
      missingTools,
      expiringIngredients,
      supportsDineIn: false,
      supportsTakeout: false,
    });
  }

  const takeoutPool: RecommendationShortlistItemDto[] = [];
  const dineInPool: RecommendationShortlistItemDto[] = [];
  for (const row of storeRows) {
    const menuNames = (menuByStore.get(row.id) ?? []).map((item) => item.name);
    if (
      matchesDinerRestrictions(
        {
          tags: [row.tagsText],
          fields: [
            row.name,
            row.cuisine,
            row.recommendedDishes,
            row.avoidDishes,
            row.notes,
            ...menuNames,
          ],
        },
        words,
      )
    ) {
      continue;
    }
    const supportsDineIn = sqlBoolean(row.supportsDineIn);
    const supportsTakeout = sqlBoolean(row.supportsTakeout);
    // 双栖老店统一归入 DINE_IN 单桶，防止同一店铺重复出卡。
    const bucket: RecommendationShortlistBucket = supportsDineIn
      ? 'DINE_IN'
      : supportsTakeout
        ? 'TAKEOUT'
        : 'DINE_IN';
    const favorite = sqlBoolean(row.favorite);
    const score =
      (favorite ? 20 : 0) + (row.rating ?? 0) * 5 - (recentStoreIds.has(row.id) ? 30 : 0);
    const item: RecommendationShortlistItemDto = {
      key: `STORE:${row.id}`,
      bucket,
      resultType: 'STORE',
      resultId: row.id,
      title: row.name,
      imagePath: row.imagePath,
      favorite,
      score,
      reason:
        row.rating != null
          ? `${bucket === 'TAKEOUT' ? '外卖好店' : '堂食餐厅'} · 评分 ${row.rating}`
          : bucket === 'TAKEOUT'
            ? '省心外卖推荐'
            : '堂食探店推荐',
      cookingTimeMinutes: null,
      rating: row.rating,
      averageCost: row.averageCost,
      missingIngredients: [],
      missingTools: [],
      expiringIngredients: [],
      supportsDineIn,
      supportsTakeout,
    };
    if (bucket === 'TAKEOUT') takeoutPool.push(item);
    else dineInPool.push(item);
  }

  const allBuckets: Record<RecommendationShortlistBucket, RecommendationShortlistItemDto[]> = {
    RECIPE: sortShortlistItems(recipePool),
    TAKEOUT: sortShortlistItems(takeoutPool),
    DINE_IN: sortShortlistItems(dineInPool),
  };
  const totalPoolCount =
    allBuckets.RECIPE.length + allBuckets.TAKEOUT.length + allBuckets.DINE_IN.length;
  if (totalPoolCount === 0) {
    return { totalPoolCount: 0, wrapped: false, items: [] };
  }

  const excludeSet = new Set(input.excludeKeys);
  const filteredBuckets: Record<RecommendationShortlistBucket, RecommendationShortlistItemDto[]> = {
    RECIPE: allBuckets.RECIPE.filter((item) => !excludeSet.has(item.key)),
    TAKEOUT: allBuckets.TAKEOUT.filter((item) => !excludeSet.has(item.key)),
    DINE_IN: allBuckets.DINE_IN.filter((item) => !excludeSet.has(item.key)),
  };

  const targetCount = Math.min(input.limit, totalPoolCount);
  const pickedKeys = new Set<string>();
  const items = roundRobinPick(filteredBuckets, targetCount, pickedKeys);
  let wrapped = false;
  if (items.length < targetCount) {
    wrapped = true;
    const extra = roundRobinPick(allBuckets, targetCount - items.length, pickedKeys);
    items.push(...extra);
  }
  return { totalPoolCount, wrapped, items };
}

export function registerRecommendations(
  router: LocalApiRouter,
  getDatabase: () => Promise<DatabaseClient>,
) {
  const now = router.options.now ?? (() => new Date());
  router.register('POST', '/api/v1/recommendations/random', async ({ request }) => {
    const input = parseInput(await readObject(request, true));
    return recommend(await getDatabase(), input, now());
  });
  router.register('POST', '/api/v1/recommendations/shortlist', async ({ request }) => {
    const input = parseShortlistInput(await readObject(request, true));
    return shortlist(await getDatabase(), input, now());
  });
}
