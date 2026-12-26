import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { brotliDecompressSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '..');
const dist = resolve(root, 'dist');

const read = (relativePath: string) => readFileSync(resolve(root, relativePath), 'utf8');
const size = (relativePath: string) => statSync(resolve(root, relativePath)).size;

const AUDIO_ASSETS = [
  'assets/audio/timer_alarm.m4a',
  'assets/audio/wheel_exclude.m4a',
  'assets/audio/wheel_winner.m4a',
] as const;

const IMAGE_ASSETS = [
  'assets/images/app-logo-chef-bear.webp',
  'assets/images/app-logo-chef-bear.jpg',
  'assets/images/mascot-sprout-bear.webp',
  'assets/images/mascot-sprout-bear.jpg',
  'assets/images/favicon.png',
] as const;

const copiedAssets = [
  'index.html',
  'public/google2-adapter.js',
  'public/assets/tailwind/tailwind-static.js',
  ...AUDIO_ASSETS.map((path) => `public/${path}`),
  ...IMAGE_ASSETS.map((path) => `public/${path}`),
  'resources/brand-logo.png',
  'resources/home-hero.png',
] as const;

const FONT_DIR = 'public/assets/fonts';
const ICONS_PATH = 'public/assets/icons/dafan-icons.js';

/** WOFF2 头部长度固定 48 字节，后接目录与 Brotli 压缩的字体表数据。 */
const WOFF2_HEADER_BYTES = 48;
const WOFF2_LATIN_MAX_BYTES = 80 * 1024;
const WOFF2_CJK_MAX_BYTES = 1600 * 1024;
const LATIN_SERIF_FONTS = ['eb-garamond-700-italic.woff2', 'eb-garamond-700.woff2'] as const;
const CJK_ROUNDED_FONTS = ['rhr-sc-500.woff2', 'rhr-sc-700.woff2'] as const;
const REQUIRED_CJK_CODE_POINTS = [...'陈饱饱饭桌吃点菜厨房备料'].map((ch) => ch.codePointAt(0)!);

/** WOFF2 规范 6.1 节的 known table tags 顺序，用于解析目录项。 */
const WOFF2_TAGS = [
  'cmap',
  'head',
  'hhea',
  'hmtx',
  'maxp',
  'name',
  'OS/2',
  'post',
  'cvt ',
  'fpgm',
  'glyf',
  'loca',
  'prep',
  'CFF ',
  'VORG',
  'EBDT',
  'EBLC',
  'gasp',
  'hdmx',
  'kern',
  'LTSH',
  'PCLT',
  'VDMX',
  'vhea',
  'vmtx',
  'BASE',
  'GDEF',
  'GPOS',
  'GSUB',
  'EBSC',
  'JSTF',
  'MATH',
  'CBDT',
  'CBLC',
  'COLR',
  'CPAL',
  'SVG ',
  'sbix',
  'acnt',
  'avar',
  'bdat',
  'bloc',
  'bsln',
  'cvar',
  'fdsc',
  'feat',
  'fmtx',
  'fvar',
  'gvar',
  'hsty',
  'just',
  'lcar',
  'mort',
  'morx',
  'opbd',
  'prop',
  'trak',
  'Zapf',
  'Silf',
  'Glat',
  'Gloc',
  'Feat',
  'Sill',
] as const;

/** 子集必须覆盖的餐饮度量/金额/排版符号。 */
const REQUIRED_FONT_CODE_POINTS = [
  0x20, 0x7e, 0xa5, 0xb0, 0xb7, 0xd7, 0xf7, 0x2013, 0x2014, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022,
  0x2026, 0x2030, 0x20ac, 0x2103,
] as const;

interface Woff2Font {
  readonly tags: string[];
  readonly numGlyphs: number;
  readonly unitsPerEm: number;
  readonly hasGlyf: boolean;
  readonly tables: Record<string, Buffer>;
}

const readUIntBase128 = (buffer: Buffer, start: number) => {
  let value = 0;
  let pos = start;
  for (let index = 0; index < 5; index += 1) {
    const byte = buffer[pos];
    if (byte === undefined) throw new Error('WOFF2 UIntBase128 越界');
    value = value * 128 + (byte & 0x7f);
    pos += 1;
    if ((byte & 0x80) === 0) return { value, next: pos };
  }
  throw new Error('WOFF2 UIntBase128 超过 5 字节');
};

/**
 * 解出 WOFF2 的字体表：先读目录项，再 Brotli 解压数据段。
 * 目录里 glyf/loca 的存储长度可能因变换与原始长度不同，需单独读取。
 */
const parseWoff2 = (file: string): Woff2Font => {
  const buffer = readFileSync(file);
  expect(buffer.toString('latin1', 0, 4), file).toBe('wOF2');
  expect(buffer.length, file).toBeGreaterThan(WOFF2_HEADER_BYTES);
  const numTables = buffer.readUInt16BE(12);
  expect(numTables, file).toBeGreaterThan(0);

  let pos = WOFF2_HEADER_BYTES;
  const entries: { tag: string; origLength: number; storedLength: number }[] = [];
  for (let index = 0; index < numTables; index += 1) {
    const flags = buffer[pos];
    pos += 1;
    const tagIndex = flags & 0x3f;
    const transformVersion = (flags >> 6) & 0x03;
    let tag: string;
    if (tagIndex === 0x3f) {
      tag = buffer.toString('latin1', pos, pos + 4);
      pos += 4;
    } else {
      tag = WOFF2_TAGS[tagIndex];
      expect(tag, `${file} 目录项 ${index}`).toBeTruthy();
    }
    const orig = readUIntBase128(buffer, pos);
    pos = orig.next;
    let storedLength = orig.value;
    if ((tag === 'glyf' || tag === 'loca') && transformVersion === 0) {
      const stored = readUIntBase128(buffer, pos);
      pos = stored.next;
      storedLength = stored.value;
    }
    entries.push({ tag, origLength: orig.value, storedLength });
  }

  const inflated = brotliDecompressSync(buffer.subarray(pos));
  let offset = 0;
  const tables: Record<string, Buffer> = {};
  for (const entry of entries) {
    const length =
      entry.tag === 'glyf' || entry.tag === 'loca' ? entry.storedLength : entry.origLength;
    tables[entry.tag] = inflated.subarray(offset, offset + length);
    offset += length;
  }
  expect(offset, `${file} 表数据长度`).toBe(inflated.length);

  const gsub = tables.GSUB;
  expect(gsub, `${file} 缺少 GSUB`).toBeTruthy();
  const featureList = gsub.readUInt16BE(6);
  const featureCount = gsub.readUInt16BE(featureList);
  const gsubTags: string[] = [];
  for (let index = 0; index < featureCount; index += 1) {
    const base = featureList + 2 + index * 6;
    gsubTags.push(gsub.toString('latin1', base, base + 4));
  }

  return {
    tags: gsubTags,
    numGlyphs: tables.maxp.readUInt16BE(4),
    unitsPerEm: tables.head.readUInt16BE(18),
    hasGlyf: Boolean(tables.glyf),
    tables,
  };
};

/** 只实现 format 4 与 format 12 的 cmap 查表，足以覆盖子集字体。 */
const cmapHasCodePoint = (cmap: Buffer, codePoint: number): boolean => {
  const numTables = cmap.readUInt16BE(2);
  for (let index = 0; index < numTables; index += 1) {
    const record = 4 + index * 8;
    const platform = cmap.readUInt16BE(record);
    const encoding = cmap.readUInt16BE(record + 2);
    const offset = cmap.readUInt32BE(record + 4);
    const supported = (platform === 3 && (encoding === 1 || encoding === 10)) || platform === 0;
    if (!supported) continue;
    const format = cmap.readUInt16BE(offset);
    if (format === 4 && codePoint <= 0xffff) {
      const segments = cmap.readUInt16BE(offset + 6) / 2;
      const endBase = offset + 14;
      const startBase = endBase + segments * 2 + 2;
      const deltaBase = startBase + segments * 2;
      const rangeBase = deltaBase + segments * 2;
      for (let segment = 0; segment < segments; segment += 1) {
        const end = cmap.readUInt16BE(endBase + segment * 2);
        const start = cmap.readUInt16BE(startBase + segment * 2);
        if (codePoint < start || codePoint > end) continue;
        const delta = cmap.readInt16BE(deltaBase + segment * 2);
        const rangeOffset = cmap.readUInt16BE(rangeBase + segment * 2);
        if (rangeOffset === 0) return ((codePoint + delta) & 0xffff) !== 0;
        const glyphAddress = rangeBase + segment * 2 + rangeOffset + (codePoint - start) * 2;
        if (glyphAddress + 2 > cmap.length) return false;
        return cmap.readUInt16BE(glyphAddress) !== 0;
      }
    }
    if (format === 12) {
      const groups = cmap.readUInt32BE(offset + 12);
      for (let group = 0; group < groups; group += 1) {
        const base = offset + 16 + group * 12;
        if (codePoint >= cmap.readUInt32BE(base) && codePoint <= cmap.readUInt32BE(base + 4)) {
          return true;
        }
      }
    }
  }
  return false;
};

interface DafanIconsApi {
  has(name: string): boolean;
  names(): string[];
  illustrationNames(): string[];
  svg(
    name: string,
    options?: {
      size?: number | string;
      className?: string;
      strokeWidth?: number | string;
      title?: string;
      ariaLabel?: string;
    },
  ): string;
  illustration(
    name: string,
    options?: { size?: number | string; className?: string; strokeWidth?: number | string },
  ): string;
  mount(root?: unknown): number;
}

const loadDafanIcons = (file: string): DafanIconsApi => {
  const sandbox: Record<string, unknown> = {};
  const context = createContext(sandbox);
  runInContext(readFileSync(file, 'utf8'), context, { filename: file });
  const api = sandbox.DafanIcons as DafanIconsApi | undefined;
  expect(api, 'globalThis.DafanIcons 未挂载').toBeTruthy();
  return api as DafanIconsApi;
};

const listFiles = (absoluteDir: string, extension: string) => {
  if (!existsSync(absoluteDir)) return [] as string[];
  return readdirSync(absoluteDir)
    .filter((name) => name.toLowerCase().endsWith(extension))
    .sort();
};

const DAFAN_ICON_KEYS = [
  // 顶栏与通用操作
  'menu',
  'plus',
  'minus',
  'back',
  'chevron-left',
  'chevron-right',
  'chevron-up',
  'chevron-down',
  'close',
  'search',
  'sliders',
  'refresh',
  'sync',
  'more',
  'check',
  'copy',
  'external',
  'arrow-right',
  // 底部 5-Tab 与 13 栏目抽屉
  'home',
  'wheel',
  'recipes',
  'discovery',
  'inventory',
  'plans',
  'records',
  'shopping',
  'tools',
  'calendar',
  'statistics',
  'favorites',
  'settings',
  // 弹窗顶栏、业务卡片与状态反馈
  'heart',
  'heart-filled',
  'bookmark',
  'bookmark-filled',
  'edit',
  'trash',
  'share',
  'clock',
  'timer',
  'flame',
  'bell',
  'star',
  'star-filled',
  'camera',
  'image',
  'utensils',
  'pot',
  'store',
  'basket',
  'fridge',
  'lock',
  'unlock',
  'shield',
  'key',
  'cloud',
  'cloud-off',
  'users',
  'user-plus',
  'unlink',
  'sun',
  'moon',
  'system-theme',
  'alert-triangle',
  'alert-circle',
  'info',
  'check-circle',
  'sparkles',
  // v3.0 扩展线性图标
  'wheel-dial',
  'eye',
  'eye-off',
  'menu-drawer',
  'bar-chart',
  'user-ban',
  'sun-moon',
  'lock-open',
  'fork-spoon',
  'menu-book',
  'fridge-pot',
  'basket-check',
  'pot-pan',
  'air-fryer',
  'oven',
  'rice-cooker',
  'steamer',
  'cast-iron',
  'wifi-sync',
  'navigation',
] as const;

const DAFAN_ILLUSTRATION_KEYS = [
  'mascot-pip',
  'bookmark-ribbon',
  'squiggle',
  'empty-basket',
  'empty-fridge',
  'empty-recipe',
  'empty-store',
  'empty-record',
  'empty-favorite',
  'empty-tool',
  'empty-plan',
] as const;

describe('离线资产迁移完整性', () => {
  it('生产页面与适配器、脚本、音频、品牌图全部落盘', () => {
    for (const asset of copiedAssets) {
      expect(existsSync(resolve(root, asset)), asset).toBe(true);
      expect(size(asset), asset).toBeGreaterThan(0);
    }
  });

  it('index.html 保留生产标题与本地脚本入口', () => {
    const html = read('index.html');
    expect(html).toContain('<title>陈饱饱饭桌</title>');
    expect(html).toContain('src="/assets/tailwind/tailwind-static.js"');
    expect(html).not.toContain('tailwindcss-3.4.17.browser.min.js');
    const bootstrap = '<script type="module" src="/src/local-api/bootstrap.ts"></script>';
    const adapter = '<script src="/google2-adapter.js" defer></script>';
    expect(html).toContain(bootstrap);
    expect(html.indexOf(adapter)).toBeGreaterThan(html.indexOf(bootstrap));
    expect(html).toContain('id="appViewport"');
  });

  it('离线静态 Tailwind 零 MutationObserver、零运行时编译器且收录关键工具类', () => {
    expect(
      existsSync(resolve(root, 'public/assets/tailwind/tailwindcss-3.4.17.browser.min.js')),
    ).toBe(false);
    const twStatic = read('public/assets/tailwind/tailwind-static.js');
    expect(twStatic).toContain('dafan-tailwind-static');
    expect(twStatic).not.toContain('MutationObserver');
    expect(twStatic).not.toContain('innerHTML');
    expect(twStatic).not.toContain('outerHTML');
    expect(twStatic).not.toContain('insertAdjacentHTML');
    expect(twStatic).not.toContain('document.write');
    for (const token of [
      '.hidden{',
      '.flex{',
      '.fixed{',
      '.inset-0{',
      '.overflow-y-auto{',
      '.items-center{',
      '.justify-center{',
      '.rounded-full{',
      '.w-full{',
      '.p-3{',
      '.p-4{',
      '.z-\\\\[130\\\\]{',
      '.z-\\\\[150\\\\]{',
      '.z-\\\\[255\\\\]{',
      '.z-\\\\[260\\\\]{',
      '.sm\\\\:p-4{',
      '.bg-\\\\[var\\\\(--color-card\\\\)\\\\]{',
      '.text-\\\\[var\\\\(--color-ink\\\\)\\\\]{',
      '.mt-3\\\\.5{',
      '.py-0\\\\.5{',
    ]) {
      expect(twStatic, `缺少 Tailwind 静态规则 ${token}`).toContain(token);
    }
  });

  it('index.html 引用的每个本地资源都能解析到磁盘文件', () => {
    const html = read('index.html');
    const references = [...html.matchAll(/(?:src|href)="(\/[^"]+)"/g)].map((match) => match[1]);
    expect(references.length).toBeGreaterThan(0);
    for (const reference of references) {
      const relative = reference.startsWith('/src/') ? reference.slice(1) : `public${reference}`;
      expect(existsSync(resolve(root, relative)), relative).toBe(true);
    }
  });

  it('音频引用使用相对路径，Capacitor 内 WebView 可直接加载', () => {
    const html = read('index.html');
    for (const asset of AUDIO_ASSETS) {
      expect(html).toContain(`new Audio('${asset}')`);
      expect(existsSync(resolve(root, 'public', asset)), asset).toBe(true);
    }
  });

  it('页面不依赖任何外部网络资源（SVG 命名空间除外）', () => {
    for (const file of ['index.html', 'public/google2-adapter.js']) {
      const text = read(file);
      const urls = [...text.matchAll(/https?:\/\/[^\s"'`)<>]+/g)]
        .map((match) => match[0])
        .filter(
          (url) =>
            !url.startsWith('http://www.w3.org/') &&
            // 表单占位符不是网络资源，仅用于提示用户填写 https Worker 地址。
            url !== 'https://your-worker.workers.dev',
        );
      expect(urls, file).toEqual([]);
    }
  });

  it('适配器保持生产脚本契约（API 基址与 PIN 存储键）', () => {
    const adapter = read('public/google2-adapter.js');
    expect(adapter).toContain("const API_BASE = '/api/v1'");
    expect(adapter).toContain("const PIN_KEY = 'dafan_google2_pin_token'");
    expect(adapter).toContain('window.DafanDomainAdapter');
  });

  it('移动端原生外壳：viewport 安全区、返回键宿主、通知与状态栏钩子', () => {
    const html = read('index.html');
    expect(html).toContain('viewport-fit=cover');
    expect(html).toContain('env(safe-area-inset-top');
    expect(html).toContain('env(safe-area-inset-bottom');
    expect(html).toContain('window.DafanBackButtonHost');
    expect(html).toContain('window.DafanNativeNotifications');
    expect(html).toContain('window.DafanStatusBar');
    expect(html).toContain("document.addEventListener('focusin'");
    expect(html).toContain('isNativePlatform');
    expect(html).toContain('innerWidth <= 640');
  });

  it('适配器接入原生备份分享、overlay 门面与 PIN 解锁标记', () => {
    const adapter = read('public/google2-adapter.js');
    expect(adapter).toContain('DafanBackupShare');
    expect(adapter).toContain('exportBlob');
    expect(adapter).toContain('window.DafanOverlayAdapter');
    expect(adapter).toContain('markPinUnlocked');
    expect(adapter).toContain('window.DafanBackupAdapter');
    expect(adapter).toContain('if (!file) return false;');
  });
});

describe('Vite 构建产物', () => {
  it('dist 内保留 index.html、适配器、Tailwind、三份音频与双小熊图', () => {
    const expected = [
      'index.html',
      'google2-adapter.js',
      'assets/tailwind/tailwind-static.js',
      ...AUDIO_ASSETS,
      ...IMAGE_ASSETS,
    ];
    for (const asset of expected) {
      expect(existsSync(resolve(dist, asset)), asset).toBe(true);
    }
    for (const image of IMAGE_ASSETS) {
      const source = readFileSync(resolve(root, 'public', image));
      const built = readFileSync(resolve(dist, image));
      expect(built.equals(source), image).toBe(true);
    }
  });

  it('Vite 只重写端内启动入口，保留页面 DOM、样式与内联脚本', () => {
    const source = read('index.html');
    const built = read('dist/index.html');
    const sourceEntry =
      /^ *<script type="module" src="\/src\/local-api\/bootstrap\.ts"><\/script>\r?\n/m;
    const builtEntry =
      /^ *<script type="module"[^>]* src="(\/assets\/[^"/]+\.js)"><\/script>\r?\n/m;
    const output = built.match(builtEntry)?.[1];
    expect(output).toBeDefined();
    expect(existsSync(resolve(dist, `.${output}`))).toBe(true);
    expect(built.indexOf('<script src="/google2-adapter.js" defer>')).toBeGreaterThan(
      built.indexOf(`src="${output}"`),
    );
    expect(built.replace(builtEntry, '')).toBe(source.replace(sourceEntry, ''));
  });

  it('dist 内联脚本与源文件字节一致', () => {
    const source = readFileSync(resolve(root, 'public/google2-adapter.js'));
    const built = readFileSync(resolve(dist, 'google2-adapter.js'));
    expect(built.equals(source)).toBe(true);
  });
});

describe('离线字体与图标引擎（M0 底座）', () => {
  it('index.html 以普通脚本同步挂载图标引擎，并保留 Vite 直通形态', () => {
    const html = read('index.html');
    const iconScript = '<script src="/assets/icons/dafan-icons.js"></script>';
    const tailwindScript = '<script src="/assets/tailwind/tailwind-static.js"></script>';
    expect(html).toContain(iconScript);
    expect(html).toContain(tailwindScript);
    // 必须是普通非 module 脚本：Vite 会重写 module 标签并破坏逐字节直通断言。
    expect(html).not.toContain('<script type="module" src="/assets/icons/dafan-icons.js"');
    expect(html).not.toContain('<script type="module" src="/assets/tailwind/tailwind-static.js"');
    expect(html.indexOf(iconScript)).toBeLessThan(html.indexOf('<style>'));
    // 静态 Tailwind 必须在主 <style> 之后挂载，保持与原 Play CDN 相同的 CSS 层叠顺序。
    expect(html.indexOf(tailwindScript)).toBeGreaterThan(html.indexOf('</style>'));
    expect(html.indexOf(tailwindScript)).toBeLessThan(html.indexOf('</head>'));
    // M0 只做底座注册：不得新增会被 Vite 搬运的 link 标签。
    const links = [...html.matchAll(/<link\b[^>]*>/g)].map((match) => match[0]);
    for (const link of links) {
      expect(link, '不允许新增 stylesheet/preload link').not.toMatch(
        /rel="(?:stylesheet|preload|modulepreload)"/,
      );
    }
  });

  it('字体目录只放真 WOFF2 子集，拉丁衬线 ≤80KB 且双字重圆体在 CJK 离线预算内', () => {
    const files = listFiles(resolve(root, FONT_DIR), '.woff2');
    expect(files).toEqual([...LATIN_SERIF_FONTS, ...CJK_ROUNDED_FONTS].sort());
    let latinTotal = 0;
    for (const name of LATIN_SERIF_FONTS) {
      const bytes = statSync(resolve(root, FONT_DIR, name)).size;
      expect(bytes, name).toBeGreaterThan(0);
      latinTotal += bytes;
    }
    expect(latinTotal, `拉丁衬线总体积 ${latinTotal}`).toBeLessThanOrEqual(WOFF2_LATIN_MAX_BYTES);

    let cjkTotal = 0;
    for (const name of CJK_ROUNDED_FONTS) {
      const bytes = statSync(resolve(root, FONT_DIR, name)).size;
      expect(bytes, name).toBeGreaterThan(0);
      cjkTotal += bytes;
    }
    expect(cjkTotal, `源泉圆体双字重总体积 ${cjkTotal}`).toBeLessThanOrEqual(WOFF2_CJK_MAX_BYTES);
    // 目录内不得夹带原始 TTF/OTF 源文件。
    expect(listFiles(resolve(root, FONT_DIR), '.ttf')).toEqual([]);
    expect(listFiles(resolve(root, FONT_DIR), '.otf')).toEqual([]);
  });

  it('拉丁衬线保留 tnum 等宽数字与度量符号，源泉圆体双字重为真 WOFF2 并覆盖中文 UI 字符', () => {
    for (const name of LATIN_SERIF_FONTS) {
      const font = parseWoff2(resolve(root, FONT_DIR, name));
      expect(font.tags, `${name} GSUB 特性`).toContain('tnum');
      expect(font.hasGlyf, `${name} 缺少 glyf`).toBe(true);
      expect(font.numGlyphs, `${name} 字形数`).toBeGreaterThan(90);
      expect(font.unitsPerEm, `${name} upem`).toBeGreaterThanOrEqual(1000);
      expect(font.tables.GPOS, `${name} 缺少 GPOS`).toBeTruthy();
      for (const codePoint of REQUIRED_FONT_CODE_POINTS) {
        expect(
          cmapHasCodePoint(font.tables.cmap, codePoint),
          `${name} 缺少 U+${codePoint.toString(16).toUpperCase()}`,
        ).toBe(true);
      }
    }
    for (const name of CJK_ROUNDED_FONTS) {
      const font = parseWoff2(resolve(root, FONT_DIR, name));
      expect(font.hasGlyf, `${name} 缺少 glyf`).toBe(true);
      expect(font.numGlyphs, `${name} 字形数`).toBeGreaterThan(4000);
      expect(font.unitsPerEm, `${name} upem`).toBeGreaterThanOrEqual(1000);
      for (const codePoint of REQUIRED_CJK_CODE_POINTS) {
        expect(
          cmapHasCodePoint(font.tables.cmap, codePoint),
          `${name} 缺少 U+${codePoint.toString(16).toUpperCase()}`,
        ).toBe(true);
      }
    }
  });

  it('字体同时进入 dist 且与 public 字节一致，@font-face 引用可解析', () => {
    const html = read('index.html');
    const faces = [...html.matchAll(/@font-face\s*\{[^}]*\}/g)].map((match) => match[0]);
    expect(faces.length, '@font-face 数量').toBe(5);
    const referenced = new Set<string>();
    for (const face of faces) {
      expect(face).toContain('font-display: swap');
      expect(face).toMatch(
        /font-family:\s*"(?:Dafan Serif Display|Dafan Serif Num|ResourceHanRoundedSC)"/,
      );
      const url = face.match(/src:\s*url\('(\/assets\/fonts\/[^']+\.woff2)'\)\s*format\('woff2'\)/);
      expect(url, `@font-face 缺少 WOFF2 地址：${face.slice(0, 80)}`).toBeTruthy();
      referenced.add((url as RegExpMatchArray)[1]);
    }
    expect([...referenced].sort()).toEqual(
      listFiles(resolve(root, FONT_DIR), '.woff2').map((name) => `/assets/fonts/${name}`),
    );
    for (const reference of referenced) {
      const relative = reference.replace(/^\//, '');
      expect(existsSync(resolve(root, 'public', relative)), relative).toBe(true);
      expect(existsSync(resolve(dist, relative)), `dist/${relative}`).toBe(true);
      const source = readFileSync(resolve(root, 'public', relative));
      const built = readFileSync(resolve(dist, relative));
      expect(built.equals(source), relative).toBe(true);
    }
  });

  it('字体族变量与排版工具类注册在 index.html 内联样式顶部', () => {
    const html = read('index.html');
    const style = html.slice(html.indexOf('<style>'), html.indexOf('</style>'));
    expect(style).toContain('--font-serif-display');
    expect(style).toContain('--font-sans-ui: "Dafan Serif Num", "ResourceHanRoundedSC"');
    expect(style).toContain('"PingFang SC"');
    expect(style).toContain('"HarmonyOS Sans SC"');
    expect(style).toContain('"MiSans"');
    expect(style).toContain('"Noto Sans CJK SC"');
    expect(style).toContain('"Source Han Sans SC"');
    expect(style).toContain('"Microsoft YaHei"');
    expect(style).toContain('font-variant-numeric: tabular-nums lining-nums;');
    expect(style).toContain('font-feature-settings: "tnum" 1, "lnum" 1;');
    expect(style).toContain('.font-serif-display {');
    expect(style).toContain('.font-tabular {');
    expect(style).toContain('.fw-title {');
    expect(style).toContain('.fw-action {');
    expect(style).toContain('.fw-body {');
    expect(style).toContain('.fw-meta {');
    for (const weight of ['700', '600', '500', '400']) {
      expect(style, `缺少字重阶梯 ${weight}`).toContain('--font-weight-');
    }
    // 四级阶梯必须逐档绑定具体数值；M0 底座块内禁止出现 900/800 粗黑（旧规则不在本轮范围）。
    const baseBlock = style.slice(0, style.indexOf('html[data-theme="dark"]'));
    expect(baseBlock).toContain('--font-weight-title: 700;');
    expect(baseBlock).toContain('--font-weight-action: 600;');
    expect(baseBlock).toContain('--font-weight-body: 500;');
    expect(baseBlock).toContain('--font-weight-meta: 400;');
    expect(baseBlock).not.toMatch(/font-weight:\s*(?:800|900)\b/);
    // @font-face 必须位于内联样式最前，早于既有主题规则。
    expect(style.indexOf('@font-face')).toBeLessThan(style.indexOf('html[data-theme="dark"]'));
  });

  it('图标引擎落盘并与 dist 字节一致', () => {
    expect(existsSync(resolve(root, ICONS_PATH)), ICONS_PATH).toBe(true);
    const source = readFileSync(resolve(root, ICONS_PATH));
    expect(source.length).toBeGreaterThan(1024);
    const builtPath = ICONS_PATH.replace(/^public\//, '');
    expect(existsSync(resolve(dist, builtPath))).toBe(true);
    expect(readFileSync(resolve(dist, builtPath)).equals(source)).toBe(true);
  });

  it('图标引擎导出干净的 API 且不夹带外部网络地址', () => {
    const api = loadDafanIcons(resolve(root, ICONS_PATH));
    for (const method of ['has', 'names', 'illustrationNames', 'svg', 'illustration', 'mount']) {
      expect(typeof (api as unknown as Record<string, unknown>)[method], method).toBe('function');
    }
    expect(api.names().length).toBeGreaterThanOrEqual(DAFAN_ICON_KEYS.length);
    expect(new Set(api.names()).size).toBe(api.names().length);
    expect(api.illustrationNames().length).toBe(DAFAN_ILLUSTRATION_KEYS.length);

    const text = read(ICONS_PATH);
    const urls = [...text.matchAll(/https?:\/\/[^\s"'`)<>]+/g)]
      .map((match) => match[0])
      .filter((url) => !url.startsWith('http://www.w3.org/'));
    expect(urls, ICONS_PATH).toEqual([]);
  });

  it('图标字典覆盖 13 栏目、顶栏与弹窗动作、主题三态及装饰插画', () => {
    const api = loadDafanIcons(resolve(root, ICONS_PATH));
    const names = new Set(api.names());
    const illustrations = new Set(api.illustrationNames());
    const missingIcons = DAFAN_ICON_KEYS.filter((key) => !names.has(key));
    const missingIllustrations = DAFAN_ILLUSTRATION_KEYS.filter((key) => !illustrations.has(key));
    expect(missingIcons, '缺少图标键位').toEqual([]);
    expect(missingIllustrations, '缺少插画键位').toEqual([]);
    for (const key of DAFAN_ICON_KEYS) expect(api.has(key), key).toBe(true);
    for (const key of DAFAN_ILLUSTRATION_KEYS) expect(api.has(key), key).toBe(true);
    expect(api.has('no-such-icon')).toBe(false);
    expect(api.svg('no-such-icon')).toBe('');
    expect(api.illustration('no-such-illustration')).toBe('');
  });

  it('每个图标输出合法的 1.75px 圆角线宽 SVG', () => {
    const api = loadDafanIcons(resolve(root, ICONS_PATH));
    for (const name of api.names()) {
      const markup = api.svg(name);
      expect(markup.startsWith('<svg'), name).toBe(true);
      expect(markup.endsWith('</svg>'), name).toBe(true);
      expect(markup, name).toContain('viewBox="0 0 24 24"');
      expect(markup, name).toContain('fill="none"');
      expect(markup, name).toContain('stroke="currentColor"');
      expect(markup, name).toContain('stroke-width="1.75"');
      expect(markup, name).toContain('stroke-linecap="round"');
      expect(markup, name).toContain('stroke-linejoin="round"');
      expect(markup, name).toContain('aria-hidden="true"');
      expect(markup, name).toContain('focusable="false"');
      expect(markup, name).not.toContain('undefined');
      expect(markup, name).not.toContain('NaN');
      expect(markup, name).not.toMatch(/https?:\/\/(?!www\.w3\.org\/)/);
    }
  });

  it('插画输出合法的单色 SVG 并支持尺寸覆盖', () => {
    const api = loadDafanIcons(resolve(root, ICONS_PATH));
    for (const name of api.illustrationNames()) {
      const markup = api.illustration(name);
      expect(markup.startsWith('<svg'), name).toBe(true);
      expect(markup, name).toContain('stroke="currentColor"');
      expect(markup, name).toContain('stroke-width="1.75"');
      expect(markup, name).toContain('aria-hidden="true"');
      expect(markup, name).toMatch(/viewBox="0 0 \d+ \d+"/);
    }
    const sized = api.illustration('mascot-pip', { size: 128, className: 'hero-art' });
    expect(sized).toContain('width="128"');
    expect(sized).toContain('height="128"');
    expect(sized).toContain('class="hero-art"');
  });

  it('svg 选项支持 aria-label、属性转义与数字兜底', () => {
    const api = loadDafanIcons(resolve(root, ICONS_PATH));
    const markup = api.svg('heart', {
      size: 32,
      className: 'round-key',
      ariaLabel: '"><script>alert(1)</script>',
    });
    expect(markup).toContain('role="img"');
    expect(markup).toContain('aria-label="');
    expect(markup).not.toContain('<script');
    expect(markup).toContain('&lt;script&gt;');
    expect(markup).toContain('width="32"');
    expect(markup).toContain('height="32"');
    expect(markup).toContain('class="round-key"');
    expect(markup).not.toContain('aria-hidden');

    const titled = api.svg('star', { title: '收藏' });
    expect(titled).toContain('<title>收藏</title>');

    const invalid = api.svg('flame', { size: Number.NaN, strokeWidth: -1 });
    expect(invalid).not.toContain('NaN');
    expect(invalid).toContain('stroke-width="1.75"');
    expect(invalid).toContain('width="24"');

    const wide = api.svg('bell', { className: 'a"b<c>' });
    expect(wide).not.toContain('class="a"b');
    expect(wide).toContain('&quot;');
    expect(wide).toContain('&lt;');
  });

  it('mount 按 data 属性幂等注入且重复调用不叠加', () => {
    const api = loadDafanIcons(resolve(root, ICONS_PATH));
    const makeNode = (attributes: Record<string, string>) => {
      const store = new Map(Object.entries(attributes));
      return {
        innerHTML: '',
        ariaLabel: null as string | null,
        getAttribute: (name: string) => store.get(name) ?? null,
        setAttribute: (name: string, value: string) => store.set(name, value),
      };
    };
    const iconNodes = [
      makeNode({ 'data-dafan-icon': 'home' }),
      makeNode({ 'data-dafan-icon': 'heart-filled', 'data-dafan-icon-size': '32' }),
      makeNode({ 'data-dafan-icon': 'no-such-icon' }),
    ];
    const illustrationNodes = [makeNode({ 'data-dafan-illustration': 'empty-basket' })];
    const fakeRoot = {
      querySelectorAll(selector: string) {
        if (selector === '[data-dafan-icon]') return iconNodes;
        if (selector === '[data-dafan-illustration]') return illustrationNodes;
        return [];
      },
    };

    expect(api.mount(fakeRoot)).toBe(3);
    expect(iconNodes[0].innerHTML).toContain('stroke-width="1.75"');
    expect(iconNodes[1].innerHTML).toContain('width="32"');
    expect(iconNodes[2].innerHTML).toBe('');
    expect(illustrationNodes[0].innerHTML).toContain('<svg');
    expect(api.mount(fakeRoot)).toBe(0);
    expect(api.mount({})).toBe(0);
  });
});

describe('Capacitor Android 外壳约束', () => {
  it('capacitor.config.ts 固定 appId / appName / webDir', () => {
    const config = read('capacitor.config.ts');
    expect(config).toContain("appId: 'com.dafan.xiaoguan'");
    expect(config).toContain("appName: '陈饱饱饭桌'");
    expect(config).toContain("webDir: 'dist'");
  });

  it('AndroidManifest 关闭备份并锁定竖屏', () => {
    const manifest = read('android/app/src/main/AndroidManifest.xml');
    expect(manifest).toContain('android:allowBackup="false"');
    expect(manifest).toContain('android:fullBackupContent="false"');
    expect(manifest).toContain('android:dataExtractionRules="@xml/data_extraction_rules"');
    expect(manifest).toContain('android:windowSoftInputMode="adjustResize"');
    expect(manifest).toContain('android:screenOrientation="portrait"');
    expect(manifest).toContain('android:label="@string/app_name"');
  });

  it('MainActivity 位于 Capacitor appId 对应的包中', () => {
    const activity = read('android/app/src/main/java/com/dafan/xiaoguan/MainActivity.java');
    expect(activity).toContain('package com.dafan.xiaoguan;');
  });

  it('生成的应用名与包名写回 strings.xml', () => {
    const strings = read('android/app/src/main/res/values/strings.xml');
    expect(strings).toContain('<string name="app_name">陈饱饱饭桌</string>');
    expect(strings).toContain('<string name="package_name">com.dafan.xiaoguan</string>');
  });

  it('Windows 中文路径可以通过 AGP 的项目路径检查', () => {
    const gradleProperties = read('android/gradle.properties');
    expect(gradleProperties).toContain('android.overridePathCheck=true');
  });
});
