/**
 * v3.0 自由待吃餐单哨兵与店铺多道招牌菜编解码契约。
 *
 * - 未指定时间的「待吃餐单」固定占用哨兵槽位 `(planDate = '9999-12-31', mealType = 'DINNER')`，
 *   与真实日历日永不冲突且绝不触发本地定时提醒；
 * - `STORE` 类型项在 `storeId` 非空时，将所勾选招牌菜与渠道元数据编码进既有 `customName` 列
 *   （`<= 1000` 字符），零 DDL 改动实现端云无损同步，并兼容旧纯文本优雅回退。
 */

export const FREE_MEAL_PLAN_DATE = '9999-12-31' as const;
export const FREE_MEAL_PLAN_MEAL_TYPE = 'DINNER' as const;
export const STORE_SELECTION_MAX_LENGTH = 1_000 as const;

export type StoreSelectionChannel = 'DINE_IN' | 'TAKEOUT';

export interface StoreSelectionPayload {
  readonly v: 1;
  readonly channel?: StoreSelectionChannel;
  readonly pickedDishes: readonly string[];
}

export interface DecodedStoreSelection {
  readonly channel: StoreSelectionChannel | null;
  readonly pickedDishes: string[];
  readonly rawText: string | null;
}

export function isFreeMealPlanDate(planDate: string | null | undefined): boolean {
  return typeof planDate === 'string' && planDate.trim() === FREE_MEAL_PLAN_DATE;
}

function normalizePickedDishes(dishes: readonly string[] | undefined): string[] {
  if (!dishes?.length) return [];
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const dish of dishes) {
    if (typeof dish !== 'string') continue;
    const trimmed = dish.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    unique.push(trimmed);
  }
  return unique;
}

function isStoreSelectionChannel(value: unknown): value is StoreSelectionChannel {
  return value === 'DINE_IN' || value === 'TAKEOUT';
}

/** 将店铺渠道与勾选招牌菜编码为 versioned JSON；均为空时返回 null。 */
export function encodeStoreSelection(input: {
  readonly channel?: StoreSelectionChannel | null;
  readonly pickedDishes?: readonly string[];
}): string | null {
  const channel = isStoreSelectionChannel(input.channel) ? input.channel : undefined;
  const pickedDishes = normalizePickedDishes(input.pickedDishes);
  if (!channel && pickedDishes.length === 0) return null;
  const payload: StoreSelectionPayload = {
    v: 1,
    ...(channel ? { channel } : {}),
    pickedDishes,
  };
  const encoded = JSON.stringify(payload);
  if (encoded.length > STORE_SELECTION_MAX_LENGTH) {
    throw new Error(`店铺招牌菜选择编码不能超过 ${STORE_SELECTION_MAX_LENGTH} 个字符`);
  }
  return encoded;
}

/** 解码 `STORE` 项的 `customName`；非 versioned JSON 历史文本按纯文本优雅回退，绝不抛错。 */
export function decodeStoreSelection(customName: string | null | undefined): DecodedStoreSelection {
  if (typeof customName !== 'string') {
    return { channel: null, pickedDishes: [], rawText: null };
  }
  const trimmed = customName.trim();
  if (!trimmed) {
    return { channel: null, pickedDishes: [], rawText: null };
  }
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Partial<StoreSelectionPayload> | null;
      if (
        parsed &&
        typeof parsed === 'object' &&
        parsed.v === 1 &&
        Array.isArray(parsed.pickedDishes)
      ) {
        const channel = isStoreSelectionChannel(parsed.channel) ? parsed.channel : null;
        const pickedDishes = normalizePickedDishes(
          parsed.pickedDishes.filter((entry): entry is string => typeof entry === 'string'),
        );
        return { channel, pickedDishes, rawText: null };
      }
    } catch {
      // 非法 JSON 回退为纯文本，保证历史数据与跨端读取零崩溃。
    }
  }
  return { channel: null, pickedDishes: [trimmed], rawText: trimmed };
}

/** 合并同店铺两条计划项的招牌菜选择（保留目标渠道优先、菜品去重并集）。 */
export function mergeStoreSelectionCustomNames(
  targetCustomName: string | null,
  incomingCustomName: string | null,
): string | null {
  const left = targetCustomName?.trim() || null;
  const right = incomingCustomName?.trim() || null;
  if (!left) return right;
  if (!right) return left;
  if (left === right) return left;
  const targetDecoded = decodeStoreSelection(left);
  const incomingDecoded = decodeStoreSelection(right);
  const channel = targetDecoded.channel ?? incomingDecoded.channel;
  const pickedDishes = normalizePickedDishes([
    ...targetDecoded.pickedDishes,
    ...incomingDecoded.pickedDishes,
  ]);
  try {
    return encodeStoreSelection({ channel, pickedDishes });
  } catch {
    return left;
  }
}
