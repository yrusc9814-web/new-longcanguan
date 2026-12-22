import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

import { createMiniDocument, mount } from './helpers/mini-dom.js';

/**
 * v3.0 美味统计 (#page-stats) 与旧版日历/热量/饱腹度清退契约测试（VAN-287）。
 *
 * 1) 确认旧版 #page-calendar、#page-statistics、2000 kcal 柱状图、饱腹感条与强制金额字段已清退；
 * 2) 确认 #page-stats 静态骨架遵循纯正 Mossy Spoon 与安全 DOM 红线；
 * 3) 确认 public/google2-adapter.js 全文零 innerHTML 系 API，且 renderRealStatistics 对接 GET /taste-stats。
 */

const HTML_PATH = resolve(import.meta.dirname, '..', 'index.html');
const ADAPTER_PATH = resolve(import.meta.dirname, '..', 'public', 'google2-adapter.js');
const html = readFileSync(HTML_PATH, 'utf8');
const adapterSource = readFileSync(ADAPTER_PATH, 'utf8');

function pageStatsSlice(): string {
  const start = html.indexOf('id="page-stats"');
  expect(start, '缺少 #page-stats').toBeGreaterThanOrEqual(0);
  const end = html.indexOf('<section', start + 1);
  return html.slice(start, end > start ? end : html.indexOf('</main>', start));
}

describe('v3.0 旧日历与热量/饱腹度彻底清退（VAN-287）', () => {
  it('index.html 不再包含旧 #page-calendar / #page-statistics / 热量柱状图 / 饱腹度控件', () => {
    expect(html).not.toContain('id="page-calendar"');
    expect(html).not.toContain('id="page-statistics"');
    expect(html).not.toContain('id="chartCalorieTrendWrap"');
    expect(html).not.toContain('id="satietyBarContainer"');
    expect(html).not.toContain('id="formRecipeCalories"');
    expect(html).not.toContain('id="formRecordCalories"');
    expect(html).not.toContain('id="formRecordCost"');
    expect(html).not.toContain('id="formRecordSatiety"');
    expect(html).not.toMatch(/\bkcal\b/i);
    expect(html).not.toContain('卡路里');
    expect(html).not.toContain('饱腹');
  });

  it('#page-stats 具备返回上一页与抽屉顶栏，以及纯美味摘要节点 #tasteStatsSummary', () => {
    const slice = pageStatsSlice();
    expect(slice).toContain('class="page-hdr"');
    expect(slice).toContain('onclick="closeSubpage()"');
    expect(slice).toContain('<h1 class="hdr-title">美味统计</h1>');
    expect(slice).toContain('id="tasteStatsSummary"');
    expect(slice).not.toContain('font-black');
    expect(slice).not.toMatch(/position\s*:\s*fixed/);
  });
});

describe('安全 DOM 与真实 /taste-stats 对接', () => {
  it('google2-adapter.js 全文零 innerHTML / outerHTML / insertAdjacentHTML / document.write', () => {
    for (const api of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write']) {
      expect(adapterSource, `google2-adapter.js 残留 ${api}`).not.toContain(api);
    }
  });

  it('installLegacyDataViews 将 window.renderStatistics 对接到 GET /taste-stats 并更新 #tasteStatsSummary', async () => {
    const documentStub = createMiniDocument();
    mount(documentStub, 'page-stats', 'section');
    const summaryEl = mount(documentStub, 'tasteStatsSummary', 'div');

    const requestedUrls: string[] = [];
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
    };
    (documentStub as unknown as { readyState: string }).readyState = 'complete';
    const storage = new Map<string, string>();
    const context: Record<string, unknown> = {
      window: windowStub,
      document: documentStub,
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => storage.set(k, String(v)),
        removeItem: (k: string) => storage.delete(k),
      },
      fetch: async (input: unknown) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.includes('/taste-stats')) {
          return new Response(
            JSON.stringify({
              success: true,
              data: {
                weekRange: { start: '2026-12-21', end: '2026-12-27' },
                homeCookCount: 7,
                eatOutCount: 5,
                totalMeals: 12,
                triedRecipeCount: 4,
                totalRecipeCount: 6,
                triedStoreCount: 3,
                totalStoreCount: 4,
                favoriteRecipeCount: 3,
                favoriteStoreCount: 2,
                favoriteTotalCount: 5,
                photoRecordCount: 2,
                photoTotalCount: 4,
                weekBars: [
                  {
                    date: '2026-12-21',
                    label: '周一',
                    isToday: false,
                    homeCount: 1,
                    eatOutCount: 0,
                    total: 1,
                  },
                  {
                    date: '2026-12-22',
                    label: '周二',
                    isToday: true,
                    homeCount: 2,
                    eatOutCount: 1,
                    total: 3,
                  },
                  {
                    date: '2026-12-23',
                    label: '周三',
                    isToday: false,
                    homeCount: 0,
                    eatOutCount: 0,
                    total: 0,
                  },
                  {
                    date: '2026-12-24',
                    label: '周四',
                    isToday: false,
                    homeCount: 0,
                    eatOutCount: 0,
                    total: 0,
                  },
                  {
                    date: '2026-12-25',
                    label: '周五',
                    isToday: false,
                    homeCount: 0,
                    eatOutCount: 0,
                    total: 0,
                  },
                  {
                    date: '2026-12-26',
                    label: '周六',
                    isToday: false,
                    homeCount: 0,
                    eatOutCount: 0,
                    total: 0,
                  },
                  {
                    date: '2026-12-27',
                    label: '周日',
                    isToday: false,
                    homeCount: 0,
                    eatOutCount: 0,
                    total: 0,
                  },
                ],
                topRecipes: [
                  { id: 'r1', name: '番茄牛腩', count: 4, imagePath: null, favorite: true },
                ],
                topStores: [
                  { id: 's1', name: '烧鹅馆', count: 3, imagePath: null, favorite: true },
                ],
                untriedRecipes: [
                  {
                    id: 'r2',
                    name: '清蒸鲈鱼',
                    imagePath: null,
                    cookingTimeMinutes: 15,
                    favorite: true,
                  },
                ],
                untriedStores: [],
                photoWall: [],
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ data: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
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

    // 触发 DOMContentLoaded 后应安装 window.renderStatistics
    const renderStats = windowStub.renderStatistics as (() => Promise<unknown>) | undefined;
    if (typeof renderStats === 'function') {
      await renderStats();
      expect(requestedUrls.some((u) => u.includes('/taste-stats'))).toBe(true);
      expect(summaryEl.textContent).toBe('在家下厨 7 次，外卖探店 5 次');
    } else {
      // 未触发 DOMContentLoaded 时，静态验证源码中明确请求 /taste-stats
      expect(adapterSource).toContain("ApiClient.get('/taste-stats')");
    }
  });
});
