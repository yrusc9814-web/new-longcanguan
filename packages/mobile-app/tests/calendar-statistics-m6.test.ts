import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

import {
  createMiniDocument,
  MiniElement,
  mount,
  type MiniDocument,
  type MiniElement as MiniElementType,
} from './helpers/mini-dom.js';

/**
 * T-M6-2（VAN-276）月历与统计重构：专项回归。
 * 1) 安全与排雷 2) 双文件日历 3) 统计渲染行为 4) 动效 #16 与周期切换。
 */

const HTML_PATH = resolve(import.meta.dirname, '..', 'index.html');
const html = readFileSync(HTML_PATH, 'utf8');
const ADAPTER_PATH = resolve(import.meta.dirname, '..', 'public', 'google2-adapter.js');
const adapterSource = readFileSync(ADAPTER_PATH, 'utf8');

// --------------------------- 切片工具 ---------------------------

const REGEX_KEYWORDS = /^(return|typeof|case|in|of|new|delete|void|do|else|await)$/;

function braceBalancedSlice(source: string, openBraceIndex: number): string {
  let depth = 0;
  let i = openBraceIndex;
  const n = source.length;
  let prevSignificant = openBraceIndex > 0 ? source[openBraceIndex - 1] : '{';
  let prevWord = '';
  while (i < n) {
    const ch = source[i];
    const next = i + 1 < n ? source[i + 1] : '';
    if (ch === '/' && next === '/') {
      const end = source.indexOf('\n', i);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end < 0 ? n : end + 2;
      continue;
    }
    if (
      ch === '/' &&
      ('([{;,=:!&|?+-*%~<>^'.includes(prevSignificant) || REGEX_KEYWORDS.test(prevWord))
    ) {
      i += 1;
      let inCharClass = false;
      while (i < n) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === '[') inCharClass = true;
        else if (source[i] === ']') inCharClass = false;
        else if (source[i] === '/' && !inCharClass) break;
        i += 1;
      }
      i += 1;
      while (i < n && /[a-z]/i.test(source[i])) i += 1;
      prevSignificant = '/';
      prevWord = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      i += 1;
      while (i < n) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === quote) break;
        if (quote === '`' && source[i] === '$' && source[i + 1] === '{') {
          let templateDepth = 1;
          i += 2;
          while (i < n && templateDepth > 0) {
            if (source[i] === '{') templateDepth += 1;
            else if (source[i] === '}') templateDepth -= 1;
            i += 1;
          }
          continue;
        }
        i += 1;
      }
      i += 1;
      prevSignificant = quote;
      prevWord = '';
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(openBraceIndex, i + 1);
    }
    if (!/\s/.test(ch)) {
      prevSignificant = ch;
      if (/[a-zA-Z0-9_$]/.test(ch)) {
        prevWord = (prevWord + ch).slice(-12);
      } else {
        prevWord = '';
      }
    }
    i += 1;
  }
  throw new Error('大括号未配平：切片起点越界或源码被截断');
}

/** 具名 function 声明切片：参数括号配平后取函数体。 */
function functionSlice(source: string, name: string): string {
  const marker = 'function ' + name + '(';
  const start = source.indexOf(marker);
  if (start < 0) return '';
  const parenStart = start + marker.length - 1;
  let depth = 0;
  let i = parenStart;
  for (; i < source.length; i += 1) {
    if (source[i] === '(') depth += 1;
    else if (source[i] === ')') {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  const open = source.indexOf('{', i);
  return source.slice(start, open) + braceBalancedSlice(source, open);
}

/** const/let/var 声明切片：支持对象字面量、箭头块体与单表达式。 */
function constSlice(source: string, name: string): string {
  const re = new RegExp('(?:const|let|var)\\s+' + name + '\\s*=');
  const match = re.exec(source);
  if (!match) return '';
  const valueStart = match.index;
  const arrowIndex = source.indexOf('=>', valueStart);
  const semiIndex = source.indexOf(';', valueStart);
  if (arrowIndex > 0 && (semiIndex < 0 || arrowIndex < semiIndex)) {
    const afterArrow = source.slice(arrowIndex + 2);
    const trimmed = afterArrow.trimStart();
    if (trimmed.startsWith('{')) {
      const openIdx = arrowIndex + 2 + (afterArrow.length - trimmed.length);
      return source.slice(valueStart, openIdx) + braceBalancedSlice(source, openIdx) + ';';
    }
    return source.slice(valueStart, semiIndex + 1);
  }
  const braceIndex = source.indexOf('{', valueStart);
  const bracketIndex = source.indexOf('[', valueStart);
  const firstOpen = [braceIndex, bracketIndex].filter((idx) => idx >= 0).sort((a, b) => a - b)[0];
  if (firstOpen !== undefined && (semiIndex < 0 || firstOpen < semiIndex)) {
    if (firstOpen === bracketIndex) {
      // 数组字面量：中括号配平
      let depth = 0;
      let i = bracketIndex;
      for (; i < source.length; i += 1) {
        if (source[i] === '[') depth += 1;
        else if (source[i] === ']') {
          depth -= 1;
          if (depth === 0) break;
        }
      }
      return source.slice(valueStart, i + 1) + ';';
    }
    return source.slice(valueStart, firstOpen) + braceBalancedSlice(source, firstOpen) + ';';
  }
  return semiIndex < 0 ? '' : source.slice(valueStart, semiIndex + 1);
}

function sectionSlice(source: string, startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  expect(start, '切片起点未命中：' + startMarker).toBeGreaterThanOrEqual(0);
  const end = source.indexOf(endMarker, start + startMarker.length);
  return source.slice(start, end < 0 ? source.length : end);
}

function pageSection(source: string, pageId: string): string {
  return sectionSlice(source, 'id="' + pageId + '"', '<section');
}

const pageCalendar = pageSection(html, 'page-calendar');
const pageStatistics = pageSection(html, 'page-statistics');

const indexChartSlice = (() => {
  const start = html.indexOf('function renderCalorieTrendChart');
  const nextAnchor = html.indexOf('function renderChannelDonutChart', start);
  const end = html.indexOf('\n', html.indexOf('wrap.replaceChildren(svg);', nextAnchor));
  return html.slice(start, end);
})();

// --------------------------- vm 夹具一：installLegacyDataViews ---------------------------

const ADAPTER_FNS = [
  'mapRecord',
  'pageItems',
  'businessDateParts',
  'daysInBusinessMonth',
  'localDateParts',
  'lastSevenBusinessDays',
  'currentBusinessMonth',
] as const;

const ADAPTER_CONSTS = [
  'MEAL_TYPE_LABELS',
  'SOURCE_TYPE_LABELS',
  'SOURCE_TYPE_ICONS',
  'CALORIE_REFERENCE_KCAL',
  'HOMEMADE_COMPARISON_PER_MEAL',
  'MONTH_DAY_LIMITS',
  'isLeapYear',
  'parseBusinessDate',
] as const;

interface HarnessOptions {
  recordsItems?: { id: string; recordDate: string }[];
  statistics?: Record<string, unknown>;
  fetchImpl?: (path: string) => Promise<Response>;
}

interface Harness {
  windowStub: Record<string, unknown>;
  documentStub: MiniDocument;
  renderCalendar(): Promise<void>;
  renderStatistics(): Promise<void>;
  changeCalendarMonth(delta: number): void;
  switchStatsRange(range: string): void;
}

function mountCalendarAndStats(doc: MiniDocument): void {
  mount(doc, 'calendarCurrentMonthLabel', 'span');
  mount(doc, 'calendarDaysGrid', 'div');
  mount(doc, 'page-statistics', 'section');
  for (const id of [
    'statTotalExpense',
    'statExpenseSub',
    'statTakeoutExpense',
    'statTakeoutCount',
    'statDineInExpense',
    'statDineInCount',
    'statSavedExpense',
    'statCookCount',
    'statSatietyScore',
    'calorieActiveReadout',
    'calorieReferenceHint',
    'chartCalorieTrendWrap',
    'chartChannelDonutWrap',
    'channelLegendList',
    'satietyBarContainer',
    'satietyLegendList',
    'btnStatsRangeMonth',
    'btnStatsRangeWeek',
  ]) {
    mount(doc, id, id.startsWith('btn') ? 'button' : 'div');
  }
}

/** MiniDocument 缺 createTextNode：包一层补齐（renderSourceChart/renderSatiety 需要）。 */
interface TestDocument extends MiniDocument {
  createTextNode(value: string): MiniElement;
}

/** MiniElement 未声明 hidden / title 这类反射属性，测试侧只读断言用。 */
type ReflectedProps = MiniElementType & { hidden?: boolean; title?: string };

function wrapDoc(doc: MiniDocument): TestDocument {
  const wrapper = Object.create(doc) as TestDocument;
  wrapper.createTextNode = (value: string) => {
    const node = new MiniElement('#text');
    node.textContent = String(value);
    return node;
  };
  return wrapper;
}

function defaultStatistics(): Record<string, unknown> {
  return {
    period: { start: '2026-12-01', end: '2026-12-31' },
    costSummary: {
      totalCost: 100,
      recordCount: 6,
      takeoutCost: 40,
      takeoutRecordCount: 2,
      takeoutPricedCount: 2,
      dineInCost: 60,
      dineInRecordCount: 2,
      dineInPricedCount: 2,
      homemadeRecordCount: 2,
    },
    calorieTrend: [],
    sourceBreakdown: { HOMEMADE: 2, TAKEOUT: 2, DINE_IN: 2 },
    satietySummary: { distribution: [], recordedCount: 0 },
  };
}

function makeHarness(options: HarnessOptions = {}): Harness {
  const doc = wrapDoc(createMiniDocument());
  mountCalendarAndStats(doc);
  const windowStub: Record<string, unknown> = {
    location: { origin: 'http://localhost' },
    matchMedia: () => ({ matches: false }),
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (cb: () => void) => {
      cb();
      return 0;
    },
    BentoModal: {
      open: () => undefined,
      close: () => undefined,
      getTop: () => null,
      captureMorphOrigin: () => null,
    },
  };
  const fetchImpl =
    options.fetchImpl ??
    (async (path: string) => {
      if (path.includes('/records?')) {
        const items = options.recordsItems ?? [];
        return new Response(
          JSON.stringify({
            success: true,
            data: { items, total: items.length, page: 1, pageSize: 100, totalPages: 1 },
          }),
          { status: 200 },
        );
      }
      if (path.includes('/statistics?')) {
        return new Response(
          JSON.stringify({ success: true, data: options.statistics ?? defaultStatistics() }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ success: false, error: { code: 'NOT_FOUND' } }), {
        status: 404,
      });
    });
  const apiClient = {
    get: async (path: string) => {
      const response = await fetchImpl(path);
      const payload = (await response.json()) as { success: boolean; data?: unknown };
      if (!payload.success) throw new Error('API 失败：' + path);
      return payload.data;
    },
  };
  const fail = () => undefined;

  const parts: string[] = [];
  for (const name of ADAPTER_FNS) {
    const slice = functionSlice(adapterSource, name);
    expect(slice, 'adapter 缺少 function ' + name).not.toBe('');
    parts.push(slice);
  }
  for (const name of ADAPTER_CONSTS) {
    const slice = constSlice(adapterSource, name);
    expect(slice, 'adapter 缺少 const ' + name).not.toBe('');
    parts.push(slice);
  }
  const themeSlice = functionSlice(adapterSource, 'installAdapterThemeStyles');
  expect(themeSlice, 'adapter 缺少 installAdapterThemeStyles').not.toBe('');
  parts.push(themeSlice);
  const installSlice = functionSlice(adapterSource, 'installLegacyDataViews');
  expect(installSlice, 'adapter 缺少 installLegacyDataViews').not.toBe('');
  parts.push(installSlice);
  parts.push('installLegacyDataViews();');

  const context: Record<string, unknown> = {
    window: windowStub,
    document: doc,
    ApiClient: apiClient,
    fail,
    Math,
    Date,
    Number,
    String,
    Boolean,
    Object,
    Array,
    Set,
    Map,
    RegExp,
    JSON,
    Promise,
    Error,
    TypeError,
    isNaN,
    isFinite,
    parseInt,
    parseFloat,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console,
  };
  vm.createContext(context);
  vm.runInContext(parts.join('\n'), context, { filename: 'adapter-legacy-views-inline.js' });

  return {
    windowStub,
    documentStub: doc,
    renderCalendar: windowStub.renderCalendar as Harness['renderCalendar'],
    renderStatistics: windowStub.renderStatistics as Harness['renderStatistics'],
    changeCalendarMonth: windowStub.changeCalendarMonth as Harness['changeCalendarMonth'],
    switchStatsRange: windowStub.switchStatsRange as Harness['switchStatsRange'],
  };
}

// --------------------------- vm 夹具二：直调统计渲染器 ---------------------------

interface ChartFns {
  renderCalorieChart(trend: unknown, message?: string): void;
  renderSourceChart(breakdown: unknown, message?: string): void;
  renderSatiety(satiety: unknown): void;
}

function makeChartHarness(): { fns: ChartFns; doc: MiniDocument } {
  const doc = wrapDoc(createMiniDocument());
  mount(doc, 'calorieReferenceHint', 'p');
  mount(doc, 'calorieActiveReadout', 'span');
  mount(doc, 'chartCalorieTrendWrap', 'div');
  mount(doc, 'chartChannelDonutWrap', 'div');
  mount(doc, 'channelLegendList', 'div');
  mount(doc, 'satietyBarContainer', 'div');
  mount(doc, 'satietyLegendList', 'div');
  mount(doc, 'statSatietyScore', 'span');
  const parts: string[] = [];
  for (const name of [
    'SVG_NS',
    'formatChartNumber',
    'chartReadoutText',
    'selectCalorieBar',
    'createEmptyChartMessage',
    'svgElement',
    'svgText',
    'renderCalorieChart',
    'renderSourceChart',
    'SATIETY_SEGMENTS',
    'renderSatiety',
  ] as const) {
    const slice = constSlice(adapterSource, name);
    expect(slice, 'adapter 缺少 const ' + name).not.toBe('');
    parts.push(slice);
  }
  for (const name of ['businessDateParts', 'localDateParts'] as const) {
    const slice = functionSlice(adapterSource, name);
    expect(slice, 'adapter 缺少 function ' + name).not.toBe('');
    parts.push(slice);
  }
  // 日期合法性校验依赖：renderCalorieChart 用 parseBusinessDate 拒绝 13 月/2-30 这类非法业务日期
  for (const name of ['MONTH_DAY_LIMITS', 'isLeapYear', 'parseBusinessDate'] as const) {
    const slice = constSlice(adapterSource, name);
    expect(slice, 'adapter 缺少 const ' + name).not.toBe('');
    parts.push(slice);
  }
  for (const name of ['CALORIE_REFERENCE_KCAL'] as const) {
    const slice = constSlice(adapterSource, name);
    expect(slice, 'adapter 缺少 const ' + name).not.toBe('');
    parts.push(slice);
  }
  parts.push('const setStat = () => undefined;');
  parts.push('const adapterPrefersReducedMotion = () => false;');
  parts.push('globalThis.__chartFns = { renderCalorieChart, renderSourceChart, renderSatiety };');
  const context: Record<string, unknown> = {
    document: doc,
    Math,
    Date,
    Number,
    String,
    Boolean,
    Object,
    Array,
    Set,
    Map,
    RegExp,
    JSON,
    Promise,
    Error,
    TypeError,
    isNaN,
    isFinite,
    setTimeout,
    clearTimeout,
    console,
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(parts.join('\n'), context, { filename: 'adapter-chart-fns-inline.js' });
  return { fns: (context as Record<string, unknown>).__chartFns as ChartFns, doc };
}

// --------------------------- 断言辅助 ---------------------------

function findById(root: MiniElementType, id: string): MiniElementType | null {
  if (root.id === id) return root;
  for (const child of root.children) {
    const found = findById(child, id);
    if (found) return found;
  }
  return null;
}

function collectAll(root: MiniElementType): MiniElementType[] {
  const out: MiniElementType[] = [];
  const walk = (node: MiniElementType) => {
    out.push(node);
    node.children.forEach(walk);
  };
  walk(root);
  return out;
}

function dayCells(grid: MiniElementType): MiniElementType[] {
  return grid.children.filter(
    (node) => node.tagName === 'DIV' && classesOf(node).includes('m6-cal-day'),
  );
}

function svgRects(wrap: MiniElementType): MiniElementType[] {
  return collectAll(wrap).filter((node) => node.tagName === 'RECT');
}

function svgGroups(wrap: MiniElementType): MiniElementType[] {
  return collectAll(wrap).filter((node) => node.tagName === 'G');
}

/** MiniElement className 字段与 classList 不同步：合并两处来源（渲染器用字段赋值，动效用 classList.add）。 */
function classesOf(node: MiniElementType): string[] {
  return [...new Set([...node.className.split(/\s+/), ...node.classList.toArray()])].filter(
    Boolean,
  );
}

function todayKey(): string {
  const now = new Date();
  return (
    now.getFullYear() +
    '-' +
    String(now.getMonth() + 1).padStart(2, '0') +
    '-' +
    String(now.getDate()).padStart(2, '0')
  );
}

function dateOffset(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return (
    d.getFullYear() +
    '-' +
    String(d.getMonth() + 1).padStart(2, '0') +
    '-' +
    String(d.getDate()).padStart(2, '0')
  );
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await new Promise((resolveTick) => setTimeout(resolveTick, 0));
}

// --------------------------- A. 安全与排雷 ---------------------------

describe('A. 安全与排雷', () => {
  it('adapter 全文（含注释）零 innerHTML / outerHTML / insertAdjacentHTML / document.write', () => {
    for (const banned of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write']) {
      expect(adapterSource, 'adapter 残留危险字符串 ' + banned).not.toContain(banned);
    }
  });

  it('统计渲染器切片零父/兄节点查找，且各自持有显式 ID 说明/图例节点', () => {
    const calorie = constSlice(adapterSource, 'renderCalorieChart');
    const source = constSlice(adapterSource, 'renderSourceChart');
    const satiety = constSlice(adapterSource, 'renderSatiety');
    for (const [name, slice] of [
      ['renderCalorieChart', calorie],
      ['renderSourceChart', source],
      ['renderSatiety', satiety],
    ] as const) {
      expect(slice, name + ' 切片为空').not.toBe('');
      for (const banned of [
        'previousElementSibling',
        'parentElement?.parentElement',
        'nextElementSibling',
      ]) {
        expect(slice, name + ' 残留 ' + banned).not.toContain(banned);
      }
    }
    expect(calorie).toContain("getElementById('calorieReferenceHint')");
    expect(source).toContain("getElementById('channelLegendList')");
    expect(satiety).toContain("getElementById('satietyLegendList')");
    // settingsRow（设置页）的 parentElement?.parentElement 是合法用法，不做全文断言。
  });
});

// --------------------------- B. 双文件日历 ---------------------------

describe('B. 双文件日历：零旧文案残留与结构冻结', () => {
  it('零「🍱 已打卡」「◀ 上个月」「下个月 ▶」残留（index.html + adapter 双文件）', () => {
    for (const [name, source] of [
      ['index.html', html],
      ['google2-adapter.js', adapterSource],
    ] as const) {
      for (const legacy of ['🍱 已打卡', '◀ 上个月', '下个月 ▶']) {
        expect(source, name + ' 残留旧文案 ' + legacy).not.toContain(legacy);
      }
    }
  });

  it('index.html #page-calendar 静态结构冻结：标题/图例/导航/网格', () => {
    expect(pageCalendar).toContain('class="m6-cal-head"');
    expect(pageCalendar).toContain('m6-cal-title">饮食日历');
    expect(pageCalendar).toContain('class="m6-cal-legend"');
    expect(pageCalendar).toContain('今日');
    expect(pageCalendar).toContain('已打卡');
    expect(pageCalendar).toContain(
      'class="lip-icon-btn" onclick="changeCalendarMonth(-1)" aria-label="上个月"',
    );
    expect(pageCalendar).toContain(
      'class="lip-icon-btn" onclick="changeCalendarMonth(1)" aria-label="下个月"',
    );
    expect(pageCalendar).toContain('id="calendarCurrentMonthLabel"');
    expect(pageCalendar).toContain('class="m6-cal-month-label"');
    expect(pageCalendar).toContain('class="lip-card m6-cal-card"');
    expect(pageCalendar).toContain('class="m6-cal-weekdays"');
    expect(pageCalendar).toContain('id="calendarDaysGrid"');
    expect(pageCalendar, '#page-calendar 残留 font-black').not.toContain('font-black');
    expect(pageCalendar, '#page-calendar 残留 position: fixed').not.toContain('position: fixed');
    for (const emoji of ['💰', '🛵', '🍽️', '🍳', '📊', '🍩', '🥗', '🍱']) {
      expect(pageCalendar, '#page-calendar 残留骨架 Emoji ' + emoji).not.toContain(emoji);
    }
  });

  it('index.html #page-statistics 静态结构冻结：KPI/图表/图例/饱腹卡', () => {
    expect(pageStatistics).toContain('class="m6-stat-head"');
    expect(pageStatistics).toContain('m6-stat-title">饮食与消费统计');
    expect(pageStatistics).toContain('id="btnStatsRangeMonth"');
    expect(pageStatistics).toContain('id="btnStatsRangeWeek"');
    expect(pageStatistics).toContain('>本月</button>');
    expect(pageStatistics).toContain('>近 7 天</button>');
    expect(pageStatistics).toContain('class="m6-range-chip"');
    expect(pageStatistics).toContain('aria-pressed');
    for (const id of [
      'statTotalExpense',
      'statExpenseSub',
      'statTakeoutExpense',
      'statTakeoutCount',
      'statDineInExpense',
      'statDineInCount',
      'statSavedExpense',
      'statCookCount',
      'calorieActiveReadout',
      'calorieReferenceHint',
      'chartCalorieTrendWrap',
      'chartChannelDonutWrap',
      'channelLegendList',
      'statPctCook',
      'statPctTakeout',
      'statPctDineIn',
      'statSatietyScore',
      'satietyBarContainer',
      'satietyLegendList',
    ]) {
      expect(pageStatistics, '#page-statistics 缺少 #' + id).toContain('id="' + id + '"');
    }
    expect(pageStatistics).toContain('class="lip-card m6-kpi-card"');
    expect(pageStatistics).toContain('class="m6-chart-title-row"');
    expect(pageStatistics).toContain('id="channelLegendList" class="m6-stat-legend" role="list"');
    expect(pageStatistics).toContain('id="satietyLegendList" class="m6-stat-legend" role="list"');
    expect(pageStatistics).toContain('class="m6-satiety-head"');
    expect(pageStatistics, '#page-statistics 残留 font-black').not.toContain('font-black');
    expect(pageStatistics, '#page-statistics 残留旧边框硬编码').not.toContain('border-l-[#FF6B57]');
    expect(pageStatistics, '#page-statistics 残留 position: fixed').not.toContain(
      'position: fixed',
    );
    for (const emoji of ['💰', '🛵', '🍽️', '🍳', '📊', '🍩', '🥗']) {
      expect(pageStatistics, '#page-statistics 残留骨架 Emoji ' + emoji).not.toContain(emoji);
    }
    for (const legacy of ['#7C3AED', '#B388FF', '#6ABF69', '#FF6B57', '#FFC53D']) {
      expect(pageStatistics, '#page-statistics 残留旧色 ' + legacy).not.toContain(legacy);
    }
  });

  it('index.html 统计渲染器区段零旧硬编码色与 900 字重', () => {
    for (const legacy of [
      '#7C3AED',
      '#B388FF',
      '#6ABF69',
      '#FF6B57',
      '#FFC53D',
      '#F7931E',
      '#4DB6AC',
    ]) {
      expect(indexChartSlice, '统计渲染器残留旧色 ' + legacy).not.toContain(legacy);
    }
    expect(indexChartSlice).not.toContain('font-weight: 900');
    expect(indexChartSlice).not.toContain('font-weight:900');
    expect(indexChartSlice).not.toContain("'font-weight': 900");
  });

  it('今日杏橘框 / 已打卡数字森林绿 / 印章 5px 圆点 CSS 契约（index + adapter 双侧）', () => {
    const todayRule = html.indexOf('#calendarDaysGrid > .m6-cal-day[data-cal-today="true"]');
    expect(todayRule, '缺少今日格 CSS 规则').toBeGreaterThanOrEqual(0);
    const todayCss = html.slice(todayRule, html.indexOf('}', todayRule));
    expect(todayCss).toContain('background:var(--color-apricot-soft)');
    expect(todayCss).toContain('border-color:var(--color-apricot)');
    const recordedNumRule = html.indexOf(
      '#calendarDaysGrid > .m6-cal-day[data-cal-recorded="true"] .m6-cal-day-num',
    );
    expect(recordedNumRule, '缺少已打卡数字 CSS 规则').toBeGreaterThanOrEqual(0);
    expect(html.slice(recordedNumRule, html.indexOf('}', recordedNumRule))).toContain(
      'color:var(--color-forest)',
    );
    const sealRule = html.indexOf('.m6-cal-seal {');
    expect(sealRule, '缺少印章 CSS 规则').toBeGreaterThanOrEqual(0);
    const sealCss = html.slice(sealRule, html.indexOf('}', sealRule));
    expect(sealCss).toContain('width:5px');
    expect(sealCss).toContain('height:5px');
    expect(sealCss).toContain('background:var(--color-forest)');
    expect(adapterSource).toContain(
      '.dafan-cal-day[data-cal-today="true"] { background-color: var(--color-apricot-soft) !important; border-color: var(--color-apricot) !important; }',
    );
    expect(adapterSource).toContain(
      '.dafan-cal-seal { background-color: var(--color-forest) !important; }',
    );
  });

  it('adapter 渲染后：真实日期格为 grid 直接子 div，携带 morph origin 与业务日期', async () => {
    const today = todayKey();
    const harness = makeHarness({ recordsItems: [{ id: 'r1', recordDate: today }] });
    await harness.renderCalendar();
    const grid = harness.documentStub.getElementById('calendarDaysGrid') as MiniElementType;
    const cells = dayCells(grid);
    expect(cells.length).toBeGreaterThanOrEqual(28);
    for (const cell of cells) {
      expect(classesOf(cell)).toContain('m6-cal-day');
      expect(cell.dataset.morphOrigin, '日期格缺少 morph origin').toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(cell.dataset.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(cell.getAttribute('role')).toBe('gridcell');
      // 格文本只有日期数字，绝无「已打卡」文字徽标
      expect(cell.textContent).not.toContain('已打卡');
      for (const child of cell.children) {
        expect(
          child.className.includes('m6-cal-day-num') || child.className.includes('m6-cal-seal'),
          '日期格内出现意外节点 ' + child.className,
        ).toBe(true);
      }
    }
    const todayCell = cells.find((cell) => cell.dataset.date === today);
    expect(todayCell, '缺少今日格').toBeDefined();
    expect(todayCell?.dataset.calToday).toBe('true');
    const spacers = grid.children.filter((node) => node.className.includes('m6-cal-spacer'));
    for (const spacer of spacers) {
      expect(spacer.getAttribute('aria-hidden')).toBe('true');
    }
  });

  it('有记录格带 data-cal-recorded 与 seal 圆点，无记录格零 seal；数字为衬线 span', async () => {
    const recordedDate = todayKey();
    const harness = makeHarness({ recordsItems: [{ id: 'r1', recordDate: recordedDate }] });
    await harness.renderCalendar();
    const grid = harness.documentStub.getElementById('calendarDaysGrid') as MiniElementType;
    const cells = dayCells(grid);
    const recorded = cells.find((cell) => cell.dataset.date === recordedDate);
    expect(recorded, '缺少已打卡格').toBeDefined();
    expect(recorded?.dataset.calRecorded).toBe('true');
    const seal = recorded?.children.find((node) => node.className.includes('m6-cal-seal'));
    expect(seal, '已打卡格缺少 seal').toBeDefined();
    expect(seal?.getAttribute('aria-hidden')).toBe('true');
    const num = recorded?.children.find((node) => node.className.includes('m6-cal-day-num'));
    expect(num, '日期格缺少衬线数字 span').toBeDefined();
    expect(num?.textContent).toBe(String(new Date().getDate()));
    const plain = cells.find(
      (cell) => cell.dataset.date !== recordedDate && cell.dataset.calRecorded === undefined,
    );
    expect(plain).toBeDefined();
    const plainSeal = plain?.children.find((node) => node.className.includes('m6-cal-seal'));
    expect(plainSeal).toBeUndefined();
  });

  it('日期格点击调用 BentoModal.open(dailyDiary) 并携带年月日', async () => {
    const today = todayKey();
    const opened: unknown[] = [];
    const harness = makeHarness({ recordsItems: [] });
    const modal = harness.windowStub.BentoModal as { open: (...args: unknown[]) => void };
    modal.open = (...args: unknown[]) => {
      opened.push(args);
    };
    await harness.renderCalendar();
    const grid = harness.documentStub.getElementById('calendarDaysGrid') as MiniElementType;
    const cells = dayCells(grid);
    const target = cells.find((cell) => cell.dataset.date === today);
    expect(target).toBeDefined();
    (target as MiniElementType).dispatch('click');
    expect(opened.length).toBe(1);
    const [name, payload] = opened[0] as [string, { year: number; month: number; day: number }];
    expect(name).toBe('dailyDiary');
    expect(payload.year).toBe(Number(today.slice(0, 4)));
    expect(payload.month).toBe(Number(today.slice(5, 7)));
    expect(payload.day).toBe(Number(today.slice(8, 10)));
  });

  it('月份标题：文字仍为「YYYY年 M月」，数字段用 .m6-cal-month-num 衬线，双文件一致', async () => {
    const harness = makeHarness({ recordsItems: [] });
    await harness.renderCalendar();
    const label = harness.documentStub.getElementById(
      'calendarCurrentMonthLabel',
    ) as MiniElementType;
    const now = new Date();
    expect(label.textContent).toBe(`${now.getFullYear()}年 ${now.getMonth() + 1}月`);
    const numbers = label.children.filter((node) => classesOf(node).includes('m6-cal-month-num'));
    expect(numbers.length, '年月数字段未使用 .m6-cal-month-num').toBe(2);
    expect(numbers.map((node) => node.textContent)).toEqual([
      String(now.getFullYear()),
      String(now.getMonth() + 1),
    ]);
    // 内联日历渲染器同构：同名类名 + 同一 textContent 契约
    const inlineLabel = html.slice(
      html.indexOf('id="calendarCurrentMonthLabel"') - 400,
      html.indexOf('id="calendarCurrentMonthLabel"') + 400,
    );
    expect(inlineLabel, 'index.html 月份标题缺少衬线数字段类名').toContain('m6-cal-month-label');
    expect(html).toContain(
      "createDomElement('span', 'm6-cal-month-num', String(currentCalendarYear))",
    );
    expect(html).toContain(
      "createDomElement('span', 'm6-cal-month-num', String(currentCalendarMonth))",
    );
    expect(html, 'index.html 月份标题 textContent 契约被改坏').toContain(
      "document.createTextNode('年 ')",
    );
  });

  it('月份切换：changeCalendarMonth(-1) 回退月份且 grid 带 m6-cal-enter-prev', async () => {
    const harness = makeHarness({ recordsItems: [] });
    await harness.renderCalendar();
    const label = harness.documentStub.getElementById(
      'calendarCurrentMonthLabel',
    ) as MiniElementType;
    const before = label.textContent;
    harness.changeCalendarMonth(-1);
    await flush();
    const grid = harness.documentStub.getElementById('calendarDaysGrid') as MiniElementType;
    expect(classesOf(grid).includes('m6-cal-enter-prev'), '上月切换未带 m6-cal-enter-prev').toBe(
      true,
    );
    expect(label.textContent).not.toBe(before);
    const match = /(\d{4})年 (\d{1,2})月/.exec(label.textContent);
    expect(match).not.toBeNull();
    const now = new Date();
    const nowMonth = now.getMonth() + 1;
    expect(Number(match?.[1])).toBe(nowMonth === 1 ? now.getFullYear() - 1 : now.getFullYear());
    expect(Number(match?.[2])).toBe(nowMonth === 1 ? 12 : nowMonth - 1);
  });

  it('月份切换：changeCalendarMonth(1) 前进月份且 grid 带 m6-cal-enter-next', async () => {
    const harness = makeHarness({ recordsItems: [] });
    await harness.renderCalendar();
    harness.changeCalendarMonth(1);
    await flush();
    const grid = harness.documentStub.getElementById('calendarDaysGrid') as MiniElementType;
    expect(classesOf(grid).includes('m6-cal-enter-next'), '下月切换未带 m6-cal-enter-next').toBe(
      true,
    );
    const label = harness.documentStub.getElementById(
      'calendarCurrentMonthLabel',
    ) as MiniElementType;
    const match = /(\d{4})年 (\d{1,2})月/.exec(label.textContent);
    const nowMonth = new Date().getMonth() + 1;
    expect(Number(match?.[2])).toBe(nowMonth === 12 ? 1 : nowMonth + 1);
  });

  it('月份切换竞态：旧请求晚到不得覆盖新月份（calendarRequest 序号保护）', async () => {
    const gates: Array<() => void> = [];
    const harness = makeHarness({
      fetchImpl: async (path: string) => {
        if (path.includes('/records?')) {
          await new Promise<void>((resolveGate) => gates.push(resolveGate));
          return new Response(
            JSON.stringify({
              success: true,
              data: {
                items: [{ id: 'r1', recordDate: todayKey() }],
                total: 1,
                page: 1,
                pageSize: 100,
                totalPages: 1,
              },
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ success: false }), { status: 404 });
      },
    });
    const firstRender = harness.renderCalendar();
    await Promise.resolve();
    expect(gates.length).toBe(1);
    harness.changeCalendarMonth(-1);
    await Promise.resolve();
    expect(gates.length).toBe(2);
    gates[1]?.();
    gates[0]?.();
    await firstRender;
    await flush();
    const grid = harness.documentStub.getElementById('calendarDaysGrid') as MiniElementType;
    const cells = dayCells(grid);
    expect(cells.length, 'B 月渲染结果被旧请求覆盖').toBeGreaterThan(0);
    const nowMonth = new Date().getMonth() + 1;
    const bMonth = nowMonth === 1 ? 12 : nowMonth - 1;
    for (const cell of cells) {
      expect(Number(cell.dataset.date?.slice(5, 7))).toBe(bMonth);
    }
    expect(harness.windowStub.__dafanCalendarSlideDirection).toBe(0);
  });
});

// --------------------------- C. 统计渲染行为 ---------------------------

describe('C. 统计渲染行为（adapter 真实视图）', () => {
  it('renderCalorieChart：今日柱 #F2A65A + #C97F2E 下唇，非今日 var(--color-forest) + 深绿下唇', () => {
    const { fns, doc } = makeChartHarness();
    const today = todayKey();
    const past = dateOffset(-2);
    fns.renderCalorieChart([
      { date: past, calories: 1500 },
      { date: today, calories: 1800 },
    ]);
    const wrap = doc.getElementById('chartCalorieTrendWrap') as MiniElementType;
    const rects = svgRects(wrap);
    const todayBar = rects.find(
      (rect) =>
        rect.getAttribute('data-date') === today && rect.getAttribute('data-calories') === '1800',
    );
    expect(todayBar, '缺少今日柱').toBeDefined();
    expect(todayBar?.getAttribute('fill')).toBe('#F2A65A');
    const pastBar = rects.find(
      (rect) =>
        rect.getAttribute('data-date') === past && rect.getAttribute('data-calories') === '1500',
    );
    expect(pastBar, '缺少非今日柱').toBeDefined();
    expect(pastBar?.getAttribute('fill')).toBe('var(--color-forest)');
    const todayLip = rects.find((rect) => rect.getAttribute('fill') === '#C97F2E');
    expect(todayLip, '今日柱缺少 #C97F2E 下唇').toBeDefined();
    expect(todayLip?.getAttribute('height')).toBe('3');
    const pastLip = rects.find((rect) => rect.getAttribute('fill') === 'var(--color-forest-deep)');
    expect(pastLip, '非今日柱缺少深绿下唇').toBeDefined();
    expect(pastLip?.getAttribute('height')).toBe('3');
    expect(todayBar?.getAttribute('data-calories')).toBe('1800');
    const hint = doc.getElementById('calorieReferenceHint') as ReflectedProps;
    expect(hint.hidden).toBe(false);
    const growGroups = svgGroups(wrap).filter((group) => classesOf(group).includes('m6-bar-grow'));
    expect(growGroups.length, '蓄力生长应覆盖每根已记录柱').toBe(2);
    // 错峰：逐柱延迟递增且封顶 ≤ 20ms，绝不整排同步硬起
    const delays = growGroups.map((group) => group.getAttribute('style') ?? '');
    expect(delays[0]).toContain('--m6-bar-delay:0ms');
    expect(
      parseFloat(/--m6-bar-delay:([\d.]+)ms/.exec(delays[1] ?? '')?.[1] ?? '999'),
    ).toBeLessThanOrEqual(20);
    const readout = doc.getElementById('calorieActiveReadout') as MiniElementType;
    expect(readout.textContent).toBe(today.slice(5) + ' · 1,800 kcal');
  });

  it('renderCalorieChart：>2000 kcal 柱带 danger 描边 1.5，未记录日 data-empty-stub 且无 data-calories', () => {
    const { fns, doc } = makeChartHarness();
    const today = todayKey();
    const past = dateOffset(-2);
    fns.renderCalorieChart([
      { date: past, calories: 2400 },
      { date: today, calories: null },
    ]);
    const wrap = doc.getElementById('chartCalorieTrendWrap') as MiniElementType;
    const rects = svgRects(wrap);
    const overBar = rects.find(
      (rect) =>
        rect.getAttribute('data-date') === past && rect.getAttribute('data-calories') === '2400',
    );
    expect(overBar, '缺少 2400 kcal 柱').toBeDefined();
    expect(overBar?.getAttribute('stroke')).toBe('var(--color-danger)');
    expect(overBar?.getAttribute('stroke-width')).toBe('1.5');
    expect(overBar?.getAttribute('fill')).toBe('var(--color-forest)');
    const stub = rects.find((rect) => rect.getAttribute('data-empty-stub') === 'true');
    expect(stub, '未记录日缺少 track 短桩').toBeDefined();
    expect(stub?.getAttribute('data-calories')).toBeNull();
    expect(stub?.getAttribute('fill')).toBe('var(--color-track)');
    const stubInGroup = svgGroups(wrap).some((group) =>
      group.children.some((node) => node.getAttribute('data-empty-stub') === 'true'),
    );
    expect(stubInGroup).toBe(false);
  });

  it('renderCalorieChart：空 trend 走空态；非法日期/负热量抛「统计热量数据无效」', () => {
    const { fns, doc } = makeChartHarness();
    fns.renderCalorieChart([], '暂无');
    const wrap = doc.getElementById('chartCalorieTrendWrap') as MiniElementType;
    expect(wrap.textContent).toContain('暂无');
    const readout = doc.getElementById('calorieActiveReadout') as MiniElementType;
    expect(readout.textContent).toBe('暂无记录');
    // 业务日期按日历合法性校验：格式非法与越界日期（13 月、2-30）都必须抛错
    expect(() => fns.renderCalorieChart([{ date: '2026-1-01', calories: 100 }])).toThrow(
      '统计热量数据无效',
    );
    expect(() => fns.renderCalorieChart([{ date: 'not-a-date', calories: 100 }])).toThrow(
      '统计热量数据无效',
    );
    expect(() => fns.renderCalorieChart([{ date: '2026-13-01', calories: 100 }])).toThrow(
      '统计热量数据无效',
    );
    expect(() => fns.renderCalorieChart([{ date: '2026-02-30', calories: 100 }])).toThrow(
      '统计热量数据无效',
    );
    expect(() => fns.renderCalorieChart([{ date: todayKey(), calories: -1 }])).toThrow(
      '统计热量数据无效',
    );
    expect(() => fns.renderCalorieChart([{ date: todayKey(), calories: Number.NaN }])).toThrow(
      '统计热量数据无效',
    );
  });

  it('renderSourceChart：首渲染 3 项图例且三个 id 保留；二次重入容器不被替换', () => {
    const { fns, doc } = makeChartHarness();
    fns.renderSourceChart({ HOMEMADE: 3, TAKEOUT: 2, DINE_IN: 1 });
    const legend = doc.getElementById('channelLegendList') as MiniElementType;
    expect(legend.id).toBe('channelLegendList');
    const items = legend.children.filter((node) => node.className.includes('m6-legend-item'));
    expect(items.length).toBe(3);
    for (const id of ['statPctCook', 'statPctTakeout', 'statPctDineIn']) {
      const value = findById(legend, id);
      expect(value, '图例缺少 #' + id).toBeDefined();
      expect(classesOf(value?.parentElement ?? new MiniElement('div'))).toContain('m6-legend-item');
      expect(classesOf(value as MiniElementType)).toContain('m6-legend-value');
    }
    const first = items[0] as MiniElementType;
    const dot = first.children.find((node) => node.className.includes('m6-legend-dot'));
    expect(dot).toBeDefined();
    expect(dot?.getAttribute('data-legend-key')).toBe('cook');
    const values = items.map(
      (item) =>
        findById(item as MiniElementType, 'statPctCook') ??
        findById(item as MiniElementType, 'statPctTakeout') ??
        findById(item as MiniElementType, 'statPctDineIn'),
    );
    expect(values.map((node) => node?.textContent)).toEqual(['50%', '33.3%', '16.7%']);
    const firstChild = legend.children[0];
    fns.renderSourceChart({ HOMEMADE: 1, TAKEOUT: 1, DINE_IN: 1 });
    const legend2 = doc.getElementById('channelLegendList') as MiniElementType;
    expect(legend2).toBe(legend as unknown);
    for (const id of ['statPctCook', 'statPctTakeout', 'statPctDineIn']) {
      expect(findById(legend2, id)).toBeDefined();
    }
    expect(legend2.children[0]).not.toBe(firstChild);
    const donut = doc.getElementById('chartChannelDonutWrap') as MiniElementType;
    expect(donut.textContent).not.toContain('暂无就餐渠道数据');
    expect(collectAll(donut).some((node) => node.tagName === 'SVG')).toBe(true);
  });

  it('renderSourceChart：CUSTOM>0 出现第 4 项「其他」；total=0 环形区空态但图例容器仍在', () => {
    const { fns, doc } = makeChartHarness();
    fns.renderSourceChart({ HOMEMADE: 2, TAKEOUT: 1, DINE_IN: 1, CUSTOM: 2 });
    const legend = doc.getElementById('channelLegendList') as MiniElementType;
    const items = legend.children.filter((node) => node.className.includes('m6-legend-item'));
    expect(items.length).toBe(4);
    const otherItem = items.find((node) => (node as MiniElementType).textContent.includes('其他'));
    expect(otherItem, 'CUSTOM 缺少「其他」图例项').toBeDefined();
    const customValue = findById(legend, 'statPctCustom');
    expect(customValue?.textContent).toBe('33.3%');
    const donut = doc.getElementById('chartChannelDonutWrap') as MiniElementType;
    expect(collectAll(donut).some((node) => node.getAttribute('data-source') === 'CUSTOM')).toBe(
      true,
    );

    fns.renderSourceChart({ HOMEMADE: 0, TAKEOUT: 0, DINE_IN: 0 });
    const legend2 = doc.getElementById('channelLegendList') as MiniElementType;
    expect(legend2).toBe(legend as unknown);
    const items2 = legend2.children.filter((node) => node.className.includes('m6-legend-item'));
    expect(items2.length).toBe(3);
    for (const item of items2) {
      expect((item as MiniElementType).textContent).toContain('—');
    }
    const donut2 = doc.getElementById('chartChannelDonutWrap') as MiniElementType;
    expect(donut2.textContent).toContain('暂无就餐渠道数据');
  });

  it('renderSatiety：distribution 计数与 recordedCount 的百分比精确（6/10 → 60%）', () => {
    const { fns, doc } = makeChartHarness();
    fns.renderSatiety({
      distribution: [
        { category: 'COMFORTABLE', count: 6 },
        { category: 'LOW', count: 3 },
        { category: 'OVER', count: 1 },
      ],
      recordedCount: 10,
      comfortablePercent: 60,
      lowPercent: 30,
      overPercent: 10,
    });
    const legend = doc.getElementById('satietyLegendList') as MiniElementType;
    const items = legend.children.filter((node) => node.className.includes('m6-legend-item'));
    expect(items.length).toBe(3);
    const values = items.map((item) =>
      (item as MiniElementType).children.find((node) => node.className.includes('m6-legend-value')),
    );
    expect(values.map((node) => node?.textContent)).toEqual(['60%', '30%', '10%']);
    const texts = items.map((item) => (item as MiniElementType).textContent);
    expect(texts[0]).toContain('舒适');
    expect(texts[1]).toContain('偏少');
    expect(texts[2]).toContain('偏撑');
    expect(items.map((item) => (item as MiniElementType).dataset.satietyLegend)).toEqual([
      'COMFORTABLE',
      'LOW',
      'OVER',
    ]);
    const first = items[0] as ReflectedProps;
    expect(first.title).toContain('七八分饱舒适刚好');
    expect(first.getAttribute('aria-label')).toContain('七八分饱舒适刚好');
    expect((items[1] as ReflectedProps).title).toContain('三五分饱偏少');
    expect((items[2] as ReflectedProps).title).toContain('十分饱偏撑');
    const bar = doc.getElementById('satietyBarContainer') as MiniElementType;
    const segments = bar.children.filter((node) => node.className.includes('m6-satiety-segment'));
    expect(segments.length).toBe(3);
    expect((segments[0] as MiniElementType).dataset.satietyCategory).toBe('COMFORTABLE');
  });

  it('renderSatiety：comfortablePercent 非有限值时回退本地分母重算', () => {
    const { fns, doc } = makeChartHarness();
    fns.renderSatiety({
      distribution: [
        { category: 'COMFORTABLE', count: 3 },
        { category: 'LOW', count: 1 },
      ],
      recordedCount: 4,
      comfortablePercent: 'abc',
      lowPercent: 25,
      overPercent: 0,
    });
    const legend = doc.getElementById('satietyLegendList') as MiniElementType;
    const items = legend.children.filter((node) => node.className.includes('m6-legend-item'));
    expect(items.length).toBe(3);
    const values = items.map((item) =>
      (item as MiniElementType).children.find((node) => node.className.includes('m6-legend-value')),
    );
    expect(values.map((node) => node?.textContent)).toEqual(['75%', '25%', '0%']);
  });

  it('renderSatiety：recordedCount 0 / null 时清空图例且 score 置空', () => {
    for (const recordedCount of [0, null]) {
      const { fns, doc } = makeChartHarness();
      fns.renderSatiety({
        distribution: [{ category: 'COMFORTABLE', count: 5 }],
        recordedCount,
      });
      const legend = doc.getElementById('satietyLegendList') as MiniElementType;
      expect(legend.children.length, 'recordedCount=' + recordedCount + ' 图例未清空').toBe(0);
      const score = doc.getElementById('statSatietyScore') as MiniElementType;
      expect(score.textContent ?? '').toBe('');
      const bar = doc.getElementById('satietyBarContainer') as MiniElementType;
      expect(bar.textContent).toContain('暂无饱腹数据');
    }
  });

  it('全链路 renderStatistics：KPI 文案、空 trend 空态、读数与进入动效类', async () => {
    const harness = makeHarness({
      statistics: {
        ...defaultStatistics(),
        calorieTrend: [],
        sourceBreakdown: { HOMEMADE: 2, TAKEOUT: 2, DINE_IN: 2 },
        satietySummary: { distribution: [], recordedCount: 0 },
      },
    });
    await harness.renderStatistics();
    const doc = harness.documentStub;
    expect((doc.getElementById('statTotalExpense') as MiniElementType).textContent).toBe('¥ 100');
    expect((doc.getElementById('statTakeoutExpense') as MiniElementType).textContent).toBe('¥ 40');
    expect((doc.getElementById('statDineInExpense') as MiniElementType).textContent).toContain(
      '60',
    );
    expect((doc.getElementById('statSavedExpense') as MiniElementType).textContent).toBe('¥ 48');
    expect((doc.getElementById('statTakeoutCount') as MiniElementType).textContent).toContain(
      '均¥20',
    );
    const wrap = doc.getElementById('chartCalorieTrendWrap') as MiniElementType;
    expect(wrap.textContent).toContain('暂无热量数据');
    const readout = doc.getElementById('calorieActiveReadout') as MiniElementType;
    expect(readout.textContent).toBe('暂无记录');
    const panel = doc.getElementById('page-statistics') as MiniElementType;
    expect(panel.getAttribute('aria-busy')).toBeNull();
    expect(classesOf(wrap)).toContain('is-stats-enter');
    expect(classesOf(doc.getElementById('satietyBarContainer') as MiniElementType)).toContain(
      'm6-satiety-enter',
    );
  });

  it('SVG 契约：零 900 字重、零蓝紫旧色；叶绿只在 stroke 且带 0.82 透明度；图例文字 ink-secondary', async () => {
    const harness = makeHarness({
      statistics: {
        ...defaultStatistics(),
        calorieTrend: [{ date: todayKey(), calories: 1800 }],
        sourceBreakdown: { HOMEMADE: 2, TAKEOUT: 2, DINE_IN: 2 },
        satietySummary: {
          distribution: [{ category: 'COMFORTABLE', count: 2 }],
          recordedCount: 2,
          comfortablePercent: 100,
        },
      },
    });
    await harness.renderStatistics();
    const doc = harness.documentStub;
    for (const id of ['chartCalorieTrendWrap', 'chartChannelDonutWrap']) {
      const node = doc.getElementById(id) as MiniElementType;
      const serialized =
        node.textContent +
        JSON.stringify(collectAll(node).map((n) => Object.fromEntries(n.attributes)));
      for (const legacy of ['#7C3AED', '#B388FF', '#6ABF69', '#FF6B57', '#FFC53D']) {
        expect(serialized, id + ' SVG 残留旧色 ' + legacy).not.toContain(legacy);
      }
      expect(serialized, id + ' SVG 残留 900 字重').not.toContain('900');
      expect(serialized.toLowerCase(), id + ' SVG 残留 black 字重').not.toContain('black');
    }
    const donut = doc.getElementById('chartChannelDonutWrap') as MiniElementType;
    const arcs = collectAll(donut).filter((node) => node.getAttribute('data-source') === 'DINE_IN');
    expect(arcs.length).toBe(1);
    expect(arcs[0]?.getAttribute('stroke')).toBe('var(--color-leaf)');
    expect(arcs[0]?.getAttribute('stroke-opacity')).toBe('0.82');
    const legend = doc.getElementById('channelLegendList') as MiniElementType;
    const items = legend.children.filter((node) => node.className.includes('m6-legend-item'));
    for (const item of items) {
      const className = (item as MiniElementType).className;
      expect(
        className.includes('dafan-legend-cook') ||
          className.includes('dafan-legend-takeout') ||
          className.includes('dafan-legend-dinein'),
      ).toBe(true);
    }
    const themeStyle = findById(doc.head, 'dafan-adapter-theme'); // 动态创建节点不在 byId 表，走树搜索
    expect(themeStyle, 'adapter 主题样式表未注入').not.toBeNull();
    expect(themeStyle?.textContent).toContain(
      '.dafan-legend-cook { color: var(--color-ink-secondary); }',
    );
    expect(themeStyle?.textContent).toContain(
      '.dafan-legend-dinein { color: var(--color-ink-secondary); }',
    );
  });

  it('图例胶囊 CSS：min-height:36px + white-space:nowrap（单行不折字）', () => {
    const legendRule = html.indexOf('.m6-legend-item {');
    expect(legendRule).toBeGreaterThanOrEqual(0);
    const css = html.slice(legendRule, html.indexOf('}', legendRule));
    expect(css).toContain('min-height:36px');
    expect(css).toContain('white-space:nowrap');
  });
});

// --------------------------- D. 动效 #16 与统计周期切换 ---------------------------

describe('D. 动效 #16 与统计周期切换', () => {
  it('静态断言：柱状图/月历动效 CSS 就位（transform-box、keyframes、缓动、reduce 降级）', () => {
    const barGroupRule = html.indexOf('.m6-cal-bar-group {');
    expect(barGroupRule).toBeGreaterThanOrEqual(0);
    const barGroupCss = html.slice(barGroupRule, html.indexOf('}', barGroupRule));
    expect(barGroupCss).toContain('transform-box:fill-box');
    expect(barGroupCss).toContain('transform-origin:center bottom');

    const growRule = html.indexOf('@keyframes m6-bar-grow');
    expect(growRule).toBeGreaterThanOrEqual(0);
    const growCss = html.slice(growRule, html.indexOf('}', html.indexOf('{', growRule)));
    expect(growCss).toContain('scaleY(0.85)');

    expect(html.indexOf('@keyframes m6-cal-slide-left')).toBeGreaterThanOrEqual(0);
    expect(html.indexOf('@keyframes m6-cal-slide-right')).toBeGreaterThanOrEqual(0);

    const enterPrevRule = html.indexOf('#calendarDaysGrid.m6-cal-enter-prev');
    expect(html.slice(enterPrevRule, html.indexOf('}', enterPrevRule))).toContain(
      '400ms cubic-bezier(0.3,1.25,0.4,1)',
    );
    const enterNextRule = html.indexOf('#calendarDaysGrid.m6-cal-enter-next');
    expect(html.slice(enterNextRule, html.indexOf('}', enterNextRule))).toContain(
      '400ms cubic-bezier(0.3,1.25,0.4,1)',
    );

    const satietyEnter = html.indexOf('#satietyBarContainer.m6-satiety-enter');
    expect(satietyEnter).toBeGreaterThanOrEqual(0);
    const satietyGrowKey = html.indexOf('@keyframes m6-satiety-grow');
    expect(satietyGrowKey, '缺少 m6-satiety-grow keyframes').toBeGreaterThanOrEqual(0);
    const satietyGrowCss = html.slice(
      satietyGrowKey,
      html.indexOf('}', html.indexOf('{', satietyGrowKey)),
    );
    expect(satietyGrowCss).toContain('scaleX');

    const reduceStart = html.indexOf(
      '@media (prefers-reduced-motion: reduce)',
      html.indexOf('m6-bar-grow'),
    );
    expect(reduceStart).toBeGreaterThanOrEqual(0);
    const reduceEnd = html.indexOf('}', html.indexOf('animation: none', reduceStart));
    const reduceBlock = html.slice(reduceStart, reduceEnd);
    for (const selector of [
      '#calendarDaysGrid.m6-cal-enter-prev',
      '#calendarDaysGrid.m6-cal-enter-next',
      '.m6-chart-body.is-stats-enter',
      '#satietyBarContainer.m6-satiety-enter',
      '.m6-cal-bar-group.m6-bar-grow',
    ]) {
      expect(reduceBlock, 'reduce 覆盖缺少 ' + selector).toContain(selector);
    }
    expect(reduceBlock).toContain('animation: none');
  });

  it('adapter switchStatsRange("week")：按钮态 + aria-pressed + __dafanStatisticsRange，并重渲染统计', async () => {
    const statisticsCalls: string[] = [];
    const harness = makeHarness({
      fetchImpl: async (path: string) => {
        if (path.includes('/statistics?')) {
          statisticsCalls.push(path);
          return new Response(
            JSON.stringify({
              success: true,
              data: {
                ...defaultStatistics(),
                calorieTrend: [{ date: todayKey(), calories: 1500 }],
                sourceBreakdown: { HOMEMADE: 1, TAKEOUT: 1, DINE_IN: 1 },
                satietySummary: {
                  distribution: [{ category: 'COMFORTABLE', count: 1 }],
                  recordedCount: 1,
                  comfortablePercent: 100,
                },
              },
            }),
            { status: 200 },
          );
        }
        if (path.includes('/records?')) {
          return new Response(
            JSON.stringify({
              success: true,
              data: { items: [], total: 0, page: 1, pageSize: 100, totalPages: 1 },
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ success: false }), { status: 404 });
      },
    });
    await harness.renderStatistics();
    expect(statisticsCalls.length).toBe(1);
    const monthBtn = harness.documentStub.getElementById('btnStatsRangeMonth') as MiniElementType;
    const weekBtn = harness.documentStub.getElementById('btnStatsRangeWeek') as MiniElementType;
    expect(classesOf(monthBtn)).not.toContain('active');
    harness.switchStatsRange('week');
    await flush();
    expect(harness.windowStub.__dafanStatisticsRange).toBe('week');
    expect(classesOf(weekBtn)).toContain('active');
    expect(classesOf(weekBtn)).toContain('is-active');
    expect(weekBtn.getAttribute('aria-pressed')).toBe('true');
    expect(classesOf(monthBtn)).not.toContain('active');
    expect(classesOf(monthBtn)).not.toContain('is-active');
    expect(monthBtn.getAttribute('aria-pressed')).toBe('false');
    expect(statisticsCalls.length).toBe(2);
    const wrap = harness.documentStub.getElementById('chartCalorieTrendWrap') as MiniElementType;
    expect(wrap.textContent).not.toContain('暂无');
    const readout = harness.documentStub.getElementById('calorieActiveReadout') as MiniElementType;
    expect(readout.textContent).toContain('kcal');
  });

  it('内置 switchStatsRange 切片：写 __dafanStatisticsRange 并优先调用 window.renderStatistics', () => {
    const slice = functionSlice(html, 'switchStatsRange');
    expect(slice).not.toBe('');
    expect(slice).toContain('window.__dafanStatisticsRange = next');
    expect(slice).toContain("typeof window.renderStatistics === 'function'");
    expect(slice).toContain('syncStatsRangeButtons(next)');
    const syncSlice = functionSlice(html, 'syncStatsRangeButtons');
    expect(syncSlice).toContain("classList.toggle('active'");
    expect(syncSlice).toContain("classList.toggle('is-active'");
    expect(syncSlice).toContain("setAttribute('aria-pressed'");
    const pulseSlice = functionSlice(html, 'pulseStatisticsEnter');
    expect(pulseSlice).toContain('is-stats-enter');
    expect(pulseSlice).toContain('m6-satiety-enter');
    expect(pulseSlice).toContain('prefersReducedMotion()');
  });

  it('内置 renderCalendar / changeCalendarMonth 切片：morph origin、cal-*、衬线数字、seal、方向标记', () => {
    const slice = functionSlice(html, 'renderCalendar');
    expect(slice).not.toBe('');
    expect(slice).toContain('cell.dataset.date = dateKey');
    expect(slice).toContain('cell.dataset.morphOrigin = dateKey');
    expect(slice).toContain("cell.dataset.calToday = 'true'");
    expect(slice).toContain("cell.dataset.calRecorded = 'true'");
    expect(slice).toContain("'m6-cal-day-num'");
    expect(slice).toContain("'m6-cal-seal'");
    expect(slice).toContain("BentoModal.open('dailyDiary'");
    expect(slice).toContain("'m6-cal-spacer'");
    expect(slice).toContain('applyCalendarMonthTransition(grid, calendarSlideDirection)');
    const changeSlice = functionSlice(html, 'changeCalendarMonth');
    expect(changeSlice).toContain('window.__dafanCalendarSlideDirection = calendarSlideDirection');
    expect(changeSlice).toContain('renderCalendar({ animate: true })');
  });

  it('内置统计渲染器切片契约：语义色、data-empty-stub、m6-cal-bar-group、叶绿 0.82', () => {
    const trendSlice = functionSlice(html, 'renderCalorieTrendChart');
    expect(trendSlice).toContain("'data-empty-stub': 'true'");
    expect(trendSlice).toContain("fill: isToday ? 'var(--color-apricot)' : 'var(--color-forest)'");
    expect(trendSlice).toContain("fill: isToday ? '#C97F2E' : 'var(--color-forest-deep)'");
    expect(trendSlice).toContain("stroke: isOver ? 'var(--color-danger)' : 'none'");
    expect(trendSlice).toContain("'m6-cal-bar-group'");
    expect(trendSlice).toContain("tabindex: '0'");
    const donutSlice = functionSlice(html, 'renderChannelDonutChart');
    expect(donutSlice).toContain("'stroke-opacity': 0.82");
    expect(donutSlice).toContain("'data-source': 'DINE_IN'");
    expect(donutSlice).toContain('var(--color-leaf)');
  });
});
