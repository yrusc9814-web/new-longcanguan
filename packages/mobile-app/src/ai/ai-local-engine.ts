import { ACTION_CLOSE, ACTION_OPEN, cleanText, isStandardUnit, normalizeCard } from './ai-cards.js';
import {
  parseBatchItems,
  parseRecipeFromText,
  parseStoreFromBlock,
  splitStoreBlocks,
} from './ai-text-parser.js';
import type { AiActionCard, KitchenContext, KitchenIngredientContext } from './types.js';

function isAvoidedName(name: string, avoid: readonly string[]): boolean {
  const s = String(name || '').toLowerCase();
  return avoid.some((w) => w && s.includes(w.toLowerCase()));
}

function buildContextRecipe(
  ctx: KitchenContext,
  opts?: { pool?: KitchenIngredientContext[]; prefix?: string },
): Record<string, unknown> {
  const avoid = ctx.avoid || [];
  const safePool = (list?: KitchenIngredientContext[]) =>
    (Array.isArray(list) ? list : []).filter((x) => x && !isAvoidedName(x.name, avoid));

  let pool = safePool(opts?.pool);
  if (!pool.length) pool = safePool(ctx.expiring);
  if (!pool.length) pool = safePool(ctx.inStock);
  if (!pool.length) pool = (ctx.inStock || []).filter(Boolean);

  const picked = pool.slice(0, 3);
  const main = picked[0] ?? { name: '时蔬', qty: 200, unit: 'g' };
  const mainName = String(main.name || '时蔬');
  const ownedTool = ctx.ownedTools[0] ?? null;
  const toolName = String(ownedTool?.name || '家常锅具');
  const ingredients: Array<Record<string, unknown>> = picked.map((x, idx) => {
    const qty = Number(x.qty) > 0 ? Math.max(1, Math.min(Number(x.qty), idx === 0 ? 200 : 150)) : 1;
    const unit = isStandardUnit(x.unit) ? x.unit! : 'g';
    return { name: String(x.name || '未命名食材'), qty, unit };
  });
  if (!ingredients.some((i) => /葱|姜|蒜/.test(String(i.name)))) {
    ingredients.push({ name: '蒜末', qty: null, unit: null, amountText: '少许' });
  }
  const prefix = opts?.prefix || '临期清冰箱';
  const name = `${prefix}·${mainName}${/牛|猪|鸡|鸭|鱼|虾/.test(mainName) ? '快手小炒' : '暖锅'}`;
  return {
    kind: 'RECIPE',
    name,
    minutes: 20,
    ingredients,
    steps: [
      {
        text: `把${picked.map((x) => String(x.name || '食材')).join('、') || '食材'}洗净切好，蒜末备好。`,
        timerMinutes: 2,
      },
      { text: `用${toolName}热锅爆香蒜末，下主料翻炒出香味。`, timerMinutes: 3 },
      { text: '加少量清水或高汤焖煮收汁，调味后出锅。', timerMinutes: 5 },
    ],
    toolIds: ownedTool ? [ownedTool.id] : [],
  };
}

export function buildLocalReply(opts: {
  currentText?: string;
  currentImageDataUrl?: string | null;
  context: KitchenContext;
}): string {
  const ctx = opts.context;
  const text = cleanText(opts.currentText);
  const hasImage = Boolean(opts.currentImageDataUrl);
  const avoid = ctx.avoid || [];
  const avoidText = avoid.length ? avoid.slice(0, 8).join('、') : '';
  const cards: AiActionCard[] = [];
  let reply = '';
  const cardCtx = { ingredients: ctx.ingredients, tools: ctx.tools };

  const hasRecipeHint =
    /菜谱|食谱|做法|步骤/.test(text) ||
    (/食材[：:]/.test(text) && /步骤[：:]|\d+[.、)]\s*/.test(text));
  const hasStoreHint =
    /好店|外卖|堂食|餐厅|店铺|探店|人均|必点|招牌/.test(text) &&
    /【|人均|必点|招牌|地址|配送|外卖|堂食/.test(text);

  const hasBatchIntent =
    /批量|多项|待买|入库|放进冰箱|放入冰箱|加入冰箱|备料清单|食材清单|整理成清单/.test(text);
  const hasQuantityList = /\d+\s*(?:g|kg|ml|L|个|盒|袋|包|瓶|罐|份)/i.test(text);
  const hasBatchHint = hasBatchIntent && hasQuantityList;

  const wantsExpiring = /临期|先消耗|快过期|清库存|凑菜/.test(text);
  const wantsInStock =
    /冰箱(里|中)?(现成|能做|有什么|有啥|还有)|现成(能|可以)做|在库(食材)?(能|可以)做/.test(text);
  const wantsTonight = /今晚(吃|做)什么|今晚吃啥|晚上吃(什么|啥)/.test(text);
  const recommendKind = wantsExpiring
    ? 'expiring'
    : wantsInStock
      ? 'instock'
      : wantsTonight
        ? 'tonight'
        : '';

  if (hasStoreHint && !hasRecipeHint) {
    const blocks = splitStoreBlocks(text);
    for (const block of blocks) {
      if (!/【|人均|必点|招牌|地址|配送|外卖|堂食/.test(block)) continue;
      const c = parseStoreFromBlock(block, '', cardCtx);
      if (
        c &&
        c.name &&
        c.name !== '新识别好店' &&
        !/^(?:请|帮我|帮忙|把|将|整理|生成|建|找|推荐)/.test(c.name)
      ) {
        cards.push(c);
      }
    }
    reply = cards.length
      ? `已把 ${cards.length} 家好店整理成卡片，核对后可以点卡片上的按钮一键存入。`
      : '这段内容里还没认出完整的好店信息，可以再补充一下店名、人均、招牌菜或地址，我再帮你整理成卡片。';
  } else if (hasRecipeHint) {
    const card = parseRecipeFromText(text, cardCtx);
    const hasRealSteps = Boolean(
      card?.steps?.some((s) => s && s.text && s.text !== '按步骤烹调出锅。'),
    );
    if (card && card.name !== '新识别的私房菜' && (card.ingredients.length || hasRealSteps)) {
      cards.push(card);
      reply = '配料和步骤都整理好了，核对后可以存入私房菜谱。';
    } else {
      reply =
        '这段内容里还没认出菜名、配料或步骤，可以再补充一下菜名、食材和做法，我再帮你整理成菜谱卡片。';
    }
  } else if (recommendKind && !hasBatchIntent) {
    if (recommendKind === 'expiring') {
      const expSafe = ctx.expiring.filter((x) => x && !isAvoidedName(x.name, avoid));
      const expList = expSafe.map(
        (x) => `${String(x.name || '未命名食材')}（剩${x.daysLeft ?? '?'}天）`,
      );
      const avoidNote = avoid.length ? `同餐忌口「${avoidText}」已经避开。` : '';
      if (!ctx.expiring.length) {
        const card = normalizeCard(buildContextRecipe(ctx, { prefix: '家常快手' }), {
          context: cardCtx,
        });
        if (ctx.inStock.length && card) cards.push(card);
        reply = `冰箱里暂时没有 3 天内临期的食材。${avoidNote}想做的话我可以从在库食材里帮你配一道「${card && card.kind === 'RECIPE' ? card.name : '家常快手菜'}」。`;
      } else if (!expSafe.length) {
        reply = `3 天内临期有 ${ctx.expiring.length} 样，不过都碰到了同餐忌口，先不推荐啦；可以换在库的其他食材做一道。`;
      } else {
        const card = normalizeCard(buildContextRecipe(ctx, { pool: expSafe }), {
          context: cardCtx,
        });
        if (card) cards.push(card);
        reply = `3 天内临期有 ${expSafe.length} 样：${expList.slice(0, 6).join('、')}。${avoidNote}建议先做「${card && card.kind === 'RECIPE' ? card.name : '临期清冰箱快手菜'}」，把快过期的先消耗掉不浪费，核对后可以一键存入菜谱。`;
      }
    } else if (recommendKind === 'instock') {
      const safeStock = ctx.inStock.filter((x) => x && !isAvoidedName(x.name, avoid));
      if (!ctx.inStock.length) {
        reply = '冰箱里现在还没有在库食材，先在食材页记上几样，我就能帮你用现成食材配一道菜啦。';
      } else if (!safeStock.length) {
        reply = '冰箱里的在库食材碰到了同餐忌口，换几样不冲突的食材，我再帮你配一道现成能做的菜。';
      } else {
        const card = normalizeCard(
          buildContextRecipe(ctx, { pool: safeStock, prefix: '冰箱现成' }),
          {
            context: cardCtx,
          },
        );
        if (card) cards.push(card);
        const toolText = ctx.ownedTools.length
          ? `用家里已备的${ctx.ownedTools
              .slice(0, 3)
              .map((t) => String(t.name || '常用厨具'))
              .join('、')}`
          : '用家里的锅具';
        const avoidNote = avoid.length ? `同餐忌口「${avoidText}」已经避开。` : '';
        const stockText = safeStock
          .slice(0, 6)
          .map((x) => String(x.name || '未命名食材'))
          .join('、');
        reply = `冰箱里现成有 ${stockText}，${toolText}就能直接做。${avoidNote}给你配了一道「${card && card.kind === 'RECIPE' ? card.name : '现成快手菜'}」，核对后可以一键存入菜谱。`;
      }
    } else {
      const storeHitsAvoid = (s: KitchenContext['stores'][number]) => {
        if (!avoid.length) return false;
        const allergens = Array.isArray(s.allergens) ? s.allergens : [];
        if (allergens.some((a) => avoid.some((w) => a.toLowerCase() === w.toLowerCase())))
          return true;
        if (isAvoidedName(s.name, avoid)) return true;
        return (s.dishes || []).some((d) => d && isAvoidedName(d.name, avoid));
      };
      const pickedStores = (ctx.stores || [])
        .filter((s) => s && s.name && !storeHitsAvoid(s))
        .sort((a, b) => (b.fav ? 1 : 0) - (a.fav ? 1 : 0))
        .slice(0, 3);
      const parts: string[] = [];
      const safeStock = ctx.inStock.filter((x) => x && !isAvoidedName(x.name, avoid));
      if (safeStock.length) {
        const card = normalizeCard(
          buildContextRecipe(ctx, { pool: safeStock, prefix: '今晚快手' }),
          {
            context: cardCtx,
          },
        );
        if (card && card.kind === 'RECIPE') {
          cards.push(card);
          parts.push(
            `在家吃的话，冰箱里能凑一道「${card.name}」，${card.minutes} 分钟左右就能上桌`,
          );
        }
      } else {
        parts.push('在家吃的话，冰箱里食材还不多，简单煮碗面或清炒一道时蔬也很省事');
      }
      if (pickedStores.length) {
        const storeText = pickedStores
          .map((s) => `${String(s.name || '好店')}（${s.type === 'DINE_IN' ? '堂食' : '外卖'}）`)
          .join('、');
        parts.push(`想省事也可以看看小馆里存的好店：${storeText}`);
      } else {
        parts.push('小馆里还没存合适的好店，想点外卖的话可以先去好店页收藏几家');
      }
      const avoidNote = avoid.length ? `同餐忌口「${avoidText}」已经避开。` : '';
      reply = `今晚吃点轻松的吧～${parts.join('。')}。${avoidNote}`;
    }
  } else if (hasBatchHint) {
    const fridgeItems = parseBatchItems(text, 'FRIDGE_BATCH', cardCtx);
    const shoppingItems = parseBatchItems(text, 'SHOPPING_BATCH', cardCtx);
    const wantFridge =
      /冰箱|食材|入库|放进冰箱|放入冰箱|加入冰箱/.test(text) || !/待买|备料/.test(text);
    const wantShopping = /待买|备料/.test(text);
    if (wantFridge && fridgeItems.length) {
      const card = normalizeCard(
        { kind: 'FRIDGE_BATCH', title: '冰箱食材批量', items: fridgeItems },
        { context: cardCtx },
      );
      if (card && card.kind === 'FRIDGE_BATCH' && card.items.length) cards.push(card);
    }
    if (wantShopping && shoppingItems.length) {
      const card = normalizeCard(
        { kind: 'SHOPPING_BATCH', title: '待买备料批量', items: shoppingItems },
        { context: cardCtx },
      );
      if (card && card.kind === 'SHOPPING_BATCH' && card.items.length) cards.push(card);
    }
    reply = cards.length
      ? `明细拆成了 ${cards.length} 张卡片，勾掉不想收的，再一键收进去就好。`
      : '这次没认出要入库的食材明细，可以按「食材名 + 数量单位」再发我一次，比如「番茄 300g、鸡蛋 1 盒」。';
  } else {
    const stockCount = ctx.inStock.length;
    const expCount = ctx.expiring.length;
    if (!stockCount) {
      reply =
        '我在呢～冰箱里还没有在库食材，记上几样后我就能帮你配菜啦。也可以让我帮你整理菜谱或待买清单。';
    } else if (expCount) {
      reply = `我在呢～冰箱里有 ${stockCount} 样食材，其中 ${expCount} 样快到期了，先吃快过期的更不浪费；想做的话我可以帮你配一道。`;
    } else {
      reply = `我在呢～冰箱里有 ${stockCount} 样食材，想做的话我可以帮你配一道。也可以让我帮你整理菜谱或待买清单。`;
    }
  }

  if (hasImage) {
    const imageHint =
      '图片我收到啦～现在还没配好模型接口，看不了图里的细节；可以先去右上角设置好接口再发图，或直接打字告诉我。';
    reply = text ? `${imageHint}${reply}` : imageHint;
  }

  const cardPart = cards
    .map((c) => {
      if (c.kind === 'RECIPE') {
        return (
          ACTION_OPEN +
          JSON.stringify({
            kind: 'RECIPE',
            name: c.name,
            minutes: c.minutes,
            ingredients: c.ingredients.map((i) => ({
              name: i.name,
              qty: i.qty,
              unit: i.unit,
              amountText: i.amountText,
            })),
            steps: c.steps,
            toolIds: c.toolIds,
          }) +
          ACTION_CLOSE
        );
      }
      if (c.kind === 'STORE') {
        return (
          ACTION_OPEN +
          JSON.stringify({
            kind: 'STORE',
            storeType: c.storeType,
            name: c.name,
            avgPrice: c.avgPrice,
            meta: c.meta,
            address: c.address,
            notes: c.notes,
            dishes: c.dishes,
          }) +
          ACTION_CLOSE
        );
      }
      return (
        ACTION_OPEN +
        JSON.stringify({ kind: c.kind, title: c.title, items: c.items }) +
        ACTION_CLOSE
      );
    })
    .join('');

  return reply + cardPart;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(false);
      return;
    }
    let finished = false;
    const done = (ok: boolean) => {
      if (finished) return;
      finished = true;
      signal?.removeEventListener('abort', onAbort);
      resolve(ok);
    };
    const timer = globalThis.setTimeout(() => done(true), ms);
    const onAbort = () => {
      globalThis.clearTimeout(timer);
      done(false);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function localChat(opts: {
  currentText?: string;
  currentImageDataUrl?: string | null;
  context: KitchenContext;
  signal?: AbortSignal;
  onDelta?: (delta: string, fullText: string) => void;
}): Promise<{ aborted: boolean; text: string }> {
  const full = buildLocalReply(opts);
  const chars = Array.from(full);
  let emitted = '';
  const chunkSize = 9;
  for (let i = 0; i < chars.length; i += chunkSize) {
    if (opts.signal?.aborted) return { aborted: true, text: emitted };
    const delta = chars.slice(i, i + chunkSize).join('');
    emitted += delta;
    opts.onDelta?.(delta, emitted);
    const ok = await sleepAbortable(8, opts.signal);
    if (!ok) return { aborted: true, text: emitted };
  }
  return { aborted: false, text: emitted };
}
