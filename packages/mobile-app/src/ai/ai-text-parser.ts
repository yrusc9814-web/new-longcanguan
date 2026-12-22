import {
  cleanText,
  normalizeCard,
  normalizeDishes,
  normalizeIngredients,
  normalizeSteps,
  parseIngredientToken,
  type CardNormalizeContext,
} from './ai-cards.js';
import type { AiActionCard, AiRecipeCard, AiRecipeIngredient, AiStoreCard } from './types.js';

export function splitLines(text: unknown): string[] {
  return String(text ?? '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

export function stripListMarker(line: string): string {
  return String(line || '')
    .replace(/^\s*(?:[-*•]|\d+[.、)])\s*/, '')
    .trim();
}

export function extractMinutes(text: string, fallback: number | null): number | null {
  const m = String(text || '').match(/(\d+)\s*分钟/);
  if (!m) return fallback;
  const n = Number(m[1]);
  return Number.isFinite(n) ? Math.min(600, Math.max(1, Math.round(n))) : fallback;
}

export function matchToolIdsFromText(text: string, ctx?: CardNormalizeContext): string[] {
  const toolsList = ctx?.tools ?? [];
  const out: string[] = [];
  for (const t of toolsList) {
    if (t && t.name && String(text || '').includes(t.name) && !out.includes(t.id)) {
      out.push(t.id);
    }
  }
  return out;
}

export function parseRecipeFromText(text: string, ctx?: CardNormalizeContext): AiRecipeCard | null {
  const lines = splitLines(text);
  if (!lines.length) return null;
  const ingIdx = lines.findIndex((l) => /^(?:食材|配料|原料)[：:]/.test(l));
  let titleLine = '';
  if (ingIdx > 0) {
    for (let i = ingIdx - 1; i >= 0; i -= 1) {
      if (!/^(?:请|帮我|把|将|整理|菜谱|以下|根据)/.test(lines[i]!)) {
        titleLine = lines[i]!;
        break;
      }
    }
  }
  if (!titleLine) {
    titleLine = lines.find((l) => !/^(?:请|帮我|把|将|整理|菜谱|以下)/.test(l)) ?? lines[0]!;
  }
  titleLine = titleLine.replace(/^菜名[：:]\s*/, '');
  const minutes = extractMinutes(titleLine, null);
  const name =
    titleLine
      .replace(/[（(]?\s*\d+\s*分钟\s*[)）]?/g, '')
      .replace(/[·・]\s*$/, '')
      .trim() || '新识别的私房菜';

  let ingText = '';
  if (ingIdx !== -1) {
    ingText = lines[ingIdx]!.replace(/^(?:食材|配料|原料)[：:]\s*/, '');
    for (let i = ingIdx + 1; i < lines.length; i += 1) {
      const l = lines[i]!;
      if (/^(?:步骤|做法)[：:]/.test(l) || /^\d+[.、)]/.test(l)) break;
      if (/^(?:请|帮我|整理)/.test(l)) break;
      ingText += `、${l}`;
    }
  }
  const ingredients = normalizeIngredients(
    ingText
      .split(/[、，,；;]/)
      .map((x) => x.trim())
      .filter(Boolean),
    ctx,
  );

  const stepsRaw: string[] = [];
  for (const line of lines) {
    const l = stripListMarker(line);
    if (/^(?:步骤|做法)[：:]/.test(l)) {
      const rest = l.replace(/^(?:步骤|做法)[：:]\s*/, '');
      if (rest) stepsRaw.push(rest);
    } else if (/^\d+[.、)]/.test(line)) {
      stepsRaw.push(l);
    }
  }
  const steps = normalizeSteps(stepsRaw);
  const toolIds = matchToolIdsFromText(text, ctx);

  const card = normalizeCard(
    {
      kind: 'RECIPE',
      name,
      minutes: minutes ?? 20,
      ingredients,
      steps: steps.length ? steps : [{ text: '按步骤烹调出锅。', timerMinutes: null }],
      toolIds,
    },
    { context: ctx },
  );
  return card && card.kind === 'RECIPE' ? card : null;
}

export function parseStoreFromBlock(
  block: string,
  forcedType: '' | 'TAKEOUT' | 'DINE_IN',
  ctx?: CardNormalizeContext,
): AiStoreCard | null {
  const lines = splitLines(block);
  if (!lines.length) return null;
  const all = lines.join('\n');
  let storeType: 'TAKEOUT' | 'DINE_IN' = 'TAKEOUT';
  if (forcedType === 'TAKEOUT' || forcedType === 'DINE_IN') storeType = forcedType;
  else if (/【外卖】|^外卖[：:]/m.test(all)) storeType = 'TAKEOUT';
  else if (/【堂食】|【餐厅】|^堂食[：:]|^餐厅[：:]/m.test(all)) storeType = 'DINE_IN';
  else if (/外卖|配送|骑手|起送/.test(all)) storeType = 'TAKEOUT';
  else if (/堂食|餐厅|门店/.test(all)) storeType = 'DINE_IN';
  else if (/地址/.test(all)) storeType = 'DINE_IN';

  let first = lines[0]!;
  if (/^(?:请|帮我|把|将|建|整理|生成)/.test(first) && lines.length > 1) {
    first = lines.find((l) => /【|人均|必点|招牌|地址|配送/.test(l)) ?? lines[1]!;
  }
  const avgM = all.match(/人均\s*[¥￥]?(\d+)/);
  const name =
    first
      .replace(/【[^】]*】/g, '')
      .replace(/[·・]?\s*人均\s*[¥￥]?\d+\s*元?/g, '')
      .replace(/^(?:外卖|堂食|餐厅)[：:\s]*/, '')
      .trim() || '新识别好店';

  let address = '';
  let meta = '';
  const dishTexts: string[] = [];
  let notesRaw = '';

  for (const l of lines) {
    const addrM = l.match(/^地址[：:]\s*(.+)$/);
    if (addrM) address = addrM[1]!.trim();
    const metaM = l.match(/^(?:配送|外卖)[：:]\s*(.+)$/);
    if (metaM && !meta) meta = metaM[1]!.trim();
    if (/^(?:必点|招牌|推荐)[：:]/.test(l)) {
      dishTexts.push(l.replace(/^(?:必点|招牌|推荐)[：:]\s*/, ''));
    }
    const noteM = l.match(/^(?:备注|避雷|踩雷)[：:]\s*(.+)$/);
    if (noteM) notesRaw = noteM[1]!.trim();
  }
  if (!meta) meta = storeType === 'TAKEOUT' ? '外卖约30分钟' : '堂食 · 新种草';

  let dishes = normalizeDishes(
    dishTexts
      .join('、')
      .split(/[、，,；;]/)
      .map((x) => x.trim())
      .filter(Boolean),
  );
  if (!dishes.length) {
    const inlineDish = lines.find((l) => /[¥￥]/.test(l) && !/人均/.test(l));
    if (inlineDish) {
      dishes = normalizeDishes(
        inlineDish
          .replace(/^(?:必点|招牌|推荐)[：:]\s*/, '')
          .split(/[、，,；;]/)
          .map((x) => x.trim())
          .filter(Boolean),
      );
    }
  }

  const card = normalizeCard(
    {
      kind: 'STORE',
      storeType,
      name,
      avgPrice: avgM ? Number(avgM[1]) : 45,
      meta,
      address: storeType === 'DINE_IN' ? address : '',
      notes: notesRaw,
      dishes,
    },
    { context: ctx },
  );
  return card && card.kind === 'STORE' ? card : null;
}

export function splitStoreBlocks(text: string): string[] {
  const lines = splitLines(text);
  const starts: number[] = [];
  lines.forEach((line, idx) => {
    if (/^【(?:外卖|堂食|餐厅)】/.test(line) || /^(?:外卖|堂食)[：:]/.test(line)) starts.push(idx);
  });
  if (starts.length > 1) {
    return starts.map((start, i) => {
      const end = i + 1 < starts.length ? starts[i + 1]! : lines.length;
      return lines.slice(start, end).join('\n');
    });
  }
  return [text];
}

function cleanItemToken(tok: string): string {
  let t = stripListMarker(tok);
  t = t.replace(/^(?:食材|配料|待买|备料|冰箱食材|冰箱|购物清单|清单)[：:]\s*/, '');
  t = t.replace(/^(?:把|将)\s*/, '');
  t = t.replace(
    /\s*(?:放进冰箱|存入冰箱|放入冰箱|加入待买清单|加入待买|加入备料清单|加入备料|入库)\s*$/,
    '',
  );
  return t.trim();
}

export function parseBatchItems(
  text: string,
  kind: 'FRIDGE_BATCH' | 'SHOPPING_BATCH',
  ctx?: CardNormalizeContext,
): AiRecipeIngredient[] {
  const lines = splitLines(text);
  const collected: string[] = [];
  let active: 'match' | 'other' | null = null;
  for (const line of lines) {
    const colonIdx = Math.max(line.indexOf('：'), line.indexOf(':'));
    const hasColon = colonIdx !== -1;
    const isShopping = /待买|备料/.test(line);
    const isFridge = /冰箱|食材/.test(line) && !isShopping;
    if (hasColon && (isShopping || isFridge)) {
      active = (kind === 'SHOPPING_BATCH' ? isShopping : isFridge) ? 'match' : 'other';
      const after = line.slice(colonIdx + 1);
      if (active === 'match') collected.push(after);
      continue;
    }
    if (active === 'match') collected.push(line);
  }
  let raw = collected.join('\n');
  if (!raw.trim()) {
    raw = lines.filter((l) => !/^(?:请|帮我|把|将)/.test(l)).join('\n');
  }
  const tokens = raw
    .split(/[\n、，,;；]+/)
    .map(cleanItemToken)
    .filter(Boolean);
  const items: AiRecipeIngredient[] = [];
  for (const tok of tokens) {
    if (/^(?:请|帮我|整理|入库|生成|卡片|清单|食材|待买|备料|冰箱|以下|这些|批量)/.test(tok))
      continue;
    if (/帮我|入库|生成卡片|整理成|菜谱|好店/.test(tok)) continue;
    if (tok.length > 24) continue;
    const ing = parseIngredientToken(tok, ctx);
    if (ing && ing.name && ing.name.length <= 18) items.push(ing);
  }
  return items;
}

export function localParseForForm(
  mode: 'RECIPE' | 'TAKEOUT' | 'DINE_IN' | 'STORE',
  rawText: string,
  ctx?: CardNormalizeContext,
): AiActionCard | null {
  const text = cleanText(rawText);
  if (!text) return null;
  if (mode === 'RECIPE') {
    const card = parseRecipeFromText(text, ctx);
    if (!card || (!card.name && !card.ingredients.length && !card.steps.length)) return null;
    return card;
  }
  let forced: '' | 'TAKEOUT' | 'DINE_IN' = '';
  if (mode === 'TAKEOUT' || mode === 'DINE_IN') forced = mode;
  else if (/堂食|餐厅/.test(text)) forced = 'DINE_IN';
  else if (/外卖|配送|起送/.test(text)) forced = 'TAKEOUT';
  return parseStoreFromBlock(text, forced, ctx);
}
