import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

import { ADAPTER_PATH } from './local-api-adapter-harness.js';
import { createMiniDocument } from './helpers/mini-dom.js';

/**
 * v3.0 首屏「吃什么」(#page-home) 静态契约 + adapter 映射层回归。
 *
 * 1) 源码级冻结：紧凑单行顶栏（零重复 <h1> 模块标题）、同步脉冲绿点、小芽熊官方资产、
 *    无 Butter Hatch 错位书签、无旧版问候卡/4卡捷径/7日周历、骨架零 Emoji。
 * 2) 可执行回归：用 Node vm 加载真实 `public/google2-adapter.js`，
 *    直接调用 `DafanDashboardAdapter.mapDashboard` 覆盖 GRAY_PREFIX TDZ 与零 innerHTML 红线。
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

/** 结构层禁止残留的骨架 Emoji。 */
const SKELETON_EMOJI = ['💡', '⚡', '🎲', '🍲', '🧺', '🥫', '🍳', '🍜', '◀', '▶'];

/** 旧皮肤硬编码色值：首页必须清零。 */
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

describe('v3.0 吃什么首页静态契约（VAN-287 / VAN-288）', () => {
  it('#page-home 采用紧凑单行顶栏，无重复 <h1> 模块大标题，含日期、抽屉脉冲绿点与转盘入口', () => {
    expect(pageHome).toContain('class="page-hdr"');
    expect(pageHome).not.toMatch(/<h1[\s>]/i);
    expect(pageHome).toContain('id="eatHeaderDate"');
    expect(pageHome).toContain('class="sync-dot-pulse"');
    expect(pageHome).toContain("switchPage('wheel')");
    expect(pageHome).toContain('data-dafan-icon="menu-drawer"');
    expect(pageHome).toContain('data-dafan-icon="wheel-dial"');
  });

  it('已清退旧版 7 板块问候卡、4 卡捷径、7 日周历与错位黄油书签', () => {
    expect(pageHome).not.toContain('id="homeGreetingCard"');
    expect(pageHome).not.toContain('quick-actions-grid');
    expect(pageHome).not.toContain('data-binding="calendarDays"');
    expect(pageHome).not.toContain('bookmark-ribbon');
    expect(pageHome).not.toContain('--color-butter');
  });

  it('小芽熊提醒气泡走官方透明 WebP 资产且保留待吃容器 #plansListContainer', () => {
    expect(pageHome).toContain('/assets/images/mascot-sprout-bear.webp');
    expect(pageHome).toContain('class="mascot-bear-img"');
    expect(pageHome).toContain('id="plansListContainer"');
  });

  it('零骨架 Emoji、零 font-black、零旧皮肤硬编码色值、零 position: fixed', () => {
    for (const emoji of SKELETON_EMOJI) {
      expect(pageHome, `#page-home 残留骨架 Emoji ${emoji}`).not.toContain(emoji);
    }
    expect(pageHome).not.toMatch(/font-black/);
    for (const hex of LEGACY_HEX) {
      expect(pageHome, `#page-home 残留旧色值 ${hex}`).not.toContain(hex);
    }
    expect(pageHome).not.toMatch(/position\s*:\s*fixed/);
    expect(pageHome).not.toMatch(/\bfixed\b[^"']*inset-0/);
  });

  it('动效降级规则就位（prefers-reduced-motion 覆盖小芽熊与同步脉冲）', () => {
    expect(html).toContain('prefers-reduced-motion: reduce');
    expect(html).toContain('.sync-dot-pulse::after');
    expect(html).toContain('.mascot-bear-img');
    expect(html).toContain('.drum-num');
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
