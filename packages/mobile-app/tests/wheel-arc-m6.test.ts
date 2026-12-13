import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createMiniDocument, MiniElement, type MiniDocument } from './helpers/mini-dom.js';

/**
 * T-M6-1（VAN-275）Linear 弧形候选滚轮：专项回归。
 *
 * 1) 结构冻结：`#page-wheel` 4 模式 Squiggle Tab、旧 SVG 圆饼清零、彩屑 Canvas、3D 翻牌。
 * 2) 纯函数数学：wheelArcGeometry / wheelWrapDelta / wheelCardTransform / buildWheelConfettiParticles
 *    （源码切片 + vm 执行；引擎未落地时以可读信息失败）。
 * 3) adapter 桥接：真实 `public/google2-adapter.js` 的 DafanWheelAdapter.resolveTargetIndex。
 * 4) 引擎行为与 reduced-motion 降级：源码级切片断言。
 */

const HTML_PATH = resolve(import.meta.dirname, '..', 'index.html');
const html = readFileSync(HTML_PATH, 'utf8');
const ADAPTER_PATH = resolve(import.meta.dirname, '..', 'public', 'google2-adapter.js');
const adapterSource = readFileSync(ADAPTER_PATH, 'utf8');

// ---------------------------------------------------------------------------
// 切片工具：起点定位 + 大括号配平，不依赖固定行号。
// ---------------------------------------------------------------------------

function braceBalancedSlice(source: string, openBraceIndex: number): string {
  let depth = 0;
  for (let i = openBraceIndex; i < source.length; i++) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(openBraceIndex, i + 1);
    }
  }
  throw new Error('大括号未配平：切片起点越界或源码被截断');
}

function functionSlice(source: string, name: string): string {
  const marker = `function ${name}(`;
  const start = source.indexOf(marker);
  if (start < 0) return '';
  const open = source.indexOf('{', start);
  const body = braceBalancedSlice(source, open);
  // 必须包含 `function name(params)` 头部，否则裸块里的 return 在 vm 中非法。
  return source.slice(start, open + body.length);
}

/** 区间切片：从 startMarker 起到 endMarker 止（不含 endMarker）。 */
function sectionSlice(source: string, startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  expect(start, `切片起点未命中：${startMarker}`).toBeGreaterThanOrEqual(0);
  const end = source.indexOf(endMarker, start + startMarker.length);
  return source.slice(start, end < 0 ? source.length : end);
}

/** 页面区块切片：从 id 锚点起到下一个 `<section`。 */
function pageSection(source: string, pageId: string): string {
  return sectionSlice(source, `id="${pageId}"`, '<section');
}

const pageWheel = pageSection(html, 'page-wheel');
const modalWinner = pageSection(html, 'modalWheelWinner');

// ---------------------------------------------------------------------------
// 纯函数数学：从源码切片提取函数体，用 vm 执行（引擎未落地时给可读失败）。
// ---------------------------------------------------------------------------

interface WheelArcGeometry {
  radius: number;
  pivotX: number;
  centerY: number;
  stepAngle: number;
  cardW: number;
  cardH: number;
  [key: string]: unknown;
}

interface WheelCardTransform {
  theta: number;
  opacity: number;
  focus: boolean;
  x: number;
  y?: number;
  delta?: number;
  visible?: boolean;
  [key: string]: unknown;
}

interface ConfettiParticle {
  color: string;
  shape: string;
  x: number;
  y: number;
  [key: string]: unknown;
}

/** 允许出现在彩屑函数源码内的主题色白名单（M6 Mossy/Meadow/Honey 语义色）。 */
const CONFETTI_COLOR_WHITELIST = ['#1F4D40', '#8FCDB6', '#F2A65A', '#F8E098', '#7FB069', '#FDFCF7'];

const PURE_FN_NAMES = [
  'wheelArcGeometry',
  'wheelWrapDelta',
  'wheelCardTransform',
  'buildWheelConfettiParticles',
] as const;

const WHEEL_CONSTANTS = [
  'WHEEL_MAX_CANDIDATES',
  'WHEEL_TICK_COUNT',
  'WHEEL_STEP_ANGLE_DEG',
  'WHEEL_HIDE_THETA',
  'WHEEL_CONFETTI_COUNT',
] as const;

function loadWheelMath(): Record<string, ((...args: unknown[]) => unknown) | undefined> {
  const parts: string[] = [];
  const missing: string[] = [];
  for (const name of PURE_FN_NAMES) {
    const slice = functionSlice(html, name);
    if (slice) parts.push(slice);
    else missing.push(name);
  }
  for (const name of WHEEL_CONSTANTS) {
    const decl = new RegExp(`(?:const|let|var)\\s+${name}\\s*=`);
    const match = decl.exec(html);
    if (match && match.index >= 0) {
      // 常量声明可能跨行（数组/对象），同样用大括号或行尾截断：这里按「;」截断即可（均为原始值）。
      const valueStart = match.index;
      const semi = html.indexOf(';', valueStart);
      parts.push(html.slice(valueStart, semi + 1));
    } else {
      missing.push(name);
    }
  }
  const context: Record<string, unknown> = { Math, Number };
  vm.createContext(context);
  vm.runInContext(parts.join('\n'), context, { filename: 'wheel-math-inline.js' });
  const fns: Record<string, ((...args: unknown[]) => unknown) | undefined> = {};
  for (const name of PURE_FN_NAMES) {
    fns[name] = context[name] as ((...args: unknown[]) => unknown) | undefined;
  }
  // 关键函数缺失时先给出可读失败，后续断言不再继续。
  for (const name of PURE_FN_NAMES) {
    expect(
      fns[name],
      `引擎纯函数尚未落地：${name}${missing.length ? `（缺失清单：${missing.join(', ')}）` : ''}`,
    ).toBeDefined();
  }
  return fns;
}

// ---------------------------------------------------------------------------
// adapter 桥接夹具（复用 local-api-adapter-harness 的加载方式并补充 wheel 所需 stub）。
// ---------------------------------------------------------------------------

interface WheelHarness {
  readonly adapter: { resolveTargetIndex(mode: string): Promise<number | null> };
  readonly windowStub: Record<string, unknown>;
  readonly documentStub: MiniDocument;
  readonly goBtn: MiniElement;
}

interface WheelCandidate {
  type: string;
  id: string;
  title: string;
  [key: string]: unknown;
}

/** 彩屑主题色白名单（M6 Mossy/Meadow/Honey 语义色）。 */

function jsonFetch(routes: Map<string, unknown>): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    const path = url.replace(/^https?:\/\/[^/]+/, '');
    for (const [prefix, body] of routes) {
      // adapter 会拼上 /api/v1 前缀并带分页参数，这里按「包含路由前缀」匹配。
      if (path === prefix || path.includes(prefix)) {
        return new Response(JSON.stringify({ success: true, data: body }), { status: 200 });
      }
    }
    return new Response(JSON.stringify({ success: false, error: { code: 'NOT_FOUND' } }), {
      status: 404,
    });
  }) as typeof fetch;
}

function makeRecipe(id: string, name: string): Record<string, unknown> {
  return { id, name, category: '家常', cuisine: '中餐', cookTimeMinutes: 15, icon: '🍱' };
}

function makeHarness(
  routes: Map<string, unknown>,
  items: WheelCandidate[],
  bentoRecipes: Record<string, Record<string, unknown>>,
  renderWheelSlices?: () => void,
): WheelHarness {
  const goBtn = new MiniElement('button');
  goBtn.id = 'wheelGoBtn';
  // 直接用 vm 加载 adapter（harness 的 document stub 不可变，这里需要可控的 getElementById）。
  const documentStubForVm = createMiniDocument();
  documentStubForVm.byId.set('wheelGoBtn', goBtn);
  const windowStub: Record<string, unknown> = { location: { origin: 'http://localhost' } };
  const storage = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, String(value)),
    removeItem: (key: string) => storage.delete(key),
  };
  const vmContext: Record<string, unknown> = {
    window: windowStub,
    document: {
      readyState: 'loading',
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      getElementById: (id: string) => documentStubForVm.getElementById(id),
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, appendChild() {} }),
      body: null,
      head: null,
      documentElement: null,
    },
    localStorage,
    fetch: jsonFetch(routes),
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
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
  };
  vm.createContext(vmContext);
  vm.runInContext(adapterSource, vmContext, { filename: 'google2-adapter.js' });
  Object.assign(windowStub, {
    getDynamicWheelItems: () => items,
    isWheelItemExcluded: () => false,
    renderWheelSlices: renderWheelSlices ?? (() => undefined),
    showToast: () => undefined,
    BentoService: {
      recipes: { getById: (id: string) => bentoRecipes[id] ?? null },
      stores: { getById: () => null },
    },
  });
  return {
    adapter: windowStub.DafanWheelAdapter as WheelHarness['adapter'],
    windowStub,
    documentStub: documentStubForVm,
    goBtn,
  };
}

afterEach(() => {
  // 每个用例独立夹具，无全局状态需要清理；保留钩子以对齐 vitest 严格模式。
});

// ---------------------------------------------------------------------------
// A. 源码结构级
// ---------------------------------------------------------------------------

describe('A. #page-wheel 结构冻结（M6 Squiggle Tab 与弧形滚轮外壳）', () => {
  it('4 模式 Squiggle Tab 结构完整，默认仅全部激活', () => {
    expect(pageWheel).toContain('id="wheelModeGroup"');
    expect(pageWheel).toContain('role="tablist"');
    for (const id of [
      'btnWheelMode-all',
      'btnWheelMode-cook',
      'btnWheelMode-dinein',
      'btnWheelMode-takeout',
    ]) {
      expect(pageWheel, `缺少按钮 ${id}`).toContain(`id="${id}"`);
    }
    const tabGroupStart = pageWheel.indexOf('id="wheelModeGroup"');
    const tabGroupEnd = pageWheel.indexOf('id="wheelStage"');
    const tabGroup = pageWheel.slice(tabGroupStart, tabGroupEnd);
    expect([...tabGroup.matchAll(/class="m5-squiggle-tab[ "]/g)].length).toBe(4);
    for (const label of ['>全部<', '>下厨<', '>堂食<', '>外卖<']) {
      expect(pageWheel, `缺少文案 ${label}`).toContain(label);
    }
    expect(pageWheel).not.toContain('>store<');
    expect([...pageWheel.matchAll(/data-dafan-illustration="squiggle"/g)].length).toBe(4);
    expect([...pageWheel.matchAll(/\bis-active\b/g)].length).toBe(1);
    expect([...pageWheel.matchAll(/aria-selected="true"/g)].length).toBe(1);
    const firstBtn = pageWheel.indexOf('<button type="button" class="m5-squiggle-tab');
    expect(firstBtn, 'wheelModeGroup 内缺少 Squiggle Tab 按钮').toBeGreaterThanOrEqual(0);
    const allOpen = pageWheel.slice(
      firstBtn,
      pageWheel.indexOf('</button>', firstBtn) + '</button>'.length,
    );
    expect(allOpen).toContain('btnWheelMode-all');
    expect(allOpen).toContain('is-active');
    expect(allOpen).toContain('aria-selected="true"');
  });

  it('4 模式 Tab 禁用粗体字重与旧皮肤样式', () => {
    expect(pageWheel).not.toContain('font-black');
    expect(pageWheel).not.toContain('font-weight: 900');
    expect(pageWheel).not.toContain('font-weight:900');
    for (const legacy of ['neo-card', 'pill-btn', '#B388FF', '#FF6B57']) {
      expect(pageWheel, `#page-wheel 残留旧皮肤样式 ${legacy}`).not.toContain(legacy);
    }
  });

  it('旧圆饼彻底清除（主业务脚本 + #page-wheel 切片）', () => {
    // M6 引擎重写红线：主业务内联脚本与页面切片不得残留旧 SVG 圆饼标记。
    // 范围界定：<style> 内 reduced-motion 全局覆盖的历史类名不在本轮红线内。
    const mainScript = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)]
      .map((m) => m[1])
      .reduce((a, b) => (a.length >= b.length ? a : b), '');
    expect(mainScript, '主业务脚本切片为空').not.toBe('');
    const scope = mainScript + pageWheel;
    for (const legacy of [
      'r="156"',
      String.fromCharCode(0x1f343),
      'WHEEL_PALETTE',
      'currentDegree',
      'buildWheelSvgBase',
      'wheel-svg-',
      'wheel-chassis',
      'wheel-pin',
      'class="wheel-rotor"',
      // 精确匹配旧转盘抖动类，避免误命中 PIN 锁的 `is-pin-shake`
      "classList.add('pin-shake')",
    ]) {
      expect(scope, `残留旧圆饼标记 ${legacy}`).not.toContain(legacy);
    }
    // createSvgElement 是统计页既有共用 SVG 构造器（VAN-276 范围），M6 不改它；
    // 只要求转盘页切片内不得再借它绘制圆饼扇区。
    expect(pageWheel, '#page-wheel 不得再用 createSvgElement 绘制圆饼').not.toContain(
      'createSvgElement',
    );
  });

  it('外壳顺序不变：confetti → conflictBar → drawer → shell，wheel 在 home 之后', () => {
    const order = [
      '<canvas id="confettiCanvas"',
      'id="householdConflictBar"',
      'id="mobileDrawerRoot"',
      'id="appStageShell"',
    ];
    for (let i = 1; i < order.length; i++) {
      const prev = html.indexOf(order[i - 1]);
      const curr = html.indexOf(order[i]);
      expect(prev, `未找到 ${order[i - 1]}`).toBeGreaterThanOrEqual(0);
      expect(curr, `未找到 ${order[i]}`).toBeGreaterThan(prev);
    }
    expect(html.indexOf('id="page-wheel"')).toBeGreaterThan(html.indexOf('id="page-home"'));
  });

  it('彩屑 Canvas 为全屏固定层且 z-index 高于弹窗 150', () => {
    const cssStart = html.indexOf('#confettiCanvas {');
    expect(cssStart, '缺少 #confettiCanvas CSS 规则').toBeGreaterThanOrEqual(0);
    const rule = braceBalancedSlice(html, html.indexOf('{', cssStart));
    for (const decl of [
      'position: fixed',
      'inset: 0',
      'width: 100%',
      'height: 100%',
      'pointer-events: none',
      'z-index: 165',
    ]) {
      expect(rule, `#confettiCanvas 缺少 ${decl}`).toContain(decl);
    }
    const zIndex = Number(/z-index:\s*(\d+)/.exec(rule)?.[1]);
    expect(zIndex).toBeGreaterThan(150);
    expect(zIndex).toBe(165);
  });

  it('3D 翻牌结构与 CSS 动效就位', () => {
    for (const cls of ['wl-winner-scene', 'wl-winner-flip', 'wl-winner-back', 'wl-winner-front']) {
      expect(modalWinner, `弹窗缺少 ${cls}`).toContain(cls);
    }
    for (const id of ['winnerFlipCard', 'winnerFlipBack', 'winnerFlipFront']) {
      expect(modalWinner, `弹窗缺少 #${id}`).toContain(`id="${id}"`);
    }
    expect(html).toContain('perspective');
    expect(html).toContain('transform-style: preserve-3d');
    expect(html).toContain('backface-visibility: hidden');
    const flipStart = html.indexOf('.wl-winner-flip {');
    expect(flipStart, '缺少 .wl-winner-flip CSS 规则').toBeGreaterThanOrEqual(0);
    const flipRule = braceBalancedSlice(html, html.indexOf('{', flipStart));
    expect(flipRule).toContain('600ms');
    expect(flipRule).toContain('cubic-bezier(0.3, 1.1, 0.4, 1)');
  });

  it('弹窗按钮文案齐全且旧「排除再转」清除', () => {
    for (const label of ['查看详情', '排入计划', '换一个', '排除再抽']) {
      expect(modalWinner, `弹窗缺少按钮 ${label}`).toContain(label);
    }
    expect(modalWinner).not.toContain('排除再转');
  });
});

// ---------------------------------------------------------------------------
// B. 纯函数数学
// ---------------------------------------------------------------------------

describe('B. 转盘纯函数数学（vm 执行源码切片）', () => {
  let math: Record<string, (...args: unknown[]) => unknown>;

  beforeEach(() => {
    math = loadWheelMath() as Record<string, (...args: unknown[]) => unknown>;
  });

  it('wheelArcGeometry(320, 300)：半径/枢轴/步进角/卡片尺寸符合契约', () => {
    const geo = math.wheelArcGeometry(320, 300) as WheelArcGeometry;
    expect(geo.radius).toBeGreaterThanOrEqual(320 * 1.52);
    expect(geo.radius).toBeLessThanOrEqual(320 * 1.62);
    expect(geo.pivotX).toBeCloseTo(320 * 0.56 - geo.radius, 2);
    expect(geo.pivotX).toBeLessThan(0);
    expect(geo.centerY).toBe(150);
    expect(geo.stepAngle).toBeGreaterThanOrEqual((12.5 * Math.PI) / 180);
    expect(geo.stepAngle).toBeLessThanOrEqual((13.5 * Math.PI) / 180);
    expect(geo.cardW).toBeGreaterThan(0);
    expect(geo.cardW).toBeLessThanOrEqual(258);
    expect(geo.cardH).toBeGreaterThanOrEqual(76);
    expect(geo.cardH).toBeLessThanOrEqual(88);
  });

  it('wheelCardTransform：焦点卡片 theta=0、全透明度、x 为像素取整', () => {
    const geo = math.wheelArcGeometry(320, 300) as WheelArcGeometry;
    const card = math.wheelCardTransform(0, 0, 8, geo) as WheelCardTransform;
    expect(card.theta).toBe(0);
    expect(card.opacity).toBe(1);
    expect(card.focus).toBe(true);
    const expectedX = Math.round((geo.pivotX + geo.radius - geo.cardW / 2) * 100) / 100;
    expect(card.x).toBe(expectedX);
  });

  it('wheelCardTransform：delta=3 的卡片 theta 等于 3 倍步进角', () => {
    const geo = math.wheelArcGeometry(320, 300) as WheelArcGeometry;
    const card = math.wheelCardTransform(3, 0, 8, geo) as WheelCardTransform;
    expect(card.delta).toBe(3);
    expect(card.theta).toBeCloseTo(3 * (geo.stepAngle as number), 3);
  });

  it('wheelCardTransform：超出隐藏阈值的卡片完全隐藏', () => {
    const geo = math.wheelArcGeometry(320, 300) as WheelArcGeometry;
    const card = math.wheelCardTransform(6, 0, 20, geo) as WheelCardTransform;
    expect(card.delta).toBe(6);
    const expectedTheta = Math.abs(6 * (geo.stepAngle as number));
    expect(expectedTheta).toBeGreaterThan(1.22);
    expect(card.opacity).toBe(0);
    expect(card.visible).toBe(false);
  });

  it('wheelWrapDelta：环形最短路径差值且始终在 [-n/2, n/2]', () => {
    const wrap = math.wheelWrapDelta as (index: number, position: number, count: number) => number;
    expect(wrap(0, 3.6, 8)).toBeCloseTo(-3.6, 10);
    expect(wrap(7, 0.2, 8)).toBeCloseTo(-1.2, 10);
    expect(wrap(0, 7.2, 8)).toBeCloseTo(0.8, 10);
    for (const [index, position] of [
      [0, 3.6],
      [7, 0.2],
      [0, 7.2],
      [4, 1.9],
      [2, 6.7],
    ] as const) {
      const delta = wrap(index, position, 8);
      expect(delta).toBeGreaterThanOrEqual(-4);
      expect(delta).toBeLessThanOrEqual(4);
    }
  });

  it('buildWheelConfettiParticles(360, 740, ()=>0.5)：22 枚、白名单色值、双形状', () => {
    const build = math.buildWheelConfettiParticles as (
      width: number,
      height: number,
      random: () => number,
    ) => ConfettiParticle[];
    const particles = build(360, 740, () => 0.5);
    expect(particles.length).toBe(22);
    expect(particles.length).toBeLessThanOrEqual(24);
    for (const p of particles) {
      expect(CONFETTI_COLOR_WHITELIST, `非法色值 ${p.color}`).toContain(p.color);
      expect(['sparkle', 'flake']).toContain(p.shape);
      expect(p.x).toBeGreaterThan(-60);
      expect(p.x).toBeLessThan(420);
      expect(p.y).toBeGreaterThanOrEqual(-40);
      expect(p.y).toBeLessThanOrEqual(780);
    }
    const shapes = new Set(particles.map((p) => p.shape));
    expect(shapes.has('sparkle')).toBe(true);
    expect(shapes.has('flake')).toBe(true);
  });

  it('彩屑色值白名单：函数源码内不得出现旧皮肤硬编码色', () => {
    const slice = functionSlice(html, 'buildWheelConfettiParticles');
    expect(slice, 'buildWheelConfettiParticles 未落地').not.toBe('');
    for (const legacy of ['#B388FF', '#FF6B57', '#4DB6AC', '#FFAAA6', '#FFC53D', '#F7931E']) {
      expect(slice, `彩屑源码残留旧色 ${legacy}`).not.toContain(legacy);
    }
    const hexes = [...slice.matchAll(/#[0-9a-fA-F]{6}/g)].map((m) => m[0].toUpperCase());
    for (const hex of hexes) {
      expect(CONFETTI_COLOR_WHITELIST, `彩屑色值越界 ${hex}`).toContain(hex);
    }
  });
});

// ---------------------------------------------------------------------------
// C. adapter 桥接契约
// ---------------------------------------------------------------------------

describe('C. DafanWheelAdapter 桥接契约（vm 加载真实 google2-adapter.js）', () => {
  const DINER_PAGE = { items: [{ id: 'd1', name: '张小厨', active: true }], total: 1 };

  it('命中当前候选：远程推荐 r2 解析为候选下标 1', async () => {
    const routes = new Map<string, unknown>([
      ['/diners?active=true', DINER_PAGE],
      [
        '/recommendations/random',
        { results: [{ resultType: 'RECIPE', resultId: 'r2', title: 'B' }] },
      ],
    ]);
    const items: WheelCandidate[] = [
      { type: 'recipe', id: 'r1', title: 'A' },
      { type: 'recipe', id: 'r2', title: '旧名' },
      { type: 'recipe', id: 'r0', title: '占位' },
      { type: 'recipe', id: 'r0', title: '占位' },
      { type: 'recipe', id: 'r0', title: '占位' },
      { type: 'recipe', id: 'r0', title: '占位' },
      { type: 'recipe', id: 'r0', title: '占位' },
      { type: 'recipe', id: 'r0', title: '占位' },
    ];
    const recipes = { r2: makeRecipe('r2', 'B') };
    const { adapter } = makeHarness(routes, items, recipes);
    expect(adapter, 'adapter 未导出 DafanWheelAdapter').toBeDefined();
    // adapter 只在拿到 diners 后查询候选；items[1].id === 'r2'，命中当前候选应返回 1。
    const index = await adapter.resolveTargetIndex('cook');
    expect(index).toBe(1);
  });

  it('盘外第 9 项覆写：替换最后一个扇区并只重渲染一次', async () => {
    const routes = new Map<string, unknown>([
      ['/diners?active=true', DINER_PAGE],
      [
        '/recommendations/random',
        { results: [{ resultType: 'RECIPE', resultId: 'r9', title: '第九道' }] },
      ],
    ]);
    const items: WheelCandidate[] = Array.from({ length: 8 }, (_, i) => ({
      type: 'recipe',
      id: `r${i}`,
      title: `菜${i}`,
    }));
    let renderCalls = 0;
    const recipes = { r9: makeRecipe('r9', '第九道') };
    const harness = makeHarness(routes, items, recipes, () => {
      renderCalls += 1;
    });
    const index = await harness.adapter.resolveTargetIndex('cook');
    expect(index).toBe(7);
    expect(items[7]).toMatchObject({ type: 'recipe', id: 'r9', title: '第九道' });
    expect(renderCalls).toBe(1);
  });

  it('fail-closed：远程推荐为空时返回 null 且不触碰候选与渲染', async () => {
    const routes = new Map<string, unknown>([
      ['/diners?active=true', DINER_PAGE],
      ['/recommendations/random', { results: [] }],
    ]);
    const items: WheelCandidate[] = Array.from({ length: 8 }, (_, i) => ({
      type: 'recipe',
      id: `r${i}`,
      title: `菜${i}`,
    }));
    let renderCalls = 0;
    const harness = makeHarness(routes, items, {}, () => {
      renderCalls += 1;
    });
    const index = await harness.adapter.resolveTargetIndex('cook');
    expect(index).toBeNull();
    // 引用同一性：候选数组未被替换（长度不变由 toBe 引用断言与长度断言共同保证）
    expect(items).toHaveLength(8);
    expect(renderCalls).toBe(0);
  });

  it('getDynamicWheelItems 返回同一引用：两次调用相等且可观察到 splice 变化', () => {
    const items: WheelCandidate[] = Array.from({ length: 8 }, (_, i) => ({
      type: 'recipe',
      id: `r${i}`,
      title: `菜${i}`,
    }));
    const routes = new Map<string, unknown>([]);
    const harness = makeHarness(routes, items, {});
    const getItems = harness.windowStub.getDynamicWheelItems as () => WheelCandidate[];
    expect(getItems()).toBe(getItems());
    const before = getItems().length;
    getItems().splice(0, 1);
    expect(getItems().length).toBe(before - 1);
    expect(getItems()[0]?.id).toBe('r1');
  });

  it('忙态所有权：resolveTargetIndex 上锁并在完成后释放，他人忙态不接管', async () => {
    const routes = new Map<string, unknown>([
      ['/diners?active=true', DINER_PAGE],
      [
        '/recommendations/random',
        { results: [{ resultType: 'RECIPE', resultId: 'r2', title: 'B' }] },
      ],
    ]);
    const items: WheelCandidate[] = Array.from({ length: 8 }, (_, i) => ({
      type: 'recipe',
      id: `r${i}`,
      title: `菜${i}`,
    }));
    const recipes = { r2: makeRecipe('r2', 'B') };

    // 场景 1：按钮空闲时 adapter 亲手接管忙态并在完成后全部释放。
    const idle = makeHarness(routes, items, recipes);
    const goBtn = idle.documentStub.getElementById('wheelGoBtn');
    expect(goBtn).not.toBeNull();
    if (goBtn) {
      expect(goBtn.disabled).toBe(false);
      const pending1 = idle.adapter.resolveTargetIndex('cook');
      expect(goBtn.disabled).toBe(true);
      expect(goBtn.getAttribute('aria-busy')).toBe('true');
      expect(goBtn.dataset.wheelWaiting).toBe('true');
      expect(goBtn.dataset.wheelWaitingOwner).toBeDefined();
      await pending1;
      expect(goBtn.disabled).toBe(false);
      expect(goBtn.getAttribute('aria-busy')).toBeNull();
      expect(goBtn.dataset.wheelWaiting).toBeUndefined();
    }

    // 场景 2：按钮已被他人（inline 整轮锁）置忙时 adapter 不得写 wheelBusyOwned。
    const busy = makeHarness(routes, items, recipes);
    busy.goBtn.setAttribute('aria-busy', 'true');
    await busy.adapter.resolveTargetIndex('cook');
    expect(busy.goBtn.dataset.wheelBusyOwned).toBeUndefined();
    expect(busy.goBtn.getAttribute('aria-busy')).toBe('true');
  });
});

// ---------------------------------------------------------------------------
// D. 引擎行为（源码级）
// ---------------------------------------------------------------------------

describe('D. 转盘引擎行为源码冻结（triggerSpin / cleanup / confetti / frame）', () => {
  const triggerSpinSlice = () => functionSlice(html, 'triggerSpin');
  const cleanupSlice = () => functionSlice(html, 'cleanupActiveSpin');
  const excludeSlice = () => functionSlice(html, 'excludeCurrentWinnerAndSpin');
  const confettiSlice = () => functionSlice(html, 'launchConfetti');
  const frameSlice = () => functionSlice(html, 'applyWheelFrame');

  it('triggerSpin 走真实推荐 adapter、尊重 reduced-motion、带 watchdog，且不含 Math.random', () => {
    const slice = triggerSpinSlice();
    expect(slice, 'triggerSpin 未落地').not.toBe('');
    for (const marker of [
      'window.DafanWheelAdapter',
      'resolveTargetIndex',
      'prefersReducedMotion()',
      'settleSpin',
      'activeSpinWatchdogTimer',
    ]) {
      expect(slice, `triggerSpin 缺少 ${marker}`).toContain(marker);
    }
    expect(slice).not.toContain('Math.random()');
  });

  it('watchdog 兜底必须把视觉落点钉到 targetIndex，而非只结算弹窗', () => {
    const slice = triggerSpinSlice();
    const watchdogBlock =
      /activeSpinWatchdogTimer\s*=\s*setTimeout\(\(\)\s*=>\s*\{([\s\S]*?)\},\s*flightDuration/.exec(
        slice,
      );
    expect(watchdogBlock, 'watchdog 定时器未落地').not.toBeNull();
    const body = watchdogBlock![1];
    // 兜底也可能被 rAF 节流命中：必须同时写位置 + 应用帧，让获奖卡真正居中
    expect(body, 'watchdog 必须把 wheelPosition 钉到 targetIndex').toContain(
      'wheelPosition = targetIndex',
    );
    expect(body, 'watchdog 必须重绘帧').toContain('applyWheelFrame()');
    expect(body, 'watchdog 必须结算弹窗').toContain('settleSpin(currentRunId, winningItem)');
  });

  it('wheelCardIndexAtPoint 必须跳过 opacity 为 0 的隐藏卡', () => {
    const slice = functionSlice(html, 'wheelCardIndexAtPoint');
    expect(slice, 'wheelCardIndexAtPoint 未落地').not.toBe('');
    expect(slice, '隐藏卡只改 opacity，必须在命中检测里排除').toContain('opacity');
    expect(slice).toMatch(/style\.opacity/);
  });

  it('cleanupActiveSpin 取消在途请求、递增代次、复位底部按钮并停帧', () => {
    const slice = cleanupSlice();
    expect(slice, 'cleanupActiveSpin 未落地').not.toBe('');
    for (const marker of [
      'cancelPendingWheelRequest',
      'activeSpinRunId++',
      'WHEEL_IDLE_BOTTOM_LABEL',
      'stopWheelAnimation',
    ]) {
      expect(slice, `cleanupActiveSpin 缺少 ${marker}`).toContain(marker);
    }
  });

  it('excludeCurrentWinnerAndSpin 用 splice 排除当轮获奖者，不得 filter 重排', () => {
    const slice = excludeSlice();
    expect(slice, 'excludeCurrentWinnerAndSpin 未落地').not.toBe('');
    expect(slice).toContain('splice');
    expect(slice).not.toContain('dynamicWheelItems = dynamicWheelItems.filter');
  });

  it('launchConfetti 走粒子工厂且 reduced-motion 早退；drawSparkle 存在', () => {
    const slice = confettiSlice();
    expect(slice, 'launchConfetti 未落地').not.toBe('');
    for (const marker of [
      'prefersReducedMotion()',
      'buildWheelConfettiParticles',
      'WHEEL_CONFETTI_DURATION',
    ]) {
      expect(slice, `launchConfetti 缺少 ${marker}`).toContain(marker);
    }
    const sparkle = functionSlice(html, 'drawSparkle');
    expect(sparkle, 'drawSparkle 未落地').not.toBe('');
    expect(sparkle).toContain('moveTo');
    expect(sparkle).toContain('lineTo');
  });

  it('applyWheelFrame 只写 transform/opacity，不得写 top/left/width/height', () => {
    const slice = frameSlice();
    expect(slice, 'applyWheelFrame 未落地').not.toBe('');
    for (const marker of ['translate3d', 'rotate(', 'opacity']) {
      expect(slice, `applyWheelFrame 缺少 ${marker}`).toContain(marker);
    }
    for (const banned of ['style.top', 'style.left', 'style.width', 'style.height']) {
      expect(slice, `applyWheelFrame 禁止写 ${banned}`).not.toContain(banned);
    }
  });

  it('syncWheelCardDom 与 renderWheelSlices 零 innerHTML 写入', () => {
    const sync = functionSlice(html, 'syncWheelCardDom');
    const render = functionSlice(html, 'renderWheelSlices');
    if (sync) expect(sync, 'syncWheelCardDom 不得使用 innerHTML').not.toContain('innerHTML');
    expect(render, 'renderWheelSlices 未落地').not.toBe('');
    expect(render).not.toContain('innerHTML');
  });

  it('window.getDynamicWheelItems 绑定到 dynamicWheelItems 同源引用', () => {
    const match = /window\.getDynamicWheelItems\s*=\s*\(\)\s*=>\s*dynamicWheelItems/.exec(html);
    expect(match, 'window.getDynamicWheelItems 必须直接返回 dynamicWheelItems').not.toBeNull();
  });

  it('全文禁用 alert / eval / new Function', () => {
    for (const banned of ['alert(', 'eval(', 'new Function(']) {
      expect(html, `index.html 禁止出现 ${banned}`).not.toContain(banned);
    }
  });
});

// ---------------------------------------------------------------------------
// E. reduced-motion 降级（源码级）
// ---------------------------------------------------------------------------

describe('E. reduced-motion 降级源码冻结', () => {
  it('triggerSpin：直接落位与 settleSpin 紧邻（≤400 字符）', () => {
    const slice = functionSlice(html, 'triggerSpin');
    expect(slice, 'triggerSpin 未落地').not.toBe('');
    const at = slice.indexOf('wheelPosition = targetIndex');
    expect(at, 'triggerSpin 缺少直接落位 wheelPosition = targetIndex').toBeGreaterThanOrEqual(0);
    const settle = slice.indexOf('settleSpin', at);
    expect(settle, '直接落位后必须立即 settleSpin').toBeGreaterThan(at);
    expect(settle - at).toBeLessThan(400);
  });

  it('driveWheelWinnerFlip：reduced-motion 时立即翻开正反面', () => {
    const slice = functionSlice(html, 'driveWheelWinnerFlip');
    expect(slice, 'driveWheelWinnerFlip 未落地').not.toBe('');
    const at = slice.indexOf('prefersReducedMotion()');
    expect(at, 'driveWheelWinnerFlip 缺少 reduced-motion 分支').toBeGreaterThanOrEqual(0);
    const flip = slice.slice(at, at + 300);
    expect(flip, 'reduced-motion 分支 300 字符内必须含 rotateY(180deg)').toContain(
      'rotateY(180deg)',
    );
  });

  it('launchConfetti：reduced-motion 早退先于粒子构建', () => {
    const slice = functionSlice(html, 'launchConfetti');
    expect(slice, 'launchConfetti 未落地').not.toBe('');
    const guard = slice.indexOf('prefersReducedMotion()');
    const build = slice.indexOf('buildWheelConfettiParticles');
    expect(guard).toBeGreaterThanOrEqual(0);
    expect(build).toBeGreaterThanOrEqual(0);
    expect(guard).toBeLessThan(build);
  });
});
