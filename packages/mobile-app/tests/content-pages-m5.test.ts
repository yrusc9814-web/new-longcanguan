import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

/**
 * T-M5-2 三内容页（#page-recipes / #page-discovery / #page-favorites）契约测试。
 *
 * 1) 三页静态切片：设计红线（零 font-black / 900 字重 / 8px / 旧硬编码色值 / 骨架 Emoji）、
 *    旧畸形布局类清零、Butter Hatch 边界（squiggle 仅收藏页 4 处、书签仅渲染 JS 收藏分支）、
 *    既有 DOM ID 清单逐页冻结。
 * 2) 函数体契约：三个 render 函数零 innerHTML 系 API；confirmToggle* 读旧值且仅收藏成功喷粒。
 * 3) #m5FxLayer 层级与样式、DafanFavoriteMotion 星屑引擎、动效 #8 错峰上浮、图标与插画清单。
 *
 * 浏览器几何/动效断言见 `chromium-safe-area.test.ts` 的 M5-AC3。
 * 注意：源码与测试并行演进，本文件只按契约冻结期望，不为迁就现状放松断言。
 */

const HTML_PATH = resolve(import.meta.dirname, '..', 'index.html');
const ICONS_PATH = resolve(
  import.meta.dirname,
  '..',
  'public',
  'assets',
  'icons',
  'dafan-icons.js',
);

const html = readFileSync(HTML_PATH, 'utf8');
const iconsSource = readFileSync(ICONS_PATH, 'utf8');

function anchorIndex(marker: string, label: string): number {
  const index = html.indexOf(marker);
  if (index < 0) {
    throw new Error(`index.html 未能定位 ${label}（锚点：${marker}）`);
  }
  return index;
}

/** 惰性切片缓存：源码与测试并行演进，锚点缺失时让具体用例失败而不是整包 import 崩溃。 */
const sliceCache = new Map<string, string>();

function cachedSlice(key: string, factory: () => string): string {
  if (!sliceCache.has(key)) {
    sliceCache.set(key, factory());
  }
  return sliceCache.get(key)!;
}

/** 页面切片：从 `id="page-x"` 起到下一个 `<section`。 */
function pageSlice(id: string): string {
  return cachedSlice(id, () => {
    const start = anchorIndex(`id="${id}"`, `# ${id}`);
    const end = html.indexOf('<section', start + 1);
    if (end < 0) {
      throw new Error(`index.html 未能定位 #${id} 之后的下一个 section`);
    }
    return html.slice(start, end);
  });
}

/** 函数体切片：从 `function x(` 起到下一个锚点函数。 */
function functionSlice(startMarker: string, endMarker: string, label: string): string {
  return cachedSlice(label, () => {
    const start = anchorIndex(startMarker, label);
    const end = html.indexOf(endMarker, start + startMarker.length);
    if (end < 0) {
      throw new Error(`index.html 未能定位 ${label} 的结束锚点 ${endMarker}`);
    }
    return html.slice(start, end);
  });
}

const recipesPage = pageSlice('page-recipes');
const discoveryPage = pageSlice('page-discovery');
const favoritesPage = pageSlice('page-favorites');
const pages: Array<[string, () => string]> = [
  ['#page-recipes', () => recipesPage],
  ['#page-discovery', () => discoveryPage],
  ['#page-favorites', () => favoritesPage],
];

const renderRecipesBody = () =>
  functionSlice('function renderRecipes(', 'function renderInventory(', 'renderRecipes 函数体');
const renderStoresBody = () =>
  functionSlice('function renderStores(', 'function renderRecipes(', 'renderStores 函数体');
const renderFavoritesBody = () =>
  functionSlice(
    'function renderFavorites(',
    'function setFavoriteFilter(',
    'renderFavorites 函数体',
  );

const confirmToggleRecipeBody = () =>
  functionSlice(
    'function confirmToggleRecipeFavorite(',
    'window.confirmToggleRecipeFavorite =',
    'confirmToggle*Favorite 函数族（含共享 toggleEntityFavorite）',
  );

/** 星屑引擎切片：常量区/定义处到 window 挂载行为止（M5_FX_COUNT 等常量在对象之前声明）。 */
const motionBody = () =>
  cachedSlice('motionBody', () => {
    const candidates = ['M5_FX_COUNT', 'DafanFavoriteMotion']
      .map((marker) => html.indexOf(marker))
      .filter((index) => index >= 0);
    if (candidates.length === 0) {
      throw new Error('index.html 未能定位 DafanFavoriteMotion 引擎');
    }
    const start = Math.min(...candidates);
    const mountIndex = html.indexOf('window.DafanFavoriteMotion', start + 1);
    return mountIndex > start ? html.slice(start, mountIndex) : html.slice(start, start + 4000);
  });

/** applyM5Stagger 错峰 helper 切片：定义处到下一个顶层 function。 */
const staggerBody = () =>
  cachedSlice('staggerBody', () => {
    const start = anchorIndex('function applyM5Stagger(', 'applyM5Stagger 函数体');
    const end = html.indexOf('\n  function ', start + 10);
    return html.slice(start, end > start ? end : start + 2000);
  });

/** 结构层禁止残留的骨架 Emoji（数据层占位 Emoji 不在切片内）。 */
const SKELETON_EMOJI = ['🍽️', '🛵', '🔍', '🍱', '🍳', '📍', '⏱', '★', '♥', '♡'];

/** 旧皮肤硬编码色值：M5 三页必须清零（大小写不敏感）。 */
const LEGACY_HEX = [
  '#FF6B57',
  '#FFE4DE',
  '#FFF9F6',
  '#FFFDF0',
  '#FEE8B8',
  '#F0E8DC',
  '#FEDBC5',
  '#FAF7F2',
  '#FCFAF7',
  '#2D2621',
  '#2E7D32',
  '#D97706',
];

/** 旧畸形布局残留：契约 3.1 要求整段消失。 */
const LEGACY_LAYOUT_TOKENS = [
  '@container',
  'favCard',
  'discovery-pills-box',
  'favorites-toolbar-wrap',
  'favorites-pills-box',
];

/** 契约第 2 节：三页必须逐页保留的既有 DOM ID。 */
const REQUIRED_IDS: Record<string, string[]> = {
  '#page-recipes': ['recipesCardGrid', 'statRecipesCount', 'recipeSearchInput'],
  '#page-discovery': [
    'storeCardGrid',
    'storeEmptyState',
    'storeFormContainer',
    'statStoreTotal',
    'statStoreDineIn',
    'statStoreTakeout',
    'tabStore-all',
    'tabStore-dinein',
    'tabStore-takeout',
    'count-all',
    'count-dinein',
    'count-takeout',
    'storeSearchInput',
  ],
  '#page-favorites': [
    'favoritesCardGrid',
    'favoritesEmptyState',
    'favEmptyTitle',
    'favEmptyDesc',
    'favCountStatCook',
    'favCountStatTakeout',
    'favCountStatDineIn',
    'tabFav-all',
    'tabFav-cook',
    'tabFav-takeout',
    'tabFav-dinein',
    'favCountBadgeAll',
    'favCountBadgeCook',
    'favCountBadgeTakeout',
    'favCountBadgeDineIn',
    'favSearchInput',
  ],
};

/** 契约 5.10：dafan-icons.js 至少要有的图标（names()）。 */
const REQUIRED_ICONS = [
  'search',
  'close',
  'plus',
  'heart',
  'heart-filled',
  'bookmark',
  'clock',
  'star-filled',
  'store',
  'utensils',
  'pot',
  'sparkles',
  'edit',
  'trash',
];

/** 契约要求的插画 key。 */
const REQUIRED_ILLUSTRATIONS = [
  'bookmark-ribbon',
  'squiggle',
  'empty-recipe',
  'empty-store',
  'empty-favorite',
];

function loadDafanIcons() {
  const context = vm.createContext({ console });
  vm.runInContext(iconsSource, context, { filename: 'dafan-icons.js' });
  const icons = (context as Record<string, unknown>).DafanIcons as
    { names(): string[]; illustrationNames(): string[] } | undefined;
  if (!icons || typeof icons.names !== 'function') {
    throw new Error('dafan-icons.js 未导出 DafanIcons.names()');
  }
  return icons;
}

describe('三内容页静态切片红线（T-M5-2 契约 1/3/11）', () => {
  it('三页切片零 font-black、零 800/900 字重、零 8px 字号残留', () => {
    for (const [label, getSlice] of pages) {
      const slice = getSlice();
      expect(slice, `${label} 残留 font-black`).not.toContain('font-black');
      expect(slice, `${label} 残留 800/900 字重`).not.toMatch(/font-weight\s*:\s*(800|900)/i);
      expect(slice, `${label} 残留 8px 字号`).not.toContain('8px');
    }
  });

  it('三页切片零旧硬编码色值（12 个旧色全量覆盖，大小写不敏感）', () => {
    for (const [label, getSlice] of pages) {
      const lower = getSlice().toLowerCase();
      for (const hex of LEGACY_HEX) {
        expect(lower, `${label} 残留旧色值 ${hex}`).not.toContain(hex.toLowerCase());
      }
    }
  });

  it('三页切片零骨架 Emoji', () => {
    for (const [label, getSlice] of pages) {
      for (const emoji of SKELETON_EMOJI) {
        expect(getSlice(), `${label} 残留骨架 Emoji ${emoji}`).not.toContain(emoji);
      }
    }
  });

  it('三页切片零旧畸形布局类（@container / favCard / 旧 pills 盒）', () => {
    for (const [label, getSlice] of pages) {
      const slice = getSlice();
      for (const token of LEGACY_LAYOUT_TOKENS) {
        expect(slice, `${label} 残留旧布局标记 ${token}`).not.toContain(token);
      }
    }
  });

  it('全文件无 @container、无 container-name: favCard、无 font-size: 8px !important', () => {
    expect(html, 'index.html 仍含 @container').not.toContain('@container');
    expect(html, 'index.html 仍含 container-name: favCard').not.toContain(
      'container-name: favCard',
    );
    expect(html, 'index.html 仍含 font-size: 8px !important').not.toContain(
      'font-size: 8px !important',
    );
  });
});

describe('三页既有 DOM ID 清单逐页冻结（T-M5-2 契约 2）', () => {
  for (const [pageId, ids] of Object.entries(REQUIRED_IDS)) {
    it(`${pageId} 的 ${ids.length} 个既有 ID 全部保留`, () => {
      const getSlice =
        pageId === '#page-recipes'
          ? () => recipesPage
          : pageId === '#page-discovery'
            ? () => discoveryPage
            : () => favoritesPage;
      for (const id of ids) {
        expect(getSlice(), `${pageId} 缺少 id="${id}"`).toContain(`id="${id}"`);
      }
    });
  }
});

describe('Butter Hatch 边界（T-M5-2 契约 1 设计红线）', () => {
  it('#page-discovery 与 #page-recipes 严禁出现 squiggle', () => {
    expect(recipesPage, '#page-recipes 不得出现 squiggle').not.toContain('squiggle');
    expect(discoveryPage, '#page-discovery 不得出现 squiggle').not.toContain('squiggle');
  });

  it('#page-favorites 恰好 4 处 data-dafan-illustration="squiggle"（4 个短文字 Tab）', () => {
    const count = [...favoritesPage.matchAll(/data-dafan-illustration="squiggle"/g)].length;
    expect(count, `收藏页 squiggle 数量=${count}`).toBe(4);
  });

  it('书签渲染：createM5Bookmark 承载 bookmark-ribbon，三个 render 各调用恰好 1 次', () => {
    // bookmark-ribbon 只存在于 createM5Bookmark 辅助函数体内：断言必须落在该函数上，
    // 绝不能在 render* 里匹配一个恒为 0 次的字面量（那是空循环假阳性）。
    const bookmarkHelper = functionSlice(
      'function createM5Bookmark(',
      'function createM5FavoriteButton(',
      'createM5Bookmark 函数体',
    );
    expect(
      [...bookmarkHelper.matchAll(/bookmark-ribbon/g)].length,
      'createM5Bookmark 必须且只能引用 1 次 bookmark-ribbon 插画',
    ).toBe(1);
    expect(bookmarkHelper, 'createM5Bookmark 未声明 m5-bookmark 宿主类').toContain('m5-bookmark');
    expect(bookmarkHelper, 'createM5Bookmark 必须标记 aria-hidden').toContain('aria-hidden');

    for (const [label, body] of [
      ['renderRecipes', renderRecipesBody],
      ['renderStores', renderStoresBody],
      ['renderFavorites', renderFavoritesBody],
    ] as const) {
      const source = body();
      const occurrences = [...source.matchAll(/createM5Bookmark\s*\(/g)].map((m) => m.index ?? 0);
      // 严格等于 1：0 次说明卡片的收藏书签被删掉了，>1 次说明书签会重复叠放
      expect(
        occurrences.length,
        `${label} 中 createM5Bookmark() 调用 ${occurrences.length} 次（必须恰好 1 次）`,
      ).toBe(1);
      // 渲染函数内不得直接写死 bookmark-ribbon，插画引用只能收敛在辅助函数里
      expect(source, `${label} 不得直接引用 bookmark-ribbon`).not.toContain('bookmark-ribbon');
    }

    for (const [label, body, condition] of [
      ['renderRecipes', renderRecipesBody, 'r.favorite'],
      ['renderStores', renderStoresBody, 'store.favorite'],
    ] as const) {
      const source = body();
      const callIndex = source.search(/createM5Bookmark\s*\(/);
      expect(callIndex, `${label} 缺少 createM5Bookmark() 调用`).toBeGreaterThanOrEqual(0);
      // 书签只能由「已收藏」条件生成：调用必须紧跟在 favorite 判定之后
      const near = source.slice(Math.max(0, callIndex - 160), callIndex + 40);
      expect(near, `${label} 的 createM5Bookmark() 必须紧跟 ${condition} 条件判断`).toContain(
        condition,
      );
    }
  });

  it('静态 HTML 三页切片中不得直接写死 bookmark-ribbon（书签只能由渲染 JS 按收藏态生成）', () => {
    for (const [label, slice] of pages) {
      expect(slice(), `${label} 静态切片残留 bookmark-ribbon`).not.toContain('bookmark-ribbon');
    }
  });
});

describe('安全 DOM：三个 render 函数体零 HTML 注入 API（T-M5-2 契约 4）', () => {
  const FORBIDDEN = ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write'];

  for (const [label, body] of [
    ['renderRecipes', renderRecipesBody],
    ['renderStores', renderStoresBody],
    ['renderFavorites', renderFavoritesBody],
  ] as const) {
    it(`${label} 函数体不含 innerHTML / outerHTML / insertAdjacentHTML / document.write`, () => {
      const source = body();
      for (const api of FORBIDDEN) {
        expect(source, `${label} 函数体残留 ${api}`).not.toContain(api);
      }
    });
  }
});

describe('morph 源类名字面量（T-M5-2 契约 9）', () => {
  it('renderRecipes 卡片同时携带 lip-card 与 neo-card', () => {
    const source = renderRecipesBody();
    expect(source, 'renderRecipes 缺少 lip-card 类名').toContain('lip-card');
    expect(source, 'renderRecipes 缺少 neo-card 类名').toContain('neo-card');
  });

  it('renderFavorites 卡片同时携带 lip-card 与 favorite-item-card', () => {
    const source = renderFavoritesBody();
    expect(source, 'renderFavorites 缺少 lip-card 类名').toContain('lip-card');
    expect(source, 'renderFavorites 缺少 favorite-item-card 类名').toContain('favorite-item-card');
  });

  it('renderStores 卡片携带 lip-card', () => {
    expect(renderStoresBody(), 'renderStores 缺少 lip-card 类名').toContain('lip-card');
  });

  it('renderStores 空状态按「搜索无结果 / 场景无店铺 / 全库为空」三态给不同文案', () => {
    const source = renderStoresBody();
    expect(source, '空状态未读取 storeEmptyTitle 文案节点').toContain('storeEmptyTitle');
    expect(source, '空状态未读取 storeEmptyDesc 文案节点').toContain('storeEmptyDesc');
    expect(source, '空状态未区分搜索无结果与场景为空（缺少 currentStoreQuery 分支）').toContain(
      'currentStoreQuery',
    );
    expect(source, '空状态未区分全库为空（缺少 stores.length 判定）').toMatch(
      /hasAnyStore|stores\.length\s*>\s*0/,
    );
  });
});

describe('收藏联动 false→true 条件（T-M5-2 契约 7）', () => {
  // 实现收敛：confirmToggleRecipeFavorite / confirmToggleStoreFavorite 都委托共享
  // toggleEntityFavorite（含 wasFavorite 旧值判定 + 仅 false→true 分支 celebrate）。
  // 因此对 confirm 切片（含委托体）与共享实现体分别冻结契约。
  const toggleEntityFavoriteBody = () =>
    functionSlice(
      'function toggleEntityFavorite(',
      'window.confirmToggleRecipeFavorite =',
      'toggleEntityFavorite 共享实现体',
    );

  it('confirmToggle*Favorite 函数族读取 favorite 旧值，celebrate 恰好 1 处且位于旧值判定之后', () => {
    const source = toggleEntityFavoriteBody();
    const wasFavoriteIndex = source.indexOf('wasFavorite');
    expect(
      wasFavoriteIndex,
      'toggleEntityFavorite 未读取 favorite 旧值（wasFavorite）',
    ).toBeGreaterThanOrEqual(0);
    const celebrateMatches = [...source.matchAll(/celebrate\s*\(/g)].map((m) => m.index ?? 0);
    expect(
      celebrateMatches.length,
      `celebrate 调用 ${celebrateMatches.length} 处（应仅成功分支 1 处，取消分支不得喷粒）`,
    ).toBe(1);
    expect(
      celebrateMatches[0],
      'celebrate 调用必须位于 wasFavorite 旧值判定之后（false→true 才喷粒）',
    ).toBeGreaterThan(wasFavoriteIndex);
  });

  it('celebrate 前的判定显式同时要求旧值为 false 与重读为 true（防并发误喷）', () => {
    const source = toggleEntityFavoriteBody();
    // 只判 latest.favorite === true 不够：await 期间被其他路径置 true 时会误喷粒子
    expect(
      source,
      'celebrate 条件未显式收敛为 wasFavorite === false && latest.favorite === true',
    ).toMatch(
      /wasFavorite\s*===\s*false\s*&&[\s\S]{0,80}?latest\s*&&\s*latest\.favorite\s*===\s*true/,
    );
  });

  it('confirmToggleRecipeFavorite / confirmToggleStoreFavorite 签名扩展 originEl 并委托共享实现', () => {
    const source = confirmToggleRecipeBody();
    expect(source, 'confirmToggleRecipeFavorite 缺少 (recipeId, originEl) 签名').toMatch(
      /function confirmToggleRecipeFavorite\(recipeId,\s*originEl\)/,
    );
    expect(source, 'confirmToggleStoreFavorite 缺少 (storeId, originEl) 签名').toMatch(
      /function confirmToggleStoreFavorite\(storeId,\s*originEl\)/,
    );
    expect(source, 'confirmToggleRecipeFavorite 未委托 toggleEntityFavorite').toContain(
      'toggleEntityFavorite',
    );
    expect(source, '函数族内不得直接喷粒（喷粒只允许在共享实现的 false→true 分支）').not.toContain(
      'celebrate',
    );
  });

  it('取消收藏的确认分支不调用 celebrate（requestDestructiveConfirm 分支零粒子）', () => {
    const source = toggleEntityFavoriteBody();
    const confirmBranchStart = source.indexOf('requestDestructiveConfirm');
    expect(confirmBranchStart, '取消收藏缺少确认弹窗分支').toBeGreaterThanOrEqual(0);
    const confirmBranch = source.slice(confirmBranchStart);
    expect(confirmBranch, '取消收藏确认分支内不得喷粒').not.toContain('celebrate');
  });
});

describe('搜索框焦点可见性（无障碍）', () => {
  const focusRule = () => {
    const matches = [...html.matchAll(/\.m5-search-field:focus-within\s*\{([^}]*)\}/g)];
    if (matches.length === 0) throw new Error('index.html 缺少 .m5-search-field:focus-within 规则');
    return matches.map((m) => m[1]!).join('\n');
  };

  it('输入框清除原生 outline 后，容器聚焦时必须给出可见焦点环', () => {
    // input 自身 outline:none 是常见的重置写法，但必须有替代的可见焦点指示，否则键盘用户无法定位
    expect(html, '.m5-search-field input 未见 outline:none 重置').toMatch(
      /\.m5-search-field input\s*\{[^}]*outline\s*:\s*none/,
    );
    const rule = focusRule();
    expect(rule, '聚焦态缺少 outline 焦点环').toMatch(/outline\s*:\s*[^;]*var\(--color-forest\)/);
    expect(rule, '聚焦态 outline 缺少 offset').toContain('outline-offset');
  });
});

describe('#m5FxLayer 粒子层（T-M5-2 契约 5）', () => {
  it('静态 HTML 中位于 #appStageShell 之后、</body> 之前，且 aria-hidden 与 inert 同时存在', () => {
    const shellIndex = html.indexOf('<div class="app-stage-shell" id="appStageShell">');
    const fxIndex = html.indexOf('id="m5FxLayer"');
    const bodyEndIndex = html.indexOf('</body>');
    expect(shellIndex, 'index.html 缺少 #appStageShell').toBeGreaterThanOrEqual(0);
    expect(fxIndex, 'index.html 缺少 id="m5FxLayer"').toBeGreaterThanOrEqual(0);
    expect(bodyEndIndex, 'index.html 缺少 </body>').toBeGreaterThanOrEqual(0);
    expect(
      fxIndex,
      `#m5FxLayer(${fxIndex}) 必须位于 #appStageShell(${shellIndex}) 之后`,
    ).toBeGreaterThan(shellIndex);
    expect(fxIndex, `#m5FxLayer(${fxIndex}) 必须位于 </body>(${bodyEndIndex}) 之前`).toBeLessThan(
      bodyEndIndex,
    );
    const tagWindow = html.slice(Math.max(0, fxIndex - 160), fxIndex + 120);
    expect(tagWindow, '#m5FxLayer 缺少 aria-hidden="true"').toContain('aria-hidden="true"');
    expect(tagWindow, '#m5FxLayer 缺少 inert').toContain('inert');
  });

  it('#m5FxLayer 样式含 position: fixed、pointer-events: none、z-index: 260', () => {
    // 用「选择器后紧跟 {」的形式，避免误匹配注释中提到 #m5FxLayer 的行
    const matches = [...html.matchAll(/#m5FxLayer\s*\{([^}]*)\}/g)];
    expect(
      matches.length,
      'index.html 缺少 #m5FxLayer 样式块（规则块数=' + matches.length + '）',
    ).toBeGreaterThan(0);
    const css = matches
      .map((m) => m[1]!)
      .join('\n')
      .toLowerCase();
    expect(css, `#m5FxLayer 样式=${css} 缺 position: fixed`).toContain('position:fixed');
    expect(css, `#m5FxLayer 样式=${css} 缺 pointer-events: none`).toContain('pointer-events:none');
    expect(css, `#m5FxLayer 样式=${css} 缺 z-index: 260`).toContain('z-index:260');
  });
});

describe('DafanFavoriteMotion 星屑引擎（T-M5-2 契约 6）', () => {
  it('暴露 window.DafanFavoriteMotion，且含 burst / celebrate / clear 三入口', () => {
    const body = motionBody();
    expect(html, '缺少 window.DafanFavoriteMotion 挂载').toContain('window.DafanFavoriteMotion');
    for (const api of ['burst', 'celebrate', 'clear']) {
      expect(body, `DafanFavoriteMotion 缺少 ${api} 入口`).toContain(api);
    }
  });

  it('粒子数常量在 12~16 之间且不超过 16', () => {
    const body = motionBody();
    const matches = [...body.matchAll(/(?:COUNT|count)\s*[:=]\s*(\d{1,2})/g)].map((m) =>
      Number(m[1]),
    );
    expect(
      matches.length,
      `DafanFavoriteMotion 内未找到粒子数常量（matches=${JSON.stringify(matches)}）`,
    ).toBeGreaterThan(0);
    const inRange = matches.filter((value) => value >= 12 && value <= 16);
    expect(
      inRange.length,
      `粒子数常量=${JSON.stringify(matches)} 必须有取值落在 12~16`,
    ).toBeGreaterThan(0);
  });

  it('prefers-reduced-motion 分支直接返回 0 粒', () => {
    const body = motionBody();
    // 实现走全局 prefersReducedMotion() helper；burst 内命中即 return 0
    expect(body, 'burst 内缺少 prefersReducedMotion() 降级守卫').toContain(
      'prefersReducedMotion()',
    );
    expect(body, 'burst 内缺少 return 0 降级').toMatch(
      /prefersReducedMotion\(\)[^;]*\)?\s*return 0/,
    );
  });

  it('粒子走 WAAPI animate 且只动画 transform/opacity，时长 500ms', () => {
    const body = motionBody();
    expect(body, '引擎未使用 animate(').toContain('animate(');
    expect(body, '粒子关键帧缺少 transform').toContain('transform');
    expect(body, '粒子关键帧缺少 opacity').toContain('opacity');
    expect(body, `粒子动画缺少 500ms 时长（body=${body.slice(0, 200)}…）`).toContain('500');
  });

  it('burst 支持 await 前捕获的锚点矩形，避免列表重绘后粒子退化到视口左上角', () => {
    const body = motionBody();
    expect(body, 'burst 未接收 anchorRect 第二参数').toMatch(
      /burst\s*\(\s*target\s*,\s*anchorRect\s*\)/,
    );
    expect(body, 'burst 未使用 anchorRect 做落点优先判定').toContain('anchorRect');
    // 零尺寸矩形（已脱离文档的按钮）必须被过滤掉，不能直接当落点
    expect(body, 'burst 未过滤零尺寸矩形').toMatch(
      /width\s*<=\s*0\s*&&\s*height\s*<=\s*0\s*\)\s*return null|width\s*>\s*0\s*\|\|\s*\w+\.height\s*>\s*0/,
    );
  });

  it('celebrate 对脱离文档的按钮按 data-favorite-key 找回重绘后的同键按钮补回弹', () => {
    const body = motionBody();
    expect(body, 'celebrate 未接收锚点矩形的第二参数').toMatch(
      /celebrate\s*\(\s*target\s*,\s*anchorRect\s*\)/,
    );
    expect(body, 'celebrate 缺少 isConnected 判定').toContain('isConnected');
    expect(body, 'celebrate 未按 data-favorite-key 找回同键按钮').toContain('data-favorite-key');
    expect(body, '回弹类未由 celebrate 应用到目标按钮').toContain('markFavoritePop');
    const helperIndex = html.indexOf('function markFavoritePop(');
    expect(helperIndex, 'index.html 缺少 markFavoritePop helper').toBeGreaterThanOrEqual(0);
    const helper = html.slice(helperIndex, helperIndex + 600);
    expect(helper, 'markFavoritePop 未添加 is-fav-pop 回弹类').toContain('is-fav-pop');
    expect(helper, 'markFavoritePop 未在 320ms 后清场').toContain('320');
  });

  it('toggleEntityFavorite 在 await 之前捕获锚点矩形并同时传给 celebrate', () => {
    const source = functionSlice(
      'function toggleEntityFavorite(',
      'window.confirmToggleRecipeFavorite =',
      'toggleEntityFavorite 共享实现体',
    );
    const anchorIndex = source.indexOf('anchorRect');
    const awaitIndex = source.indexOf('await service.toggleFavorite');
    expect(anchorIndex, 'toggleEntityFavorite 未捕获 anchorRect').toBeGreaterThanOrEqual(0);
    expect(
      anchorIndex,
      'anchorRect 必须在 await service.toggleFavorite 之前捕获（重绘后 rect 归零）',
    ).toBeLessThan(awaitIndex);
    expect(
      source,
      'celebrate 必须同时收到 origin 元素与 anchorRect（回弹依赖元素，落点依赖矩形）',
    ).toMatch(/celebrate\s*\(\s*anchorEl\s*,\s*anchorRect\s*\)/);
  });
});

describe('动效 #8：m5-rise 错峰上浮（T-M5-2 契约 10）', () => {
  it('CSS 关键帧与缓动曲线就位', () => {
    expect(html, '缺少 @keyframes m5-rise').toContain('@keyframes m5-rise');
    expect(html, '缺少 260ms 动画时长').toContain('260ms');
    expect(html, '缺少 translateY(12px) 起始位移').toContain('translateY(12px)');
    expect(html, '缺少 --m5-delay 错峰变量').toContain('--m5-delay');
    expect(html, '缺少 cubic-bezier(0.2, 0.8, 0.2, 1) 缓动（允许紧凑写法 0.2,0.8,0.2,1）').toMatch(
      /cubic-bezier\(\s*0\.2\s*,\s*0\.8\s*,\s*0\.2\s*,\s*1\s*\)/,
    );
  });

  it('applyM5Stagger 错峰 30ms 且只对前 8 项设置延迟（第 8 项起封顶 210ms）', () => {
    const body = staggerBody();
    expect(body, 'applyM5Stagger 缺少 --m5-delay 写入').toContain('--m5-delay');
    expect(body, 'applyM5Stagger 缺少 30ms 步长').toContain('30');
    // 实现：Math.min(index, 7) * 30 —— 前 8 项 0/30/…/210ms，其后封顶 210ms
    expect(body, 'applyM5Stagger 缺少 Math.min(index, 7) 封顶写法').toMatch(
      /Math\.min\(\s*index\s*,\s*7\s*\)/,
    );
  });
});

describe('图标与插画清单（T-M5-2 契约 8 / 5.10）', () => {
  it('dafan-icons.js 源码新增 map-pin 图标', () => {
    expect(iconsSource, 'dafan-icons.js 缺少 map-pin 图标定义').toContain("'map-pin'");
  });

  it('map-pin 是真实定位针图形（路径 + 圆点），不是占位空壳', () => {
    const matches = [
      ...iconsSource.matchAll(/['"]map-pin['"]\s*:\s*((?:'(?:[^'\\]|\\.)*'\s*\+?\s*)+)/g),
    ];
    expect(matches.length, 'dafan-icons.js 未找到 map-pin 的 ICONS 条目').toBe(1);
    const def = matches[0]![1]!.replace(/['"+\s]/g, '');
    expect(def, 'map-pin 缺少路径绘制').toContain('<path');
    expect(def, 'map-pin 缺少定位圆点').toContain('<circle');
  });

  it('names() 至少包含 14 个骨架必需图标', () => {
    const names = loadDafanIcons().names();
    for (const name of [...REQUIRED_ICONS, 'map-pin']) {
      expect(names, `DafanIcons.names() 缺少图标 ${name}（实际=${names.join(',')}）`).toContain(
        name,
      );
    }
  });

  it('插画包含 bookmark-ribbon / squiggle / empty-recipe / empty-store / empty-favorite', () => {
    const illustrations = loadDafanIcons().illustrationNames();
    for (const name of REQUIRED_ILLUSTRATIONS) {
      expect(
        illustrations,
        `DafanIcons.illustrationNames() 缺少插画 ${name}（实际=${illustrations.join(',')}）`,
      ).toContain(name);
    }
  });
});
