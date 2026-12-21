import type { MealRecordSourceType, MealType } from './domain.js';

/**
 * Google 2.0 统计页真实数据契约（VAN-34）。
 *
 * 原则：所有数值来自数据库真实聚合，nonnull 才参与求和/比例；
 * 无可用数据时返回 null（空态），不用 0 或推定价冒充真实值。
 */

export interface StatisticsCalorieTrendPoint {
  /** 业务日期 YYYY-MM-DD（本地口径，与 MealRecord.recordDate 一致）。 */
  date: string;
  /** 当日已填热量的记录求和；当日没有任何已填值时为 null（不是 0）。 */
  calories: number | null;
  /** 当日 calories 非 null 的记录数，用于区分「无数据」和「真 0」。 */
  recordedCaloriesCount: number;
}

export interface StatisticsCostSummary {
  /** 请求周期内所有 cost 非 null 记录的真实求和；无任何已填值时为 null。 */
  totalCost: number | null;
  takeoutCost: number | null;
  dineInCost: number | null;
  homemadeCost: number | null;
  /** 有效记录中成本非 null 的记录数（真 0 也计入）。 */
  pricedRecordCount: number;
  recordCount: number;
  takeoutRecordCount: number;
  dineInRecordCount: number;
  takeoutPricedCount: number;
  dineInPricedCount: number;
  takeoutPricedRecordCount: number;
  dineInPricedRecordCount: number;
  homemadePricedRecordCount: number;
  homemadeRecordCount: number;
  customRecordCount: number;
}

export type StatisticsSatietyCategory = 'LOW' | 'COMFORTABLE' | 'OVER';

export interface StatisticsSatietyBucket {
  /** 正式档位：3 / 5 / 7 / 8 / 10。 */
  satiety: number;
  count: number;
  category: StatisticsSatietyCategory;
}

export interface StatisticsSatietySummary {
  /** 分母：satiety 非 null 的有效记录数；为 0 时全部百分比为 null。 */
  recordedCount: number;
  /** 全部五个正式档位（未出现的档位 count 为真实 0，不伪造）。 */
  distribution: StatisticsSatietyBucket[];
  lowCount: number;
  comfortableCount: number;
  overCount: number;
  /** 百分比保留 1 位小数；recordedCount 为 0 时为 null。 */
  lowPercent: number | null;
  comfortablePercent: number | null;
  overPercent: number | null;
}

export interface StatisticsDto {
  period: { start: string; end: string };
  totalRecords: number;
  recordedDays: number;
  totalMeals: number;
  sourceBreakdown: Record<string, number>;
  mealTypeDistribution: Record<string, number>;
  newTryCount: number;
  favoriteCount: number;
  averageRating: number | null;
  topRecipes: Array<{ id: string; name: string; count: number }>;
  topStores: Array<{ id: string; name: string; count: number }>;
  trend: Array<{ date: string; count: number }>;
  ingredientConsumption: Array<{
    ingredientId: string | null;
    name: string;
    quantity: number;
    unit: string;
  }>;
  shoppingCompletionRate: number | null;
  /** 请求周期内逐日热量趋势（含无数据日 null）。 */
  calorieTrend: StatisticsCalorieTrendPoint[];
  costSummary: StatisticsCostSummary;
  /** 饱腹感达标分类：3/5 偏少、7/8 舒适、10 过饱。 */
  satietySummary: StatisticsSatietySummary;
}

/** v3.0 美味统计：周一～周日开饭节奏单日柱。 */
export interface TasteStatsWeekBarDto {
  date: string;
  label: string;
  isToday: boolean;
  homeCount: number;
  eatOutCount: number;
  total: number;
}

/** v3.0 美味统计：常做菜谱 / 常吃好店排行项。 */
export interface TasteStatsRankItemDto {
  id: string;
  name: string;
  count: number;
  imagePath: string | null;
  favorite: boolean;
}

/** v3.0 美味统计：未拔草私房菜谱项。 */
export interface TasteStatsUntriedRecipeDto {
  id: string;
  name: string;
  imagePath: string | null;
  cookingTimeMinutes: number | null;
  favorite: boolean;
}

/** v3.0 美味统计：未拔草好店项。 */
export interface TasteStatsUntriedStoreDto {
  id: string;
  name: string;
  imagePath: string | null;
  supportsDineIn: boolean;
  supportsTakeout: boolean;
  favorite: boolean;
}

/** v3.0 美味统计：实拍拍立得照片墙单条记录（支持 1~6 图）。 */
export interface TasteStatsPhotoWallItemDto {
  recordId: string;
  recordDate: string;
  mealType: MealType;
  sourceType: MealRecordSourceType;
  title: string | null;
  notes: string | null;
  coverPhoto: string;
  photos: string[];
  recipeIds: string[];
  storeIds: string[];
}

/** v3.0 全场景美味统计（纯只读聚合，零热量 / 花费 / 饱腹感字段）。 */
export interface TasteStatsDto {
  weekRange: { start: string; end: string };
  homeCookCount: number;
  eatOutCount: number;
  totalMeals: number;
  triedRecipeCount: number;
  totalRecipeCount: number;
  triedStoreCount: number;
  totalStoreCount: number;
  favoriteRecipeCount: number;
  favoriteStoreCount: number;
  favoriteTotalCount: number;
  photoRecordCount: number;
  photoTotalCount: number;
  weekBars: TasteStatsWeekBarDto[];
  topRecipes: TasteStatsRankItemDto[];
  topStores: TasteStatsRankItemDto[];
  untriedRecipes: TasteStatsUntriedRecipeDto[];
  untriedStores: TasteStatsUntriedStoreDto[];
  photoWall: TasteStatsPhotoWallItemDto[];
}

export type RecommendationShortlistBucket = 'RECIPE' | 'TAKEOUT' | 'DINE_IN';

export interface RecommendationShortlistItemDto {
  key: string;
  bucket: RecommendationShortlistBucket;
  resultType: 'RECIPE' | 'STORE';
  resultId: string;
  title: string;
  imagePath: string | null;
  favorite: boolean;
  score: number;
  reason: string;
  cookingTimeMinutes: number | null;
  rating: number | null;
  averageCost: number | null;
  missingIngredients: string[];
  missingTools: string[];
  expiringIngredients: string[];
  supportsDineIn: boolean;
  supportsTakeout: boolean;
}

export interface RecommendationShortlistDto {
  /** 排除 excludeKeys 之前的合格候选总数。 */
  totalPoolCount: number;
  /** 本次是否因 excludeKeys 耗尽候选池而自动回绕。 */
  wrapped: boolean;
  items: RecommendationShortlistItemDto[];
}
