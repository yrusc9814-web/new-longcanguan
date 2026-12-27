import {
  FREE_UNITS,
  STANDARD_UNITS,
  type AiActionCard,
  type AiFridgeItem,
  type AiRecipeIngredient,
  type AiRecipeStep,
  type AiShoppingItem,
  type AiStoreDish,
  type KitchenIngredientContext,
  type KitchenToolContext,
  type ParsedStreamBuffer,
} from './types.js';

export const ACTION_OPEN = '<<<ACTION_CARD>>>';
export const ACTION_CLOSE = '<<<END_CARD>>>';

const UNIT_ALIAS_MAP: Record<string, string> = {
  g: 'g',
  gram: 'g',
  grams: 'g',
  克: 'g',
  kg: 'kg',
  kilogram: 'kg',
  kilograms: 'kg',
  千克: 'kg',
  公斤: 'kg',
  ml: 'ml',
  milliliter: 'ml',
  milliliters: 'ml',
  毫升: 'ml',
  l: 'L',
  liter: 'L',
  liters: 'L',
  升: 'L',
  piece: '个',
  pieces: '个',
  个: '个',
  box: '盒',
  boxes: '盒',
  盒: '盒',
  bag: '袋',
  bags: '袋',
  袋: '袋',
  pack: '包',
  packs: '包',
  包: '包',
  bottle: '瓶',
  bottles: '瓶',
  瓶: '瓶',
  can: '罐',
  cans: '罐',
  罐: '罐',
  portion: '份',
  portions: '份',
  份: '份',
  适量: '适量',
  少许: '少许',
};

const BACKEND_UNIT_MAP: Record<string, string> = {
  g: 'GRAM',
  kg: 'KILOGRAM',
  ml: 'MILLILITER',
  L: 'LITER',
  个: 'PIECE',
  盒: 'BOX',
  袋: 'BAG',
  包: 'PACK',
  瓶: 'BOTTLE',
  罐: 'CAN',
  份: 'PORTION',
};

export interface CardNormalizeContext {
  readonly ingredients?: readonly KitchenIngredientContext[];
  readonly tools?: readonly KitchenToolContext[];
}

export function makeAiId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

export function cleanText(v: unknown): string {
  return String(v ?? '')
    .replace(/\r\n/g, '\n')
    .trim();
}

export function cleanLine(v: unknown): string {
  return cleanText(v).replace(/\s+/g, ' ').trim();
}

export function toFiniteNumber(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(/[^\d.-]/g, ''));
  return Number.isFinite(n) ? n : null;
}

export function normalizeUnit(raw: unknown): string | null {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  if ((STANDARD_UNITS as readonly string[]).includes(s)) return s;
  if ((FREE_UNITS as readonly string[]).includes(s)) return s;
  return UNIT_ALIAS_MAP[s.toLowerCase()] ?? null;
}

export function toBackendUnitEnum(unit: string | null | undefined): string | null {
  if (!unit) return null;
  const norm = normalizeUnit(unit);
  if (!norm) return null;
  return BACKEND_UNIT_MAP[norm] ?? null;
}

export function isStandardUnit(unit: string | null | undefined): boolean {
  return Boolean(unit && (STANDARD_UNITS as readonly string[]).includes(unit));
}

export function isFreeUnit(unit: string | null | undefined): boolean {
  return Boolean(unit && (FREE_UNITS as readonly string[]).includes(unit));
}

export function normalizeTimerMinutes(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  const rounded = Math.round(n);
  if (rounded < 0 || rounded > 180) return null;
  return rounded;
}

export function validDishPrice(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(String(raw).replace(/[¥￥元\s]/g, ''));
  if (!Number.isFinite(n)) return null;
  if (!Number.isInteger(n) || n < 1 || n > 999) return null;
  return n;
}

export function cleanNotes(raw: unknown): string {
  return cleanText(raw)
    .replace(/^(?:避雷|踩雷|避坑)[：:\s]*/i, '')
    .trim();
}

export function guessShopCategory(name: string): string {
  const s = String(name || '');
  if (/肉|牛|猪|鸡|鸭|鱼|虾|蛋|奶|乳|肠|排骨|培根|火腿/.test(s)) return '肉禽';
  if (/菜|菇|菌|番茄|西红柿|葱|姜|蒜|椒|瓜|豆|笋|藕|萝卜|西兰花|菠菜|芹/.test(s)) return '蔬菜';
  if (/油|盐|糖|酱|醋|酒|料|粉|米|面|味|花椒|八角/.test(s)) return '调味';
  return '其他';
}

export function matchStockId(
  name: string,
  ingredients?: readonly KitchenIngredientContext[],
): string | null {
  const target = cleanLine(name).toLowerCase();
  if (!target || !ingredients?.length) return null;
  const exact = ingredients.filter((x) => cleanLine(x?.name).toLowerCase() === target);
  if (!exact.length) return null;
  const inStock = exact.filter((x) => Number(x.qty) > 0);
  if (inStock.length === 1) return inStock[0]!.id;
  if (exact.length === 1) return exact[0]!.id;
  return inStock.length ? inStock[0]!.id : exact[0]!.id;
}

export function parseIngredientToken(
  token: unknown,
  ctx?: CardNormalizeContext,
): AiRecipeIngredient | null {
  if (token && typeof token === 'object') {
    const rec = token as Record<string, unknown>;
    const name = cleanLine(rec.name ?? rec.ingredient ?? rec.title ?? rec.food ?? '');
    if (!name) return null;
    const rawQty = rec.qty ?? rec.amount ?? rec.quantity;
    const qtyNum = toFiniteNumber(rawQty);
    const rawUnit = rec.unit ?? rec.unitName;
    const rawFree = rec.amountText ?? rec.freeText ?? rec.free ?? '';
    const unitNorm = normalizeUnit(rawUnit);
    const freeNorm = normalizeUnit(rawFree);
    const ingredientId = matchStockId(name, ctx?.ingredients);
    if (isFreeUnit(freeNorm) || isFreeUnit(unitNorm)) {
      const word = isFreeUnit(freeNorm) ? freeNorm : unitNorm;
      return {
        name,
        qty: null,
        unit: null,
        amountText: word === '少许' ? '少许' : '适量',
        ingredientId,
      };
    }
    if (isStandardUnit(unitNorm) && qtyNum !== null && qtyNum > 0) {
      return {
        name,
        qty: Math.round(qtyNum * 100) / 100,
        unit: unitNorm,
        amountText: null,
        ingredientId,
      };
    }
    if (qtyNum !== null && qtyNum > 0) {
      return {
        name,
        qty: Math.round(qtyNum * 100) / 100,
        unit: '份',
        amountText: null,
        ingredientId,
      };
    }
    return { name, qty: null, unit: null, amountText: '适量', ingredientId };
  }

  const s = cleanLine(token).replace(/^\s*(?:[-*•]|\d+[.、)])\s*/, '');
  if (!s) return null;
  const freeTail = s.match(/^(.+?)\s*(适量|少许)\s*$/);
  if (freeTail) {
    const name = (freeTail[1] ?? '').trim();
    return {
      name,
      qty: null,
      unit: null,
      amountText: freeTail[2] === '少许' ? '少许' : '适量',
      ingredientId: matchStockId(name, ctx?.ingredients),
    };
  }
  const m = s.match(/^(.+?)\s*(\d+(?:\.\d+)?)\s*([a-zA-Z\u4e00-\u9fa5]+)$/);
  if (m) {
    const name = (m[1] ?? '').trim();
    const qty = Number(m[2]);
    const unitNorm = normalizeUnit(m[3]);
    const ingredientId = matchStockId(name, ctx?.ingredients);
    if (isFreeUnit(unitNorm)) {
      return {
        name,
        qty: null,
        unit: null,
        amountText: unitNorm === '少许' ? '少许' : '适量',
        ingredientId,
      };
    }
    if (isStandardUnit(unitNorm) && Number.isFinite(qty) && qty > 0) {
      return {
        name,
        qty: Math.round(qty * 100) / 100,
        unit: unitNorm,
        amountText: null,
        ingredientId,
      };
    }
    if (Number.isFinite(qty) && qty > 0) {
      return { name, qty: Math.round(qty * 100) / 100, unit: '份', amountText: null, ingredientId };
    }
  }
  return {
    name: s,
    qty: null,
    unit: null,
    amountText: '适量',
    ingredientId: matchStockId(s, ctx?.ingredients),
  };
}

export function normalizeIngredients(
  list: unknown,
  ctx?: CardNormalizeContext,
): AiRecipeIngredient[] {
  const arr = Array.isArray(list) ? list : list ? [list] : [];
  return arr
    .map((item) => parseIngredientToken(item, ctx))
    .filter((x): x is AiRecipeIngredient => Boolean(x && x.name));
}

export function normalizeSteps(list: unknown): AiRecipeStep[] {
  const arr = Array.isArray(list) ? list : list ? [list] : [];
  const out: AiRecipeStep[] = [];
  for (const raw of arr) {
    let text = '';
    let timer: number | null = null;
    if (raw && typeof raw === 'object') {
      const rec = raw as Record<string, unknown>;
      text = cleanText(rec.text ?? rec.desc ?? rec.content ?? '');
      if (rec.timerMinutes !== null && rec.timerMinutes !== undefined && rec.timerMinutes !== '') {
        timer = normalizeTimerMinutes(rec.timerMinutes);
      } else if (rec.sec !== null && rec.sec !== undefined && rec.sec !== '') {
        const sec = Number(rec.sec);
        if (Number.isFinite(sec) && sec > 0)
          timer = Math.min(180, Math.max(1, Math.round(sec / 60)));
      }
    } else {
      text = cleanText(raw).replace(/^\s*(?:[-*•]|\d+[.、)])\s*/, '');
    }
    if (!text) continue;
    if (timer === null) {
      const tm = text.match(/[（(]?\s*(\d+)\s*分钟\s*[)）]?/);
      if (tm) timer = normalizeTimerMinutes(tm[1]);
    }
    out.push({ text, timerMinutes: timer });
  }
  return out;
}

export function parseDishToken(token: unknown): AiStoreDish | null {
  if (token && typeof token === 'object') {
    const rec = token as Record<string, unknown>;
    let name = cleanLine(rec.name ?? rec.dish ?? rec.title ?? '');
    if (!name) return null;
    let price = validDishPrice(rec.price);
    if (price === null) {
      const inline = name.match(/^(.+?)\s*[¥￥]\s*(\d+(?:\.\d+)?)\s*元?$/);
      if (inline) {
        name = (inline[1] ?? '').trim();
        price = validDishPrice(inline[2]);
      }
    }
    return name ? { name, price } : null;
  }
  const s = cleanLine(token).replace(/^\s*(?:[-*•]|\d+[.、)])\s*/, '');
  if (!s) return null;
  let name = s;
  let price: number | null = null;
  const withSymbol = s.match(/^(.+?)\s*[¥￥]\s*(\d+(?:\.\d+)?)\s*元?$/);
  if (withSymbol) {
    name = (withSymbol[1] ?? '').trim();
    price = validDishPrice(withSymbol[2]);
  } else {
    const m = s.match(/^(.+?)\s+(\d+(?:\.\d+)?)\s*元?$/);
    if (m) {
      name = (m[1] ?? '').trim();
      price = validDishPrice(m[2]);
    } else {
      const tail = s.match(/^(.+?)\s*(\d+)$/);
      if (tail && (tail[1] ?? '').trim().length >= 2) {
        name = (tail[1] ?? '').trim();
        price = validDishPrice(tail[2]);
      }
    }
  }
  return name ? { name, price } : null;
}

export function normalizeDishes(list: unknown): AiStoreDish[] {
  const arr = Array.isArray(list) ? list : list ? [list] : [];
  return arr.map(parseDishToken).filter((x): x is AiStoreDish => Boolean(x && x.name));
}

export function normalizeFridgeItems(list: unknown, ctx?: CardNormalizeContext): AiFridgeItem[] {
  const arr = Array.isArray(list) ? list : list ? [list] : [];
  const out: AiFridgeItem[] = [];
  for (const raw of arr) {
    const ing = parseIngredientToken(raw, ctx);
    if (!ing || !ing.name) continue;
    const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    let qty = ing.qty;
    let unit = ing.unit;
    let amountText = ing.amountText;
    if (qty === null || !unit) {
      qty = 1;
      unit = '份';
      amountText = null;
    }
    let daysLeft = toFiniteNumber(src.daysLeft ?? src.expireDays);
    if (daysLeft === null || daysLeft < 0) daysLeft = 6;
    daysLeft = Math.min(3650, Math.round(daysLeft));
    let totalDays = toFiniteNumber(src.totalDays);
    if (totalDays === null || totalDays < daysLeft) totalDays = Math.max(daysLeft, 7);
    const category = cleanLine(src.category) || guessShopCategory(ing.name);
    out.push({
      name: ing.name,
      qty,
      unit,
      amountText,
      category,
      daysLeft,
      totalDays,
      ingredientId: ing.ingredientId,
    });
  }
  return out;
}

export function normalizeShoppingItems(
  list: unknown,
  ctx?: CardNormalizeContext,
): AiShoppingItem[] {
  const arr = Array.isArray(list) ? list : list ? [list] : [];
  const out: AiShoppingItem[] = [];
  for (const raw of arr) {
    const ing = parseIngredientToken(raw, ctx);
    if (!ing || !ing.name) continue;
    const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const category = cleanLine(src.category) || guessShopCategory(ing.name);
    out.push({
      name: ing.name,
      qty: ing.qty,
      unit: ing.unit,
      amountText: ing.amountText ?? (ing.qty === null ? '适量' : null),
      category,
    });
  }
  return out;
}

export function normalizeCard(
  raw: unknown,
  opts?: { preserveId?: boolean; context?: CardNormalizeContext },
): AiActionCard | null {
  const preserveId = Boolean(opts?.preserveId);
  const ctx = opts?.context;
  let src: unknown = raw;
  if (typeof src === 'string') {
    try {
      src = JSON.parse(src);
    } catch {
      return null;
    }
  }
  if (!src || typeof src !== 'object' || Array.isArray(src)) return null;
  const obj = src as Record<string, unknown>;

  let kindRaw = cleanLine(obj.kind ?? obj.cardType ?? obj.type ?? '').toUpperCase();
  let forcedStoreType = '';
  if (kindRaw === 'TAKEOUT' || kindRaw === '外卖') {
    forcedStoreType = 'TAKEOUT';
    kindRaw = 'STORE';
  } else if (kindRaw === 'DINE_IN' || kindRaw === '堂食') {
    forcedStoreType = 'DINE_IN';
    kindRaw = 'STORE';
  }
  if (kindRaw === '菜谱' || kindRaw === '私房菜谱' || kindRaw === '食谱') kindRaw = 'RECIPE';
  else if (kindRaw === '好店' || kindRaw === '店铺' || kindRaw === '餐厅') kindRaw = 'STORE';
  else if (kindRaw === 'FRIDGE' || kindRaw === '冰箱' || kindRaw === '食材')
    kindRaw = 'FRIDGE_BATCH';
  else if (
    kindRaw === 'SHOPPING' ||
    kindRaw === '待买' ||
    kindRaw === '备料' ||
    kindRaw === '购物'
  ) {
    kindRaw = 'SHOPPING_BATCH';
  }

  const id =
    preserveId && typeof obj.id === 'string' && /^[A-Za-z0-9_-]{3,90}$/.test(obj.id)
      ? obj.id
      : makeAiId('card');

  let card: AiActionCard | null = null;

  if (kindRaw === 'RECIPE') {
    const name = cleanLine(obj.name ?? obj.title ?? '新识别的私房菜') || '新识别的私房菜';
    let minutes = toFiniteNumber(obj.minutes ?? obj.minutesTotal ?? obj.cookingTimeMinutes);
    if (minutes === null || minutes <= 0) minutes = 20;
    minutes = Math.min(600, Math.max(1, Math.round(minutes)));
    const ingredients = normalizeIngredients(obj.ingredients ?? obj.配料 ?? obj.items ?? [], ctx);
    const steps = normalizeSteps(obj.steps ?? obj.步骤 ?? []);
    const toolIds: string[] = [];
    const toolsList = ctx?.tools ?? [];
    const rawTools = Array.isArray(obj.toolIds)
      ? obj.toolIds
      : Array.isArray(obj.tools)
        ? obj.tools
        : [];
    for (const t of rawTools) {
      const key = cleanLine(
        t && typeof t === 'object'
          ? ((t as Record<string, unknown>).id ?? (t as Record<string, unknown>).name)
          : t,
      ).toLowerCase();
      if (!key) continue;
      const hit = toolsList.find(
        (x) => cleanLine(x.id).toLowerCase() === key || cleanLine(x.name).toLowerCase() === key,
      );
      if (hit && !toolIds.includes(hit.id)) toolIds.push(hit.id);
    }
    card = {
      kind: 'RECIPE',
      id,
      name,
      minutes,
      ingredients,
      steps: steps.length ? steps : [{ text: '按步骤烹调出锅。', timerMinutes: null }],
      toolIds,
    };
  } else if (kindRaw === 'STORE') {
    const typeText = cleanLine(
      forcedStoreType ||
        obj.storeType ||
        obj.store_type ||
        obj.channel ||
        (obj.type && /DINE|TAKEOUT|堂食|外卖/i.test(String(obj.type)) ? obj.type : ''),
    ).toUpperCase();
    let storeType: 'TAKEOUT' | 'DINE_IN' = 'TAKEOUT';
    if (typeText.includes('DINE') || typeText.includes('堂食') || typeText.includes('餐厅')) {
      storeType = 'DINE_IN';
    } else if (typeText.includes('TAKEOUT') || typeText.includes('外卖')) {
      storeType = 'TAKEOUT';
    } else if (/堂食|餐厅/.test(String(obj.name ?? obj.title ?? ''))) {
      storeType = 'DINE_IN';
    }
    let name = cleanLine(obj.name ?? obj.title ?? '新识别好店') || '新识别好店';
    name = name.replace(/[·・]?\s*人均\s*[¥￥]?\d+\s*元?/g, '').trim() || '新识别好店';
    let avgPrice = toFiniteNumber(obj.avgPrice ?? obj.price ?? obj.averageCost);
    if (avgPrice === null || avgPrice <= 0) avgPrice = 45;
    avgPrice = Math.min(9999, Math.max(1, Math.round(avgPrice)));
    const dishes = normalizeDishes(obj.dishes ?? obj.menu ?? obj.menuItems ?? obj.招牌菜 ?? []);
    const address = storeType === 'TAKEOUT' ? '' : cleanLine(obj.address ?? '');
    const meta =
      cleanLine(obj.meta ?? obj.delivery ?? obj.deliveryInfo ?? '') ||
      (storeType === 'TAKEOUT' ? '外卖约30分钟' : '堂食 · 新种草');
    const notes = cleanNotes(obj.notes ?? obj.note ?? obj.remark ?? '');
    card = { kind: 'STORE', id, storeType, name, avgPrice, meta, address, notes, dishes };
  } else if (kindRaw === 'FRIDGE_BATCH') {
    const items = normalizeFridgeItems(obj.items ?? obj.ingredients ?? obj.list ?? [], ctx);
    card = {
      kind: 'FRIDGE_BATCH',
      id,
      title: cleanLine(obj.title ?? obj.name ?? '冰箱食材批量') || '冰箱食材批量',
      items,
    };
  } else if (kindRaw === 'SHOPPING_BATCH') {
    const items = normalizeShoppingItems(obj.items ?? obj.ingredients ?? obj.list ?? [], ctx);
    card = {
      kind: 'SHOPPING_BATCH',
      id,
      title: cleanLine(obj.title ?? obj.name ?? '待买备料批量') || '待买备料批量',
      items,
    };
  }

  if (!card) return null;

  if (card.kind === 'FRIDGE_BATCH' || card.kind === 'SHOPPING_BATCH') {
    const len = card.items.length;
    card.selected =
      Array.isArray(obj.selected) && obj.selected.length === len
        ? obj.selected.map(Boolean)
        : card.items.map(() => true);
    if (Array.isArray(obj.committedSelection) && obj.committedSelection.length === len) {
      card.committedSelection = obj.committedSelection.map(Boolean);
    }
    if (Array.isArray(obj.committedIndices)) {
      const valid = Array.from(
        new Set(
          obj.committedIndices.filter(
            (i): i is number => typeof i === 'number' && Number.isInteger(i) && i >= 0 && i < len,
          ),
        ),
      ).sort((a, b) => a - b);
      if (valid.length) card.committedIndices = valid;
    }
  }
  if (obj.committed === true) {
    card.committed = true;
    if (obj.committedSummary !== undefined && obj.committedSummary !== null) {
      card.committedSummary = cleanText(obj.committedSummary);
    }
    if (Array.isArray(obj.committedItemNames)) {
      card.committedItemNames = obj.committedItemNames.map(cleanLine).filter(Boolean);
    }
  }
  return card;
}

export function safeParseJsonLoose(str: unknown): unknown {
  let s = String(str ?? '').trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {
    // fallback slice
  }
  const first = s.indexOf('{');
  const last = s.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try {
      return JSON.parse(s.slice(first, last + 1));
    } catch {
      return null;
    }
  }
  return null;
}

function pushParsedCards(parsed: unknown, out: AiActionCard[], ctx?: CardNormalizeContext): void {
  if (!parsed) return;
  if (Array.isArray(parsed)) {
    for (const item of parsed) pushParsedCards(item, out, ctx);
    return;
  }
  if (typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).cards)) {
    for (const item of (parsed as { cards: unknown[] }).cards) pushParsedCards(item, out, ctx);
    return;
  }
  const card = normalizeCard(parsed, { context: ctx });
  if (card) out.push(card);
}

function partialOpenPrefixLen(text: string): number {
  const max = Math.min(ACTION_OPEN.length - 1, text.length);
  for (let len = max; len >= 1; len -= 1) {
    if (ACTION_OPEN.slice(0, len) === text.slice(text.length - len)) return len;
  }
  return 0;
}

/**
 * 跨 SSE chunk 分隔符缓冲解析器：
 * - 流式态对末尾出现的 ACTION_OPEN 任意前缀暂存不渲染；
 * - 未闭合卡片区间隐藏原始 JSON 并标记 pendingCard = true；
 * - isFinal 态刷出普通前缀文本并解析全部卡片。
 */
export function parseStreamBuffer(
  raw: unknown,
  isFinal: boolean,
  ctx?: CardNormalizeContext,
): ParsedStreamBuffer {
  const s = String(raw ?? '');
  const visible: string[] = [];
  const cards: AiActionCard[] = [];
  let pendingCard = false;
  let pos = 0;

  while (pos <= s.length) {
    const openIdx = s.indexOf(ACTION_OPEN, pos);
    if (openIdx === -1) {
      let tail = s.slice(pos);
      const hold = partialOpenPrefixLen(tail);
      if (hold > 1 || (!isFinal && hold > 0)) {
        tail = tail.slice(0, tail.length - hold);
      }
      if (tail) visible.push(tail);
      break;
    }
    if (openIdx > pos) visible.push(s.slice(pos, openIdx));
    const jsonStart = openIdx + ACTION_OPEN.length;
    const closeIdx = s.indexOf(ACTION_CLOSE, jsonStart);
    if (closeIdx === -1) {
      if (isFinal) {
        const tailJson = s.slice(jsonStart).trim();
        if (tailJson) pushParsedCards(safeParseJsonLoose(tailJson), cards, ctx);
      } else {
        pendingCard = true;
      }
      break;
    }
    const jsonStr = s.slice(jsonStart, closeIdx).trim();
    if (jsonStr) pushParsedCards(safeParseJsonLoose(jsonStr), cards, ctx);
    pos = closeIdx + ACTION_CLOSE.length;
    if (pos >= s.length) break;
  }

  return { text: visible.join(''), cards, pendingCard };
}
