export const STANDARD_UNITS = [
  'g',
  'kg',
  'ml',
  'L',
  '个',
  '盒',
  '袋',
  '包',
  '瓶',
  '罐',
  '份',
] as const;

export const FREE_UNITS = ['适量', '少许'] as const;

export type StandardUnit = (typeof STANDARD_UNITS)[number];
export type FreeUnit = (typeof FREE_UNITS)[number];

export interface AiConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  fetchedModels: string[];
}

export interface KitchenIngredientContext {
  id: string;
  name: string;
  qty: number;
  unit?: string | null;
  amountText?: string | null;
  daysLeft?: number | null;
  category?: string | null;
}

export interface KitchenToolContext {
  id: string;
  name: string;
  owned: boolean;
}

export interface KitchenDinerContext {
  id: string;
  name: string;
  active: boolean;
  avoid: string[];
}

export interface KitchenStoreContext {
  id: string;
  name: string;
  type: 'TAKEOUT' | 'DINE_IN';
  fav?: boolean;
  avgPrice?: number | null;
  notes?: string | null;
  allergens?: string[];
  dishes?: Array<{ name: string; price?: number | null }>;
}

export interface KitchenContext {
  inStock: KitchenIngredientContext[];
  expiring: KitchenIngredientContext[];
  ownedTools: KitchenToolContext[];
  avoid: string[];
  ingredients: KitchenIngredientContext[];
  tools: KitchenToolContext[];
  diners: KitchenDinerContext[];
  stores: KitchenStoreContext[];
}

export interface AiRecipeIngredient {
  name: string;
  qty: number | null;
  unit: string | null;
  amountText: string | null;
  ingredientId: string | null;
}

export interface AiRecipeStep {
  text: string;
  timerMinutes: number | null;
}

export interface AiStoreDish {
  name: string;
  price: number | null;
}

export interface AiFridgeItem {
  name: string;
  qty: number;
  unit: string;
  amountText: string | null;
  category: string;
  daysLeft: number;
  totalDays: number;
  ingredientId: string | null;
}

export interface AiShoppingItem {
  name: string;
  qty: number | null;
  unit: string | null;
  amountText: string | null;
  category: string;
}

interface AiCardBase {
  id: string;
  committed?: boolean;
  committedSummary?: string;
  committedSelection?: boolean[];
  committedItemNames?: string[];
}

export interface AiRecipeCard extends AiCardBase {
  kind: 'RECIPE';
  name: string;
  minutes: number;
  ingredients: AiRecipeIngredient[];
  steps: AiRecipeStep[];
  toolIds: string[];
}

export interface AiStoreCard extends AiCardBase {
  kind: 'STORE';
  storeType: 'TAKEOUT' | 'DINE_IN';
  name: string;
  avgPrice: number;
  meta: string;
  address: string;
  notes: string;
  dishes: AiStoreDish[];
}

export interface AiFridgeBatchCard extends AiCardBase {
  kind: 'FRIDGE_BATCH';
  title: string;
  items: AiFridgeItem[];
  selected?: boolean[];
  committedIndices?: number[];
}

export interface AiShoppingBatchCard extends AiCardBase {
  kind: 'SHOPPING_BATCH';
  title: string;
  items: AiShoppingItem[];
  selected?: boolean[];
  committedIndices?: number[];
}

export type AiActionCard = AiRecipeCard | AiStoreCard | AiFridgeBatchCard | AiShoppingBatchCard;

export interface ParsedStreamBuffer {
  text: string;
  cards: AiActionCard[];
  pendingCard: boolean;
}

export interface AiChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  ts: number;
  hasImage?: boolean;
  imageThumb?: string;
  stopped?: boolean;
  cards?: AiActionCard[];
}

export interface AiChatConversation {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: AiChatMessage[];
}

export interface FetchModelsResult {
  ok: boolean;
  aborted?: boolean;
  models: string[];
  total: number;
  filtered: boolean;
  ms: number;
  message: string;
}

export interface TestConnectionResult {
  ok: boolean;
  status: number;
  ms: number;
  message: string;
  sample?: string;
}
