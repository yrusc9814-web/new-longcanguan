import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AI_CHAT_COMMITTED_KEY,
  AI_CHAT_FALLBACK_KEY,
  AI_CONFIG_KEY,
  applyCommittedTombstones,
  buildMessages,
  clearConfig,
  commitActionCardToLocalApi,
  createAiChatStorage,
  createKitchenAiClient,
  getConfig,
  isConfigured,
  isValidBaseUrl,
  normalizeBaseUrl,
  normalizeCard,
  parseStreamBuffer,
  rememberCommittedCard,
  saveConfig,
  type AiActionCard,
  type KitchenContext,
} from '../src/ai/index.js';
import { openDatabase, type DatabaseHandle } from '../src/db/database.js';
import { registerDomainRoutes } from '../src/local-api/domains.js';
import { createLocalApiFetch, createLocalApiRouter } from '../src/local-api/router.js';
import { createSettingsService } from '../src/modules/settings/service.js';
import { AiStreamHttpError, type AiStreamClientBridge } from '../src/native/ai-stream.js';
import { createMemoryAppSecurity } from '../src/native/app-security.js';
import { createPinSession } from '../src/native/pin-session.js';
import { createMiniDocument, mount } from './helpers/mini-dom.js';
import { createNodeSqliteDriver } from './helpers/node-sqlite-driver.js';

const ROOT = resolve(import.meta.dirname, '..');
const HTML_PATH = resolve(ROOT, 'index.html');
const ADAPTER_PATH = resolve(ROOT, 'public', 'google2-adapter.js');

const SAMPLE_CONTEXT: KitchenContext = {
  inStock: [
    { id: 'ing-1', name: '番茄', qty: 300, unit: 'g', daysLeft: 1, category: '蔬菜' },
    { id: 'ing-2', name: '鸡蛋', qty: 4, unit: '个', daysLeft: 7, category: '蛋奶豆制' },
  ],
  expiring: [{ id: 'ing-1', name: '番茄', qty: 300, unit: 'g', daysLeft: 1, category: '蔬菜' }],
  ownedTools: [{ id: 'tool-1', name: '雪平锅', owned: true }],
  avoid: ['香菜', '花生'],
  ingredients: [
    { id: 'ing-1', name: '番茄', qty: 300, unit: 'g', daysLeft: 1, category: '蔬菜' },
    { id: 'ing-2', name: '鸡蛋', qty: 4, unit: '个', daysLeft: 7, category: '蛋奶豆制' },
  ],
  tools: [{ id: 'tool-1', name: '雪平锅', owned: true }],
  diners: [{ id: 'd-1', name: '阿泽', active: true, avoid: ['香菜', '花生'] }],
  stores: [
    {
      id: 'st-1',
      name: '深井烧鹅档',
      type: 'TAKEOUT',
      fav: true,
      avgPrice: 48,
      dishes: [{ name: '烧鹅饭', price: 38 }],
    },
  ],
};

function installMemoryLocalStorage() {
  const store = new Map<string, string>();
  const mockStorage: Storage = {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return [...store.keys()][index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
  Object.defineProperty(globalThis, 'localStorage', {
    value: mockStorage,
    configurable: true,
    writable: true,
  });
  return { store, mockStorage };
}

describe('M5-1 厨房小搭：配置规整、动态选模、跨块 SSE 与图片历史隔离（VAN-292）', () => {
  let memStorage: ReturnType<typeof installMemoryLocalStorage>;

  beforeEach(() => {
    memStorage = installMemoryLocalStorage();
    clearConfig();
  });

  it('Base URL 智能规整、禁用危险协议与半配置判定', () => {
    expect(isValidBaseUrl('javascript:alert(1)')).toBe(false);
    expect(isValidBaseUrl('data:text/html,1')).toBe(false);
    expect(isValidBaseUrl('//evil.com')).toBe(false);
    expect(isValidBaseUrl('api.openai.com')).toBe(true);
    expect(normalizeBaseUrl('api.openai.com')).toBe('https://api.openai.com/v1');
    expect(normalizeBaseUrl('https://api.example.com/v1/chat/completions')).toBe(
      'https://api.example.com/v1',
    );
    expect(normalizeBaseUrl('https://api.example.com/compatible-mode/v1/models')).toBe(
      'https://api.example.com/compatible-mode/v1',
    );
    expect(normalizeBaseUrl('http://localhost:11434/v4/')).toBe('http://localhost:11434/v4');

    expect(isConfigured(getConfig())).toBe(false);
    saveConfig({ apiKey: 'sk-only-key', model: '' });
    expect(isConfigured(getConfig())).toBe(false);
    saveConfig({ apiKey: 'sk-only-key', model: 'gpt-4o-mini' });
    expect(isConfigured(getConfig())).toBe(true);
    expect(memStorage.store.has(AI_CONFIG_KEY)).toBe(true);
  });

  it('GET /models 经 AiStreamBridge 拉取并过滤非对话模型（含百级模型上限与半配置拦截）', async () => {
    const modelsData = [
      { id: 'text-embedding-3-large' },
      { id: 'whisper-1' },
      { id: 'tts-1' },
      { id: 'dall-e-3' },
      { id: 'omni-moderation-latest' },
      ...Array.from({ length: 120 }, (_, i) => ({ id: `chat-model-${i + 1}` })),
    ];
    const requestJson = vi.fn(async () => ({
      status: 200,
      ok: true,
      contentType: 'application/json',
      body: JSON.stringify({ data: modelsData }),
    }));
    const bridge: AiStreamClientBridge = {
      streamChat: vi.fn(),
      requestJson,
      abortAll: vi.fn(async () => 0),
    };
    const client = createKitchenAiClient({
      streamBridge: bridge,
      readContext: () => SAMPLE_CONTEXT,
    });

    const res = await client.fetchModels({
      baseUrl: 'https://gateway.example.com/v1/chat/completions',
      apiKey: 'sk-test',
    });
    expect(requestJson).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'https://gateway.example.com/v1/models',
        method: 'GET',
        apiKey: 'sk-test',
      }),
    );
    expect(res.ok).toBe(true);
    expect(res.filtered).toBe(true);
    expect(res.models).toHaveLength(120);
    expect(res.models).not.toContain('whisper-1');
    expect(res.models).not.toContain('text-embedding-3-large');

    // 填了 Key 未选 Model：测试连接直接内联拦截，不发网络请求
    requestJson.mockClear();
    const halfCheck = await client.testConnection({
      baseUrl: 'https://gateway.example.com/v1',
      apiKey: 'sk-test',
      model: '',
    });
    expect(halfCheck.ok).toBe(false);
    expect(halfCheck.message).toContain('获取或输入模型名称');
    expect(requestJson).not.toHaveBeenCalled();
  });

  it('跨 chunk 拆分 <<<ACTION_CARD>>> 全程零标记闪烁，且支持非流式 400 自动回退与停止保留', async () => {
    const rawPayload =
      '推荐今晚做番茄炒蛋！<<<ACTION_CARD>>>{"kind":"RECIPE","name":"快手番茄炒蛋","minutes":12,"ingredients":[{"name":"番茄","qty":200,"unit":"g"},{"name":"盐","amountText":"少许"}],"steps":[{"text":"炒香出锅","timerMinutes":3}]}<<<END_CARD>>>';

    // 逐 3 字符切片模拟 SSE 任意边界截断
    let acc = '';
    let sawPending = false;
    for (let i = 0; i < rawPayload.length; i += 3) {
      acc += rawPayload.slice(i, i + 3);
      const step = parseStreamBuffer(acc, false, {
        ingredients: SAMPLE_CONTEXT.ingredients,
        tools: SAMPLE_CONTEXT.tools,
      });
      expect(step.text).not.toContain('<<<');
      expect(step.text).not.toContain('ACTION_CARD');
      expect(step.text).not.toContain('"kind":"RECIPE"');
      if (step.pendingCard) sawPending = true;
    }
    expect(sawPending).toBe(true);
    const finalParsed = parseStreamBuffer(rawPayload, true, {
      ingredients: SAMPLE_CONTEXT.ingredients,
      tools: SAMPLE_CONTEXT.tools,
    });
    expect(finalParsed.text).toBe('推荐今晚做番茄炒蛋！');
    expect(finalParsed.pendingCard).toBe(false);
    expect(finalParsed.cards).toHaveLength(1);
    expect(finalParsed.cards[0]).toMatchObject({
      kind: 'RECIPE',
      name: '快手番茄炒蛋',
      minutes: 12,
    });

    // 网关不支持 stream:true 返回 400 时自动回退一次非流式整包 JSON
    const bridge: AiStreamClientBridge = {
      streamChat: vi.fn(async () => {
        throw new AiStreamHttpError(400, 'HTTP_400', 'stream parameter is not supported');
      }),
      requestJson: vi.fn(async () => ({
        status: 200,
        ok: true,
        contentType: 'application/json',
        body: JSON.stringify({ choices: [{ message: { content: '非流式兜底成功' } }] }),
      })),
      abortAll: vi.fn(async () => 0),
    };
    const client = createKitchenAiClient({
      streamBridge: bridge,
      readContext: () => SAMPLE_CONTEXT,
    });
    const deltas: string[] = [];
    const res = await client.streamChat({
      config: { baseUrl: 'https://gw.example/v1', apiKey: 'sk-1', model: 'm-1', fetchedModels: [] },
      currentText: '今晚吃啥',
      onDelta: (d) => deltas.push(d),
    });
    expect(res.aborted).toBe(false);
    expect(res.text).toBe('非流式兜底成功');
    expect(deltas.join('')).toBe('非流式兜底成功');
  });

  it('多轮历史图片降级硬约束：第二轮请求体历史消息不含 image_url，localStorage 不落大图', async () => {
    const thumb = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA==';
    const bigImg = 'data:image/jpeg;base64,' + 'A'.repeat(20000);
    const messages = buildMessages({
      context: SAMPLE_CONTEXT,
      history: [
        { role: 'user', text: '看看这些菜', hasImage: true, imageThumb: thumb },
        { role: 'assistant', text: '看到番茄和鸡蛋啦' },
      ],
      currentText: '那帮我配个菜谱',
      currentImageDataUrl: null,
    });
    expect(JSON.stringify(messages)).not.toContain('image_url');
    expect(JSON.stringify(messages)).not.toContain(thumb);
    expect(messages[1]).toEqual({ role: 'user', content: '[曾附图] 看看这些菜' });

    // 存储降级兜底到 localStorage 时严禁写入任何图片数据
    const storage = createAiChatStorage();
    await storage.save(
      [
        {
          id: 'chat-1',
          title: '看图配菜',
          createdAt: 1,
          updatedAt: Date.now(),
          messages: [
            { id: 'm1', role: 'user', text: '看图', ts: 1, hasImage: true, imageThumb: thumb },
          ],
        },
      ],
      'chat-1',
    );
    const fb = memStorage.store.get(AI_CHAT_FALLBACK_KEY) || '';
    expect(fb).not.toContain('data:image/');
    expect(fb).not.toContain(bigImg);
  });

  it('未配 Key 彻底取消本地假聊天：streamChat 明确中文报错，localParseForForm 粘贴速填仍可用', async () => {
    const bridge: AiStreamClientBridge = {
      streamChat: vi.fn(),
      requestJson: vi.fn(),
      abortAll: vi.fn(async () => 0),
    };
    const client = createKitchenAiClient({
      streamBridge: bridge,
      readContext: () => SAMPLE_CONTEXT,
    });
    await expect(client.streamChat({ currentText: '先消耗临期食材' })).rejects.toThrow(
      '请先点击右上角钥匙配置 AI 接口密钥和模型',
    );
    await expect(client.streamChat({ currentText: '冰箱现成能做什么' })).rejects.toThrow(
      '请先点击右上角钥匙配置 AI 接口密钥和模型',
    );
    expect(bridge.streamChat).not.toHaveBeenCalled();

    // 菜谱/好店粘贴速填无 Key 仍正常工作（localParseForForm 保留）
    const recipeCard = await client.parseForForm(
      'RECIPE',
      '番茄炒蛋 15分钟\n食材：番茄 2个、鸡蛋 3个\n1. 炒香出锅',
    );
    expect(recipeCard.kind).toBe('RECIPE');
    if (recipeCard.kind === 'RECIPE') {
      expect(recipeCard.name).toContain('番茄炒蛋');
      expect(recipeCard.ingredients.length).toBeGreaterThanOrEqual(2);
    }
    const takeoutCard = await client.parseForForm(
      'TAKEOUT',
      '外卖：街角卤味\n人均 30 元\n招牌菜：鸭腿 20',
    );
    expect(takeoutCard.kind).toBe('STORE');
  });
});

describe('M5 全链路真实 SQLite 集成：四类动作卡入库、美味统计与饭友忌口（VAN-292 / VAN-293）', () => {
  let db: DatabaseHandle;
  let apiFetch: typeof fetch;
  let memStorage: ReturnType<typeof installMemoryLocalStorage>;

  beforeEach(async () => {
    memStorage = installMemoryLocalStorage();
    const now = () => new Date('2026-12-22T12:00:00.000Z');
    db = await openDatabase({ driver: createNodeSqliteDriver({ path: ':memory:' }), now });
    const security = createMemoryAppSecurity(() => now().getTime());
    const pinSession = createPinSession(security, () => now().getTime());
    const settings = createSettingsService(async () => db, pinSession, now);
    await settings.initialize();
    const router = createLocalApiRouter({
      now,
      isPinTokenValid: pinSession.isValid,
      async readGateState() {
        const g = await security.getGateState();
        return { pinRequired: g.pinRequired, pendingWipe: g.lockedPendingWipe };
      },
    });
    registerDomainRoutes(router, async () => db, settings);
    apiFetch = createLocalApiFetch({
      router,
      nativeFetch: async () => new Response('unexpected', { status: 500 }),
    });
  });

  afterEach(async () => {
    await db.close();
  });

  it('4 类动作卡（RECIPE / STORE 外卖去地址 / FRIDGE_BATCH / SHOPPING_BATCH）真实写入 SQLite 且刷新保持防重墓碑', async () => {
    const recipeCard = normalizeCard({
      kind: 'RECIPE',
      name: '小搭茄汁虾仁',
      minutes: 15,
      ingredients: [
        { name: '大虾', qty: 250, unit: 'g' },
        { name: '白胡椒', amountText: '少许' },
      ],
      steps: [{ text: '中火焖熟', timerMinutes: 5 }],
    })!;
    const takeoutCard = normalizeCard({
      kind: 'STORE',
      storeType: 'TAKEOUT',
      name: '街角卤味外卖',
      avgPrice: 32,
      address: '某街道88号（外卖应强清）',
      notes: '避雷：辣度偏高',
      dishes: [{ name: '招牌鸭腿', price: 24 }],
    })!;
    const fridgeCard = normalizeCard({
      kind: 'FRIDGE_BATCH',
      title: '买菜入冰箱',
      items: [
        { name: '西兰花', qty: 300, unit: 'g', daysLeft: 2 },
        { name: '牛奶', qty: 1, unit: '盒', daysLeft: 5 },
      ],
    })!;
    const shopCard = normalizeCard({
      kind: 'SHOPPING_BATCH',
      title: '补货清单',
      items: [
        { name: '土豆', qty: 500, unit: 'g' },
        { name: '小葱', amountText: '少许' },
      ],
    })!;

    // 取消勾选第二项验证批量复选框生效
    if (fridgeCard.kind === 'FRIDGE_BATCH') fridgeCard.selected = [true, false];
    expect(takeoutCard.kind === 'STORE' && takeoutCard.address).toBe('');
    expect(takeoutCard.kind === 'STORE' && takeoutCard.notes).toBe('辣度偏高');

    const rRes = await commitActionCardToLocalApi(recipeCard, apiFetch);
    const sRes = await commitActionCardToLocalApi(takeoutCard, apiFetch);
    const fRes = await commitActionCardToLocalApi(fridgeCard, apiFetch);
    const shRes = await commitActionCardToLocalApi(shopCard, apiFetch);

    expect(rRes.summary).toBe('小搭茄汁虾仁');
    expect(sRes.summary).toBe('街角卤味外卖');
    expect(fRes.selectedNames).toEqual(['西兰花']);
    expect(shRes.selectedNames).toEqual(['土豆', '小葱']);

    const recipes = await db.query<{ name: string }>(
      'SELECT "name" FROM "Recipe" WHERE "deletedAt" IS NULL',
    );
    const stores = await db.query<{
      name: string;
      address: string | null;
      supportsTakeout: number;
    }>('SELECT "name", "address", "supportsTakeout" FROM "Store" WHERE "deletedAt" IS NULL');
    const ings = await db.query<{ name: string }>(
      'SELECT "name" FROM "Ingredient" WHERE "deletedAt" IS NULL',
    );
    const shopItems = await db.query<{ ingredientNameSnapshot: string; amountText: string | null }>(
      'SELECT "ingredientNameSnapshot", "amountText" FROM "ShoppingListItem"',
    );

    expect(recipes.map((r) => r.name)).toContain('小搭茄汁虾仁');
    expect(stores[0]).toMatchObject({ name: '街角卤味外卖', address: null, supportsTakeout: 1 });
    expect(ings.map((i) => i.name)).toEqual(['西兰花']);
    expect(shopItems.map((i) => i.ingredientNameSnapshot)).toEqual(['土豆', '小葱']);

    // 防重墓碑持久化：刷新重启后卡片恢复 committed = true
    const convs = [
      {
        id: 'c1',
        title: 't',
        createdAt: 1,
        updatedAt: 2,
        messages: [{ id: 'm1', role: 'assistant' as const, text: '', ts: 2, cards: [recipeCard] }],
      },
    ];
    recipeCard.committed = true;
    recipeCard.committedSummary = rRes.summary;
    rememberCommittedCard(recipeCard, convs);
    expect(memStorage.store.has(AI_CHAT_COMMITTED_KEY)).toBe(true);

    const reloadedCard: AiActionCard = { ...recipeCard, committed: false };
    const reloadedConvs = [
      {
        id: 'c1',
        title: 't',
        createdAt: 1,
        updatedAt: 2,
        messages: [
          { id: 'm1', role: 'assistant' as const, text: '', ts: 2, cards: [reloadedCard] },
        ],
      },
    ];
    applyCommittedTombstones(reloadedConvs);
    expect(reloadedCard.committed).toBe(true);
    expect(reloadedCard.committedSummary).toBe('小搭茄汁虾仁');
  });

  it('美味统计 GET /api/v1/taste-stats 端到端渲染全区块、多图照片墙灯箱与饭友 CRUD 切换', async () => {
    // 准备真实数据：1 个做过菜谱 + 1 个未做过收藏菜谱 + 1 家探店 + 2 条带多图打卡记录
    const rCooked = (
      await (
        await apiFetch('/api/v1/recipes', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: '红烧肉', category: '肉禽鲜香', favorite: true }),
        })
      ).json()
    ).data;
    await apiFetch('/api/v1/recipes', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '清蒸鲈鱼', category: '鲜美水产', favorite: true }),
    });
    const sVisited = (
      await (
        await apiFetch('/api/v1/stores', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            name: '广式烧腊铺',
            supportsTakeout: true,
            supportsDineIn: false,
            favorite: true,
          }),
        })
      ).json()
    ).data;

    // 先写入 UploadAsset 合法图片资产（后端强校验所有 photos 必须关联已上传资产）
    await db.withWriteTransaction(async (tx) => {
      for (const [idx, name] of [
        'cook-1.webp',
        'cook-2.webp',
        'store-1.webp',
        'store-2.webp',
        'store-3.webp',
      ].entries()) {
        await tx.run(
          `INSERT INTO "UploadAsset" ("id","filename","storagePath","mimeType","sizeBytes","sha256","createdAt","updatedAt")
           VALUES (?, ?, ?, 'image/webp', 1024, ?, '2026-12-22T12:00:00.000Z', '2026-12-22T12:00:00.000Z')`,
          [`asset-${idx + 1}`, name, name, `sha-${idx + 1}`],
        );
      }
    });

    const cookRes = await apiFetch(`/api/v1/recipes/${rCooked.id}/cook-checkin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        recordDate: '2026-12-22',
        mealType: 'DINNER',
        notes: '肥而不腻',
        photos: ['/uploads/cook-1.webp', '/uploads/cook-2.webp'],
      }),
    });
    expect(cookRes.status).toBe(201);
    const storeRecRes = await apiFetch('/api/v1/records', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        recordDate: '2026-12-22',
        mealType: 'LUNCH',
        sourceType: 'TAKEOUT',
        status: 'CONFIRMED',
        title: '广式烧腊铺',
        notes: '烧鹅脆皮绝了',
        photos: ['/uploads/store-1.webp', '/uploads/store-2.webp', '/uploads/store-3.webp'],
        items: [{ itemType: 'STORE', storeId: sVisited.id }],
      }),
    });
    expect(storeRecRes.status).toBe(201);

    // 加载真实 google2-adapter.js 并挂载统计与饭友 DOM
    const doc = createMiniDocument();
    for (const id of [
      'page-stats',
      'tasteStatsSummary',
      'tasteStatsTriedBadge',
      'tasteStatsTotalFigure',
      'tasteStatsRingArc',
      'tasteStatsWeekTotal',
      'tasteStatsWeekBars',
      'tasteStatsWeekLabels',
      'tasteStatsFavCount',
      'tasteStatsPhotoCount',
      'tasteStatsRankList',
      'tasteStatsUntriedList',
      'tasteStatsPhotoWallCount',
      'tasteStatsPhotoWall',
      'dinersCardList',
      'google2TabooDescription',
    ]) {
      mount(doc, id, 'div');
    }

    const lightboxOpened: unknown[] = [];
    const windowStub: Record<string, unknown> = {
      location: { origin: 'https://localhost' },
      BentoService: { stores: { data: [] }, recipes: { data: [] } },
      BentoModal: { open() {}, close() {} },
      BentoBus: { emit() {}, on() {} },
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {
        return true;
      },
      openImageLightbox(opts: unknown) {
        lightboxOpened.push(opts);
      },
    };
    (doc as unknown as { readyState: string }).readyState = 'complete';
    const adapterSource = readFileSync(ADAPTER_PATH, 'utf8');
    const context: Record<string, unknown> = {
      window: windowStub,
      document: doc,
      localStorage: memStorage.mockStorage,
      fetch: apiFetch,
      location: windowStub.location,
      console,
      URL,
      URLSearchParams,
      Request,
      Response,
      Headers,
      FormData,
      Blob,
      File,
      AbortController,
      JSON,
      Math,
      Date,
      Promise,
      Error,
      TypeError,
      Number,
      String,
      Boolean,
      Object,
      Array,
      Map,
      Set,
      RegExp,
      Intl,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      queueMicrotask,
    };
    vm.createContext(context);
    // T-003：提取 index.html 内的动态文案归一化器（真实运行时同源，保证旧词在渲染后被统一转成新词）
    const indexHtml = readFileSync(HTML_PATH, 'utf8');
    const normalizerStart = indexHtml.indexOf('/* T-003-COPY-NORMALIZER-START */');
    const normalizerEnd = indexHtml.indexOf('/* T-003-COPY-NORMALIZER-END */');
    expect(normalizerStart).toBeGreaterThan(-1);
    expect(normalizerEnd).toBeGreaterThan(normalizerStart);
    vm.runInContext(
      indexHtml.slice(normalizerStart, normalizerEnd + '/* T-003-COPY-NORMALIZER-END */'.length),
      context,
      { filename: 'index.html#copy-normalizer' },
    );
    vm.runInContext(adapterSource, context, { filename: 'google2-adapter.js' });

    const renderStats = windowStub.renderStatistics as () => Promise<unknown>;
    await renderStats();
    const normalizeLegacyCopyIn = windowStub.normalizeLegacyCopyIn as
      ((root: unknown) => boolean) | undefined;
    expect(normalizeLegacyCopyIn).toBeTypeOf('function');
    normalizeLegacyCopyIn?.(doc.getElementById('tasteStatsTriedBadge'));

    expect(doc.getElementById('tasteStatsSummary')?.textContent).toBe(
      '在家下厨 1 次，外卖探店 1 次',
    );
    expect(doc.getElementById('tasteStatsTriedBadge')?.textContent).toBe('已吃过 2 样美味');
    expect(doc.getElementById('tasteStatsTotalFigure')?.textContent).toBe('2');
    expect(doc.getElementById('tasteStatsWeekTotal')?.textContent).toBe('共 2 餐');
    expect(doc.getElementById('tasteStatsFavCount')?.textContent).toBe('3');
    expect(doc.getElementById('tasteStatsPhotoCount')?.textContent).toBe('2');
    expect(doc.getElementById('tasteStatsRankList')?.children.length).toBe(2);
    expect(doc.getElementById('tasteStatsUntriedList')?.children.length).toBe(1);
    expect(doc.getElementById('tasteStatsPhotoWallCount')?.textContent).toBe('2 组');

    const wallCards = doc.getElementById('tasteStatsPhotoWall')?.children ?? [];
    expect(wallCards).toHaveLength(2);
    wallCards[0]?.click();
    expect(lightboxOpened).toHaveLength(1);
    expect((lightboxOpened[0] as { photos: string[] }).photos.length).toBeGreaterThanOrEqual(2);

    // 饭友 CRUD：新增 -> 切换未上桌 -> 停用移出（全程不触碰退役 DELETE 端点）
    const dinerApi = windowStub.DafanDinerAdapter as {
      saveDiner: (
        input: Record<string, unknown>,
      ) => Promise<{ id: string; active: boolean; version: number }>;
      toggleDinerActive: (id: string) => Promise<{ id: string; active: boolean; version: number }>;
      deactivateDiner: (
        id: string,
      ) => Promise<{ id: string; active: boolean; tabooText: string | null }>;
      dinerIds: () => string[];
      allows: (item: Record<string, unknown>) => boolean;
    };
    const created = await dinerApi.saveDiner({
      name: '阿泽',
      tabooText: '香菜、花生',
      active: true,
    });
    expect(dinerApi.dinerIds()).toContain(created.id);
    expect(dinerApi.allows({ name: '香菜牛肉' })).toBe(false);
    expect(dinerApi.allows({ name: '番茄炒蛋' })).toBe(true);

    const toggledOff = await dinerApi.toggleDinerActive(created.id);
    expect(toggledOff.active).toBe(false);
    expect(dinerApi.dinerIds()).not.toContain(created.id);
    expect(dinerApi.allows({ name: '香菜牛肉' })).toBe(true);

    const deactivated = await dinerApi.deactivateDiner(created.id);
    expect(deactivated.active).toBe(false);
    expect(deactivated.tabooText).toBeNull();
  });

  it('静态红线核验：#page-ai 无顶部状态条与废话文案、表单速填无假示例按钮、#modalAiConfig 零写死模型', () => {
    const html = readFileSync(HTML_PATH, 'utf8');
    const aiStart = html.indexOf('id="page-ai"');
    const aiEnd = html.indexOf('</section>', aiStart);
    const aiSlice = html.slice(aiStart, aiEnd);
    expect(aiSlice).toContain('id="aiKeyBtn"');
    expect(aiSlice).toContain('id="aiKeyDot"');
    expect(aiSlice).toContain('id="aiNewChatBtn"');
    expect(aiSlice).toContain('id="aiCameraBtn"');
    expect(aiSlice).not.toContain('本地演示');
    expect(aiSlice).not.toContain('填入示例');

    const cfgStart = html.indexOf('id="modalAiConfig"');
    const cfgEnd = html.indexOf('<!-- 【饭友新增', cfgStart);
    const cfgSlice = html.slice(cfgStart, cfgEnd);
    expect(cfgSlice).toContain('id="aiCfgFetchBtn"');
    expect(cfgSlice).toContain('id="aiCfgModelList"');
    expect(cfgSlice).not.toContain('gpt-4o');
    expect(cfgSlice).not.toContain('deepseek');

    // 菜谱和好店速填区无假示例按钮
    expect(html).toContain('id="recipeAiFillCard"');
    expect(html).toContain('id="storeAiFillCard"');
    expect(html).not.toContain('填入示例');
  });
});
