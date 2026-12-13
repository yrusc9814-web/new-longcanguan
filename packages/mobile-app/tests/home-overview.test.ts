import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

import { ADAPTER_PATH } from './local-api-adapter-harness.js';
import { createMiniDocument } from './helpers/mini-dom.js';

/**
 * T-M5-1 首页概览 7 大板块契约 + adapter 映射层回归。
 *
 * 1) 源码级冻结：`#page-home` 的 binding 契约、Mossy Spoon 语义换肤、
 *    Butter Hatch 书签唯一性、骨架 Emoji 清零、360px 双列快捷入口。
 * 2) 可执行回归：用 Node vm 加载真实 `public/google2-adapter.js`，
 *    直接调用 `DafanDashboardAdapter.mapDashboard` 覆盖 GRAY_PREFIX TDZ。
 *
 * 浏览器几何/动效断言见 `chromium-safe-area.test.ts` 的 M5-AC1。
 */

const HTML_PATH = resolve(import.meta.dirname, '..', 'index.html');
const html = readFileSync(HTML_PATH, 'utf8');
const adapterSource = readFileSync(ADAPTER_PATH, 'utf8');

const pageHomeStart = html.indexOf('id="page-home"');
const pageHomeEnd = html.indexOf('id="page-wheel"');
if (pageHomeStart < 0 || pageHomeEnd <= pageHomeStart) {
  throw new Error('index.html 未能定位 #page-home 切片');
}
const pageHome = html.slice(pageHomeStart, pageHomeEnd);

/** 首页 7 大板块：问候 / 快捷 / 推荐 / 今日 / 本周 / 库存 / 周历 */
const HOME_BOARD_IDS = ['greeting', 'quick', 'recommend', 'today', 'week', 'inventory', 'calendar'];

/** adapter 必须继续写入的 binding 槽位（AC1 数据契约）。 */
const HOME_BINDINGS = [
  'branding',
  'currentDate',
  'greetingTitle',
  'tip',
  'recommendedRecipes',
  'recommendedRecipesEmpty',
  'todayRecords',
  'todayRecordsCount',
  'weeklyStat-recordedDays',
  'weeklyStat-totalMeals',
  'weeklyStat-averageRating',
  'weeklyStat-consumedIngredientCount',
  'streakDays',
  'inventory-totalIngredients',
  'inventory-expiringSoon',
  'inventory-insufficient',
  'calendarDays',
];

/** 结构层禁止残留的骨架 Emoji（数据层 .h-24 占位图标不在此列）。 */
const SKELETON_EMOJI = ['💡', '⚡', '🎲', '🍲', '🧺', '🥫', '🍳', '🍜', '◀', '▶'];

/** 旧皮肤硬编码色值：M5 首页必须清零。 */
const LEGACY_HEX = ['#FFF0ED', '#E0F2FE', '#FAF5FF', '#F5F0FF', '#FF6B57', '#FEDBC5'];

function loadDashboardAdapter() {
  const documentStub = createMiniDocument();
  const windowStub: Record<string, unknown> = {
    location: { origin: 'https://localhost' },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return true;
    },
  };
  const storage = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, String(value)),
    removeItem: (key: string) => storage.delete(key),
  };
  const context: Record<string, unknown> = {
    window: windowStub,
    document: documentStub,
    localStorage,
    fetch: async () => new Response('{}', { status: 200 }),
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
  vm.runInContext(adapterSource, context, { filename: 'google2-adapter.js' });
  const dashboard = windowStub.DafanDashboardAdapter as
    | {
        mapDashboard: (dto: unknown) => unknown;
      }
    | undefined;
  if (!dashboard) throw new Error('adapter 未导出 DafanDashboardAdapter');
  return { dashboard, window: windowStub };
}

function makeDashboardDto() {
  const days = Array.from({ length: 7 }, (_, index) => ({
    date: `2026-12-${String(index + 7).padStart(2, '0')}`,
    weekday: ['一', '二', '三', '四', '五', '六', '日'][index],
    dayOfMonth: index + 7,
    isToday: index === 0,
    status: (['recorded', 'planned', 'empty'] as const)[index % 3],
  }));
  return {
    branding: { appName: '搭饭小馆' },
    currentDate: '2026-12-07',
    greetingPeriod: 'morning',
    greetingTitle: '早上好，馆主',
    greetingText: '今天也要好好吃饭呀～',
    tip: '记得记录今天吃过的每一餐。',
    recommendedRecipes: Array.from({ length: 6 }, (_, index) => ({
      id: `recipe-${index}`,
      name: `样例菜谱 ${index + 1}`,
      imagePath: null,
      category: '快手家常',
      cookingTimeMinutes: 15 + index,
      rating: index === 5 ? null : 4.5,
      tags: ['快手'],
    })),
    todayRecords: [
      { mealType: 'BREAKFAST', label: '早餐', recorded: true, title: '小米粥', status: 'recorded' },
      { mealType: 'LUNCH', label: '午餐', recorded: false, title: null, status: 'empty' },
      { mealType: 'DINNER', label: '晚餐', recorded: false, title: null, status: 'empty' },
    ],
    inventory: {
      totalIngredients: 12,
      expiringSoon: 2,
      insufficient: 1,
      expiringIngredients: [
        { id: 'ing-1', name: '嫩豆腐', expiryDate: '2026-12-08' },
        { id: 'ing-2', name: '菠菜', expiryDate: '2026-12-09' },
      ],
    },
    weeklyStats: {
      recordedDays: 3,
      streakDays: 3,
      totalMeals: 4,
      averageRating: 4.5,
      consumedIngredientCount: 5,
    },
    calendarDays: days,
  };
}

describe('首页 7 大板块静态契约（AC1/AC2/AC3）', () => {
  it('#page-home 由 7 个 data-home-board 板块组成', () => {
    const boards = [...pageHome.matchAll(/data-home-board="([a-z]+)"/g)].map((match) => match[1]);
    expect(boards, `实际板块=${boards.join(',')}`).toEqual(HOME_BOARD_IDS);
  });

  it('数据绑定契约逐槽保留', () => {
    for (const binding of HOME_BINDINGS) {
      expect(pageHome, `缺少 data-binding="${binding}"`).toContain(`data-binding="${binding}"`);
    }
  });

  it('推荐卡 6 张、封面保留 h-24、name/tags/time/rating 槽位齐全', () => {
    expect([...pageHome.matchAll(/class="recommend-card\b/g)].length).toBe(6);
    expect([...pageHome.matchAll(/\bh-24\b/g)].length).toBeGreaterThanOrEqual(6);
    for (const slot of ['name', 'tags', 'time', 'rating']) {
      const count = [...pageHome.matchAll(new RegExp(`data-business-value="${slot}"`, 'g'))].length;
      expect(count, `推荐卡 ${slot} 槽位=${count}`).toBeGreaterThanOrEqual(6);
    }
    expect(pageHome).toContain('data-binding="recommendedRecipesEmpty"');
  });

  it('今日三餐与周历 7+7 槽位齐全，且保留 title/status 业务值', () => {
    for (let index = 0; index < 3; index += 1) {
      expect(pageHome).toContain(`data-binding="todayRecord-${index}"`);
    }
    expect([...pageHome.matchAll(/data-business-value="title"/g)].length).toBeGreaterThanOrEqual(3);
    expect([...pageHome.matchAll(/data-business-value="status"/g)].length).toBeGreaterThanOrEqual(
      3,
    );
    expect([...pageHome.matchAll(/data-binding="calendarDay-\d"/g)].length).toBe(7);
    expect([...pageHome.matchAll(/data-binding="mobileCalendarDay-\d"/g)].length).toBe(7);
    expect(pageHome).toContain('id="weeklyCalendarRange"');
    expect(pageHome).toContain('data-binding="calendarDays"');
    expect(pageHome).toContain('mobile-week-calendar-list');
  });

  it('临期食材保留 name/expiry 并至少 2 个槽位（支持扩展）', () => {
    const rows = [...pageHome.matchAll(/data-binding="expiringIngredient-(\d+)"/g)].map((match) =>
      Number(match[1]),
    );
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(Math.min(...rows)).toBe(0);
    expect([...pageHome.matchAll(/data-business-value="expiry"/g)].length).toBe(rows.length);
    expect([...pageHome.matchAll(/data-business-value="name"/g)].length).toBeGreaterThanOrEqual(
      rows.length,
    );
  });

  it('零骨架 Emoji、零 font-black、零旧皮肤硬编码色值', () => {
    for (const emoji of SKELETON_EMOJI) {
      expect(pageHome, `#page-home 残留骨架 Emoji ${emoji}`).not.toContain(emoji);
    }
    expect(pageHome).not.toMatch(/font-black/);
    for (const hex of LEGACY_HEX) {
      expect(pageHome, `#page-home 残留旧色值 ${hex}`).not.toContain(hex);
    }
    // 数据层受控 Emoji 只允许由 adapter 写入 .h-24 封面容器，模板内必须为空壳
    const coverBlocks = [...pageHome.matchAll(/<div class="h-24[^"]*"[^>]*>([\s\S]*?)<\/div>/g)];
    expect(coverBlocks.length).toBeGreaterThanOrEqual(6);
    for (const block of coverBlocks) {
      expect(block[1].trim(), `封面容器不得预置内容：${block[1]}`).toBe('');
    }
  });

  it('Butter Hatch 书签在首页仅一处，且挂在今日 Hero 卡', () => {
    expect([...pageHome.matchAll(/bookmark-ribbon/g)].length).toBe(1);
    const heroStart = pageHome.indexOf('home-hero');
    expect(heroStart, '缺少 home-hero Hero 卡').toBeGreaterThanOrEqual(0);
    const cardStart = pageHome.lastIndexOf('<', heroStart);
    const cardEnd = pageHome.indexOf('data-home-board="week"');
    const heroSlice = pageHome.slice(cardStart, cardEnd);
    expect(heroSlice).toContain('bookmark-ribbon');
    // 首页其它板块不得出现黄油套印色值
    expect(pageHome.replace(heroSlice, '')).not.toContain('--color-butter');
  });

  it('无 position: fixed、无横向滚动容器放大', () => {
    expect(pageHome).not.toMatch(/position\s*:\s*fixed/);
    expect(pageHome).not.toMatch(/\bfixed\b[^"']*inset-0/);
  });

  it('快捷入口 360px 严格双列（480px 不得压成单列）', () => {
    const at = html.indexOf('@media (max-width: 480px)');
    expect(at).toBeGreaterThanOrEqual(0);
    const block = html.slice(at, at + 420);
    expect(block).toContain('quick-actions-grid');
    expect(block, '480px 规则必须保持 2 列').toContain('repeat(2');
    expect(block).not.toMatch(/grid-template-columns:\s*1fr/);
  });

  it('首页动效 #6/#7 骨架与无障碍降级规则就位', () => {
    expect(html).toContain('home-roller-num');
    expect(html).toContain('is-rolling');
    expect(html).toContain('data-prev');
    expect(html).toMatch(/home-sprout-sway[\s\S]{0,80}3\.2s/);
    expect(html).toMatch(/data-home-period|home-period/);
    expect(html).toContain('prefers-reduced-motion: reduce');
    expect(html).toContain('DafanHomeMotion');
    expect(html).toMatch(/600ms/);
  });

  it('首页静态骨架图标全部走 DafanIcons', () => {
    const iconHosts = [...pageHome.matchAll(/data-dafan-icon="([a-z-]+)"/g)].map((m) => m[1]);
    const illustrationHosts = [...pageHome.matchAll(/data-dafan-illustration="([a-z-]+)"/g)].map(
      (m) => m[1],
    );
    expect(iconHosts.length).toBeGreaterThanOrEqual(8);
    expect(illustrationHosts).toContain('mascot-pip');
    expect(illustrationHosts).toContain('bookmark-ribbon');
  });
});

describe('adapter 映射层 TDZ 与硬红线（AC1）', () => {
  it('GRAY_PREFIX 声明先于 LEGACY_GRAY_SLOT_CLASS_PATTERN 构造', () => {
    const declaration = adapterSource.indexOf("const GRAY_PREFIX = ['st', 'one'].join('')");
    const usage = adapterSource.indexOf('LEGACY_GRAY_SLOT_CLASS_PATTERN = new RegExp(');
    expect(declaration).toBeGreaterThanOrEqual(0);
    expect(usage).toBeGreaterThan(declaration);
  });

  it('周历四态不再写死 scale / bg-white，仍然保留 border-2 与语义类', () => {
    expect(adapterSource).not.toContain('scale-105');
    expect(adapterSource).not.toContain('hover:scale-110');
    expect(adapterSource).not.toContain('bg-white');
    expect(adapterSource).toContain("cell: ['border-2']");
    expect(adapterSource).toContain('row.dataset.weekState = state');
    expect(adapterSource).toContain("heading: ['dafan-week-today-text']");
  });

  it('源码级硬正则禁令零命中', () => {
    expect(adapterSource).not.toMatch(/\.(innerHTML|outerHTML)\s*=/);
    expect(adapterSource).not.toContain('insertAdjacentHTML(');
    expect(adapterSource).not.toContain('document.write(');
  });

  it('滚筒与时段渲染函数落盘，sanitize 走滚筒写入但不擦历史', () => {
    expect(adapterSource).toContain('const HOME_ROLLER_BINDINGS = [');
    expect(adapterSource).toContain('const homeRollerValues = new Map()');
    expect(adapterSource).toContain('const renderHomeBinding = (binding, value) => {');
    expect(adapterSource).toContain('function homePeriodOf(greetingPeriod)');
    expect(adapterSource).toContain("].forEach((binding) => renderHomeBinding(binding, ''));");
  });

  it('真实 adapter 调用 mapDashboard 零 TDZ 抛出并回传 dto', () => {
    const { dashboard } = loadDashboardAdapter();
    const dto = makeDashboardDto();
    expect(() => dashboard.mapDashboard(dto)).not.toThrow();
    const result = dashboard.mapDashboard(dto) as { calendarDays?: unknown[] };
    expect(result.calendarDays).toHaveLength(7);
    // 重复调用（含空 dto）同样不得触发 TDZ
    expect(() => dashboard.mapDashboard(dto)).not.toThrow();
    expect(() => dashboard.mapDashboard(undefined)).not.toThrow();
    expect(() =>
      dashboard.mapDashboard({ calendarDays: [], recommendedRecipes: [], todayRecords: [] }),
    ).not.toThrow();
  });

  it('推荐卡文案不再携带骨架 Emoji，评分只写数字', () => {
    expect(adapterSource).not.toContain('⏱');
    expect(adapterSource).not.toContain('★');
    expect(adapterSource).toContain('${value.cookingTimeMinutes} 分钟');
  });
});
