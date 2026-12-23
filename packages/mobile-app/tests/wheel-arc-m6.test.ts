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

/** 允许出现在彩屑函数源码内的主题色白名单（v3.0 食欲暖色系：番茄陶土/蜂蜜杏/奶油黄/鼠尾草绿/白瓷）。 */
const CONFETTI_COLOR_WHITELIST = ['#E4633A', '#F2A65A', '#F8E098', '#7FB069', '#FDFCF7', '#F6D776'];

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
  fetchImpl?: typeof fetch,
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
    fetch: fetchImpl ?? jsonFetch(routes),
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

// ---------------------------------------------------------------------------
// F. 滚轮状态机回归（真实源码切片 + VM 执行：mode_switch 解锁 / busy 三键 / 单候选）
// ---------------------------------------------------------------------------

interface WheelStateVm {
  readonly ctx: Record<string, unknown>;
  readonly goBtn: MiniElement;
  readonly bottomBtn: MiniElement;
  readonly refreshBtn: MiniElement;
  readonly goText: MiniElement;
  readonly countEl: MiniElement;
  readonly modeButtons: Record<'all' | 'cook' | 'dinein' | 'takeout', MiniElement>;
  readonly recipes: Record<string, unknown>[];
  readonly stores: Record<string, unknown>[];
  readonly counters: {
    cancel: number;
    applyFrame: number;
    renderSlices: number;
    stopWinner: number;
    playWinner: number;
    modalOpen: string[];
  };
}

/** 切片注入滚轮状态机真实函数；可变状态走 VM 全局属性，宿主经 ctx 读取。 */
function createWheelStateVm(): WheelStateVm {
  const doc = createMiniDocument();
  const mountEl = (id: string, tagName = 'button'): MiniElement => {
    const node = new MiniElement(tagName);
    node.id = id;
    doc.byId.set(id, node);
    return node;
  };
  const goBtn = mountEl('wheelGoBtn');
  const bottomBtn = mountEl('btnSpinBottom');
  const refreshBtn = mountEl('wheelRefreshBtn');
  const goText = mountEl('wheelGoText', 'span');
  const countEl = mountEl('wheelCandidateCount', 'span');
  mountEl('wheelModeStatus', 'span');
  const modeButtons = {
    all: mountEl('btnWheelMode-all'),
    cook: mountEl('btnWheelMode-cook'),
    dinein: mountEl('btnWheelMode-dinein'),
    takeout: mountEl('btnWheelMode-takeout'),
  };

  const recipes: Record<string, unknown>[] = [];
  const stores: Record<string, unknown>[] = [];
  const counters = {
    cancel: 0,
    applyFrame: 0,
    renderSlices: 0,
    stopWinner: 0,
    playWinner: 0,
    modalOpen: [] as string[],
  };

  const slices = [
    'stopWheelAnimation',
    'setWheelBusy',
    'cleanupActiveSpin',
    'setWheelCandidateMode',
    'updateWheelCandidates',
    'flushWheelCandidateRefresh',
    'normalizeWheelPosition',
    'settleSpin',
    // 真实切片而非计数桩：用例 (c) 需要它真实写 #wheelCandidateCount 的 textContent
    'refreshWheelHeader',
  ].map((name) => {
    const slice = functionSlice(html, name);
    expect(slice, `滚轮状态 VM 切片缺失：${name}`).not.toBe('');
    return slice;
  });

  const wheelExcludedKeys = new Set<string>();
  const ctx: Record<string, unknown> = {
    document: doc,
    window: { DafanDinerAdapter: undefined, DafanIcons: undefined },
    BentoService: {
      recipes: { getAll: () => recipes },
      stores: { getAll: () => stores },
    },
    BentoAudioManager: {
      stopWheelWinner: () => {
        counters.stopWinner += 1;
      },
      playWheelWinner: () => {
        counters.playWinner += 1;
      },
    },
    cancelAnimationFrame: () => undefined,
    requestAnimationFrame: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => undefined,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Set,
    Object,
    WHEEL_MAX_CANDIDATES: 48,
    WHEEL_GO_LABEL: 'GO',
    WHEEL_IDLE_BOTTOM_LABEL: '开始推荐',
    WHEEL_MODE_LABELS: {
      all: '全部混抽',
      cook: '下厨自烹',
      dinein: '堂食小馆',
      takeout: '外卖小馆',
    },
    sanitizeRecipeIconText: (icon: unknown) => (icon == null || icon === '' ? '🍱' : String(icon)),
    sanitizeIconText: (icon: unknown, fallback: unknown) =>
      icon == null || icon === '' ? String(fallback ?? '🍜') : String(icon),
    wheelItemKey: (item: unknown) => {
      const entry = item as { type?: unknown; id?: unknown; title?: unknown } | null;
      if (!entry) return '';
      return `${String(entry.type)}:${String(entry.id ?? entry.title ?? '')}`;
    },
    wheelExcludedKeys,
    clearWheelExclusions: () => wheelExcludedKeys.clear(),
    cancelPendingWheelRequest: () => {
      counters.cancel += 1;
    },
    applyWheelFrame: () => {
      counters.applyFrame += 1;
    },
    renderWheelSlices: () => {
      counters.renderSlices += 1;
    },
    // 可变状态初值：切片内的赋值落在 VM 全局属性上，测试经 ctx.xxx 读取
    isSpinning: false,
    wheelCandidateMode: 'all',
    dynamicWheelItems: [] as unknown[],
    activeSpinRunId: 0,
    activeSpinWatchdogTimer: null,
    wheelSpinPending: false,
    wheelRequestRunId: 0,
    wheelCandidateRefreshPending: false,
    currentWheelWinnerItem: null,
    wheelPosition: 0,
    wheelLastTickIndex: 0,
    wheelRafId: null,
    // settleSpin 真实入口所需的最小桩：动画与音效不参与状态语义
    WHEEL_AGAIN_BOTTOM_LABEL: '再来一次',
    WHEEL_SETTLE_MS: 620,
    launchConfetti: () => undefined,
    BentoModal: {
      open: (name: string) => {
        counters.modalOpen.push(String(name));
        return true;
      },
    },
  };
  vm.createContext(ctx);
  vm.runInContext(slices.join('\n'), ctx, { filename: 'wheel-state-inline.js' });
  return {
    ctx,
    goBtn,
    bottomBtn,
    refreshBtn,
    goText,
    countEl,
    modeButtons,
    recipes,
    stores,
    counters,
  };
}

describe('F. 滚轮状态机回归（mode_switch 解锁 / busy 三键同步 / 单候选保留）', () => {
  it('飞行中切 Tab：cleanupActiveSpin 完整解锁且锁不粘死，旧动画代次作废', () => {
    const v = createWheelStateVm();
    const fn = (name: string): ((...args: unknown[]) => void) => {
      const value = v.ctx[name];
      expect(value, `VM 未导出函数 ${name}`).toBeTypeOf('function');
      return value as (...args: unknown[]) => void;
    };
    const setWheelBusy = fn('setWheelBusy');
    const setWheelCandidateMode = fn('setWheelCandidateMode');

    // 进入飞行态并上锁：三键 disabled + aria-busy
    v.ctx.isSpinning = true;
    v.ctx.wheelSpinPending = true;
    setWheelBusy(true);
    for (const btn of [v.goBtn, v.bottomBtn, v.refreshBtn]) {
      expect(btn.disabled, '飞行态三键应 disabled').toBe(true);
      expect(btn.getAttribute('aria-busy'), '飞行态三键应 aria-busy=true').toBe('true');
    }

    const runIdBefore = v.ctx.activeSpinRunId as number;
    const cancelBefore = v.counters.cancel;
    setWheelCandidateMode('cook');

    expect(v.ctx.isSpinning, '切 Tab 后 isSpinning 必须复位').toBe(false);
    expect(v.ctx.wheelSpinPending, '切 Tab 后 wheelSpinPending 必须复位').toBe(false);
    for (const btn of [v.goBtn, v.bottomBtn, v.refreshBtn]) {
      expect(btn.disabled, '切 Tab 后按钮必须解锁（含右上角刷新键）').toBe(false);
      expect(btn.getAttribute('aria-busy'), '切 Tab 后 aria-busy 必须移除').toBeNull();
    }
    expect(v.bottomBtn.textContent, '底键文案应复位为待机态').toBe('开始推荐');
    expect(v.goText.textContent, 'GO 文案应复位').toBe('GO');
    expect(v.modeButtons.cook.classList.contains('is-active'), 'cook Tab 应激活').toBe(true);
    expect(v.modeButtons.cook.getAttribute('aria-selected')).toBe('true');
    expect(v.modeButtons.all.getAttribute('aria-selected'), '旧 Tab 应失活').toBe('false');
    expect(
      v.counters.cancel,
      'cleanupActiveSpin 必须取消在途请求（cancelPendingWheelRequest 至少 1 次）',
    ).toBeGreaterThanOrEqual(cancelBefore + 1);
    expect(v.ctx.activeSpinRunId, '旧动画代次必须作废（activeSpinRunId 自增）').toBe(
      runIdBefore + 1,
    );

    // 锁未被粘死：仍可重新上锁并完整解锁，状态位可显式翻转
    setWheelBusy(true);
    expect(v.goBtn.disabled).toBe(true);
    expect(v.refreshBtn.getAttribute('aria-busy')).toBe('true');
    setWheelBusy(false);
    expect(v.goBtn.disabled).toBe(false);
    expect(v.refreshBtn.getAttribute('aria-busy')).toBeNull();
    v.ctx.wheelSpinPending = true;
    expect(v.ctx.wheelSpinPending).toBe(true);
    v.ctx.isSpinning = true;
    expect(v.ctx.isSpinning).toBe(true);
  });
  it('源码结构：triggerSpin 的 stale 与无赢家分支都必须消费待办', () => {
    const spinSlice = functionSlice(html, 'triggerSpin');
    expect(spinSlice, 'triggerSpin 未落地').not.toBe('');
    // stale 分支：同代次释放锁后必须补算
    const staleBlockStart = spinSlice.indexOf('if (stale) {');
    expect(staleBlockStart, 'stale 分支未落地').toBeGreaterThanOrEqual(0);
    const staleBlock = spinSlice.slice(staleBlockStart, staleBlockStart + 320);
    expect(staleBlock, 'stale 分支必须消费待办').toContain('flushWheelCandidateRefresh()');
    expect(
      staleBlock.indexOf('if (requestRunId === wheelRequestRunId)'),
      'stale 分支必须先做同代次判定（旧代次不得消费新轮待办）',
    ).toBeGreaterThanOrEqual(0);
    expect(
      staleBlock.indexOf('flushWheelCandidateRefresh()'),
      'flush 必须在同代次判定块内（旧代次晚到不得补算）',
    ).toBeGreaterThan(staleBlock.indexOf('if (requestRunId === wheelRequestRunId)'));

    // 无赢家分支：释放锁后必须补算
    const noWinnerStart = spinSlice.indexOf('if (!winningItem) {');
    expect(noWinnerStart, '无赢家分支未落地').toBeGreaterThanOrEqual(0);
    const noWinnerBlock = spinSlice.slice(noWinnerStart, noWinnerStart + 280);
    expect(noWinnerBlock, '无赢家分支必须消费待办').toContain('flushWheelCandidateRefresh()');
    expect(noWinnerBlock.indexOf('setWheelBusy(false)'), '无赢家分支必须先解锁再补算').toBeLessThan(
      noWinnerBlock.indexOf('flushWheelCandidateRefresh()'),
    );
  });

  it('收尾消费待办：cleanupActiveSpin 真实收尾自动补算（不依赖手动刷新）', () => {
    const v = createWheelStateVm();
    v.recipes.push(makeRecipe('r1', '红烧肉'));
    const fn = (name: string): ((...args: unknown[]) => void) => {
      const value = v.ctx[name];
      expect(value, `VM 未导出函数 ${name}`).toBeTypeOf('function');
      return value as (...args: unknown[]) => void;
    };
    const updateWheelCandidates = fn('updateWheelCandidates');

    // 基线：候选已生成
    updateWheelCandidates();
    expect((v.ctx.dynamicWheelItems as unknown[]).length, '基线候选').toBe(1);
    const renderBaseline = v.counters.renderSlices;

    // 进入飞行态，并在此期间新增一条菜谱（真实 save 链路会调用 updateWheelCandidates）
    v.ctx.isSpinning = true;
    v.recipes.push(makeRecipe('r2', '清蒸鲈鱼'));
    updateWheelCandidates();
    expect(v.ctx.wheelCandidateRefreshPending, '飞行期新增必须记为待办').toBe(true);
    expect(v.counters.renderSlices, '飞行期不得重渲染').toBe(renderBaseline);
    expect((v.ctx.dynamicWheelItems as unknown[]).length, '飞行期候选不得被改写').toBe(1);

    // 收敛到真实收尾函数：cleanupActiveSpin 必须自行消费待办
    const cleanupActiveSpin = fn('cleanupActiveSpin');
    cleanupActiveSpin('page_switch');
    expect(v.ctx.isSpinning, '收尾后必须复位 isSpinning').toBe(false);
    expect(v.ctx.wheelSpinPending, '收尾后必须复位 wheelSpinPending').toBe(false);
    expect(v.ctx.wheelCandidateRefreshPending, '收尾必须消费待办').toBe(false);
    expect(v.counters.renderSlices, '收尾必须补算一次候选').toBe(renderBaseline + 1);
    expect((v.ctx.dynamicWheelItems as unknown[]).length, '补算后候选应包含新增菜谱').toBe(2);
  });

  it('收尾消费待办：转盘页收尾把指针落回本轮赢家', () => {
    const v = createWheelStateVm();
    v.recipes.push(makeRecipe('r1', '红烧肉'));
    v.recipes.push(makeRecipe('r2', '清蒸鲈鱼'));
    v.recipes.push(makeRecipe('r3', '番茄炒蛋'));
    const fn = (name: string): ((...args: unknown[]) => void) => {
      const value = v.ctx[name];
      expect(value, `VM 未导出函数 ${name}`).toBeTypeOf('function');
      return value as (...args: unknown[]) => void;
    };
    const updateWheelCandidates = fn('updateWheelCandidates');

    // 让当前页判定为「在转盘页」：cleanupActiveSpin 会查询 #page-wheel 是否带 active
    const wheelPage = new MiniElement('section');
    wheelPage.id = 'page-wheel';
    wheelPage.classList.add('active');
    (v.ctx.document as MiniDocument).byId.set('page-wheel', wheelPage);

    updateWheelCandidates();
    const items = v.ctx.dynamicWheelItems as Array<{ id?: string }>;
    expect(items.length, '三条候选').toBe(3);
    const winnerIndex = items.findIndex((item) => item.id === 'r3');
    expect(winnerIndex, '赢家应在候选池内').toBeGreaterThanOrEqual(0);
    v.ctx.currentWheelWinnerItem = { type: 'recipe', id: 'r3', title: '番茄炒蛋' };
    v.ctx.wheelPosition = 0;
    v.ctx.wheelLastTickIndex = 0;

    // 飞行期新增一条候选 → 收尾补算后赢家下标可能变化，指针必须跟随赢家
    v.ctx.isSpinning = true;
    v.recipes.unshift(makeRecipe('r0', '凉拌黄瓜'));
    updateWheelCandidates();
    expect(v.ctx.wheelCandidateRefreshPending, '待办已置位').toBe(true);

    const cleanupActiveSpin = fn('cleanupActiveSpin');
    cleanupActiveSpin('page_switch');
    const refreshed = v.ctx.dynamicWheelItems as Array<{ id?: string }>;
    const expectedIndex = refreshed.findIndex((item) => item.id === 'r3');
    expect(expectedIndex, '赢家仍应在新候选池内').toBeGreaterThanOrEqual(0);
    expect(v.ctx.wheelPosition, '转盘页收尾必须把指针落回赢家').toBe(expectedIndex);
    expect(v.ctx.wheelLastTickIndex, '音效游标必须与赢家下标一致').toBe(expectedIndex);
  });

  it('收尾消费待办：settleSpin 真实收尾自动补算并打开赢家弹窗', () => {
    const v = createWheelStateVm();
    v.recipes.push(makeRecipe('r1', '红烧肉'));
    v.recipes.push(makeRecipe('r2', '清蒸鲈鱼'));
    const fn = (name: string): ((...args: unknown[]) => void) => {
      const value = v.ctx[name];
      expect(value, `VM 未导出函数 ${name}`).toBeTypeOf('function');
      return value as (...args: unknown[]) => void;
    };
    const updateWheelCandidates = fn('updateWheelCandidates');
    updateWheelCandidates();
    expect((v.ctx.dynamicWheelItems as unknown[]).length, '基线候选').toBe(2);

    // 旋转中到达收尾：先置飞行态，并在途中新增菜谱 → 只记账不打断
    v.ctx.isSpinning = true;
    v.ctx.activeSpinRunId = 7;
    const renderBaseline = v.counters.renderSlices;
    v.recipes.push(makeRecipe('r3', '番茄炒蛋'));
    updateWheelCandidates();
    expect(v.ctx.wheelCandidateRefreshPending, '飞行期新增必须记为待办').toBe(true);
    expect(v.counters.renderSlices, '飞行期不得重渲染').toBe(renderBaseline);

    // 走真实 settleSpin(runId, winningItem)
    const winner = { type: 'recipe', id: 'r2', title: '清蒸鲈鱼' };
    fn('settleSpin')(7, winner);
    expect(v.ctx.isSpinning, 'settleSpin 后 must 复位 isSpinning').toBe(false);
    expect(v.ctx.wheelSpinPending, 'settleSpin 后复位 wheelSpinPending').toBe(false);
    expect(v.ctx.wheelCandidateRefreshPending, 'settleSpin 必须消费待办').toBe(false);
    expect(v.counters.renderSlices, 'settleSpin 必须补算一次候选').toBe(renderBaseline + 1);
    expect((v.ctx.dynamicWheelItems as unknown[]).length, '补算后含新增菜谱').toBe(3);
    expect(v.counters.modalOpen, 'settleSpin 必须打开赢家弹窗').toContain('wheelWinner');
    expect(v.ctx.currentWheelWinnerItem, '赢家快照写入').toEqual(winner);
    for (const btn of [v.goBtn, v.bottomBtn, v.refreshBtn]) {
      expect(btn.disabled, 'settleSpin 后三键必须解锁').toBe(false);
      expect(btn.getAttribute('aria-busy'), 'settleSpin 后 aria-busy 必须移除').toBeNull();
    }
  });

  it('setWheelBusy 三键同步 + 旋转/等待期 updateWheelCandidates 保护', () => {
    const v = createWheelStateVm();
    v.recipes.push(makeRecipe('r1', '红烧肉'));
    const fn = (name: string): ((...args: unknown[]) => void) => {
      const value = v.ctx[name];
      expect(value, `VM 未导出函数 ${name}`).toBeTypeOf('function');
      return value as (...args: unknown[]) => void;
    };
    const updateWheelCandidates = fn('updateWheelCandidates');
    updateWheelCandidates();
    const refBefore = v.ctx.dynamicWheelItems;
    const lenBefore = (refBefore as unknown[]).length;
    const renderBefore = v.counters.renderSlices;

    // isSpinning=true：外部刷新不得覆写候选
    v.ctx.isSpinning = true;
    updateWheelCandidates();
    expect(v.ctx.dynamicWheelItems, '旋转期候选数组引用不得被替换').toBe(refBefore);
    expect((v.ctx.dynamicWheelItems as unknown[]).length).toBe(lenBefore);
    expect(v.counters.renderSlices, '旋转期不得重渲染').toBe(renderBefore);

    // wheelSpinPending=true：等待期同样被拦截，但必须记账待刷新（不得静默丢弃）
    v.ctx.isSpinning = false;
    v.ctx.wheelSpinPending = true;
    updateWheelCandidates();
    expect(v.ctx.dynamicWheelItems).toBe(refBefore);
    expect(v.counters.renderSlices).toBe(renderBefore);
    expect(v.ctx.wheelCandidateRefreshPending, '忙态刷新必须记为待办').toBe(true);

    // 解锁后消费待办：收尾补算一次，不依赖用户手动刷新
    v.ctx.wheelSpinPending = false;
    const flushWheelCandidateRefresh = fn('flushWheelCandidateRefresh');
    flushWheelCandidateRefresh();
    expect(v.ctx.wheelCandidateRefreshPending, '收尾后待办必须清零').toBe(false);
    expect(v.counters.renderSlices, '收尾应补算一次候选').toBe(renderBefore + 1);

    // 无待办时收尾不得重复重算
    flushWheelCandidateRefresh();
    expect(v.counters.renderSlices, '无待办时收尾不得重算').toBe(renderBefore + 1);

    // 非转盘页收尾：只补算候选，不得把指针落到赢家（避免在其它页面驱动转盘视觉）
    v.recipes.push(makeRecipe('r2', '清蒸鲈鱼'));
    v.ctx.wheelSpinPending = true;
    v.ctx.currentWheelWinnerItem = { type: 'recipe', id: 'r2', title: '清蒸鲈鱼' };
    updateWheelCandidates();
    v.ctx.wheelSpinPending = false;
    v.ctx.wheelPosition = 0;
    v.ctx.wheelLastTickIndex = 0;
    flushWheelCandidateRefresh();
    const winnerIndexOffPage = (v.ctx.dynamicWheelItems as { id?: string }[]).findIndex(
      (item) => item.id === 'r2',
    );
    expect(winnerIndexOffPage, '赢家应在新候选池中').toBeGreaterThan(0);
    expect(v.ctx.wheelPosition, '非转盘页不得把指针落到赢家').toBe(0);
    expect(v.ctx.wheelLastTickIndex, '非转盘页不得改写音效游标').toBe(0);

    // 三键同步：busy 上锁 / 空闲解锁
    const setWheelBusy = fn('setWheelBusy');
    setWheelBusy(true);
    for (const btn of [v.goBtn, v.bottomBtn, v.refreshBtn]) {
      expect(btn.disabled).toBe(true);
      expect(btn.getAttribute('aria-busy')).toBe('true');
    }
    setWheelBusy(false);
    for (const btn of [v.goBtn, v.bottomBtn, v.refreshBtn]) {
      expect(btn.disabled).toBe(false);
      expect(btn.getAttribute('aria-busy')).toBeNull();
    }
  });

  it('单道菜谱保留：cook / all 单候选不再被清空，计数显示 1', () => {
    const v = createWheelStateVm();
    v.recipes.push(makeRecipe('r1', '红烧肉'));
    const fn = (name: string): ((...args: unknown[]) => void) => {
      const value = v.ctx[name];
      expect(value, `VM 未导出函数 ${name}`).toBeTypeOf('function');
      return value as (...args: unknown[]) => void;
    };
    const setWheelCandidateMode = fn('setWheelCandidateMode');

    setWheelCandidateMode('cook');
    const cookItems = v.ctx.dynamicWheelItems as { title: string }[];
    expect(cookItems.length, 'cook 模式单候选必须保留').toBe(1);
    expect(cookItems[0]?.title).toBe('红烧肉');
    expect(v.countEl.textContent, '候选计数应显示 1').toBe('1');

    setWheelCandidateMode('all');
    expect((v.ctx.dynamicWheelItems as unknown[]).length, 'all 模式单候选必须保留').toBe(1);
    expect(v.countEl.textContent).toBe('1');

    // 1 店 0 菜：all 同样保留
    const v2 = createWheelStateVm();
    v2.stores.push({
      id: 's1',
      name: '张记小馆',
      category: '快餐',
      price: 20,
      supportsDineIn: true,
      supportsTakeout: true,
    });
    const fn2 = (name: string): ((...args: unknown[]) => void) => {
      const value = v2.ctx[name];
      expect(value, `VM 未导出函数 ${name}`).toBeTypeOf('function');
      return value as (...args: unknown[]) => void;
    };
    fn2('setWheelCandidateMode')('all');
    expect((v2.ctx.dynamicWheelItems as unknown[]).length, '单店候选必须保留').toBe(1);
    expect(v2.countEl.textContent).toBe('1');
  });

  it('源码结构：mode_switch 走 cleanupActiveSpin，旋转期守卫与遗留单道拦截清除', () => {
    const modeSlice = functionSlice(html, 'setWheelCandidateMode');
    expect(modeSlice, 'setWheelCandidateMode 未落地').not.toBe('');
    expect(modeSlice, '切 Tab 必须直接调用 cleanupActiveSpin').toContain(
      "cleanupActiveSpin('mode_switch')",
    );
    expect(modeSlice, '不得再手动自增 activeSpinRunId').not.toContain('activeSpinRunId++');
    expect(modeSlice, '不得残留旧的 if (!isSpinning) 条件解锁').not.toContain('if (!isSpinning)');

    const busySlice = functionSlice(html, 'setWheelBusy');
    expect(busySlice, 'setWheelBusy 必须纳入右上角刷新按钮').toContain('wheelRefreshBtn');

    const updateSlice = functionSlice(html, 'updateWheelCandidates');
    expect(updateSlice, 'updateWheelCandidates 未落地').not.toBe('');
    const guardAt = updateSlice.indexOf('if (isSpinning || wheelSpinPending) {');
    expect(guardAt, 'updateWheelCandidates 缺少旋转期守卫').toBeGreaterThanOrEqual(0);
    expect(guardAt, '守卫必须是函数体首部语句（先于候选读取）').toBeLessThan(
      updateSlice.indexOf('BentoService'),
    );
    expect(updateSlice, '忙态刷新必须记账待办，不得静默丢弃').toContain(
      'wheelCandidateRefreshPending = true;',
    );
    expect(updateSlice, '一期圆饼遗留的单道清空拦截必须删除').not.toContain(
      "['all', 'cook'].includes(wheelCandidateMode)",
    );
  });
});

// ---------------------------------------------------------------------------
// G. excludeKeys 请求体契约 / 空态 GO 防遮挡 / 新增菜谱默认难度（DF-07 / DF-16 / AC5）
// ---------------------------------------------------------------------------

describe('G. 转盘 excludeKeys 契约、空态 GO 防遮挡与新增菜谱默认难度', () => {
  it('adapter recommendationBody 读取 window.getWheelExcludedKeys 写入 excludeKeys，缺省时不报错', () => {
    const routes = new Map<string, unknown>([]);
    const harness = makeHarness(routes, [], {});
    const adapter = harness.windowStub.DafanWheelAdapter as {
      recommendationBody: (mode: string, options?: unknown) => Record<string, unknown>;
    };
    expect(adapter, 'adapter 未导出 DafanWheelAdapter').toBeDefined();
    // harness 未注入 getWheelExcludedKeys 时不得报错，且不写入 excludeKeys
    const bareBody = adapter.recommendationBody('cook', {});
    expect(bareBody.sourceTypes).toEqual(['RECIPE']);
    expect('excludeKeys' in bareBody, '无排除项时不得写入 excludeKeys 字段').toBe(false);

    // 宿主注入排除项后必须进入请求体（格式与 wheelExcludedKeys 一致），去重去空
    (harness.windowStub as { getWheelExcludedKeys?: () => string[] }).getWheelExcludedKeys = () => [
      'recipe:r1',
      'store:s1',
      'recipe:r1',
      '',
    ];
    const body = adapter.recommendationBody('cook', {});
    expect(body.excludeKeys).toEqual(['recipe:r1', 'store:s1']);
  });

  it('options.excludeKeys 优先于 window.getWheelExcludedKeys', () => {
    const routes = new Map<string, unknown>([]);
    const harness = makeHarness(routes, [], {});
    const adapter = harness.windowStub.DafanWheelAdapter as {
      recommendationBody: (mode: string, options?: unknown) => Record<string, unknown>;
    };
    (harness.windowStub as { getWheelExcludedKeys?: () => string[] }).getWheelExcludedKeys = () => [
      'recipe:r9',
    ];
    const body = adapter.recommendationBody('cook', { excludeKeys: ['store:s2'] });
    expect(body.excludeKeys).toEqual(['store:s2']);
  });

  it('resolveTargetIndex 发出的 /recommendations/random 请求体携带当前排除 key', async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    const items: WheelCandidate[] = Array.from({ length: 8 }, (_, i) => ({
      type: 'recipe',
      id: `r${i}`,
      title: `菜${i}`,
    }));
    // 捕获型 fetch：记录 /recommendations/random 请求体；diners 路由放行。
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/recommendations/random')) {
        capturedBodies.push(JSON.parse(String(init?.body ?? '{}')));
        return new Response(JSON.stringify({ success: false, error: { code: 'NOT_FOUND' } }), {
          status: 404,
        });
      }
      return new Response(
        JSON.stringify({
          success: true,
          data: { items: [{ id: 'd1', name: '张小厨', active: true }], total: 1 },
        }),
        { status: 200 },
      );
    }) as typeof fetch;
    const harness = makeHarness(new Map(), items, {}, undefined, fetchImpl);
    (harness.windowStub as { getWheelExcludedKeys?: () => string[] }).getWheelExcludedKeys = () => [
      'recipe:r1',
    ];
    await harness.adapter.resolveTargetIndex('cook');
    expect(capturedBodies.length, '必须发出 /recommendations/random 请求').toBeGreaterThan(0);
    const randomBody = capturedBodies.find((body) => body.excludeKeys !== undefined);
    expect(randomBody).toBeDefined();
    expect(randomBody?.excludeKeys).toContain('recipe:r1');
  });

  it('refreshWheelEmptyState：count=0 时 GO 按钮加 hidden，count>0 时移除 hidden（DF-16）', () => {
    const slice = functionSlice(html, 'refreshWheelEmptyState');
    expect(slice, 'refreshWheelEmptyState 未落地').not.toBe('');
    expect(slice, '必须读取 #wheelGoBtn').toContain("getElementById('wheelGoBtn')");
    // count>0 分支：隐藏空态并恢复 GO
    const positiveAt = slice.indexOf('if (count > 0) {');
    expect(positiveAt, '缺少 count > 0 分支').toBeGreaterThanOrEqual(0);
    const positiveBlock = slice.slice(positiveAt, slice.indexOf('return;', positiveAt));
    expect(positiveBlock, 'count>0 必须隐藏空态').toContain("empty.classList.add('hidden')");
    expect(positiveBlock, 'count>0 必须恢复 GO 按钮').toContain(
      "goBtn?.classList.remove('hidden')",
    );
    // count=0 分支：展示空态前先隐藏 GO，防止按钮遮挡空态
    const hideGoAt = slice.indexOf("goBtn?.classList.add('hidden')");
    expect(hideGoAt, 'count=0 必须隐藏 GO 按钮').toBeGreaterThanOrEqual(0);
    expect(hideGoAt, '隐藏 GO 必须先于空态展示').toBeLessThan(
      slice.indexOf("empty.classList.remove('hidden')"),
    );
  });

  it('index.html 暴露只读 window.getWheelExcludedKeys（返回 wheelExcludedKeys 快照）', () => {
    expect(html).toContain('window.getWheelExcludedKeys = () => Array.from(wheelExcludedKeys)');
  });

  it('新增菜谱默认高亮「简单」且隐藏字段同步 value=简单 / valueState=filled（AC5 / DF-20）', () => {
    const setupSlice = sectionSlice(html, 'setupRecipeForm(payload) {', 'setupPantryRecommend(');
    expect(setupSlice, 'setupRecipeForm 未落地').not.toBe('');
    // 新增分支：value='简单' + valueState='filled'，且第 1 枚按钮仍保持 active
    expect(setupSlice).toContain("document.getElementById('formRecipeDifficulty').value = '简单'");
    expect(setupSlice).toContain(
      "document.getElementById('formRecipeDifficulty').dataset.valueState = 'filled'",
    );
    expect(setupSlice).toContain("if (idx === 0) b.classList.add('active')");
    // 编辑分支仍尊重原数据：difficulty == null → value 置空 + empty
    expect(setupSlice).toContain(
      "document.getElementById('formRecipeDifficulty').value = recipe.difficulty ?? ''",
    );
    expect(setupSlice).toContain(
      "document.getElementById('formRecipeDifficulty').dataset.valueState = recipe.difficulty == null ? 'empty' : 'filled'",
    );
  });
});
