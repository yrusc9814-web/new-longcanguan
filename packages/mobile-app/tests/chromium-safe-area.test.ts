import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest';
import { HOME_EXIT_WINDOW_MS, decideBackAction } from '../src/native/back-button.js';

const distDir = fileURLToPath(new URL('../dist', import.meta.url));
const distEntry = path.join(distDir, 'index.html');

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.m4a': 'audio/mp4',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

function chromeCandidates(): string[] {
  if (process.platform === 'win32') {
    return [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    ];
  }
  if (process.platform === 'darwin') {
    return ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'];
  }
  return [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
}

const chromeExe = chromeCandidates().find((candidate) => fs.existsSync(candidate));
const distReady = fs.existsSync(distEntry);

if (!distReady) {
  console.warn(
    `[chromium-safe-area] 未找到 ${distEntry}，请先在 packages/mobile-app 运行 npm run build；整套测试跳过。`,
  );
}
if (!chromeExe) {
  console.warn(
    `[chromium-safe-area] 未找到可用的 Chrome/Chromium（候选：${chromeCandidates().join(', ')}）；整套测试跳过。`,
  );
}

interface StaticServer {
  server: http.Server;
  port: number;
}

function startStaticServer(root: string): Promise<StaticServer> {
  const server = http.createServer((req, res) => {
    const rawPath = (req.url ?? '/').split('?')[0];
    let urlPath = '/';
    try {
      urlPath = decodeURIComponent(rawPath);
    } catch {
      res.writeHead(400).end();
      return;
    }
    const resolved = path.resolve(root, `.${urlPath === '/' ? '/index.html' : urlPath}`);
    if (resolved !== root && !resolved.startsWith(root + path.sep)) {
      res.writeHead(403).end();
      return;
    }
    fs.readFile(resolved, (error, data) => {
      if (error) {
        res.writeHead(404).end();
        return;
      }
      const type = MIME_TYPES[path.extname(resolved).toLowerCase()] ?? 'application/octet-stream';
      res.writeHead(200, { 'content-type': type });
      res.end(data);
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('静态服务器端口解析失败'));
        return;
      }
      resolve({ server, port: address.port });
    });
  });
}

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      if (!address || typeof address === 'string') {
        reject(new Error('空闲端口解析失败'));
        return;
      }
      const port = address.port;
      probe.close(() => resolve(port));
    });
  });
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超时（${ms}ms）`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

interface CdpTarget {
  type?: string;
  url?: string;
  webSocketDebuggerUrl?: string;
}

interface CdpVersion {
  Browser?: string;
  'Protocol-Version'?: string;
}

interface CdpEventMessage {
  method?: string;
  params?: unknown;
}

interface CdpResponseMessage {
  id?: number;
  method?: string;
  result?: unknown;
  error?: { code?: number; message?: string };
}

type CdpMessage = CdpEventMessage & CdpResponseMessage;

interface CdpEvalResult {
  result?: { value?: unknown; type?: string; description?: string };
  exceptionDetails?: { text?: string; exception?: { description?: string } };
}

class CdpClient {
  private readonly ws: WebSocket;
  private nextId = 0;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  private readonly seenEvents = new Set<string>();
  private readonly eventWaiters = new Map<string, Array<() => void>>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (event) => {
      const raw = typeof event.data === 'string' ? event.data : '';
      if (!raw) return;
      let message: CdpMessage;
      try {
        message = JSON.parse(raw) as CdpMessage;
      } catch {
        return;
      }
      if (typeof message.id === 'number') {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (message.error) {
          pending.reject(
            new Error(
              `CDP ${message.error.code ?? '?'}: ${message.error.message ?? 'unknown error'}`,
            ),
          );
        } else {
          pending.resolve(message.result);
        }
        return;
      }
      const method = message.method;
      if (!method) return;
      this.seenEvents.add(method);
      const waiters = this.eventWaiters.get(method);
      if (!waiters) return;
      this.eventWaiters.delete(method);
      for (const waiter of waiters) waiter();
    });
  }

  static async connect(url: string): Promise<CdpClient> {
    const ws = new WebSocket(url);
    await withTimeout(
      new Promise<void>((resolve, reject) => {
        ws.addEventListener('open', () => resolve(), { once: true });
        ws.addEventListener('error', () => reject(new Error('CDP WebSocket 连接失败')), {
          once: true,
        });
      }),
      15000,
      'CDP WebSocket 连接',
    );
    return new CdpClient(ws);
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = ++this.nextId;
    return withTimeout(
      new Promise<unknown>((resolve, reject) => {
        this.pending.set(id, { resolve, reject });
        this.ws.send(JSON.stringify({ id, method, params }));
      }),
      15000,
      `CDP ${method}`,
    );
  }

  waitForEvent(method: string, timeoutMs = 15000): Promise<void> {
    if (this.seenEvents.has(method)) return Promise.resolve();
    return withTimeout(
      new Promise<void>((resolve) => {
        const waiters = this.eventWaiters.get(method) ?? [];
        waiters.push(resolve);
        this.eventWaiters.set(method, waiters);
      }),
      timeoutMs,
      `CDP 事件 ${method}`,
    );
  }

  resetEvents(): void {
    this.seenEvents.clear();
  }

  async evaluate<T>(expression: string): Promise<T> {
    const raw = (await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })) as CdpEvalResult;
    if (raw.exceptionDetails) {
      const detail =
        raw.exceptionDetails.exception?.description ?? raw.exceptionDetails.text ?? 'unknown';
      throw new Error(`Runtime.evaluate 异常: ${detail}`);
    }
    return raw.result?.value as T;
  }

  async waitFor<T>(expression: string, accepted: (value: T) => boolean, ms: number): Promise<T> {
    const deadline = Date.now() + ms;
    let last: T | undefined;
    while (Date.now() < deadline) {
      try {
        last = await this.evaluate<T>(expression);
        if (accepted(last)) return last;
      } catch {
        // 页面导航或上下文切换期间表达式可能短暂失败，继续轮询
      }
      await sleep(100);
    }
    throw new Error(`等待条件超时（${ms}ms）：${expression}，最后结果=${JSON.stringify(last)}`);
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // 已关闭
    }
  }
}

interface ChromeSession {
  proc: ChildProcess;
  ws: CdpClient;
  userDataDir: string;
  browserVersion: string;
  headlessFlag: string;
}

async function connectToChrome(port: number): Promise<ChromeSession['ws']> {
  const deadline = Date.now() + 15000;
  let targets: CdpTarget[] = [];
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (response.ok) {
        targets = (await response.json()) as CdpTarget[];
        const page = targets.find(
          (target) => target.type === 'page' && target.webSocketDebuggerUrl,
        );
        if (page?.webSocketDebuggerUrl) return await CdpClient.connect(page.webSocketDebuggerUrl);
      }
    } catch {
      // Chrome 尚未就绪
    }
    await sleep(100);
  }
  throw new Error('Chrome 已在 15s 内未暴露可用的 page target');
}

async function launchChrome(port: number, userDataDir: string): Promise<ChromeSession> {
  if (!chromeExe) throw new Error('未找到 Chrome 可执行文件');
  const browserArgs = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--mute-audio',
    '--disable-extensions',
    '--disable-background-networking',
    'about:blank',
  ];

  let lastError: Error | null = null;
  for (const headlessFlag of ['--headless=new', '--headless']) {
    const proc = spawn(chromeExe, [headlessFlag, ...browserArgs], {
      stdio: 'ignore',
      windowsHide: true,
    });
    let exited = false;
    proc.once('exit', () => {
      exited = true;
    });
    try {
      const deadline = Date.now() + 15000;
      let version: CdpVersion | null = null;
      while (Date.now() < deadline) {
        if (exited) throw new Error(`Chrome 进程提前退出（${headlessFlag}）`);
        try {
          const response = await fetch(`http://127.0.0.1:${port}/json/version`);
          if (response.ok) {
            version = (await response.json()) as CdpVersion;
            break;
          }
        } catch {
          // 继续轮询
        }
        await sleep(100);
      }
      if (!version) throw new Error(`Chrome 未在 15s 内启动（${headlessFlag}）`);
      const ws = await connectToChrome(port);
      return {
        proc,
        ws,
        userDataDir,
        browserVersion: version.Browser ?? 'unknown',
        headlessFlag,
      };
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      try {
        proc.kill();
      } catch {
        // 已退出
      }
      await sleep(200);
    }
  }
  throw lastError ?? new Error('Chrome 启动失败');
}

interface NarrowMetrics {
  innerWidth: number;
  innerHeight: number;
  mobileMode: boolean;
  isSimulator: boolean;
  headerPaddingTop: string;
  headerBackground: string;
  drawerPaddingTop: string;
  conflictTop: string;
  dockBottom: string;
  dockBackground: string;
  dockRect: { top: number; left: number; width: number; height: number; bottom: number };
  scrollerPaddingBottom: string;
  hitTag: string | null;
  hitClass: string;
  hitEffectiveBackground: string;
  hitInsideDock: boolean;
  dockCenterHit: boolean;
  hitInsideScroller: boolean;
  hitInsideViewport: boolean;
}

interface OverlayNarrowResult {
  visible: boolean;
  display: string;
  borderRadius: string;
  rect: { top: number; left: number; width: number; height: number };
  resolved: unknown;
}

interface ThemeColors {
  themeAttr: string | null;
  headerBackground: string;
  dockBackground: string;
  bottomBackground?: string;
  bottomTag?: string | null;
}

interface DesktopOverlayResult {
  isSimulator: boolean;
  visible: boolean;
  borderRadius: string;
  overlayRect: { top: number; left: number; width: number; height: number };
  viewportRect: { top: number; left: number; width: number; height: number };
  hiddenAfterCancel: boolean;
}

interface StageIsolationResult {
  stageRect: { top: number; left: number; width: number; height: number };
  stageTransform: string;
  stageDisplay: string;
  stageFlexDirection: string;
  scrollerPaddingBottom: string;
  containsHeader: boolean;
  containsScroller: boolean;
  containsDock: boolean;
  containsConflict: boolean;
  drawerInsideStage: boolean;
  fixedDescendantCount: number;
}

interface DrawerRaceResult {
  stageTransformStarting: string;
  stageTransformRetreat: string;
  stageRadiusRetreat: string;
  stageWillChangeRetreat: string;
  drawerHiddenOpen: boolean;
  drawerVisibleOpen: boolean;
  drawerVisibleSyncClose: boolean;
  stageTransformSettled: string;
  stageWillChangeSettled: string;
  drawerHiddenSettled: boolean;
  drawerClosingFlagSettled: string | null;
  resetDrawerVisible: boolean;
  reopenDuringCloseVisible: boolean;
  reopenDuringCloseHidden: boolean;
  reopenStageTransform: string;
  reopenStageRetreat: string;
  reopenSettledHidden: boolean;
  finalClosedHidden: boolean;
  finalStageTransform: string;
}

interface DockTabResult {
  tabs: Array<{
    page: string;
    top: number;
    left: number;
    width: number;
    height: number;
    labelScrollWidth: number;
    labelClientWidth: number;
    labelWhiteSpace: string;
    labelLineHeight: number;
    labelHeight: number;
    hasIconSvg: boolean;
  }>;
  dockScrollWidth: number;
  dockClientWidth: number;
  pill: DockPillState;
  pillOnPlans: DockPillState | null;
  pillOnSettings: DockPillState | null;
  errors: string[];
  error?: string;
}

interface DockPillState {
  pointerEvents: string;
  width: number;
  opacity: string;
  isVisible: boolean;
  transform: string;
  left: number;
}

interface ConflictBarResult {
  barRect: { top: number; left: number; width: number; height: number; right: number };
  barScrollWidth: number;
  barClientWidth: number;
  actions: Array<{
    id: string;
    whiteSpace: string;
    scrollWidth: number;
    clientWidth: number;
    top: number;
  }>;
  textRectHeight: number;
}

interface CapsuleLayerResult {
  toastRect: {
    top: number;
    bottom: number;
    left: number;
    right: number;
    width: number;
    height: number;
  };
  capsuleWithToast: {
    top: number;
    bottom: number;
    left: number;
    right: number;
    width: number;
    height: number;
  };
  capsuleWithConflict: {
    top: number;
    bottom: number;
    left: number;
    right: number;
    width: number;
    height: number;
  };
  conflictRect: {
    top: number;
    bottom: number;
    left: number;
    right: number;
    width: number;
    height: number;
  };
  toastVsCapsule: boolean;
  capsuleVsConflict: boolean;
  toastVsConflict: boolean;
  toastIconSvg: boolean;
  toastIconStroke: string | null;
  capsuleIconSvg: boolean;
  conflictIconSvg: boolean;
  conflictCloseSvg: boolean;
  toastOverflowX: boolean;
  capsuleOverflowX: boolean;
  mountedIcons: number;
  totalIcons: number;
  badStrokeWidths: number;
}

interface ScrollClearanceResult {
  rows: Array<{
    page: string;
    gapToDock: number;
    atBottom: boolean;
    anchorVisible: boolean;
    scrollerPaddingBottom: number;
    contentScrollable: boolean;
  }>;
  dockHeight: number;
  dockBottomGap: number;
}

interface NativeWideResult {
  innerWidth: number;
  mobileMode: boolean;
  isNativeClass: boolean;
  viewportHeight: number;
  stageTransform: string;
  headerPaddingTop: string;
  conflictTop: string;
  conflictRect: { top: number; bottom: number; left: number; right: number; height: number };
  headerRect: { top: number; bottom: number; left: number; right: number; height: number };
  dockBottom: string;
  dockDisplay: string;
  scrollerPaddingBottom: number;
}

interface CapsuleLongCopyResult {
  firstPass: {
    conflictRect: { top: number; bottom: number; left: number; right: number; height: number };
    capsuleRect: { top: number; bottom: number; left: number; right: number; height: number };
    capsuleInlineTop: string;
    overlapsConflict: boolean;
    capsuleAboveDock: boolean;
    capsuleOverflowX: boolean;
  };
  secondPass: {
    conflictHeight: number;
    capsuleHidden: boolean;
    capsuleSuppressed: boolean;
    capsuleInlineTop: string;
  };
}

function toNumber(value: string): number {
  const parsed = Number.parseFloat(value);
  if (Number.isNaN(parsed)) throw new Error(`无法解析数值：${value}`);
  return parsed;
}

/** 解析 computedStyle 的 2D 矩阵（含 translate3d 退化的 matrix(...) 形态）。 */
function parseMatrix2d(
  value: string,
): { a: number; b: number; c: number; d: number; e: number; f: number } | null {
  const match = /^matrix\(([^)]+)\)$/i.exec(value.trim());
  if (!match) return null;
  const parts = match[1].split(',').map((part) => Number.parseFloat(part.trim()));
  if (parts.length !== 6 || parts.some((part) => Number.isNaN(part))) return null;
  return { a: parts[0], b: parts[1], c: parts[2], d: parts[3], e: parts[4], f: parts[5] };
}

function parseRgb(value: string): { r: number; g: number; b: number; a: number } | null {
  const match = /rgba?\(([^)]+)\)/i.exec(value);
  if (!match) return null;
  const parts = match[1].split(',').map((part) => Number.parseFloat(part.trim()));
  if (parts.length < 3 || parts.some((part) => Number.isNaN(part))) return null;
  return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
}

function expectRectClose(
  actual: { top: number; left: number; width: number; height: number },
  expected: { top: number; left: number; width: number; height: number },
  tolerance = 1,
): void {
  expect(Math.abs(actual.top - expected.top), `rect.top=${actual.top}`).toBeLessThanOrEqual(
    tolerance,
  );
  expect(Math.abs(actual.left - expected.left), `rect.left=${actual.left}`).toBeLessThanOrEqual(
    tolerance,
  );
  expect(Math.abs(actual.width - expected.width), `rect.width=${actual.width}`).toBeLessThanOrEqual(
    tolerance,
  );
  expect(
    Math.abs(actual.height - expected.height),
    `rect.height=${actual.height}`,
  ).toBeLessThanOrEqual(tolerance);
}

/**
 * M6 统计/日历夹具的日期偏移「镜面规则」：与下面 M6_STATS_FETCH_STUB 中的
 * `dayOfMonth >= 6 ? dayShift(-3) : dayShift(1)` 与 `dayOfMonth >= 6 ? dayShift(-5) : dayShift(3)`
 * 逐字对应。运行日在月初 1~5 号时改用当月正向偏移，避免回退 3/5 天跨出自然月；
 * 由 M6 夹具纯逻辑用例对 2024~2027 全年逐日遍历校验。
 */
function m6FixtureOffsets(dayOfMonth: number): { d3: number; d5: number } {
  return dayOfMonth >= 6 ? { d3: -3, d5: -5 } : { d3: 1, d5: 3 };
}

const enableChromiumSuite = distReady && Boolean(chromeExe);

describe.skipIf(!enableChromiumSuite)('Chromium 窄屏安全区与主题回归', { timeout: 120000 }, () => {
  let server: http.Server | null = null;
  let baseUrl = '';
  let chrome: ChromeSession | null = null;
  let initError: string | null = null;
  let safeAreaSupported = false;
  let safeAreaError: string | null = null;

  const requireRuntime = (): boolean => {
    // 套件本身已由 distReady && chromeExe 门控；走到这里说明前置条件齐全，
    // 初始化失败属于真实缺陷，必须让用例失败而不是静默跳过。
    if (!initError) return true;
    throw new Error(`[chromium-safe-area] 运行环境初始化失败：${initError}`);
  };

  // 只有真正依赖 safe-area insets 的用例才允许跳过；纯 DOM/布局断言必须照常执行。
  const requireSafeArea = (context: TestContext, testName: string): boolean => {
    if (safeAreaSupported) return true;
    console.warn(
      `[chromium-safe-area] ${testName}：safeAreaOverrideSupported=false，跳过依赖 insets 的精确断言${safeAreaError ? `（${safeAreaError}）` : ''}`,
    );
    context.skip();
    return false;
  };

  const setDeviceMetrics = (width: number, height: number, mobile: boolean, scale: number) =>
    chrome!.ws.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: scale,
      mobile,
      screenOrientation: { type: 'portraitPrimary', angle: 0 },
    });

  const navigate = async (url: string): Promise<void> => {
    const client = chrome!.ws;
    client.resetEvents();
    const loaded = client.waitForEvent('Page.loadEventFired', 15000);
    await client.send('Page.navigate', { url });
    await loaded;
    await client.waitFor('document.readyState', (value) => value === 'complete', 15000);
    await client.waitFor(
      `typeof window.openMobileConfirmOverlay + ',' + typeof window.isSimulatorUI`,
      (value) => value === 'function,function',
      5000,
    );
  };

  beforeAll(async () => {
    try {
      const started = await startStaticServer(distDir);
      server = started.server;
      baseUrl = `http://127.0.0.1:${started.port}/index.html`;

      const port = await findFreePort();
      const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dafan-cdp-'));
      chrome = await launchChrome(port, userDataDir);
      console.info(
        `[chromium-safe-area] Chrome ${chrome.browserVersion} (${chrome.headlessFlag}) @ ${chromeExe}`,
      );

      await chrome.ws.send('Page.enable');
      await chrome.ws.send('Runtime.enable');
      await setDeviceMetrics(375, 812, true, 2);

      try {
        await chrome.ws.send('Emulation.setSafeAreaInsetsOverride', {
          insets: { top: 59, bottom: 34, left: 0, right: 0 },
        });
        safeAreaSupported = true;
      } catch (error) {
        safeAreaSupported = false;
        safeAreaError = error instanceof Error ? error.message : String(error);
        console.warn(
          `[chromium-safe-area] Emulation.setSafeAreaInsetsOverride 不可用，跳过依赖 insets 的精确断言：${safeAreaError}`,
        );
      }

      await navigate(baseUrl);
    } catch (error) {
      initError = error instanceof Error ? error.message : String(error);
      console.warn(`[chromium-safe-area] 环境准备失败：${initError}`);
    }
    // CI runner（2 vCPU）上 Chrome 冷启动 + 首次导航可能超过 10s 默认钩子预算，
    // 显式放宽到 60s，避免整套用例被判为失败（套件内部仍有 15s 级别的分步超时）。
  }, 60000);

  afterAll(async () => {
    chrome?.ws.close();
    if (chrome) {
      try {
        chrome.proc.kill();
      } catch {
        // 已退出
      }
    }
    if (server) {
      await new Promise<void>((resolve) => server?.close(() => resolve()));
    }
    if (chrome) {
      await sleep(300);
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          fs.rmSync(chrome.userDataDir, { recursive: true, force: true });
          break;
        } catch {
          await sleep(200);
        }
      }
    }
  });

  it('AC1 窄屏 375x812 自动进入 mobile-mode 且不是模拟器', async () => {
    if (!requireRuntime()) return;
    const state = await chrome!.ws.evaluate<{
      mobileMode: boolean;
      isSimulator: boolean;
      innerWidth: number;
      innerHeight: number;
    }>(`(() => {
        const viewport = document.getElementById('appViewport');
        return {
          mobileMode: viewport.classList.contains('mobile-mode'),
          isSimulator: window.isSimulatorUI(),
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
        };
      })()`);
    console.info(`[chromium-safe-area] AC1 实际值 ${JSON.stringify(state)}`);
    expect(state.innerWidth).toBe(375);
    expect(state.innerHeight).toBe(812);
    expect(state.mobileMode).toBe(true);
    expect(state.isSimulator).toBe(false);
  }, 120000);

  it('AC2 窄屏删除确认遮罩全屏直角并可通过取消关闭', async () => {
    if (!requireRuntime()) return;
    const result = await chrome!.ws.evaluate<OverlayNarrowResult>(`(async () => {
        const overlay = document.getElementById('mobileDestructiveConfirmOverlay');
        const settle = window.openMobileConfirmOverlay({
          title: '自检',
          message: '安全区几何自检',
          icon: '🧪',
          okText: '确认删除',
          cancelText: '取消',
        });
        await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
        const visible = !overlay.classList.contains('hidden');
        const display = getComputedStyle(overlay).display;
        const radius = overlay.style.borderRadius;
        const rect = overlay.getBoundingClientRect();
        const box = document.getElementById('mobileConfirmModalBox');
        const boxPaddingBottom = getComputedStyle(box).paddingBottom;
        document.getElementById('mobileConfirmCancelBtn').click();
        const resolved = await settle;
        return {
          visible,
          display,
          borderRadius: radius,
          rect: { top: rect.top, left: rect.left, width: rect.width, height: rect.height },
          boxPaddingBottom,
          resolved,
          hiddenAfter: overlay.classList.contains('hidden'),
          offsetAfter: overlay.offsetParent === null,
        };
      })()`);
    const extended = result as OverlayNarrowResult & {
      hiddenAfter?: boolean;
      offsetAfter?: boolean;
      boxPaddingBottom?: string;
    };
    console.info(`[chromium-safe-area] AC2 实际值 ${JSON.stringify(extended)}`);
    expect(extended.visible).toBe(true);
    // 浏览器会把内联 '0' 规范化成 '0px'，语义等价
    expect(toNumber(extended.borderRadius), `borderRadius=${extended.borderRadius}`).toBe(0);
    expectRectClose(extended.rect, { top: 0, left: 0, width: 375, height: 812 });
    expect(extended.resolved).toBe(false);
    expect(extended.hiddenAfter).toBe(true);
    expect(extended.offsetAfter).toBe(true);
    // 底部确认弹层必须真正吃到底部安全区：inset=34px → 1rem + 34px = 50px。
    // 修复前该值为 20px（选择器带了 .viewport-frame 祖先，永不匹配）。
    expect(
      toNumber(extended.boxPaddingBottom ?? ''),
      `paddingBottom=${extended.boxPaddingBottom}`,
    ).toBe(50);
  }, 120000);

  it('AC3 安全区 insets 驱动顶栏/抽屉/冲突条/底栏/滚动区几何', async (context) => {
    if (!requireRuntime()) return;
    if (!safeAreaSupported) {
      console.warn(
        `[chromium-safe-area] safeAreaOverrideSupported=false，跳过 insets 精确断言${safeAreaError ? `（${safeAreaError}）` : ''}`,
      );
      context.skip();
      return;
    }

    const metrics = await chrome!.ws.evaluate<NarrowMetrics>(`(() => {
        const viewport = document.getElementById('appViewport');
        const header = document.querySelector('.mobile-header-bar');
        const drawer = document.querySelector('.mobile-drawer-inner-panel');
        const conflict = document.querySelector('.household-conflict-global');
        const dock = document.querySelector('.mobile-floating-dock');
        const scroller = document.querySelector('.app-scroller');
        const dockRect = dock.getBoundingClientRect();
        const hit = document.elementFromPoint(187, 811);
        return {
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          mobileMode: viewport.classList.contains('mobile-mode'),
          isSimulator: window.isSimulatorUI(),
          headerPaddingTop: getComputedStyle(header).paddingTop,
          headerBackground: getComputedStyle(header).backgroundColor,
          drawerPaddingTop: getComputedStyle(drawer).paddingTop,
          conflictTop: getComputedStyle(conflict).top,
          dockBottom: getComputedStyle(dock).bottom,
          dockBackground: getComputedStyle(dock).backgroundColor,
          dockRect: {
            top: dockRect.top,
            left: dockRect.left,
            width: dockRect.width,
            height: dockRect.height,
            bottom: dockRect.bottom,
          },
          scrollerPaddingBottom: getComputedStyle(scroller).paddingBottom,
          hitTag: hit ? hit.tagName : null,
          hitClass: hit ? String(hit.className) : '',
          hitEffectiveBackground: (() => {
            let node = hit;
            while (node && node !== document.documentElement) {
              const color = getComputedStyle(node).backgroundColor;
              if (color !== 'rgba(0, 0, 0, 0)' && color !== 'transparent') return color;
              node = node.parentElement;
            }
            return getComputedStyle(document.body).backgroundColor;
          })(),
          hitInsideDock: Boolean(hit && dock.contains(hit)),
          dockCenterHit: Boolean(
            (() => {
              const node = document.elementFromPoint(187, dockRect.top + dockRect.height / 2);
              return node && dock.contains(node);
            })()
          ),
          hitInsideScroller: Boolean(hit && scroller.contains(hit)),
          hitInsideViewport: Boolean(hit && viewport.contains(hit)),
        };
      })()`);
    console.info(`[chromium-safe-area] AC3 实际值 ${JSON.stringify(metrics)}`);

    const failures: string[] = [];
    const near = (value: string, expected: number, tolerance = 1): boolean =>
      Math.abs(toNumber(value) - expected) <= tolerance;

    if (!near(metrics.headerPaddingTop, 67)) {
      failures.push(`header padding-top=${metrics.headerPaddingTop}，期望 67px（8+59）`);
    }
    if (!near(metrics.drawerPaddingTop, 69)) {
      // 层叠证据：.mobile-drawer-inner-panel 的 padding-top 在样式表靠前（约第 145 条），
      // Tailwind 生成的 .p-2\\.5 { padding: 0.625rem } 在其后（约第 719 条），同特异性后写覆盖前写，
      // 结果 padding-top 回落到 10px，安全区未生效。
      failures.push(
        `drawer inner panel padding-top=${metrics.drawerPaddingTop}，期望 69px（10+59）；疑似被 .p-2.5 的 padding 简写覆盖`,
      );
    }
    if (!near(metrics.conflictTop, 123)) {
      failures.push(`household-conflict-global top=${metrics.conflictTop}，期望 123px（64+59）`);
    }
    if (toNumber(metrics.dockBottom) < 44 - 0.5) {
      failures.push(`dock bottom=${metrics.dockBottom}，期望 ≥44px（10+34）`);
    }
    if (toNumber(metrics.scrollerPaddingBottom) < 126 - 0.5) {
      // 层叠证据：@media (max-width:640px) 的 .viewport-frame.mobile-mode .app-scroller
      // 声明 padding-bottom: 90px+inset（=124px），特异性 (0,3,0) 高于 .mobile-mode .app-scroller
      // 的 92px+inset（=126px，特异性 0,2,0），因此前者胜出，实际只有 124px，安全区预留少 2px。
      failures.push(
        `app-scroller padding-bottom=${metrics.scrollerPaddingBottom}，期望 ≥126px（92+34）；实际命中 @media 内 90px+inset 规则`,
      );
    }
    if (metrics.dockRect.bottom > 812 + 0.5) {
      failures.push(`dock rect.bottom=${metrics.dockRect.bottom}，期望 ≤812`);
    }
    if (!metrics.hitTag || metrics.hitTag === 'HTML' || metrics.hitTag === 'BODY') {
      failures.push(
        `elementFromPoint(187, 811) 命中 ${metrics.hitTag ?? 'null'}，底部手势区无页面背景覆盖（白底穿帮）`,
      );
    }
    if (!metrics.dockCenterHit) {
      failures.push(
        `dock 中心点未命中 dock（可能被其它层遮挡）；dock rect=${JSON.stringify(metrics.dockRect)}`,
      );
    }

    if (!metrics.mobileMode || metrics.isSimulator) {
      failures.push(
        `移动外壳状态异常：mobile-mode=${metrics.mobileMode}, isSimulator=${metrics.isSimulator}`,
      );
    }

    expect(failures, JSON.stringify(metrics)).toEqual([]);
  }, 120000);

  it('AC4 明暗主题切换同步顶栏与底栏背景', async () => {
    if (!requireRuntime()) return;
    const dark = await chrome!.ws.evaluate<ThemeColors>(`(async () => {
        window.setAppTheme('dark');
        await new Promise((resolve) => setTimeout(resolve, 400));
        const bottomHit = document.elementFromPoint(187, 811);
        let node = bottomHit;
        let bottomBackground = '';
        while (node && node !== document.documentElement) {
          const color = getComputedStyle(node).backgroundColor;
          if (color !== 'rgba(0, 0, 0, 0)' && color !== 'transparent') {
            bottomBackground = color;
            break;
          }
          node = node.parentElement;
        }
        if (!bottomBackground) bottomBackground = getComputedStyle(document.body).backgroundColor;
        return {
          themeAttr: document.documentElement.getAttribute('data-theme'),
          headerBackground: getComputedStyle(document.querySelector('.mobile-header-bar'))
            .backgroundColor,
          dockBackground: getComputedStyle(document.querySelector('.mobile-floating-dock'))
            .backgroundColor,
          bottomBackground,
          bottomTag: bottomHit ? bottomHit.tagName : null,
        };
      })()`);
    console.info(`[chromium-safe-area] AC4 dark 实际值 ${JSON.stringify(dark)}`);
    expect(dark.themeAttr).toBe('dark');
    const darkHeader = parseRgb(dark.headerBackground);
    expect(darkHeader, `header 背景无法解析：${dark.headerBackground}`).not.toBeNull();
    expect(darkHeader!.r).toBeLessThan(80);
    expect(darkHeader!.g).toBeLessThan(80);
    expect(darkHeader!.b).toBeLessThan(80);
    const darkDock = parseRgb(dark.dockBackground);
    expect(darkDock, `dock 背景无法解析：${dark.dockBackground}`).not.toBeNull();
    const dockLooksWhite =
      darkDock!.r >= 245 && darkDock!.g >= 245 && darkDock!.b >= 245 && darkDock!.a > 0.5;
    expect(dockLooksWhite, `dock 背景仍接近纯白：${dark.dockBackground}`).toBe(false);
    const darkBottom = parseRgb(dark.bottomBackground ?? '');
    expect(
      darkBottom,
      `暗色底部手势区背景无法解析：${dark.bottomBackground ?? 'undefined'}（命中 ${dark.bottomTag ?? 'null'}）`,
    ).not.toBeNull();
    const bottomLooksWhite =
      darkBottom!.r >= 245 && darkBottom!.g >= 245 && darkBottom!.b >= 245 && darkBottom!.a > 0.5;
    expect(
      bottomLooksWhite,
      `暗色底部手势区仍为白底：${dark.bottomBackground}（命中 ${dark.bottomTag ?? 'null'}）`,
    ).toBe(false);

    const light = await chrome!.ws.evaluate<ThemeColors>(`(async () => {
        window.setAppTheme('light');
        await new Promise((resolve) => setTimeout(resolve, 400));
        return {
          themeAttr: document.documentElement.getAttribute('data-theme'),
          headerBackground: getComputedStyle(document.querySelector('.mobile-header-bar'))
            .backgroundColor,
          dockBackground: getComputedStyle(document.querySelector('.mobile-floating-dock'))
            .backgroundColor,
        };
      })()`);
    console.info(`[chromium-safe-area] AC4 light 实际值 ${JSON.stringify(light)}`);
    expect(light.themeAttr).not.toBe('dark');
    const lightHeader = parseRgb(light.headerBackground);
    expect(lightHeader, `header 背景无法解析：${light.headerBackground}`).not.toBeNull();
    // 燕麦奶白 #F9F5EB，与原生状态栏 #F9F5EB 无缝一体。
    expect(lightHeader!.r, `燕麦奶白 #F9F5EB 与原生状态栏无缝一体：${light.headerBackground}`).toBe(
      249,
    );
    expect(lightHeader!.g, `燕麦奶白 #F9F5EB 与原生状态栏无缝一体：${light.headerBackground}`).toBe(
      245,
    );
    expect(lightHeader!.b, `燕麦奶白 #F9F5EB 与原生状态栏无缝一体：${light.headerBackground}`).toBe(
      235,
    );
    const lightDock = parseRgb(light.dockBackground);
    expect(lightDock, `dock 背景无法解析：${light.dockBackground}`).not.toBeNull();
    expect(lightDock!.r).toBeGreaterThanOrEqual(200);
    expect(lightDock!.g).toBeGreaterThanOrEqual(200);
    expect(lightDock!.b).toBeGreaterThanOrEqual(200);
  }, 120000);

  it('AC5 桌面宽屏模拟器形态遮罩圆角吸附 appViewport', async () => {
    if (!requireRuntime()) return;
    await setDeviceMetrics(1280, 900, false, 1);
    if (safeAreaSupported) {
      await chrome!.ws.send('Emulation.setSafeAreaInsetsOverride', {
        insets: { top: 0, bottom: 0, left: 0, right: 0 },
      });
    }
    await navigate(baseUrl);

    const result = await chrome!.ws.evaluate<DesktopOverlayResult>(`(async () => {
        const viewport = document.getElementById('appViewport');
        viewport.classList.add('mobile-mode');
        const isSimulator = window.isSimulatorUI();
        const overlay = document.getElementById('mobileDestructiveConfirmOverlay');
        const settle = window.openMobileConfirmOverlay({
          title: '自检',
          message: '宽屏模拟器几何自检',
          icon: '🧪',
          okText: '确认删除',
          cancelText: '取消',
        });
        await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
        const overlayRect = overlay.getBoundingClientRect();
        const viewportRect = viewport.getBoundingClientRect();
        const payload = {
          isSimulator,
          visible: !overlay.classList.contains('hidden'),
          borderRadius: overlay.style.borderRadius,
          overlayRect: {
            top: overlayRect.top,
            left: overlayRect.left,
            width: overlayRect.width,
            height: overlayRect.height,
          },
          viewportRect: {
            top: viewportRect.top,
            left: viewportRect.left,
            width: viewportRect.width,
            height: viewportRect.height,
          },
        };
        document.getElementById('mobileConfirmCancelBtn').click();
        await settle;
        return {
          ...payload,
          hiddenAfterCancel: overlay.classList.contains('hidden'),
        };
      })()`);
    console.info(`[chromium-safe-area] AC5 实际值 ${JSON.stringify(result)}`);
    expect(result.isSimulator).toBe(true);
    expect(result.visible).toBe(true);
    expect(result.borderRadius).toBe('36px');
    expectRectClose(result.overlayRect, result.viewportRect);
    expect(result.hiddenAfterCancel).toBe(true);
  }, 120000);

  it('M2-AC1 舞台 100dvh 隔离与底部防遮挡', async () => {
    if (!requireRuntime()) return;
    // AC5 已切到 1280x900 桌面态，先恢复移动态 375x812 与安全区 insets
    await setDeviceMetrics(375, 812, true, 2);
    if (safeAreaSupported) {
      await chrome!.ws.send('Emulation.setSafeAreaInsetsOverride', {
        insets: { top: 59, bottom: 34, left: 0, right: 0 },
      });
    }
    await navigate(baseUrl);

    const state = await chrome!.ws.evaluate<StageIsolationResult | null>(`(() => {
        const stage = document.getElementById('appStageShell');
        if (!stage) return null;
        const header = stage.querySelector('.mobile-header-bar');
        const scroller = stage.querySelector('.app-scroller');
        const dock = document.querySelector('.mobile-floating-dock');
        const conflict = document.getElementById('householdConflictBar');
        const rect = stage.getBoundingClientRect();
        return {
          stageRect: { top: rect.top, left: rect.left, width: rect.width, height: rect.height },
          stageTransform: getComputedStyle(stage).transform,
          stageDisplay: getComputedStyle(stage).display,
          stageFlexDirection: getComputedStyle(stage).flexDirection,
          scrollerPaddingBottom: getComputedStyle(scroller).paddingBottom,
          containsHeader: Boolean(header && stage.contains(header)),
          containsScroller: Boolean(scroller && stage.contains(scroller)),
          containsDock: Boolean(dock && stage.contains(dock)),
          containsConflict: Boolean(conflict && stage.contains(conflict)),
          drawerInsideStage: Boolean(
            document.getElementById('mobileDrawerRoot') &&
              stage.contains(document.getElementById('mobileDrawerRoot')),
          ),
          fixedDescendantCount: Array.from(stage.querySelectorAll('*')).filter(
            (el) => getComputedStyle(el).position === 'fixed',
          ).length,
        };
      })()`);
    expect(state, '缺少 #appStageShell 舞台节点').not.toBeNull();
    console.info(`[chromium-safe-area] M2-AC1 实际值 ${JSON.stringify(state)}`);
    expect(state!.stageRect.top).toBeLessThanOrEqual(0.5);
    expect(Math.abs(state!.stageRect.height - 812)).toBeLessThanOrEqual(1);
    expect(state!.stageRect.width, `stage 宽度=${state!.stageRect.width}`).toBeGreaterThanOrEqual(
      375 - 1,
    );
    expect(state!.fixedDescendantCount, '舞台内不得有 position: fixed 元素').toBe(0);
    expect(state!.drawerInsideStage, '抽屉必须在舞台之外').toBe(false);
    expect(state!.stageTransform, `stageTransform=${state!.stageTransform}`).toBe('none');
    expect(state!.stageDisplay).toBe('flex');
    expect(state!.stageFlexDirection).toBe('column');
    expect(
      toNumber(state!.scrollerPaddingBottom),
      `scrollerPaddingBottom=${state!.scrollerPaddingBottom}，期望 ≥146（112+34）`,
    ).toBeGreaterThanOrEqual(146 - 0.5);
    expect(state!.containsHeader).toBe(true);
    expect(state!.containsScroller).toBe(true);
    expect(state!.containsDock, 'dock 不得被舞台包裹').toBe(false);
    expect(state!.containsConflict, '冲突条不得被舞台包裹').toBe(false);
  }, 120000);

  it('M2-AC2 抽屉画廊退让与返回键零竞态', async (context) => {
    if (!requireRuntime()) return;
    if (!safeAreaSupported) {
      console.warn(
        `[chromium-safe-area] safeAreaOverrideSupported=false，跳过 insets 精确断言${safeAreaError ? `（${safeAreaError}）` : ''}`,
      );
      context.skip();
      return;
    }

    const result = await chrome!.ws.evaluate<DrawerRaceResult>(`(async () => {
        const stage = document.getElementById('appStageShell');
        const drawer = document.getElementById('mobileDrawerRoot');
        const nextFrame = () =>
          new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        window.toggleDrawer(true);
        await nextFrame();
        const stageTransformStarting = getComputedStyle(stage).transform;
        const drawerHiddenOpen = drawer.classList.contains('hidden');
        const drawerVisibleOpen = window.DafanBackButtonHost.getState().drawerVisible;
        // 等 280ms 退让过渡彻底结束后再读终态矩阵与圆角
        await new Promise((resolve) => setTimeout(resolve, 380));
        const stageTransformRetreat = getComputedStyle(stage).transform;
        const stageRadiusRetreat = getComputedStyle(stage).borderRadius;
        const stageWillChangeRetreat = getComputedStyle(stage).willChange;
        window.toggleDrawer(false);
        const drawerVisibleSyncClose = window.DafanBackButtonHost.getState().drawerVisible;
        await new Promise((resolve) => setTimeout(resolve, 450));
        const stageTransformSettled = getComputedStyle(stage).transform;
        const stageWillChangeSettled = getComputedStyle(stage).willChange;
        const drawerHiddenSettled = drawer.classList.contains('hidden');
        const drawerClosingFlagSettled = drawer.dataset.drawerClosing ?? null;
        // 复位：重新开关一次，确保不影响后续用例
        window.toggleDrawer(true);
        await nextFrame();
        window.toggleDrawer(false);
        await nextFrame();
        const resetDrawerVisible = window.DafanBackButtonHost.getState().drawerVisible;
        // 关闭动画进行中立刻重开：必须立即可见、舞台保持退让，且不被旧关闭定时器误关
        await new Promise((resolve) => setTimeout(resolve, 120));
        window.toggleDrawer(true);
        const reopenDuringCloseVisible = window.DafanBackButtonHost.getState().drawerVisible;
        const reopenDuringCloseHidden = drawer.classList.contains('hidden');
        const reopenStageTransform = getComputedStyle(stage).transform;
        await new Promise((resolve) => setTimeout(resolve, 380));
        const reopenStageRetreat = getComputedStyle(stage).transform;
        const reopenSettledHidden = drawer.classList.contains('hidden');
        // 收尾：正常关闭并等待稳定
        window.toggleDrawer(false);
        await new Promise((resolve) => setTimeout(resolve, 460));
        const finalClosedHidden = drawer.classList.contains('hidden');
        const finalStageTransform = getComputedStyle(stage).transform;
        return {
          stageTransformStarting,
          stageTransformRetreat,
          stageRadiusRetreat,
          stageWillChangeRetreat,
          drawerHiddenOpen,
          drawerVisibleOpen,
          drawerVisibleSyncClose,
          stageTransformSettled,
          stageWillChangeSettled,
          drawerHiddenSettled,
          drawerClosingFlagSettled,
          resetDrawerVisible,
          reopenDuringCloseVisible,
          reopenDuringCloseHidden,
          reopenStageTransform,
          reopenStageRetreat,
          reopenSettledHidden,
          finalClosedHidden,
          finalStageTransform,
        };
      })()`);
    console.info(`[chromium-safe-area] M2-AC2 实际值 ${JSON.stringify(result)}`);
    // 退让要有真实位移与缩放入账，不接受 identity 矩阵（过渡起点）
    const retreat = parseMatrix2d(result.stageTransformRetreat);
    expect(retreat, `退让态 transform 无法解析：${result.stageTransformRetreat}`).not.toBeNull();
    expect(Math.abs(retreat!.a - 0.92), `scaleX=${retreat!.a}`).toBeLessThanOrEqual(0.02);
    expect(Math.abs(retreat!.d - 0.92), `scaleY=${retreat!.d}`).toBeLessThanOrEqual(0.02);
    // translate3d(54%) 相对舞台宽度 375px ≈ 202.5px，缩放后仍应 > 190px
    expect(retreat!.e, `translateX=${retreat!.e}`).toBeGreaterThan(190);
    expect(toNumber(result.stageRadiusRetreat), `圆角=${result.stageRadiusRetreat}`).toBe(24);
    expect(result.stageWillChangeRetreat).toBe('transform');
    expect(result.drawerHiddenOpen).toBe(false);
    expect(result.drawerVisibleOpen).toBe(true);
    expect(result.drawerVisibleSyncClose, 'toggleDrawer(false) 必须同步回写返回键状态').toBe(false);
    expect(result.stageTransformSettled, '关闭后 stage transform 必须严格复位为 none').toBe('none');
    expect(result.stageWillChangeSettled, '关闭后 will-change 必须回到 auto').toBe('auto');
    expect(result.drawerHiddenSettled).toBe(true);
    expect(result.drawerClosingFlagSettled, '关闭结束后 dataset.drawerClosing 应被清除').toBeNull();
    expect(result.resetDrawerVisible).toBe(false);
    expect(result.reopenDuringCloseVisible, '关闭动画进行中重开，抽屉必须立即可见').toBe(true);
    expect(result.reopenDuringCloseHidden).toBe(false);
    expect(result.reopenStageTransform).not.toBe('none');
    // 重开后 380ms 必须停在与首次打开同构的退让终态（防旧关闭定时器把舞台提前复位）
    const reopenRetreat = parseMatrix2d(result.reopenStageRetreat);
    expect(
      reopenRetreat,
      `重开终态 transform 无法解析：${result.reopenStageRetreat}`,
    ).not.toBeNull();
    expect(
      Math.abs(reopenRetreat!.e - retreat!.e),
      `重开 translateX=${reopenRetreat!.e} vs 首次=${retreat!.e}`,
    ).toBeLessThanOrEqual(1);
    expect(Math.abs(reopenRetreat!.a - 0.92)).toBeLessThanOrEqual(0.02);
    expect(result.reopenSettledHidden, '重开后不得被旧关闭定时器误关').toBe(false);
    // 收尾：把抽屉关干净，避免影响后续用例
    expect(result.finalClosedHidden).toBe(true);
    expect(result.finalStageTransform).toBe('none');
  }, 120000);

  it('M2-AC3 360px 5-Tab 均分单行与弹簧片', async (context) => {
    if (!requireRuntime()) return;
    if (!safeAreaSupported) {
      console.warn(
        `[chromium-safe-area] safeAreaOverrideSupported=false，跳过 insets 精确断言${safeAreaError ? `（${safeAreaError}）` : ''}`,
      );
      context.skip();
      return;
    }

    await setDeviceMetrics(360, 800, true, 2);
    if (safeAreaSupported) {
      await chrome!.ws.send('Emulation.setSafeAreaInsetsOverride', {
        insets: { top: 59, bottom: 34, left: 0, right: 0 },
      });
    }
    await navigate(baseUrl);

    const result = await chrome!.ws.evaluate<DockTabResult>(`(async () => {
        const nextFrame = () =>
          new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        try {
          await nextFrame();
          const dock = document.querySelector('.mobile-floating-dock');
          const tabs = Array.from(document.querySelectorAll('.dock-tab'));
          const tabData = tabs.map((tab) => {
            const rect = tab.getBoundingClientRect();
            const label = tab.querySelector('.dock-tab-label');
            const style = getComputedStyle(label);
            const icon = tab.querySelector('.dock-tab-icon');
            return {
              page: tab.dataset.page ?? '',
              top: rect.top,
              left: rect.left,
              width: rect.width,
              height: rect.height,
              labelScrollWidth: label.scrollWidth,
              labelClientWidth: label.clientWidth,
              labelWhiteSpace: style.whiteSpace,
              labelLineHeight: parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.15,
              labelHeight: label.getBoundingClientRect().height,
              hasIconSvg: Boolean(icon && icon.querySelector('svg')),
            };
          });
          const readPill = () => {
            const pill = document.getElementById('dockActivePill');
            if (!pill) return null;
            const rect = pill.getBoundingClientRect();
            return {
              pointerEvents: getComputedStyle(pill).pointerEvents,
              width: rect.width,
              opacity: getComputedStyle(pill).opacity,
              isVisible: pill.classList.contains('is-visible'),
              transform: getComputedStyle(pill).transform,
              left: rect.left,
            };
          };
          const pill = readPill();
          const errors = [];
          try {
            window.switchPage('plans');
          } catch (e) {
            errors.push('plans: ' + String(e));
          }
          await new Promise((resolve) => setTimeout(resolve, 500));
          const pillOnPlans = readPill();
          try {
            window.switchPage('settings');
          } catch (e) {
            errors.push('settings: ' + String(e));
          }
          await new Promise((resolve) => setTimeout(resolve, 250));
          const pillOnSettings = readPill();
          try {
            window.switchPage('home');
          } catch (e) {
            errors.push('home: ' + String(e));
          }
          await new Promise((resolve) => setTimeout(resolve, 250));
          return {
            tabs: tabData,
            dockScrollWidth: dock.scrollWidth,
            dockClientWidth: dock.clientWidth,
            pill,
            pillOnPlans,
            pillOnSettings,
            errors,
          };
        } catch (e) {
          return { error: String(e) };
        }
      })()`);
    expect(result.error, `evaluate 抛错：${result.error}`).toBeUndefined();
    console.info(`[chromium-safe-area] M2-AC3 实际值 ${JSON.stringify(result)}`);
    expect(result.tabs.length).toBe(5);
    expect(result.tabs.map((tab) => tab.page)).toEqual([
      'home',
      'wheel',
      'inventory',
      'plans',
      'discovery',
    ]);
    const widths = result.tabs.map((tab) => tab.width);
    expect(
      Math.max(...widths) - Math.min(...widths),
      `5 格宽度=${widths.join(',')}`,
    ).toBeLessThanOrEqual(1);
    for (const tab of result.tabs) {
      expect(tab.labelWhiteSpace).toBe('nowrap');
      expect(
        tab.labelScrollWidth,
        `tab=${tab.page} label scrollWidth=${tab.labelScrollWidth} > clientWidth=${tab.labelClientWidth}`,
      ).toBeLessThanOrEqual(tab.labelClientWidth + 1);
      // 单行实测：label 实际高度不得超过一行行高（折行会翻倍）
      expect(
        tab.labelHeight,
        `tab=${tab.page} label 高度=${tab.labelHeight}，行高=${tab.labelLineHeight}（疑似折行）`,
      ).toBeLessThanOrEqual(tab.labelLineHeight + 1.5);
      expect(tab.hasIconSvg, `tab=${tab.page} 缺少 1.75px SVG 图标`).toBe(true);
      // 5 格必须横向排在同一行
      expect(
        Math.abs(tab.top - result.tabs[0].top),
        `tab=${tab.page} top=${tab.top} 与首格 ${result.tabs[0].top} 不在同一行`,
      ).toBeLessThanOrEqual(1);
    }
    expect(
      result.dockScrollWidth,
      `dock scrollWidth=${result.dockScrollWidth}`,
    ).toBeLessThanOrEqual(result.dockClientWidth + 1);
    expect(result.pill).not.toBeNull();
    expect(result.pill.pointerEvents).toBe('none');
    expect(
      Math.abs(result.pill.width - widths[0]),
      `pill 宽=${result.pill.width}`,
    ).toBeLessThanOrEqual(3);
    expect(result.pill.isVisible).toBe(true);
    const pillOnPlans = result.pillOnPlans;
    expect(pillOnPlans, 'plans 页 pill 应存在').not.toBeNull();
    expect(pillOnPlans!.isVisible).toBe(true);
    const plansTab = result.tabs[3];
    expect(
      Math.abs(pillOnPlans!.left - plansTab.left),
      `pill left=${pillOnPlans!.left} vs 第4格 left=${plansTab.left}`,
    ).toBeLessThanOrEqual(3);
    const pillOnSettings = result.pillOnSettings;
    expect(
      pillOnSettings ? pillOnSettings.isVisible : false,
      'settings 非 Dock 页面时 pill 应隐藏',
    ).toBe(false);
    expect(result.errors ?? [], `switchPage 抛错：${JSON.stringify(result.errors)}`).toEqual([]);
  }, 120000);

  it('M2-AC4 360px 冲突条不溢框且按钮单行', async (context) => {
    if (!requireRuntime()) return;
    if (!safeAreaSupported) {
      console.warn(
        `[chromium-safe-area] safeAreaOverrideSupported=false，跳过 insets 精确断言${safeAreaError ? `（${safeAreaError}）` : ''}`,
      );
      context.skip();
      return;
    }

    const result = await chrome!.ws.evaluate<ConflictBarResult>(`(async () => {
        const bar = document.getElementById('householdConflictBar');
        const text = document.getElementById('householdConflictText');
        const reselect = document.getElementById('householdConflictReselect');
        const replace = document.getElementById('householdConflictReplace');
        bar.classList.remove('hidden');
        text.textContent =
          '当前搭饭计划与队友的口味偏好存在较大分歧，建议尽快重新挑选菜品，或者直接替换为双方都满意的家常菜组合，避免聚餐时出现选择困难。';
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const rect = bar.getBoundingClientRect();
        const readAction = (el) => {
          const r = el.getBoundingClientRect();
          return {
            id: el.id,
            whiteSpace: getComputedStyle(el).whiteSpace,
            scrollWidth: el.scrollWidth,
            clientWidth: el.clientWidth,
            top: r.top,
          };
        };
        const data = {
          barRect: {
            top: rect.top,
            left: rect.left,
            width: rect.width,
            height: rect.height,
            right: rect.right,
          },
          barScrollWidth: bar.scrollWidth,
          barClientWidth: bar.clientWidth,
          actions: [readAction(reselect), readAction(replace)],
          textRectHeight: text.getBoundingClientRect().height,
        };
        bar.classList.add('hidden');
        return data;
      })()`);
    console.info(`[chromium-safe-area] M2-AC4 实际值 ${JSON.stringify(result)}`);
    expect(Math.abs(result.barRect.top - 123), `bar top=${result.barRect.top}`).toBeLessThanOrEqual(
      1,
    );
    expect(result.barRect.right, `bar right=${result.barRect.right}`).toBeLessThanOrEqual(360.5);
    expect(
      result.barScrollWidth,
      `bar scrollWidth=${result.barScrollWidth} > clientWidth=${result.barClientWidth}`,
    ).toBeLessThanOrEqual(result.barClientWidth + 1);
    for (const action of result.actions) {
      expect(action.whiteSpace, `${action.id} whiteSpace=${action.whiteSpace}`).toBe('nowrap');
      expect(
        action.scrollWidth,
        `${action.id} scrollWidth=${action.scrollWidth} > clientWidth=${action.clientWidth}`,
      ).toBeLessThanOrEqual(action.clientWidth + 1);
    }
    expect(
      result.textRectHeight,
      `text 高度=${result.textRectHeight}，应≥24（双行以上）`,
    ).toBeGreaterThanOrEqual(24);
    expect(
      Math.abs(result.actions[0].top - result.actions[1].top),
      '两个按钮应在同一行',
    ).toBeLessThanOrEqual(1);
  }, 120000);

  it('M2-AC5 三大灵动胶囊互不叠字且 DafanIcons 全量挂载', async (context) => {
    if (!requireRuntime()) return;
    if (!safeAreaSupported) {
      console.warn(
        `[chromium-safe-area] safeAreaOverrideSupported=false，跳过 insets 精确断言${safeAreaError ? `（${safeAreaError}）` : ''}`,
      );
      context.skip();
      return;
    }

    const result = await chrome!.ws.evaluate<CapsuleLayerResult>(`(async () => {
        const rect = (el) => {
          const r = el.getBoundingClientRect();
          return {
            top: r.top,
            bottom: r.bottom,
            left: r.left,
            right: r.right,
            width: r.width,
            height: r.height,
          };
        };
        const overlaps = (a, b) =>
          !(a.top >= b.bottom || a.bottom <= b.top || a.left >= b.right || a.right <= b.left);
        const capsule = document.getElementById('globalTimerCapsule');
        const conflict = document.getElementById('householdConflictBar');
        const toast = document.getElementById('toastNotification');
        capsule.classList.remove('hidden');
        window.showToast('再按一次返回键退出搭饭小馆', '🍱');
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const toastOnly = rect(toast);
        const capsuleWithToast = rect(capsule);
        conflict.classList.remove('hidden');
        document.getElementById('householdConflictText').textContent =
          '你与队友对本周末的家庭菜单存在冲突：对方已安排番茄牛腩煲，你改选了清蒸鲈鱼，请选择改选其他餐次或直接确认替换。';
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const conflictRect = rect(conflict);
        const capsuleWithConflict = rect(capsule);
        const data = {
          toastRect: toastOnly,
          capsuleWithToast,
          capsuleWithConflict,
          conflictRect,
          toastVsCapsule: overlaps(toastOnly, capsuleWithToast),
          capsuleVsConflict: overlaps(capsuleWithConflict, conflictRect),
          toastVsConflict: overlaps(toastOnly, conflictRect),
          toastIconSvg: Boolean(document.getElementById('toastIcon').querySelector('svg')),
          toastIconStroke: document.querySelector('#toastIcon svg')?.getAttribute('stroke-width') ?? null,
          capsuleIconSvg: Boolean(capsule.querySelector('svg')),
          conflictIconSvg: Boolean(conflict.querySelector('.household-conflict-icon svg')),
          conflictCloseSvg: Boolean(document.getElementById('householdConflictClose').querySelector('svg')),
          toastOverflowX: toastOnly.right > window.innerWidth + 0.5 || toastOnly.left < -0.5,
          capsuleOverflowX:
            capsuleWithConflict.right > window.innerWidth + 0.5 || capsuleWithConflict.left < -0.5,
          mountedIcons: document.querySelectorAll('[data-dafan-icon-mounted="true"]').length,
          totalIcons: document.querySelectorAll('[data-dafan-icon]').length,
          badStrokeWidths: Array.from(document.querySelectorAll('[data-dafan-icon] svg'))
            .map((svg) => svg.getAttribute('stroke-width'))
            .filter((value) => value !== '1.75').length,
        };
        capsule.classList.add('hidden');
        conflict.classList.add('hidden');
        toast.classList.remove('is-shown');
        toast.classList.add('hidden');
        return data;
      })()`);
    console.info(`[chromium-safe-area] M2-AC5 实际值 ${JSON.stringify(result)}`);
    expect(result.toastVsCapsule, 'Toast 与计时胶囊不得叠字').toBe(false);
    expect(result.capsuleVsConflict, '计时胶囊与冲突条不得叠字').toBe(false);
    expect(result.toastVsConflict, 'Toast 与冲突条不得叠字').toBe(false);
    expect(result.toastIconSvg, 'Toast 图标必须由 DafanIcons 注入 SVG').toBe(true);
    expect(result.capsuleIconSvg, '计时胶囊图标必须由 DafanIcons 注入 SVG').toBe(true);
    expect(result.conflictIconSvg, '冲突条警示图标必须是 SVG').toBe(true);
    expect(result.conflictCloseSvg, '冲突条关闭键必须是 SVG').toBe(true);
    expect(result.toastIconStroke, `toast 图标线宽=${result.toastIconStroke}`).toBe('1.75');
    expect(result.toastOverflowX, 'Toast 不得横向溢出视口').toBe(false);
    expect(result.capsuleOverflowX, '胶囊不得横向溢出视口').toBe(false);
    expect(result.totalIcons, `图标槽位=${result.totalIcons}`).toBeGreaterThanOrEqual(40);
    expect(result.mountedIcons, `已挂载=${result.mountedIcons} / ${result.totalIcons}`).toBe(
      result.totalIcons,
    );
    expect(result.badStrokeWidths, '所有矢量图标必须是 1.75px 线宽').toBe(0);
  }, 120000);

  it('M2-AC6 13 页滚到底末张卡片不被底栏遮挡', async (context) => {
    if (!requireRuntime()) return;
    if (!safeAreaSupported) {
      console.warn(
        `[chromium-safe-area] safeAreaOverrideSupported=false，跳过 insets 精确断言${safeAreaError ? `（${safeAreaError}）` : ''}`,
      );
      context.skip();
      return;
    }

    const result = await chrome!.ws.evaluate<ScrollClearanceResult>(`(async () => {
        const scroller = document.querySelector('.app-scroller');
        const dock = document.querySelector('.mobile-floating-dock');
        const pages = [
          'home',
          'wheel',
          'recipes',
          'discovery',
          'plans',
          'records',
          'inventory',
          'tools',
          'shopping',
          'calendar',
          'statistics',
          'favorites',
          'settings',
        ];
        const rows = [];
        for (const pageId of pages) {
          window.switchPage(pageId);
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          scroller.scrollTop = scroller.scrollHeight;
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          const panel = document.getElementById('page-' + pageId);
          const cards = Array.from(panel.querySelectorAll('.neo-card, .compact-action-card')).filter(
            (el) => el.getBoundingClientRect().height > 0,
          );
          // 末卡取「视觉最靠下的一张卡片」（max bottom），比 DOM 顺序更能代表用户看到的最后一块内容
          const anchorRectFallback = panel.getBoundingClientRect();
          let anchorRect = anchorRectFallback;
          for (const card of cards) {
            const rect = card.getBoundingClientRect();
            if (rect.bottom > anchorRect.bottom) anchorRect = rect;
          }
          const dockRect = dock.getBoundingClientRect();
          const scrollerRect = scroller.getBoundingClientRect();
          rows.push({
            page: pageId,
            gapToDock: dockRect.top - anchorRect.bottom,
            atBottom: Math.abs(scroller.scrollTop + scroller.clientHeight - scroller.scrollHeight) <= 2,
            anchorVisible: anchorRect.bottom <= scrollerRect.bottom + 0.5 && anchorRect.bottom > scrollerRect.top,
            scrollerPaddingBottom: Number.parseFloat(getComputedStyle(scroller).paddingBottom),
            contentScrollable: scroller.scrollHeight > scroller.clientHeight + 2,
          });
        }
        window.switchPage('home');
        return {
          rows,
          dockHeight: dock.getBoundingClientRect().height,
          dockBottomGap: window.innerHeight - dock.getBoundingClientRect().bottom,
        };
      })()`);
    console.info(`[chromium-safe-area] M2-AC6 实际值 ${JSON.stringify(result)}`);
    expect(result.rows.length).toBe(13);
    for (const row of result.rows) {
      expect(row.atBottom, `${row.page} 未能滚到底`).toBe(true);
      expect(row.scrollerPaddingBottom, `${row.page} 底部余量不足`).toBeGreaterThanOrEqual(
        146 - 0.5,
      );
      // 末张卡片底缘必须完整停在悬浮底栏上方（gap > 0 表示无遮挡）
      expect(row.gapToDock, `${row.page} 末卡底缘与底栏顶缘间距=${row.gapToDock}`).toBeGreaterThan(
        0,
      );
      expect(row.anchorVisible, `${row.page} 末卡未完整落在滚动视区内`).toBe(true);
    }
    // 至少有一页产生真实滚动，确保 above-the-fold 场景不会让整套断言变成恒真
    expect(
      result.rows.filter((row) => row.contentScrollable).length,
      '13 页中至少需要一页可滚动，否则末卡遮挡断言无意义',
    ).toBeGreaterThan(0);
    expect(result.dockHeight, `dock 高度=${result.dockHeight}`).toBeGreaterThanOrEqual(63);
  }, 120000);

  it('M2-AC7 原生宽屏进入满屏移动外壳且冲突条压在顶栏之下', async (context) => {
    if (!requireRuntime()) return;
    if (!requireSafeArea(context, 'M2-AC7')) return;

    await setDeviceMetrics(1024, 768, false, 1);
    // 在页面脚本运行前注入 Capacitor 原生桩，真实模拟平板/横屏 WebView 冷启动
    const injected = (await chrome!.ws.send('Page.addScriptToEvaluateOnNewDocument', {
      source: 'window.Capacitor = { isNativePlatform: function () { return true; } };',
    })) as { identifier?: string } | null;
    try {
      await navigate(baseUrl);

      const result = await chrome!.ws.evaluate<NativeWideResult>(`(async () => {
        // 原生桩已注入：document.documentElement 由页面初始化脚本自动挂 dafan-native
        const viewport = document.getElementById('appViewport');
        const stage = document.getElementById('appStageShell');
        const header = document.querySelector('.mobile-header-bar');
        const dock = document.querySelector('.mobile-floating-dock');
        const conflict = document.getElementById('householdConflictBar');
        conflict.classList.remove('hidden');
        document.getElementById('householdConflictText').textContent =
          '原生宽屏自检：冲突条必须压在立体顶栏之下，不能压住抽屉圆键。';
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const rect = (el) => {
          const r = el.getBoundingClientRect();
          return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, height: r.height };
        };
        const data = {
          innerWidth: window.innerWidth,
          mobileMode: viewport.classList.contains('mobile-mode'),
          isNativeClass: document.documentElement.classList.contains('dafan-native'),
          viewportHeight: rect(viewport).height,
          stageTransform: getComputedStyle(stage).transform,
          headerPaddingTop: getComputedStyle(header).paddingTop,
          conflictTop: getComputedStyle(conflict).top,
          conflictRect: rect(conflict),
          headerRect: rect(header),
          dockBottom: getComputedStyle(dock).bottom,
          dockDisplay: getComputedStyle(dock).display,
          scrollerPaddingBottom: Number.parseFloat(
            getComputedStyle(document.querySelector('.app-scroller')).paddingBottom,
          ),
        };
        conflict.classList.add('hidden');
        return data;
      })()`);
      console.info(`[chromium-safe-area] M2-AC7 实际值 ${JSON.stringify(result)}`);
      expect(result.innerWidth, '本用例需要宽屏视口（>640）').toBeGreaterThan(640);
      expect(result.mobileMode, '原生宽屏也必须进入 mobile-mode 满屏外壳').toBe(true);
      expect(result.isNativeClass).toBe(true);
      expect(
        Math.abs(result.viewportHeight - 768),
        `viewport 高度=${result.viewportHeight}`,
      ).toBeLessThanOrEqual(1);
      expect(result.stageTransform).toBe('none');
      expect(result.headerRect.top, `顶栏顶部=${result.headerRect.top}`).toBeLessThanOrEqual(0.5);
      expect(result.headerPaddingTop, `顶栏 padding-top=${result.headerPaddingTop}`).toBe('67px');
      // 冲突条按 64px + inset（=123px）顶距压在顶栏（底缘 114px）之下，留 9px 呼吸缝
      expect(
        result.conflictRect.top,
        `冲突条 top=${result.conflictRect.top}`,
      ).toBeGreaterThanOrEqual(result.headerRect.bottom - 0.5);
      expect(
        Math.abs(result.conflictRect.top - 123),
        `冲突条 top=${result.conflictRect.top}`,
      ).toBeLessThanOrEqual(1);
      expect(result.dockDisplay).toBe('flex');
      // inset bottom=34 时底距应为 44px（10 + 34），确保 Dock 不吃到手势区
      expect(
        toNumber(result.dockBottom),
        `dock bottom=${result.dockBottom}`,
      ).toBeGreaterThanOrEqual(43.5);
      expect(result.scrollerPaddingBottom).toBeGreaterThanOrEqual(112);
    } finally {
      // 精确移除注入的桩脚本，再滚动重载，确保后续用例回到纯 Web 环境
      if (injected?.identifier) {
        await chrome!.ws.send('Page.removeScriptToEvaluateOnNewDocument', {
          identifier: injected.identifier,
        });
      }
      await navigate(baseUrl);
    }
  }, 120000);

  it('M2-AC8 长冲突文案下计时胶囊按实测高度避让且不叠字', async (context) => {
    if (!requireRuntime()) return;
    if (!requireSafeArea(context, 'M2-AC8')) return;

    await setDeviceMetrics(360, 800, true, 2);
    await navigate(baseUrl);

    const result = await chrome!.ws.evaluate<CapsuleLongCopyResult>(`(async () => {
        const rect = (el) => {
          const r = el.getBoundingClientRect();
          return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, height: r.height };
        };
        const overlaps = (a, b) =>
          !(a.top >= b.bottom || a.bottom <= b.top || a.left >= b.right || a.right <= b.left);
        const conflict = document.getElementById('householdConflictBar');
        const text = document.getElementById('householdConflictText');
        const capsule = document.getElementById('globalTimerCapsule');
        const dock = document.querySelector('.mobile-floating-dock');
        // 先让胶囊可见并等入场动画（320ms）跑完，避免 transform 中间态污染 getBoundingClientRect
        capsule.classList.remove('hidden');
        // 清掉上一用例可能残留的独立抑制类，保证本用例从“可见且未抑制”起步
        capsule.classList.remove('is-offset-suppressed');
        await new Promise((r) => setTimeout(r, 420));
        conflict.classList.remove('hidden');
        // 中长文案（3~4 行）：冲突条明显高于单行，但仍给胶囊留下可用位置
        text.textContent =
          '你与队友对本周末的家庭菜单存在冲突：对方已安排「番茄土豆牛腩煲」，你改选了「清蒸柠檬香草鲈鱼」，请选择改选其他餐次或直接确认替换。';
        window.syncTimerCapsuleOffset();
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        window.syncTimerCapsuleOffset();
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const capsuleRect = rect(capsule);
        const conflictRect = rect(conflict);
        const firstPass = {
          conflictRect,
          capsuleRect,
          capsuleInlineTop: capsule.style.top || '',
          overlapsConflict: overlaps(capsuleRect, conflictRect),
          capsuleAboveDock: capsuleRect.bottom <= rect(dock).top + 0.5,
          capsuleOverflowX: capsuleRect.left < -0.5 || capsuleRect.right > window.innerWidth + 0.5,
        };
        // 极端超长文案：必须真的长到冲突条底缘压过胶囊可用区间（dockTop - 胶囊高 - 8），
        // 否则胶囊仍能正常避让，抑制分支永远不会被覆盖。
        const extremeCopy =
          '你与队友对本周末的家庭菜单存在冲突：对方已安排「番茄土豆牛腩煲配手打宽面」，你改选了「清蒸柠檬香草鲈鱼配烤时蔬」，请选择改选其他餐次或直接确认替换，否则周末聚餐将出现两份主菜，且冰箱空间不足以同时存放两份食材，需要尽快确认最终方案。';
        text.textContent = extremeCopy.repeat(20);
        window.syncTimerCapsuleOffset();
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        window.syncTimerCapsuleOffset();
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const secondPass = {
          conflictHeight: rect(conflict).height,
          capsuleHidden: capsule.classList.contains('hidden'),
          capsuleSuppressed: capsule.classList.contains('is-offset-suppressed'),
          capsuleInlineTop: capsule.style.top || '',
        };
        capsule.classList.add('hidden');
        conflict.classList.add('hidden');
        window.syncTimerCapsuleOffset();
        return { firstPass, secondPass };
      })()`);
    console.info(`[chromium-safe-area] M2-AC8 实际值 ${JSON.stringify(result)}`);
    const first = result.firstPass;
    expect(first.conflictRect.height, '中长文案下冲突条应显著高于单行').toBeGreaterThan(95);
    expect(first.capsuleInlineTop, '胶囊必须写入按实测高度计算的内联 top').not.toBe('');
    expect(
      first.capsuleRect.top,
      `胶囊 top=${first.capsuleRect.top}，冲突条底缘=${first.conflictRect.bottom}`,
    ).toBeGreaterThanOrEqual(first.conflictRect.bottom - 0.5);
    expect(first.overlapsConflict, '长文案下胶囊不得与冲突条叠字').toBe(false);
    expect(first.capsuleAboveDock, '胶囊不得压到悬浮底栏').toBe(true);
    expect(first.capsuleOverflowX, '胶囊不得横向溢出视口').toBe(false);
    // 极端超长文案：要么仍能排在冲突条下方，要么被隐藏/抑制，绝不允许叠字
    expect(
      result.secondPass.capsuleHidden || result.secondPass.capsuleSuppressed,
      `极端文案下胶囊既未隐藏也未抑制（hidden=${result.secondPass.capsuleHidden}, suppressed=${result.secondPass.capsuleSuppressed}）`,
    ).toBe(true);
    expect(result.secondPass.capsuleInlineTop, '被抑制时不得残留内联 top').toBe('');
  }, 120000);
  it('M3-AC1 360px 设置页三卡 · 三段主题滑块 · 按钮单行', async () => {
    if (!requireRuntime()) return;

    await setDeviceMetrics(360, 800, true, 2);
    await navigate(baseUrl);

    interface SettingsCardGeometry {
      pageSettings: {
        clientWidth: number;
        scrollWidth: number;
        cardCount: number;
        cardGap: number;
        cardTops: number[];
        cardWidths: number[];
        scrollHeight: number;
        emojiText: string;
      };
      theme: {
        groupScrollWidth: number;
        groupClientWidth: number;
        segmentTops: number[];
        labelHeights: number[];
        lineHeights: number[];
        thumbWidth: number;
        thumbTransformBefore: string;
        thumbLeftBefore: number;
        activeBefore: string;
        thumbTransformAfter: string;
        thumbLeftAfter: number;
        activeAfter: string;
        pressedAfter: boolean[];
        darkThemeAttr: string | null;
      };
      buttons: Array<{
        id: string;
        scrollWidth: number;
        clientWidth: number;
        height: number;
        lineHeight: number;
        whiteSpace: string;
        inlineSingleLine: boolean;
      }>;
      pin: {
        description: string;
        statusHeight: number;
        rowScrollWidth: number;
        rowClientWidth: number;
        items: Array<{
          id: string;
          top: number;
          scrollWidth: number;
          clientWidth: number;
          height: number;
          lineHeight: number;
          whiteSpace: string;
        }>;
      };
      errors: string[];
    }

    const result = await chrome!.ws.evaluate<
      SettingsCardGeometry | { error: string }
    >(`(async () => {
        const nextFrame = () =>
          new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const errors = [];
        try {
          window.switchPage('settings');
          await wait(420);
          await nextFrame();

          // 同一 Chrome profile 会持久化 mochi_theme：先显式归零到浅色并等滑块弹簧归位，
          // 再读取「切换前」初态，避免用例间 localStorage 污染导致 activeBefore 漂移。
          window.setAppTheme('light');
          await wait(420);
          await nextFrame();

          const page = document.getElementById('page-settings');
          const cards = Array.from(page.querySelectorAll('.settings-card'));
          const cardRects = cards.map((card) => card.getBoundingClientRect());
          const scroller = document.querySelector('.app-scroller');

          const group = document.getElementById('themeSwitchGroup');
          const thumb = group.querySelector('.theme-segment-thumb');
          const segments = Array.from(group.querySelectorAll('.theme-segment'));
          const thumbRectBefore = thumb.getBoundingClientRect();
          // 关键：before 状态必须在 setAppTheme('dark') 之前快照，
          // 否则 return 里读取 dataset/transform 时已被切换成 dark。
          const thumbTransformBefore = getComputedStyle(thumb).transform;
          const activeBefore = group.dataset.activeTheme || '';
          const pressedAfterRead = () => segments.map((s) => s.getAttribute('aria-pressed') === 'true');

          window.setAppTheme('dark');
          await wait(420);
          await nextFrame();
          const thumbRectAfter = thumb.getBoundingClientRect();
          const thumbTransformAfter = getComputedStyle(thumb).transform;
          const activeAfter = group.dataset.activeTheme || '';
          const pressedAfter = pressedAfterRead();

          const buttons = [
            'google2TabooEdit',
            'google2PinEnable',
            'google2BackupButton',
            'google2RestoreButton',
          ].map((id) => {
            const el = document.getElementById(id);
            const style = getComputedStyle(el);
            const rect = el.getBoundingClientRect();
            // 图标盒高 14、文案行盒高 18，居中对齐时子元素 top 天然差 2px；
            // 折行会把文案整体下移约半个行高，因此比较「垂直中心」并用 3px 容差判定单行。
            const centers = Array.from(el.children).map((child) => {
              const childRect = child.getBoundingClientRect();
              return childRect.top + childRect.height / 2;
            });
            return {
              id,
              scrollWidth: el.scrollWidth,
              clientWidth: el.clientWidth,
              height: rect.height,
              lineHeight: parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.2,
              whiteSpace: style.whiteSpace,
              inlineSingleLine:
                centers.length < 2 || Math.max(...centers) - Math.min(...centers) <= 3,
            };
          });

          const pinDescription = document.getElementById('google2PinDescription');
          const pinStatus = document.getElementById('google2PinStatus');
          const emoji = ((page.textContent || '').match(/\\p{Extended_Pictographic}/gu) || []).join('');

          // PIN 启用态：状态徽标 + 修改/关闭必须同排齐整、各自单行且整行不横向爆框
          const pinRow = pinStatus.parentElement;
          pinStatus.textContent = '已启用';
          document.getElementById('google2PinEnable').classList.add('hidden');
          document.getElementById('google2PinChange').classList.remove('hidden');
          document.getElementById('google2PinDisable').classList.remove('hidden');
          await nextFrame();
          const pinItems = ['google2PinStatus', 'google2PinChange', 'google2PinDisable'].map(
            (id) => {
              const el = document.getElementById(id);
              const style = getComputedStyle(el);
              const rect = el.getBoundingClientRect();
              return {
                id,
                top: rect.top,
                scrollWidth: el.scrollWidth,
                clientWidth: el.clientWidth,
                height: rect.height,
                lineHeight: parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.2,
                whiteSpace: style.whiteSpace,
              };
            },
          );
          const pin = {
            description: pinDescription.textContent.trim(),
            statusHeight: pinStatus.getBoundingClientRect().height,
            rowScrollWidth: pinRow.scrollWidth,
            rowClientWidth: pinRow.clientWidth,
            items: pinItems,
          };

          const labelInfo = segments.map((segment) => {
            const label = segment.querySelector('span:last-child') || segment;
            const style = getComputedStyle(label);
            return {
              height: label.getBoundingClientRect().height,
              lineHeight: parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.2,
            };
          });

          return {
            pageSettings: {
              clientWidth: page.clientWidth,
              scrollWidth: page.scrollWidth,
              cardCount: cards.length,
              cardGap: cardRects.length > 1 ? cardRects[1].top - cardRects[0].bottom : 0,
              cardTops: cardRects.map((r) => r.top),
              cardWidths: cardRects.map((r) => r.width),
              scrollHeight: scroller ? scroller.scrollHeight : 0,
              emojiText: emoji,
            },
            theme: {
              groupScrollWidth: group.scrollWidth,
              groupClientWidth: group.clientWidth,
              segmentTops: segments.map((s) => s.getBoundingClientRect().top),
              labelHeights: labelInfo.map((item) => item.height),
              lineHeights: labelInfo.map((item) => item.lineHeight),
              thumbWidth: thumbRectBefore.width,
              thumbTransformBefore,
              thumbLeftBefore: thumbRectBefore.left,
              activeBefore,
              thumbTransformAfter,
              thumbLeftAfter: thumbRectAfter.left,
              activeAfter,
              pressedAfter,
              darkThemeAttr: document.documentElement.getAttribute('data-theme'),
            },
            buttons,
            pin,
            errors,
          };
        } catch (e) {
          return { error: String(e) };
        }
      })()`);
    expect('error' in result ? result.error : undefined, 'evaluate 抛错').toBeUndefined();
    console.info(`[chromium-safe-area] M3-AC1 实际值 ${JSON.stringify(result)}`);
    if ('error' in result) return;
    expect(result.errors).toEqual([]);

    expect(result.pageSettings.cardCount).toBe(3);
    expect(result.pageSettings.scrollWidth).toBeLessThanOrEqual(
      result.pageSettings.clientWidth + 1,
    );
    expect(result.pageSettings.cardGap).toBeGreaterThan(0);
    for (let i = 1; i < result.pageSettings.cardTops.length; i += 1) {
      expect(result.pageSettings.cardTops[i]).toBeGreaterThan(
        result.pageSettings.cardTops[i - 1] + 10,
      );
    }
    const widths = result.pageSettings.cardWidths;
    expect(Math.max(...widths) - Math.min(...widths)).toBeLessThanOrEqual(1);
    expect(result.pageSettings.emojiText, `残留 Emoji：${result.pageSettings.emojiText}`).toBe('');

    expect(result.theme.groupScrollWidth).toBeLessThanOrEqual(result.theme.groupClientWidth + 1);
    const tops = result.theme.segmentTops;
    expect(Math.max(...tops) - Math.min(...tops)).toBeLessThanOrEqual(1);
    result.theme.labelHeights.forEach((height, index) => {
      expect(height, `第 ${index} 段文案折行`).toBeLessThanOrEqual(
        result.theme.lineHeights[index] + 1.5,
      );
    });
    expect(result.theme.thumbWidth).toBeGreaterThan(30);
    expect(result.theme.activeBefore).toBe('light');
    expect(result.theme.activeAfter).toBe('dark');
    expect(result.theme.darkThemeAttr).toBe('dark');
    expect(result.theme.pressedAfter).toEqual([false, true, false]);
    const matrix = parseMatrix2d(result.theme.thumbTransformAfter);
    expect(matrix, `thumb transform 无法解析：${result.theme.thumbTransformAfter}`).not.toBeNull();
    expect(
      Math.abs((matrix ? matrix.e : 0) - result.theme.thumbWidth),
      `thumb 位移=${matrix ? matrix.e : 0} 段宽=${result.theme.thumbWidth}`,
    ).toBeLessThanOrEqual(2);
    expect(result.theme.thumbLeftAfter).toBeGreaterThan(result.theme.thumbLeftBefore + 20);

    for (const button of result.buttons) {
      expect(button.whiteSpace, `${button.id} white-space=${button.whiteSpace}`).toBe('nowrap');
      expect(
        button.scrollWidth,
        `${button.id} scrollWidth=${button.scrollWidth} > clientWidth=${button.clientWidth}`,
      ).toBeLessThanOrEqual(button.clientWidth + 1);
      expect(
        button.height,
        `${button.id} 高度=${button.height} 行高=${button.lineHeight}`,
      ).toBeLessThanOrEqual(button.lineHeight * 2.4);
      expect(button.inlineSingleLine, `${button.id} 图标与文案不在同一行`).toBe(true);
    }

    expect(result.pin.description).toBe('启用后打开本应用与私密相册需验证本地 PIN');
    expect(result.pin.description).not.toContain('访问本站');
    expect(result.pin.statusHeight).toBeGreaterThan(20);

    // 启用态三控件（徽标 / 修改 PIN / 关闭 PIN）必须同排、各自单行、整行不横向溢出
    expect(result.pin.rowScrollWidth).toBeLessThanOrEqual(result.pin.rowClientWidth + 1);
    expect(result.pin.items).toHaveLength(3);
    for (const item of result.pin.items) {
      expect(item.whiteSpace, `${item.id} white-space=${item.whiteSpace}`).toBe('nowrap');
      expect(
        item.scrollWidth,
        `${item.id} scrollWidth=${item.scrollWidth} > clientWidth=${item.clientWidth}`,
      ).toBeLessThanOrEqual(item.clientWidth + 1);
      expect(
        item.height,
        `${item.id} 高度=${item.height} 行高=${item.lineHeight}`,
      ).toBeLessThanOrEqual(item.lineHeight * 2.1);
      expect(
        Math.abs(item.top - result.pin.items[0].top),
        `${item.id} top=${item.top} 与首项 ${result.pin.items[0].top} 不在同一行`,
      ).toBeLessThanOrEqual(2);
    }

    await chrome!.ws.evaluate<void>(`window.setAppTheme('light')`);
  }, 120000);

  it('M3-AC2 360px 家庭云身份名片单次 URL · 零悬空圆点 · 手风琴折叠高度', async () => {
    if (!requireRuntime()) return;

    await setDeviceMetrics(360, 800, true, 2);
    await navigate(baseUrl);

    interface HouseholdFoldGeometry {
      bound: {
        visible: boolean;
        nicknameHidden: boolean;
        dotNicknameHidden: boolean;
        originHidden: boolean;
        dotOriginHidden: boolean;
        originText: string;
        originScrollWidth: number;
        originClientWidth: number;
        originLineHeight: number;
        originHeight: number;
        cardScrollWidth: number;
        cardClientWidth: number;
        metaText: string;
        uriHitsInMeta: number;
        uriHitsInCard: number;
      };
      ownerFold: {
        expandedBefore: string;
        heightCollapsed: number;
        heightExpanded: number;
        collapsedAfterToggle: string;
        expandedAfterToggle: string;
      };
      unboundFold: {
        heightCollapsed: number;
        heightExpanded: number;
        collapsedAfterFirst: string;
        expandedAfterFirst: string;
        collapsedAfterSecond: string;
      };
      badge: { hasPulseClass: boolean; pulseContent: string };
      errors: string[];
    }

    const result = await chrome!.ws.evaluate<
      HouseholdFoldGeometry | { error: string }
    >(`(async () => {
        const nextFrame = () =>
          new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const uri = 'https://family-kitchen-demo.workers.dev';
        const status = {
          phase: 'ok',
          bound: true,
          householdId: 'hh-1',
          memberId: 'm-1',
          role: 'OWNER',
          epoch: 3,
          lastSeq: 1,
          pendingOperations: 0,
          lastError: null,
          lastSyncedAt: '2026-12-11T04:00:00.000Z',
          latestSafetyBackup: 'dafan-epoch-2-to-3.zip',
          cloudOrigin: uri,
          pendingInitialUpload: false,
          pendingImageUploads: 0,
          lastErrorCode: null,
        };
        const errors = [];
        window.switchPage('settings');
        await wait(420);

        const card = document.getElementById('householdSyncCard');
        window.DafanHouseholdSync = {
          status: async () => ({ ...status }),
          getMe: async () => ({ role: 'OWNER', nickname: '' }),
          listMembers: async () => ({ members: [] }),
          createInvite: async () => ({ inviteCode: 'ABC123', expiresAt: '2026-12-31T00:00:00.000Z' }),
          revokeMember: async () => undefined,
          leaveAndWipe: async () => undefined,
          pushNow: async () => undefined,
          consumeRemovedNotice: async () => null,
          initOwner: async () => ({}),
          recoverOwner: async () => ({}),
          join: async () => ({}),
        };
        try {
          window.DafanHouseholdAdapter.wireHouseholdSettings();
          await window.DafanHouseholdAdapter.refreshHousehold();
          await wait(420);
          await nextFrame();
        } catch (e) {
          errors.push('refresh: ' + String(e));
        }

        const isHidden = (id) => {
          const el = document.getElementById(id);
          return !el || el.classList.contains('hidden') || getComputedStyle(el).display === 'none';
        };
        const metaNode = document.getElementById('householdSyncMeta');
        const originNode = document.getElementById('householdIdentityOrigin');
        const originStyle = getComputedStyle(originNode);
        const boundInfo = {
          visible: !isHidden('householdBound'),
          nicknameHidden: isHidden('householdIdentityNickname'),
          dotNicknameHidden: isHidden('householdIdentityDotNickname'),
          originHidden: isHidden('householdIdentityOrigin'),
          dotOriginHidden: isHidden('householdIdentityDotOrigin'),
          originText: originNode.textContent.trim(),
          originScrollWidth: originNode.scrollWidth,
          originClientWidth: originNode.clientWidth,
          originLineHeight:
            parseFloat(originStyle.lineHeight) || parseFloat(originStyle.fontSize) * 1.2,
          originHeight: originNode.getBoundingClientRect().height,
          cardScrollWidth: card.scrollWidth,
          cardClientWidth: card.clientWidth,
          metaText: metaNode.textContent,
          uriHitsInMeta: metaNode.textContent.split(uri).length - 1,
          uriHitsInCard: card.textContent.split(uri).length - 1,
        };

        const ownerFold = document.getElementById('householdOwnerFold');
        const ownerToggle = document.getElementById('householdOwnerToggle');
        const collapsedHeight = ownerFold.getBoundingClientRect().height;
        const expandedBefore = ownerToggle.getAttribute('aria-expanded');
        ownerToggle.click();
        await wait(420);
        await nextFrame();
        const expandedHeight = ownerFold.getBoundingClientRect().height;
        ownerToggle.click();
        await wait(420);
        const ownerInfo = {
          expandedBefore,
          heightCollapsed: collapsedHeight,
          heightExpanded: expandedHeight,
          collapsedAfterToggle: ownerFold.dataset.collapsed,
          expandedAfterToggle: ownerToggle.getAttribute('aria-expanded'),
        };

        window.DafanHouseholdSync.status = async () => ({ ...status, bound: false, role: null });
        try {
          await window.DafanHouseholdAdapter.refreshHousehold();
        } catch (e) {
          errors.push('refresh-unbound: ' + String(e));
        }
        await wait(420);
        await nextFrame();
        const unboundFold = document.getElementById('householdUnboundFold');
        const unboundToggle = document.getElementById('householdUnboundToggle');
        const unboundCollapsed = unboundFold.getBoundingClientRect().height;
        unboundToggle.click();
        await wait(420);
        await nextFrame();
        const unboundExpanded = unboundFold.getBoundingClientRect().height;
        const collapsedAfterFirst = unboundFold.dataset.collapsed;
        const expandedAfterFirst = unboundToggle.getAttribute('aria-expanded');
        unboundToggle.click();
        await wait(420);
        const unboundInfo = {
          heightCollapsed: unboundCollapsed,
          heightExpanded: unboundExpanded,
          collapsedAfterFirst,
          expandedAfterFirst,
          collapsedAfterSecond: unboundFold.dataset.collapsed,
        };

        window.DafanHouseholdSync.status = async () => ({ ...status, phase: 'syncing' });
        try {
          await window.DafanHouseholdAdapter.refreshHousehold();
        } catch (e) {
          errors.push('refresh-syncing: ' + String(e));
        }
        await wait(300);
        const badgeNode = document.getElementById('householdSyncBadge');
        const badgeInfo = {
          hasPulseClass: badgeNode.classList.contains('is-pulsing'),
          pulseContent: getComputedStyle(badgeNode, '::after').content,
        };

        return {
          bound: boundInfo,
          ownerFold: ownerInfo,
          unboundFold: unboundInfo,
          badge: badgeInfo,
          errors,
        };
      })()`);
    expect('error' in result ? result.error : undefined, 'evaluate 抛错').toBeUndefined();
    console.info(`[chromium-safe-area] M3-AC2 实际值 ${JSON.stringify(result)}`);
    if ('error' in result) return;
    expect(result.errors).toEqual([]);

    expect(result.bound.visible).toBe(true);
    expect(result.bound.metaText).not.toContain('云端：');
    expect(result.bound.uriHitsInMeta).toBe(0);
    expect(result.bound.uriHitsInCard).toBe(1);
    expect(result.bound.originText).toBe('https://family-kitchen-demo.workers.dev');
    expect(result.bound.nicknameHidden).toBe(true);
    expect(result.bound.dotNicknameHidden).toBe(true);
    expect(result.bound.originHidden).toBe(false);
    expect(result.bound.dotOriginHidden).toBe(false);
    expect(result.bound.originHeight).toBeLessThanOrEqual(result.bound.originLineHeight * 1.8);
    expect(result.bound.originScrollWidth).toBeLessThanOrEqual(result.bound.originClientWidth + 1);
    expect(result.bound.cardScrollWidth).toBeLessThanOrEqual(result.bound.cardClientWidth + 1);

    expect(result.ownerFold.expandedBefore).toBe('false');
    expect(result.ownerFold.heightCollapsed).toBeLessThanOrEqual(1);
    expect(result.ownerFold.heightExpanded).toBeGreaterThan(80);
    expect(result.ownerFold.collapsedAfterToggle).toBe('true');
    expect(result.ownerFold.expandedAfterToggle).toBe('false');
    expect(result.unboundFold.heightCollapsed).toBeLessThanOrEqual(1);
    expect(result.unboundFold.heightExpanded).toBeGreaterThan(120);
    // 首次点击展开后必须立即是展开态（此前误在第二次点击后才读取，恒真）
    expect(result.unboundFold.collapsedAfterFirst).toBe('false');
    expect(result.unboundFold.expandedAfterFirst).toBe('true');
    expect(result.unboundFold.collapsedAfterSecond).toBe('true');

    expect(result.badge.hasPulseClass).toBe(true);
    expect(result.badge.pulseContent).not.toBe('none');

    await chrome!.ws.evaluate<void>(`(() => {
        delete window.DafanHouseholdSync;
        const card = document.getElementById('householdSyncCard');
        if (card) card.dataset.householdWired = 'true';
      })()`);
    await navigate(baseUrl);
  }, 120000);

  it('M3-AC3 危险色语义 · 主题连点零竞态 · 折叠焦点隔离', async () => {
    if (!requireRuntime()) return;

    await setDeviceMetrics(360, 800, true, 2);
    await navigate(baseUrl);

    interface DangerousColorResult {
      danger: {
        okBtnColor: string;
        okBtnBorderTopColor: string;
        okBtnBackground: string;
        okBtnBoxShadow: string;
        dangerRgb: string;
        forestRgb: string;
        surfaceRgb: string;
      };
      progress: {
        redBg: string;
        emeraldBg: string;
        redEqualsEmerald: boolean;
        redEqualsDanger: boolean;
      };
      themeRapid: {
        themeAttrAfter: string | null;
        activeAfter: string;
        lightPressed: string;
        darkPressed: string;
        systemPressed: string;
        themeAttrAfterInvalid: string | null;
        activeAfterInvalid: string;
        invalidPressed: string;
        storedAfterInvalid: string | null;
      };
      foldFocus: {
        unboundInert: boolean;
        unboundAriaHidden: string | null;
        unboundVisibility: string;
        ownerInert: boolean;
        ownerAriaHidden: string | null;
        ownerVisibility: string;
        focusMovedIn: boolean;
        activeTagAfterFocus: string;
      };
      errors: string[];
    }

    const result = await chrome!.ws.evaluate<
      DangerousColorResult | { error: string }
    >(`(async () => {
        const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const nextFrame = () =>
          new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const errors = [];
        // 归零到浅色并等滑块 / 转场归位
        window.setAppTheme('light');
        await wait(420);

        // ---- D1 危险色语义 ----
        const tokenRgb = (name) => {
          const probeEl = document.createElement('span');
          probeEl.style.color = 'var(' + name + ')';
          document.body.append(probeEl);
          const value = getComputedStyle(probeEl).color;
          probeEl.remove();
          return value;
        };
        const dangerRgb = tokenRgb('--color-danger');
        const forestRgb = tokenRgb('--color-forest');
        const surfaceRgb = tokenRgb('--color-surface');
        const okBtn = document.getElementById('mobileConfirmOkBtn');
        const okStyle = getComputedStyle(okBtn);
        // 动态插入真实进度条句柄，实测语义桥接（未插入 DOM 时 getComputedStyle 返回空串）
        const probeBox = document.createElement('div');
        probeBox.style.position = 'fixed';
        probeBox.style.left = '-9999px';
        const redProbe = document.createElement('span');
        redProbe.className = 'bg-red-500';
        const emeraldProbe = document.createElement('span');
        emeraldProbe.className = 'bg-emerald-500';
        probeBox.append(redProbe, emeraldProbe);
        document.body.append(probeBox);
        const redBg = getComputedStyle(redProbe).backgroundColor;
        const emeraldBg = getComputedStyle(emeraldProbe).backgroundColor;
        probeBox.remove();

        // ---- D2 主题快速连点 ----
        // 同一同步帧连点：深 → 浅
        window.setAppTheme('dark');
        window.setAppTheme('light');
        await wait(380);
        const themeAttrAfter = document.documentElement.getAttribute('data-theme');
        const group = document.getElementById('themeSwitchGroup');
        const activeAfter = group.getAttribute('data-active-theme');
        const lightPressed = document.getElementById('btnThemeLight').getAttribute('aria-pressed');
        const darkPressed = document.getElementById('btnThemeDark').getAttribute('aria-pressed');
        const systemPressed = document.getElementById('btnThemeSystem').getAttribute('aria-pressed');
        window.setAppTheme('invalid-value');
        await wait(380);
        const themeAttrAfterInvalid = document.documentElement.getAttribute('data-theme');
        const activeAfterInvalid = group.getAttribute('data-active-theme');
        const invalidPressed = document.getElementById('btnThemeLight').getAttribute('aria-pressed');
        let storedAfterInvalid = null;
        try {
          storedAfterInvalid = localStorage.getItem('mochi_theme');
        } catch (e) {
          storedAfterInvalid = null;
        }

        // ---- D3 折叠焦点隔离 ----
        // 必须先切到设置页，否则祖先 .view-panel 的 display:none 会让“聚焦被拒”变成假阳性
        window.switchPage('settings');
        await wait(420);
        if (!document.getElementById('page-settings').classList.contains('active')) {
          errors.push('settings page not active');
        }
        document.getElementById('householdBound').classList.remove('hidden');
        document.getElementById('householdUnbound').classList.remove('hidden');
        document.getElementById('householdOwnerPanel').classList.remove('hidden');
        await nextFrame();
        const unboundFold = document.getElementById('householdUnboundFold');
        const ownerFold = document.getElementById('householdOwnerFold');
        const secretInput = document.getElementById('householdBootstrapSecret');
        secretInput.focus();
        const focusMovedIn = document.activeElement === secretInput;
        const activeTagAfterFocus = document.activeElement
          ? document.activeElement.id || document.activeElement.tagName
          : '';
        const foldFocus = {
          unboundInert: unboundFold.inert === true,
          unboundAriaHidden: unboundFold.getAttribute('aria-hidden'),
          unboundVisibility: getComputedStyle(unboundFold).visibility,
          ownerInert: ownerFold.inert === true,
          ownerAriaHidden: ownerFold.getAttribute('aria-hidden'),
          ownerVisibility: getComputedStyle(ownerFold).visibility,
          focusMovedIn,
          activeTagAfterFocus,
        };

        return {
          danger: {
            okBtnColor: okStyle.color,
            okBtnBorderTopColor: okStyle.borderTopColor,
            okBtnBackground: okStyle.backgroundColor,
            okBtnBoxShadow: okStyle.boxShadow,
            dangerRgb,
            forestRgb,
            surfaceRgb,
          },
          progress: {
            redBg,
            emeraldBg,
            redEqualsEmerald: redBg === emeraldBg,
            redEqualsDanger: redBg === dangerRgb,
          },
          themeRapid: {
            themeAttrAfter,
            activeAfter,
            lightPressed,
            darkPressed,
            systemPressed,
            themeAttrAfterInvalid,
            activeAfterInvalid,
            invalidPressed,
            storedAfterInvalid,
          },
          foldFocus,
          errors,
        };
      })()`);
    expect('error' in result ? result.error : undefined, 'evaluate 抛错').toBeUndefined();
    console.info(`[chromium-safe-area] M3-AC3 实际值 ${JSON.stringify(result)}`);
    if ('error' in result) return;
    expect(result.errors).toEqual([]);

    const d = result.danger;
    expect(d.okBtnColor, `确认键文字色 ${d.okBtnColor} 应等于 danger ${d.dangerRgb}`).toBe(
      d.dangerRgb,
    );
    expect(
      d.okBtnBorderTopColor,
      `确认键描边 ${d.okBtnBorderTopColor} 应等于 danger ${d.dangerRgb}`,
    ).toBe(d.dangerRgb);
    expect(d.okBtnBackground, `确认键底色不得是森林绿 ${d.forestRgb}`).not.toBe(d.forestRgb);
    expect(
      d.okBtnBackground,
      `确认键底色 ${d.okBtnBackground} 应等于 surface ${d.surfaceRgb}`,
    ).toBe(d.surfaceRgb);
    expect(d.okBtnBoxShadow, '确认键应有 2px 危险色实体下唇').toContain('2px');
    expect(result.progress.redEqualsEmerald, '危险红进度条绝不能与 emerald 同色').toBe(false);
    expect(
      result.progress.redEqualsDanger,
      `危险红进度条 ${result.progress.redBg} 应为 danger ${d.dangerRgb}`,
    ).toBe(true);
    expect(
      result.progress.emeraldBg,
      `emerald 进度条 ${result.progress.emeraldBg} 应为 forest ${d.forestRgb}`,
    ).toBe(d.forestRgb);

    expect(
      result.themeRapid.themeAttrAfter,
      '浅→深→浅 连点后必须停在浅色（data-theme 为 null）',
    ).toBeNull();
    expect(result.themeRapid.activeAfter).toBe('light');
    expect(result.themeRapid.lightPressed).toBe('true');
    expect(result.themeRapid.darkPressed).toBe('false');
    expect(result.themeRapid.systemPressed).toBe('false');
    expect(result.themeRapid.themeAttrAfterInvalid, '非法值必须归一化为浅色').toBeNull();
    expect(result.themeRapid.activeAfterInvalid).toBe('light');
    expect(result.themeRapid.invalidPressed).toBe('true');
    expect(result.themeRapid.storedAfterInvalid, '非法值不得写进 localStorage').toBe('light');

    expect(result.foldFocus.unboundInert, '收起态 unbound fold 必须 inert').toBe(true);
    expect(result.foldFocus.unboundAriaHidden).toBe('true');
    expect(result.foldFocus.unboundVisibility, '收起态 unbound fold 必须 visibility:hidden').toBe(
      'hidden',
    );
    expect(result.foldFocus.ownerInert, '收起态 owner fold 必须 inert').toBe(true);
    expect(result.foldFocus.ownerAriaHidden).toBe('true');
    expect(result.foldFocus.ownerVisibility, '收起态 owner fold 必须 visibility:hidden').toBe(
      'hidden',
    );
    expect(result.foldFocus.focusMovedIn, '收起态内的敏感输入不得获得焦点').toBe(false);

    await chrome!.ws.evaluate<void>(`window.setAppTheme('light')`);
    await navigate(baseUrl);
  }, 120000);

  // -------------------------------------------------------------------------
  // M4（VAN-270）：27 弹窗抗挤压 / 动效 #4 幻影流态 / 动效 #17 PIN 动效 / 360px 双态
  // -------------------------------------------------------------------------
  interface M4ButtonMetric {
    sel: string;
    text: string;
    scrollWidth: number;
    clientWidth: number;
    whiteSpace: string;
  }

  /** 在页面内测量某个已打开弹窗内所有可见按钮的单行/溢框情况。 */
  const M4_PROBE_MODAL = `(modalId) => {
    const modal = document.getElementById(modalId);
    if (!modal || modal.classList.contains('hidden')) return null;
    const dialog = modal.querySelector('.modal-dialog');
    if (!dialog) return null;
    const visible = (el) => {
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const dialogRect = dialog.getBoundingClientRect();
    return {
      dialogLeft: dialogRect.left,
      dialogRight: dialogRect.right,
      dialogWidth: dialogRect.width,
      viewportWidth: window.innerWidth,
      buttons: Array.from(dialog.querySelectorAll('button'))
        .filter(visible)
        .map((btn) => ({
          sel: btn.id ? '#' + btn.id : String(btn.className || btn.tagName),
          text: (btn.textContent || '').trim().slice(0, 24),
          scrollWidth: btn.scrollWidth,
          clientWidth: btn.clientWidth,
          whiteSpace: getComputedStyle(btn).whiteSpace,
        })),
      iconButtons: Array.from(dialog.querySelectorAll('.m4-sheet-head .lip-icon-btn')).map(
        (btn) => {
          const rect = btn.getBoundingClientRect();
          return { w: rect.width, h: rect.height, hasSvg: Boolean(btn.querySelector('svg')) };
        },
      ),
    };
  }`;

  /**
   * headless Chrome 无 Capacitor SQLite：本地 API 的详情读回会失败，导致 adapter 的
   * `getByIdRemote` 抛错并阻断开窗。这里把三个详情服务的远端读取收敛到已写入的缓存对象上，
   * 只替换「数据来源」，adapter 的 await → pending morph → originalOpen 全链路保持真实执行。
   */
  const installM4RemoteStubs = () =>
    chrome!.ws.evaluate<void>(`(() => {
        const svc = window.BentoService;
        if (!svc) return;
        const localOnly = (name) => {
          const service = svc[name];
          if (!service || typeof service.getById !== 'function') return;
          service.getByIdRemote = async (id) => service.getById(id) ?? { id, version: 1 };
        };
        localOnly('recipes');
        localOnly('stores');
        localOnly('pantry');
      })()`);

  /**
   * 把真实的 decideBackAction 注入页面（替换模块级常量为其字面量，保持函数自包含）。
   * 这样用例可以完全按「getState → decideBackAction → perform」的真实闭环在同一同步帧连按。
   */
  const decideBackSource = decideBackAction
    .toString()
    .replace(/HOME_EXIT_WINDOW_MS/g, String(HOME_EXIT_WINDOW_MS));

  const installBackDecisionProbe = () =>
    chrome!.ws.evaluate<void>(`(() => {
        window.__m4DecideBack = ${decideBackSource};
      })()`);

  /** 统一断言：按钮单行 + 不横向溢出 + 弹窗不越出视口。 */
  const assertM4ButtonsFit = (
    label: string,
    snapshot: {
      dialogLeft: number;
      dialogRight: number;
      viewportWidth: number;
      buttons: M4ButtonMetric[];
    },
  ) => {
    expect(
      snapshot.dialogLeft,
      `${label} 弹窗左边距 ${snapshot.dialogLeft} 不得 < 0`,
    ).toBeGreaterThanOrEqual(-0.5);
    expect(
      snapshot.dialogRight,
      `${label} 弹窗右边距 ${snapshot.dialogRight} 不得超出视口 ${snapshot.viewportWidth}`,
    ).toBeLessThanOrEqual(snapshot.viewportWidth + 0.5);
    for (const btn of snapshot.buttons) {
      expect(btn.whiteSpace, `${label} 按钮 ${btn.sel} 必须 nowrap（零竖排立碑字）`).toBe('nowrap');
      expect(
        btn.scrollWidth,
        `${label} 按钮「${btn.text}」(${btn.sel}) 横向溢出：scrollWidth=${btn.scrollWidth} > clientWidth=${btn.clientWidth}`,
      ).toBeLessThanOrEqual(btn.clientWidth + 1);
    }
  };

  it('M4-AC1 360px 明暗双态弹窗防断字 · 顶栏图标键 SVG 化 · 确认框 SVG 化', async () => {
    if (!requireRuntime()) return;

    await setDeviceMetrics(360, 800, true, 2);
    await navigate(baseUrl);
    await installM4RemoteStubs();
    await chrome!.ws.evaluate<void>(`window.setAppTheme('light')`);
    await chrome!.ws.evaluate<void>(`new Promise((r) => setTimeout(r, 460))`);

    // 4 大详情 + 3 大高频挤压弹窗：统一通过真实装配入口打开（夹具写入真实服务缓存）
    const detailCases = [
      {
        label: 'recipeDetail',
        modalId: 'modalRecipeDetail',
        open: `(() => {
            const seed = {
              id: 'm4-recipe-1',
              name: '家常番茄牛腩煲（长标题防断字验证）',
              category: '特色正餐',
              icon: '🥘',
              cookTimeMinutes: 45,
              difficulty: '中等',
              calories: 520,
              favorite: false,
              ingredients: [
                { name: '牛腩', amount: '500g', ingredientId: null },
                { name: '番茄', amount: '3 个', ingredientId: null }
              ],
              steps: [
                { title: '焯水去腥', desc: '冷水下锅，撇去浮沫后捞出备用。', timerMinutes: 5 },
                { title: '慢炖收汁', desc: '小火慢炖，出锅前收汁。', timerMinutes: 30 }
              ],
              version: 1
            };
            const list = window.BentoService.recipes.getAll();
            const idx = list.findIndex((r) => r.id === seed.id);
            if (idx >= 0) list[idx] = seed; else list.unshift(seed);
            return window.BentoModal.open('recipeDetail', seed.id);
          })()`,
      },
      {
        label: 'storeDetail',
        modalId: 'modalStoreDetail',
        open: `(() => {
            const seed = {
              id: 'm4-store-1',
              name: '巷口老灶炖汤铺（长店铺名）',
              category: '滋补靓汤',
              icon: '🍲',
              price: 38,
              rating: 4.8,
              phone: '021-12345678',
              hours: '11:00-21:00',
              address: '长宁区某某路 123 号 1 层（近地铁站）',
              dishes: '菌菇老鸭汤、山药排骨汤',
              notes: '汤底每日现熬，售完即止。',
              supportsDineIn: true,
              supportsTakeout: true,
              favorite: false,
              menuItems: [
                { name: '菌菇老鸭汤（大份）', price: 45, icon: '🍲', desc: '砂锅慢炖四小时', isSignature: true },
                { name: '山药排骨汤', price: 38, icon: '🍲', desc: null, isSignature: false }
              ],
              history: [],
              version: 1
            };
            const list = window.BentoService.stores.getAll();
            const idx = list.findIndex((s) => s.id === seed.id);
            if (idx >= 0) list[idx] = seed; else list.unshift(seed);
            return window.BentoModal.open('storeDetail', seed.id);
          })()`,
      },
      {
        label: 'ingredientDetail',
        modalId: 'modalIngredientDetail',
        open: `(() => {
            const seed = {
              id: 'm4-pantry-1',
              name: '内蒙古草原牛腩（真空包装）',
              category: '肉禽',
              icon: '🥩',
              unit: 'g',
              unitKey: 'GRAM',
              stock: 1200,
              version: 3,
              expireDaysLeft: 4,
              storageLocation: '冷冻层',
              purchaseDate: '2026-12-01',
              expireDate: '2026-12-15'
            };
            const list = window.BentoService.pantry.getAll();
            const idx = list.findIndex((p) => p.id === seed.id);
            if (idx >= 0) list[idx] = seed; else list.unshift(seed);
            return window.BentoModal.open('ingredientDetail', seed.id);
          })()`,
      },
      {
        label: 'dailyDiary',
        modalId: 'modalDailyDiary',
        open: `(() => {
            const now = new Date();
            return window.BentoModal.open('dailyDiary', {
              year: now.getFullYear(),
              month: now.getMonth() + 1,
              day: now.getDate()
            });
          })()`,
      },
      {
        label: 'shoppingCheckinPrompt',
        modalId: 'modalShoppingCheckinPrompt',
        open: `(() => window.openShoppingCheckinPrompt({
            items: [
              { id: 'm4-shop-1', name: '有机番茄（带枝）', amount: '500g' },
              { id: 'm4-shop-2', name: '散养土鸡蛋', amount: '10 个' }
            ],
            hasStructuredItems: false
          }))()`,
      },
      {
        label: 'expiredPlanAlert',
        modalId: 'modalExpiredPlanAlert',
        open: `(() => {
            const now = new Date();
            const pad = (n) => String(n).padStart(2, '0');
            const today = now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate());
            const plan = {
              id: 'm4-plan-1',
              date: today,
              time: '00:00',
              slot: '午餐',
              title: '番茄牛腩煲 · 午餐',
              subtext: '自烹',
              icon: '🥘',
              type: 'cook',
              targetType: 'recipe',
              channel: 'cook',
              targetId: 'm4-recipe-1',
              isCompleted: false,
              linkedRecordId: null
            };
            const list = window.BentoService.plans.data;
            const idx = list.findIndex((p) => p.id === plan.id);
            if (idx >= 0) list[idx] = plan; else list.push(plan);
            window.PlanReminderScheduler.activeReminderOccurrences.add(
              plan.id + '|' + window.getScheduledTimestamp(plan)
            );
            return window.BentoModal.open('expiredPlanAlert');
          })()`,
      },
      {
        label: 'pantryRecommend',
        modalId: 'modalPantryRecommend',
        open: `window.BentoModal.open('pantryRecommend')`,
      },
    ];

    for (const theme of ['light', 'dark'] as const) {
      await chrome!.ws.evaluate<void>(`window.setAppTheme('${theme}')`);
      await chrome!.ws.evaluate<void>(`new Promise((r) => setTimeout(r, 460))`);

      for (const testCase of detailCases) {
        const snapshot = await chrome!.ws.evaluate<{
          dialogLeft: number;
          dialogRight: number;
          viewportWidth: number;
          buttons: M4ButtonMetric[];
          iconButtons: Array<{ w: number; h: number; hasSvg: boolean }>;
        } | null>(`(async () => {
            ${testCase.open};
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            // 展开动画（240ms/220ms modalPop）进行中 getBoundingClientRect 会带上 scale，
            // 必须等动画彻底结束再量，否则图标键会被误判成 <36px。
            await new Promise((r) => setTimeout(r, 320));
            const probe = (${M4_PROBE_MODAL})('${testCase.modalId}');
            if (!probe) return null;
            return probe;
          })()`);

        const label = `${theme}/${testCase.label}`;
        expect(snapshot, `${label} 弹窗未成功打开`).not.toBeNull();
        assertM4ButtonsFit(label, snapshot!);
        for (const iconBtn of snapshot!.iconButtons) {
          expect(iconBtn.w, `${label} 顶栏图标键宽 ${iconBtn.w} 应 ≥36`).toBeGreaterThanOrEqual(36);
          expect(iconBtn.h, `${label} 顶栏图标键高 ${iconBtn.h} 应 ≥36`).toBeGreaterThanOrEqual(36);
          expect(iconBtn.hasSvg, `${label} 顶栏图标键必须内含 <svg>`).toBe(true);
        }
        if (
          ['recipeDetail', 'storeDetail', 'ingredientDetail', 'dailyDiary'].includes(testCase.label)
        ) {
          // 只对「控件」断言零裸 Emoji：详情正文里的记录/食材图标属于业务数据（M5 范围），
          // 不属于本轮 SVG 化的控件范围。
          const buttonEmoji = await chrome!.ws.evaluate<string>(`(() => {
              const modal = document.getElementById('${testCase.modalId}');
              if (!modal) return '';
              const buttons = Array.from(modal.querySelectorAll('button'));
              return buttons
                .map((btn) => (btn.textContent || '').match(/\\p{Extended_Pictographic}/gu) || [])
                .reduce((all, list) => all.concat(list), [])
                .join('');
            })()`);
          expect(buttonEmoji, `${label} 按钮内不得出现裸 Emoji：${buttonEmoji}`).toBe('');
        }
        await chrome!.ws.evaluate<void>(`window.BentoModal.close(true)`);
        await chrome!.ws.evaluate<void>(`new Promise((r) => setTimeout(r, 260))`);
      }

      // 表单动态行：recipeForm 步骤行 / storeForm 菜品行（双层网格 + 删除键 36px）
      for (const formCase of [
        {
          label: 'recipeForm',
          modalId: 'modalRecipeForm',
          open: `window.BentoModal.open('recipeForm')`,
          rowSelector: '#formRecipeStepList > *',
          delSelector: '#modalRecipeForm .m4-row-del',
          rowScope: '.m4-form-card, .recipe-step-row, .recipe-ing-row',
        },
        {
          label: 'storeForm',
          modalId: 'modalStoreForm',
          open: `window.BentoModal.open('storeForm')`,
          rowSelector: '#formStoreMenuList .store-dish-row',
          delSelector: '#formStoreMenuList .store-dish-row .m4-row-del',
          rowScope: '.store-dish-row',
        },
      ]) {
        const formSnapshot = await chrome!.ws.evaluate<{
          dialogLeft: number;
          dialogRight: number;
          viewportWidth: number;
          buttons: M4ButtonMetric[];
          rowCount: number;
          deleteBoxes: Array<{ w: number; h: number }>;
          delRightGap: number;
        } | null>(`(async () => {
            ${formCase.open};
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            await new Promise((r) => setTimeout(r, 320));
            const probe = (${M4_PROBE_MODAL})('${formCase.modalId}');
            if (!probe) return null;
            const rows = document.querySelectorAll('${formCase.rowSelector}');
            const dels = Array.from(document.querySelectorAll('${formCase.delSelector}'));
            const deleteBoxes = dels.map((btn) => {
              const r = btn.getBoundingClientRect();
              return { w: r.width, h: r.height };
            });
            const firstDel = dels[0] || null;
            const firstRow = firstDel ? firstDel.closest('${formCase.rowScope}') : null;
            const delRect = firstDel ? firstDel.getBoundingClientRect() : null;
            const rowRect = firstRow ? firstRow.getBoundingClientRect() : null;
            return {
              ...probe,
              rowCount: rows.length,
              deleteBoxes,
              delRightGap: delRect && rowRect ? rowRect.right - delRect.right : -1,
            };
          })()`);

        const label = `${theme}/${formCase.label}`;
        expect(formSnapshot, `${label} 表单未成功打开`).not.toBeNull();
        assertM4ButtonsFit(label, formSnapshot!);
        expect(formSnapshot!.rowCount, `${label} 应装配出动态行`).toBeGreaterThan(0);
        expect(formSnapshot!.deleteBoxes.length, `${label} 应有删除键`).toBeGreaterThan(0);
        for (const box of formSnapshot!.deleteBoxes) {
          expect(box.w, `${label} 删除键宽 ${box.w} 应 ≥36`).toBeGreaterThanOrEqual(36);
          expect(box.h, `${label} 删除键高 ${box.h} 应 ≥36`).toBeGreaterThanOrEqual(36);
        }
        if (formCase.label === 'storeForm') {
          expect(
            formSnapshot!.delRightGap,
            `${label} 菜品行删除键必须右对齐：右间距 ${formSnapshot!.delRightGap}px 应 ≤12px`,
          ).toBeLessThanOrEqual(12);
          expect(
            formSnapshot!.delRightGap,
            `${label} 菜品行删除键右间距不得为负（${formSnapshot!.delRightGap}px）`,
          ).toBeGreaterThanOrEqual(-1);
        }
        await chrome!.ws.evaluate<void>(`window.BentoModal.close(true)`);
        await chrome!.ws.evaluate<void>(`new Promise((r) => setTimeout(r, 260))`);
      }

      // 确认框：Emoji 入参 → SVG，零裸 Emoji，双键单行，框体不越界
      const confirmSnapshot = await chrome!.ws.evaluate<{
        hasSvg: boolean;
        iconEmoji: string;
        titleEmoji: string;
        okWhiteSpace: string;
        okOverflow: boolean;
        cancelOverflow: boolean;
        boxWithinViewport: boolean;
      }>(`(async () => {
          const pending = window.openMobileConfirmOverlay({
            title: '确认删除这道菜谱',
            message: '删除后无法从本机恢复，确认继续吗？',
            icon: '🗑️',
            okText: '确认删除',
            cancelText: '取消',
            onConfirm: async () => {}
          });
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          const iconEl = document.getElementById('mobileConfirmIcon');
          const okBtn = document.getElementById('mobileConfirmOkBtn');
          const cancelBtn = document.getElementById('mobileConfirmCancelBtn');
          const box = document.getElementById('mobileConfirmModalBox').getBoundingClientRect();
          const result = {
            hasSvg: Boolean(iconEl && iconEl.querySelector('svg')),
            iconEmoji: ((iconEl ? iconEl.textContent : '') || '').match(/\\p{Extended_Pictographic}/gu) ? 'emoji' : '',
            titleEmoji: ((document.getElementById('mobileConfirmTitle').textContent || '').match(/\\p{Extended_Pictographic}/gu) || []).join(''),
            okWhiteSpace: getComputedStyle(okBtn).whiteSpace,
            okOverflow: okBtn.scrollWidth > okBtn.clientWidth + 1,
            cancelOverflow: cancelBtn.scrollWidth > cancelBtn.clientWidth + 1,
            boxWithinViewport: box.left >= -0.5 && box.right <= window.innerWidth + 0.5,
          };
          cancelBtn.click();
          await pending.catch(() => undefined);
          await new Promise((r) => setTimeout(r, 80));
          return result;
        })()`);

      expect(confirmSnapshot.hasSvg, `${theme} 确认框图标必须渲染 <svg>`).toBe(true);
      expect(confirmSnapshot.iconEmoji, `${theme} 确认框图标不得残留裸 Emoji`).toBe('');
      expect(confirmSnapshot.titleEmoji, `${theme} 确认框标题不得含 Emoji`).toBe('');
      expect(confirmSnapshot.okWhiteSpace, `${theme} 确认键必须 nowrap`).toBe('nowrap');
      expect(confirmSnapshot.okOverflow, `${theme} 确认键不得横向溢出`).toBe(false);
      expect(confirmSnapshot.cancelOverflow, `${theme} 取消键不得横向溢出`).toBe(false);
      expect(confirmSnapshot.boxWithinViewport, `${theme} 确认框不得越出视口`).toBe(true);
    }

    await chrome!.ws.evaluate<void>(`window.setAppTheme('light')`);
    await navigate(baseUrl);
  }, 240000);

  /**
   * M4-AC4 专用 fetch 契约夹具：只替换数据来源，不 stub 任何 BentoService 业务方法。
   * adapter 的校验 → POST/PUT → 写缓存 → 总线事件 → 栈帧刷新全链路保持真实执行。
   * （本常量分三段拼接，避免单次编辑过大。）
   */
  const M4_AC4_MOCK_HEAD = `(() => {
    const nativeFetch = window.fetch.bind(window);
    const iso = () => new Date().toISOString();
    const state = { requests: [], ingredients: {}, stores: {}, recipes: {}, lists: [], seq: 0 };
    const json = (data, status) => new Response(
      JSON.stringify({ success: true, data, error: null }),
      { status: status || 200, headers: { 'Content-Type': 'application/json' } }
    );
    const fail = (status, code, message) => new Response(
      JSON.stringify({ success: false, data: null, error: { code, message } }),
      { status, headers: { 'Content-Type': 'application/json' } }
    );
    const ingredientDto = (item) => ({
      id: item.id, name: item.name, category: item.category, imagePath: item.imagePath,
      quantity: item.quantity, unit: item.unit, purchaseDate: item.purchaseDate,
      expiryDate: item.expiryDate, minStock: item.minStock, maxStock: item.maxStock,
      opened: false, location: item.location, notes: null, status: 'NORMAL', batches: [],
      version: item.version, createdAt: item.createdAt || iso(), updatedAt: iso()
    });
    const storeDto = (s) => ({
      id: s.id, name: s.name, imagePath: null, address: s.address, storeType: null,
      cuisine: s.cuisine, averageCost: s.averageCost, supportsDineIn: s.supportsDineIn,
      supportsTakeout: s.supportsTakeout, contact: s.contact, businessHours: s.businessHours,
      rating: s.rating, recommendedDishes: s.recommendedDishes, avoidDishes: null,
      tagsText: null, notes: s.notes, mealTypes: [], menuItems: s.menuItems || [],
      favorite: s.favorite, version: s.version, createdAt: s.createdAt || iso(), updatedAt: iso()
    });
    const recipeDto = (r) => ({
      id: r.id, name: r.name, category: r.category, imagePath: null,
      cookingTimeMinutes: r.cookingTimeMinutes, difficulty: r.difficulty, spicyLevel: null,
      servings: null, calories: r.calories, ingredientsText: null, sourceNote: null, notes: null,
      favorite: r.favorite, enabledForRecommendation: true, version: r.version,
      ingredients: [], steps: [], tools: [], tags: [], mealTypes: [], mealRoles: [],
      createdAt: iso(), updatedAt: iso()
    });
    const listDto = (list) => ({
      id: list.id, name: list.name, status: 'ACTIVE', version: list.version,
      items: list.items.map((item) => Object.assign({}, item)),
      createdAt: iso(), updatedAt: iso()
    });
    const readBody = (init) => {
      try { return init && init.body ? JSON.parse(String(init.body)) : {}; } catch (e) { return {}; }
    };
  `;

  /** M4-AC4 路由层：按后端契约返回 DTO，并校验 version；版本不符返回真实 409。 */
  const M4_AC4_MOCK_ROUTES = `
    const route = async (method, parts, body) => {
      const root = parts[0];
      const id = parts[1];
      const action = parts[2];
      if (root === 'diners') return json({ items: [], total: 0, page: 1, pageSize: 100 });
      if (root === 'dashboard') return json({});
      if (root === 'settings') return json({});
      if (root === 'kitchen') return json({ items: [] });
      if (root === 'ingredients') {
        if (method === 'GET' && !id) {
          const items = Object.keys(state.ingredients).map((key) => ingredientDto(state.ingredients[key]));
          return json({ items, total: items.length, page: 1, pageSize: 100 });
        }
        if (method === 'GET' && id && !action) {
          const item = state.ingredients[id];
          return item ? json(ingredientDto(item)) : fail(404, 'INGREDIENT_NOT_FOUND', '食材不存在');
        }
        if (method === 'PUT' && id && !action) {
          const item = state.ingredients[id];
          if (!item) return fail(404, 'INGREDIENT_NOT_FOUND', '食材不存在');
          if (Number(body.version) !== Number(item.version)) return fail(409, 'VERSION_CONFLICT', '版本冲突');
          if (body.name !== undefined) item.name = body.name;
          if (body.category !== undefined) item.category = body.category;
          if (body.unit !== undefined) item.unit = body.unit;
          if (body.quantity !== undefined) item.quantity = body.quantity;
          if (body.imagePath !== undefined) item.imagePath = body.imagePath;
          if (body.location !== undefined) item.location = body.location;
          if (body.expiryDate !== undefined) item.expiryDate = body.expiryDate;
          if (body.purchaseDate !== undefined) item.purchaseDate = body.purchaseDate;
          if (body.minStock !== undefined) item.minStock = body.minStock;
          item.version = Number(item.version) + 1;
          return json(ingredientDto(item));
        }
        if (method === 'POST' && id && action === 'consume') {
          const item = state.ingredients[id];
          if (!item) return fail(404, 'INGREDIENT_NOT_FOUND', '食材不存在');
          if (Number(body.ingredientVersion) !== Number(item.version))
            return fail(409, 'VERSION_CONFLICT', '食材版本冲突');
          if (body.mode === 'ALL') item.quantity = 0;
          else item.quantity = Math.max(0, Number(item.quantity) - Number(body.quantity));
          item.version = Number(item.version) + 1;
          return json({
            mode: body.mode,
            consumedQuantity: body.quantity == null ? null : body.quantity,
            consumedUnit: body.unit || item.unit,
            allocations: [], incompatibleBatchIds: [], inventoryLogIds: [],
            ingredient: ingredientDto(item)
          });
        }
      }
      if (root === 'stores') {
        if (method === 'GET' && !id) {
          const items = Object.keys(state.stores).map((key) => storeDto(state.stores[key]));
          return json({ items, total: items.length, page: 1, pageSize: 100 });
        }
        if (method === 'GET' && id && !action) {
          const store = state.stores[id];
          return store ? json(storeDto(store)) : fail(404, 'STORE_NOT_FOUND', '店铺不存在');
        }
        if (method === 'POST' && id && action === 'favorite') {
          const store = state.stores[id];
          if (!store) return fail(404, 'STORE_NOT_FOUND', '店铺不存在');
          if (Number(body.version) !== Number(store.version)) return fail(409, 'VERSION_CONFLICT', '版本冲突');
          store.favorite = body.favorite === true;
          store.version = Number(store.version) + 1;
          return json(storeDto(store));
        }
        if (method === 'PUT' && id && !action) {
          const store = state.stores[id];
          if (!store) return fail(404, 'STORE_NOT_FOUND', '店铺不存在');
          if (Number(body.version) !== Number(store.version)) return fail(409, 'VERSION_CONFLICT', '版本冲突');
          if (body.name !== undefined) store.name = body.name;
          if (body.cuisine !== undefined) store.cuisine = body.cuisine;
          if (body.averageCost !== undefined) store.averageCost = body.averageCost;
          if (body.contact !== undefined) store.contact = body.contact;
          if (body.businessHours !== undefined) store.businessHours = body.businessHours;
          if (body.address !== undefined) store.address = body.address;
          if (body.notes !== undefined) store.notes = body.notes;
          if (body.supportsDineIn !== undefined) store.supportsDineIn = body.supportsDineIn;
          if (body.supportsTakeout !== undefined) store.supportsTakeout = body.supportsTakeout;
          if (body.menuItems !== undefined) store.menuItems = body.menuItems;
          store.version = Number(store.version) + 1;
          return json(storeDto(store));
        }
      }
      if (root === 'recipes') {
        if (method === 'GET' && !id) {
          const items = Object.keys(state.recipes).map((key) => recipeDto(state.recipes[key]));
          return json({ items, total: items.length, page: 1, pageSize: 100 });
        }
        if (method === 'GET' && id && !action) {
          const recipe = state.recipes[id];
          return recipe ? json(recipeDto(recipe)) : fail(404, 'RECIPE_NOT_FOUND', '菜谱不存在');
        }
        if (method === 'POST' && id && action === 'favorite') {
          const recipe = state.recipes[id];
          if (!recipe) return fail(404, 'RECIPE_NOT_FOUND', '菜谱不存在');
          if (Number(body.version) !== Number(recipe.version)) return fail(409, 'VERSION_CONFLICT', '版本冲突');
          recipe.favorite = body.favorite === true;
          recipe.version = Number(recipe.version) + 1;
          return json(recipeDto(recipe));
        }
      }
      if (root === 'shopping-lists') {
        if (method === 'GET' && !id) return json(state.lists.map(listDto));
        if (method === 'GET' && id) {
          const list = state.lists.find((entry) => entry.id === id);
          return list ? json(listDto(list)) : fail(404, 'SHOPPING_LIST_NOT_FOUND', '清单不存在');
        }
        if (method === 'POST' && id && action === 'items') {
          const list = state.lists.find((entry) => entry.id === id);
          if (!list) return fail(404, 'SHOPPING_LIST_NOT_FOUND', '清单不存在');
          if (Number(body.version) !== Number(list.version)) return fail(409, 'VERSION_CONFLICT', '版本冲突');
          state.seq += 1;
          list.items.push({
            id: 'm4-ac4-item-' + state.seq,
            ingredientNameSnapshot: body.ingredientName,
            ingredientId: null,
            quantity: body.quantity == null ? null : body.quantity,
            unit: body.unit == null ? null : body.unit,
            amountText: body.amountText == null ? null : body.amountText,
            category: body.category == null ? null : body.category,
            sourceType: body.sourceType || 'MANUAL',
            completed: body.completed === true,
            notes: null,
            version: 1,
            createdAt: iso(),
            updatedAt: iso()
          });
          list.version = Number(list.version) + 1;
          return json(listDto(list));
        }
      }
      if (method === 'GET') return json([]);
      return json({});
    };
  `;

  /** M4-AC4 收尾：安装 fetch 拦截 + 种子数据 + 可用 reload 入口。 */
  const M4_AC4_MOCK_TAIL = `
    window.fetch = async function (input, init) {
      const raw = typeof input === 'string' ? input : (input && input.url) || '';
      let url = null;
      try { url = new URL(raw, location.origin); } catch (e) { url = null; }
      if (!url || url.origin !== location.origin || url.pathname.indexOf('/api/v1/') !== 0) {
        return nativeFetch(input, init);
      }
      const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
      const parts = url.pathname.slice('/api/v1/'.length).split('/').filter(Boolean);
      const body = readBody(init);
      const response = await route(method, parts, body);
      state.requests.push({ method, path: url.pathname, query: url.search, body, status: response.status });
      return response;
    };
    state.ingredients['m4-ac4-pantry'] = {
      id: 'm4-ac4-pantry', name: '番茄', category: '蔬菜', imagePath: '🍅',
      quantity: 500, unit: 'GRAM', purchaseDate: null, expiryDate: null,
      minStock: null, maxStock: null, location: '冷藏室', version: 1
    };
    state.stores['m4-ac4-store'] = {
      id: 'm4-ac4-store', name: '巷口汤铺', cuisine: '滋补靓汤', averageCost: 38,
      supportsDineIn: true, supportsTakeout: true, contact: '021-12345678',
      businessHours: '11:00-21:00', rating: 4.8, recommendedDishes: '老鸭汤',
      address: '某路 1 号', notes: '汤底现熬',
      menuItems: [{ name: '老鸭汤', price: 45, icon: '🍲', desc: null, isSignature: true, sortOrder: 0 }],
      favorite: false, version: 1
    };
    state.recipes['m4-ac4-recipe'] = {
      id: 'm4-ac4-recipe', name: '番茄炖牛腩', category: '暖胃炖菜', cookingTimeMinutes: 30,
      difficulty: '简单', calories: 320, favorite: false, version: 1
    };
    state.lists.push({ id: 'm4-ac4-list', name: '购物补货清单', version: 1, items: [] });
    window.BentoService.plans.data = [{
      id: 'm4-ac4-plan', date: '2026-12-12', time: '12:30', slot: '午餐',
      targetType: 'store', channel: 'takeout', type: 'takeout',
      targetId: 'm4-ac4-store', title: '巷口汤铺', isCompleted: false
    }];
    window.__m4Ac4 = {
      state,
      async reload() {
        await window.BentoService.pantry.reload();
        await window.BentoService.stores.reload();
        await window.BentoService.recipes.reload();
        await window.BentoService.shopping.reload();
        await window.DafanDinerAdapter.loadActiveDiners();
      }
    };
    return true;
  })()`;

  const M4_AC4_INSTALL_MOCK = M4_AC4_MOCK_HEAD + M4_AC4_MOCK_ROUTES + M4_AC4_MOCK_TAIL;

  /** M4-AC2 / M4-AC3 复用的夹具：菜谱 + 两种食材 + 内存消耗（不发真实请求）。 */
  const M4_SEED_TIMER_AND_PANTRY = `(() => {
    const recipe = {
      id: 'm4-timer-recipe',
      name: '计时验证菜谱',
      category: '暖胃炖菜',
      icon: '🥘',
      cookTimeMinutes: 20,
      difficulty: '简单',
      calories: 300,
      favorite: false,
      ingredients: [],
      steps: [
        { title: '小火慢炖', desc: '保持小火。', timerMinutes: 3 },
        { title: '大火收汁', desc: '收至浓稠。', timerMinutes: 2 }
      ],
      version: 1
    };
    const recipeList = window.BentoService.recipes.getAll();
    const rIdx = recipeList.findIndex((r) => r.id === recipe.id);
    if (rIdx >= 0) recipeList[rIdx] = recipe; else recipeList.unshift(recipe);

    const seeded = [
      { id: 'm4-p-1', name: '番茄', category: '蔬菜', icon: '🍅', unit: 'g', unitKey: 'GRAM', stock: 900, version: 2, expireDaysLeft: 6, storageLocation: '冷藏层', purchaseDate: '', expireDate: '' },
      { id: 'm4-p-2', name: '土豆', category: '蔬菜', icon: '🥔', unit: 'g', unitKey: 'GRAM', stock: 400, version: 2, expireDaysLeft: 3, storageLocation: '阴凉处', purchaseDate: '', expireDate: '' }
    ];
    const pantry = window.BentoService.pantry.getAll();
    seeded.forEach((item) => {
      const idx = pantry.findIndex((p) => p.id === item.id);
      if (idx >= 0) pantry[idx] = item; else pantry.unshift(item);
    });
    window.BentoService.pantry.consume = async (payload, amount) => {
      const id = typeof payload === 'object' ? payload?.id : payload;
      const item = window.BentoService.pantry.getById(id);
      if (!item) return null;
      if (amount === 'all') item.stock = 0;
      else if (typeof amount === 'object' && amount)
        item.stock = Math.max(0, item.stock - Number(amount.quantity || 0));
      window.BentoBus.emit('pantry:changed');
      return item;
    };
    return { recipeId: recipe.id, pantryId: seeded[0].id, otherId: seeded[1].id };
  })()`;

  interface M4TimerAndPantryResult {
    fillAfterStart: string;
    fillAfterReopen: string;
    buttonTextAfterReopen: string;
    liquidTransition: string;
    tickTransition: string;
    pausedButtonText: string;
    doneLabel: string;
    alarmErrors: string[];
    levelAfterAlarmClose: string;
    barWrapHidden: string;
    consumeScrollWidth: number;
    consumeClientWidth: number;
    consumeTops: number[];
    consumeLabels: string[];
    phantomAfterRefresh: number;
    stackDepthAfterRefresh: number;
    popAfterSameItem: boolean;
    popAfterOtherItem: boolean;
    detailVisibleAfterOther: boolean;
    stockBefore: string;
    stockAfter: string;
    errors: string[];
  }

  it('M4-AC2 步骤计时重开恢复 · 关闹铃零报错 · 食材原地刷新无幻影且跨食材不误跳字', async () => {
    if (!requireRuntime()) return;

    await setDeviceMetrics(360, 800, true, 2);
    await navigate(baseUrl);
    await installM4RemoteStubs();
    await chrome!.ws.evaluate<void>(`window.setAppTheme('light')`);
    await chrome!.ws.evaluate<void>(`new Promise((r) => setTimeout(r, 460))`);

    const result = await chrome!.ws.evaluate<M4TimerAndPantryResult>(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const nextFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const errors = [];
        const seed = ${M4_SEED_TIMER_AND_PANTRY};

        // ---- 1. 步骤计时：启动 → 关闭详情 → 从胶囊重开 ----
        window.BentoModal.open('recipeDetail', seed.recipeId);
        await nextFrame();
        document.getElementById('stepTimerBtn-0').click();
        await wait(1100);
        const cardBefore = document.querySelector('#recipeDetailStepsList .step-liquid-card');
        const fillAfterStart = getComputedStyle(cardBefore.querySelector('.step-liquid-fill')).transform;
        const liquidTransition = getComputedStyle(cardBefore.querySelector('.step-liquid-fill')).transitionProperty;
        const tickTransition = getComputedStyle(cardBefore.querySelector('.step-liquid-tick')).transitionProperty;

        window.BentoModal.close(true);
        await wait(300);
        window.restoreActiveCookingModal();
        await wait(320);
        await nextFrame();
        const detail = document.getElementById('modalRecipeDetail');
        if (!detail || detail.classList.contains('hidden')) errors.push('reopen: 详情未重新打开');
        const cardAfter = document.querySelector('#recipeDetailStepsList .step-liquid-card');
        const fillAfterReopen = cardAfter
          ? getComputedStyle(cardAfter.querySelector('.step-liquid-fill')).transform
          : 'missing';
        const buttonTextAfterReopen = (document.getElementById('stepTimerBtn-0')?.textContent || '').trim();

        document.getElementById('stepTimerBtn-0')?.click();
        await nextFrame();
        const pausedButtonText = (document.getElementById('stepTimerBtn-0')?.textContent || '').trim();

        const stepKey = seed.recipeId + '_step_0';
        const alarmErrors = [];
        const onPageError = (event) => alarmErrors.push(String(event.message || event.error || 'pageerror'));
        window.addEventListener('error', onPageError);
        document.getElementById('stepTimerBtn-0')?.click();
        await nextFrame();
        const liveTimer = window.activeStepTimers[stepKey];
        if (liveTimer) liveTimer.endTime = Date.now() - 1000;
        await wait(700);
        const doneBtn = document.getElementById('stepTimerBtn-0');
        const doneLabel = (doneBtn?.textContent || '').trim();
        if (doneBtn) doneBtn.click();
        await wait(220);
        window.removeEventListener('error', onPageError);
        if (doneLabel.indexOf('完成') === -1) errors.push('alarm: 完成态文案缺失 实际=' + doneLabel);

        const cardAfterAlarm = document.querySelector('#recipeDetailStepsList .step-liquid-card');
        const levelAfterAlarmClose = cardAfterAlarm
          ? cardAfterAlarm.style.getPropertyValue('--step-level').trim()
          : 'missing';
        const barWrap = document.getElementById('stepTimerBarWrap-0');
        const barWrapHidden = barWrap ? String(barWrap.classList.contains('hidden')) : 'missing';
        window.BentoModal.close(true);
        await wait(320);

        // ---- 2. 食材详情：3 列消耗胶囊 + 原地刷新无幻影 + 跨食材不误跳字 ----
        window.BentoModal.open('ingredientDetail', seed.pantryId);
        await wait(360);
        const group = document.getElementById('ingredientDetailConsumeGroup');
        const consumeButtons = Array.from(group.querySelectorAll('button'));
        const consumeScrollWidth = group.scrollWidth;
        const consumeClientWidth = group.clientWidth;
        const consumeTops = consumeButtons.map((b) => Math.round(b.getBoundingClientRect().top));
        const consumeLabels = consumeButtons.map((b) => (b.textContent || '').trim());

        const stockNode = document.getElementById('ingredientDetailStock');
        const stockBefore = stockNode.textContent.trim();
        document.getElementById('ingredientDetailConsume-100').click();
        await wait(360);
        const popAfterSameItem = stockNode.classList.contains('is-pop');
        const stockAfter = stockNode.textContent.trim();
        const phantomAfterRefresh = document.querySelectorAll('#m4PhantomLayer .m4-phantom').length;
        const stackDepthAfterRefresh = window.BentoModal.modalStack.length;
        if (stockBefore === stockAfter) errors.push('consume: 余量文本未变化 ' + stockBefore);

        window.BentoModal.close(true);
        await wait(320);
        window.BentoModal.open('ingredientDetail', seed.otherId);
        await wait(360);
        const otherStock = document.getElementById('ingredientDetailStock');
        const popAfterOtherItem = otherStock.classList.contains('is-pop');
        const detailVisibleAfterOther = !document
          .getElementById('modalIngredientDetail')
          .classList.contains('hidden');
        window.BentoModal.close(true);
        await wait(320);

        return {
          fillAfterStart, fillAfterReopen, buttonTextAfterReopen, liquidTransition, tickTransition,
          pausedButtonText, doneLabel, alarmErrors, levelAfterAlarmClose, barWrapHidden,
          consumeScrollWidth, consumeClientWidth, consumeTops, consumeLabels,
          phantomAfterRefresh, stackDepthAfterRefresh, popAfterSameItem, popAfterOtherItem,
          detailVisibleAfterOther, stockBefore, stockAfter, errors,
        };
      })()`);

    console.info(`[chromium-safe-area] M4-AC2 实际值 ${JSON.stringify(result)}`);
    expect(result.errors, `M4-AC2 页面内错误：${result.errors.join('; ')}`).toEqual([]);

    const startFill = parseMatrix2d(result.fillAfterStart);
    const reopenFill = parseMatrix2d(result.fillAfterReopen);
    expect(startFill, `启动后液面 transform 无法解析：${result.fillAfterStart}`).not.toBeNull();
    expect(reopenFill, `重开后液面 transform 无法解析：${result.fillAfterReopen}`).not.toBeNull();
    expect(startFill!.d, `启动 1.1s 后液面 scaleY=${startFill!.d} 应 > 0`).toBeGreaterThan(0);
    expect(startFill!.d, `启动 1.1s 后液面 scaleY=${startFill!.d} 应 < 1`).toBeLessThan(1);
    expect(
      reopenFill!.d,
      `重开后液面 scaleY=${reopenFill!.d} 必须回填到接近关闭前 ${startFill!.d}`,
    ).toBeGreaterThan(startFill!.d - 0.02);
    expect(
      result.buttonTextAfterReopen,
      `重开后按钮应回填 MM:SS，实际=${result.buttonTextAfterReopen}`,
    ).toMatch(/\d{1,2}:\d{2}/);
    expect(
      result.pausedButtonText,
      `暂停后按钮应显示「继续 + MM:SS」，实际=${result.pausedButtonText}`,
    ).toContain('继续');
    expect(result.liquidTransition, '液面填充必须过渡 transform').toContain('transform');
    expect(result.liquidTransition, '液面填充不得过渡 bottom 布局属性').not.toContain('bottom');
    expect(result.tickTransition, '刻度线必须过渡 transform/opacity').toContain('transform');
    expect(result.tickTransition, '刻度线严禁过渡 bottom（会触发 Layout 重排）').not.toContain(
      'bottom',
    );
    expect(result.alarmErrors, `关闹铃出现 pageerror：${result.alarmErrors.join('; ')}`).toEqual(
      [],
    );
    expect(
      Number(result.levelAfterAlarmClose),
      `关闹铃后水位应归零，实际=${result.levelAfterAlarmClose}`,
    ).toBe(0);
    expect(result.barWrapHidden, '关闹铃后进度条容器应隐藏').toBe('true');

    expect(result.consumeScrollWidth).toBeLessThanOrEqual(result.consumeClientWidth + 1);
    expect(result.consumeTops.length).toBe(3);
    expect(
      Math.max(...result.consumeTops) - Math.min(...result.consumeTops),
      `3 颗消耗胶囊必须同排单行，top=${result.consumeTops.join(',')}`,
    ).toBeLessThanOrEqual(1);
    expect(result.consumeLabels, '快捷消耗应生成 -100g / -250g / 用完').toEqual([
      '-100g',
      '-250g',
      '用完',
    ]);
    expect(result.phantomAfterRefresh, '同详情原地刷新不得生成退场幻影').toBe(0);
    expect(result.stackDepthAfterRefresh, '原地刷新不得叠加栈层').toBe(1);
    expect(result.popAfterSameItem, '同食材余量变化必须触发 .is-pop 跳字').toBe(true);
    expect(result.popAfterOtherItem, '切换到另一食材不得误触发 .is-pop').toBe(false);
    expect(result.detailVisibleAfterOther).toBe(true);

    await navigate(baseUrl);
  }, 180000);

  it('M5-AC2 滚筒跳字真值变化 · 同值零闪烁 · reduce 降级 · morph 源命中', async () => {
    if (!requireRuntime()) return;

    await setDeviceMetrics(360, 800, true, 2);

    interface RollerProbe {
      rolling: number;
      prev: string;
      text: string;
    }
    interface MotionProbe {
      lightStable: RollerProbe[];
      lightChanged: RollerProbe[];
      lightSettled: RollerProbe[];
      textAfterSettle: string[];
      heroSlotStates: string[];
      errors: string[];
    }

    const motion = await chrome!.ws.evaluate<MotionProbe>(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const errors = [];
        const realFetch = window.fetch.bind(window);
        const buildDto = ${M5_HOME_DTO_BUILDER};
        const payload = buildDto(3, 4);
        window.fetch = async (input, init) => {
          const url = typeof input === 'string' ? input : (input && input.url) || '';
          if (url.indexOf('/dashboard') >= 0) {
            return new Response(JSON.stringify({ success: true, data: payload }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return realFetch(input, init);
        };
        const probe = (bindings) =>
          bindings.map((binding) => {
            const host = document.querySelector('[data-binding="' + binding + '"]');
            if (!host) {
              errors.push('缺少宿主 ' + binding);
              return { rolling: -1, prev: '', text: '' };
            }
            const nums = Array.from(host.querySelectorAll('.home-roller-num'));
            return {
              rolling: nums.filter((n) => n.classList.contains('is-rolling')).length,
              prev: nums.map((n) => n.getAttribute('data-prev') || '').join('|'),
              text: (host.textContent || '').trim(),
            };
          });
        const bindings = ['weeklyStat-recordedDays', 'inventory-totalIngredients'];
        window.setAppTheme('light');
        await window.DafanDashboardAdapter.loadDashboard();
        await wait(660);

        // ① 同值重刷：sanitize 清空后写回同值，不得误判为变化
        await window.DafanDashboardAdapter.mapDashboard(buildDto(3, 4));
        await wait(40);
        const lightStable = probe(bindings);

        // ② 真值变化：必须起滚，data-prev 记录旧数字
        await window.DafanDashboardAdapter.mapDashboard(buildDto(6, 9, 9));
        const lightChanged = probe(bindings);
        // 生产环境同样必须清场：500ms 后 is-rolling 归零，否则跳字层会常驻
        await wait(700);
        const lightSettled = probe(bindings);
        const changedText = lightChanged.map((r) => r.text);
        const settledText = lightSettled.map((r) => r.text);

        const heroSlotStates = Array.from(
          document.querySelectorAll('#homeHeroMeal .home-hero-slot[data-hero-slot]'),
        ).map((slot) => slot.dataset.heroSlot + ':' + slot.classList.contains('is-current'));

        return {
          lightStable,
          lightChanged,
          lightSettled,
          textAfterSettle: changedText.concat(settledText),
          heroSlotStates,
          errors,
        };
      })()`);
    console.info(`[chromium-safe-area] M5-AC2 motion ${JSON.stringify(motion)}`);
    expect(motion.errors).toEqual([]);

    // ① 同值重刷零闪烁，textContent 恒定
    expect(motion.lightStable[0]!.rolling, '同值重刷不得触发滚筒').toBe(0);
    expect(motion.lightStable[0]!.text).toBe('3/7 天');
    expect(motion.lightStable[1]!.rolling, '同值重刷不得触发滚筒').toBe(0);
    expect(motion.lightStable[1]!.text).toBe('12');

    // ② 真值变化起滚 + 旧值落 data-prev + 文本恒为新值
    expect(motion.lightChanged[0]!.rolling, '真值变化必须起滚').toBe(1);
    expect(motion.lightChanged[0]!.prev, 'data-prev 必须承载旧数字').toContain('3');
    expect(motion.lightChanged[0]!.text).toBe('6/7 天');
    // 库存读数同样是纯数字滚筒：真值变了就必须一起起滚，不能只验周统计
    expect(motion.lightChanged[1]!.text).toBe('9');
    expect(motion.lightChanged[1]!.prev, '库存 data-prev 必须是旧值 12').toContain('12');
    expect(motion.lightChanged[1]!.rolling, '库存真值变化必须起滚').toBe(1);
    // 动画结束必须清场
    expect(motion.lightSettled[0]!.rolling, '落定后不得残留 is-rolling').toBe(0);
    expect(motion.lightSettled[1]!.rolling, '落定后不得残留 is-rolling').toBe(0);
    expect(motion.textAfterSettle).toEqual(['6/7 天', '9', '6/7 天', '9']);

    // Hero 当前餐次唯一高亮
    expect(motion.heroSlotStates.filter((s) => s.endsWith(':true'))).toHaveLength(1);

    // ③ prefers-reduced-motion：滚筒/绿芽/氛围过渡全部静态降级
    await chrome!.ws.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    await navigate(baseUrl);
    await installM4RemoteStubs();
    const reduced = await chrome!.ws.evaluate<{
      rolling: number;
      text: string;
      sprout: string;
      transition: string;
      period: string;
    }>(`(async () => {
        const realFetch = window.fetch.bind(window);
        const buildDto = ${M5_HOME_DTO_BUILDER};
        const payload = buildDto(4, 5);
        window.fetch = async (input, init) => {
          const url = typeof input === 'string' ? input : (input && input.url) || '';
          if (url.indexOf('/dashboard') >= 0) {
            return new Response(JSON.stringify({ success: true, data: payload }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return realFetch(input, init);
        };
        await window.DafanDashboardAdapter.loadDashboard();
        await window.DafanDashboardAdapter.mapDashboard(buildDto(7, 8));
        await new Promise((r) => setTimeout(r, 120));
        const host = document.querySelector('[data-binding="weeklyStat-recordedDays"]');
        const card = document.getElementById('homeGreetingCard');
        return {
          rolling: host.querySelectorAll('.home-roller-num.is-rolling').length,
          text: (host.textContent || '').trim(),
          sprout: getComputedStyle(card.querySelector('.home-sprout')).animationName,
          transition: getComputedStyle(card).transitionDuration,
          period: card.getAttribute('data-home-period') || '',
        };
      })()`);
    console.info(`[chromium-safe-area] M5-AC2 reduced ${JSON.stringify(reduced)}`);
    expect(reduced.rolling, 'reduce 下不得触发滚筒位移').toBe(0);
    expect(reduced.text, 'reduce 下必须直出精确文案').toBe('7/7 天');
    expect(reduced.sprout, 'reduce 下绿芽摆动必须停用').toBe('none');
    // 全局降级契约把过渡压到 0.01ms（计算值 1e-05s，逗号列表可能多项）：
    // 必须逐项换算，parseFloat 只读第一项会放过后面的正常时长项。
    const transitionDurations = reduced.transition
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) =>
        part.endsWith('ms') ? Number.parseFloat(part) / 1000 : Number.parseFloat(part),
      );
    expect(transitionDurations.length, 'reduce 下过渡必须仍有声明').toBeGreaterThan(0);
    for (const duration of transitionDurations) {
      expect(
        duration,
        `reduce 下氛围过渡=${reduced.transition} 每一项都必须归零级`,
      ).toBeLessThanOrEqual(0.001);
    }
    expect(['morning', 'noon', 'dusk', 'night']).toContain(reduced.period);

    // ④ 恢复默认媒体特性 + 深色态：morph 源全部命中、零溢出、书签唯一
    await chrome!.ws.send('Emulation.setEmulatedMedia', { features: [] });
    await navigate(baseUrl);
    await installM4RemoteStubs();
    const morphResult = await chrome!.ws.evaluate<{
      recipeCardLip: boolean;
      calendarLip: boolean;
      expiringLip: boolean;
      quickLip: boolean;
      recipeCardMorph: boolean;
      calendarMorph: boolean;
      recipeMorphMatchesClick: boolean;
      calendarMorphMatchesClick: boolean;
      darkOverflowDocument: number;
      darkRibbon: number;
      darkBoardCount: number;
      darkEmoji: string;
      darkButtons: Array<{ label: string; whiteSpace: string; overflow: number }>;
      errors: string[];
    }>(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const errors = [];
        const realFetch = window.fetch.bind(window);
        const buildDto = ${M5_HOME_DTO_BUILDER};
        const payload = buildDto(3, 4);
        window.fetch = async (input, init) => {
          const url = typeof input === 'string' ? input : (input && input.url) || '';
          if (url.indexOf('/dashboard') >= 0) {
            return new Response(JSON.stringify({ success: true, data: payload }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return realFetch(input, init);
        };
        // 夹具：把 6 个推荐菜谱写进本地缓存，保证详情弹窗可打开
        const recipes = window.BentoService.recipes.getAll();
        for (let i = 0; i < 6; i += 1) {
          const seed = {
            id: 'm5-recipe-' + i,
            name: '首页推荐菜谱' + i,
            category: '快手家常',
            icon: '🥘',
            cookTimeMinutes: 15,
            difficulty: '简单',
            calories: 300,
            favorite: false,
            ingredients: [{ name: '鸡蛋', amount: '2 个', ingredientId: null }],
            steps: [{ title: '翻炒', desc: '快速翻炒。', timerMinutes: 2 }],
            version: 1,
          };
          const idx = recipes.findIndex((r) => r.id === seed.id);
          if (idx >= 0) recipes[idx] = seed; else recipes.unshift(seed);
        }
        window.setAppTheme('light');
        await window.DafanDashboardAdapter.loadDashboard();
        await wait(660);

        const card = document.querySelector('#page-home .recommend-card:not([hidden])');
        // 移动端桌面 7 格是 display:none，真正可见的是 mobile-week-row：
        // 必须点可见的那一个（真实用户行为），否则 rect 全 0 会被 morph 合法性过滤拒绝。
        const weekCandidates = [
          document.querySelector('#page-home [data-binding="mobileCalendarDay-0"]'),
          document.querySelector('#page-home [data-binding="calendarDay-0"]'),
        ].filter(Boolean);
        const calendarCell = weekCandidates.find((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 24 && r.height > 24;
        }) || weekCandidates[0];
        const expiringRow = document.querySelector('#page-home [data-binding="expiringIngredient-0"]');
        const quickCard = document.querySelector('#page-home .home-quick-card');
        const recipeCardLip = Boolean(card && card.classList.contains('lip-card'));
        const calendarLip = Boolean(calendarCell && calendarCell.classList.contains('lip-card'));
        const expiringLip = Boolean(expiringRow && expiringRow.classList.contains('lip-card'));
        const quickLip = Boolean(quickCard && quickCard.classList.contains('lip-card'));
        if (!card) errors.push('推荐卡缺失');
        if (!calendarCell) errors.push('周历格缺失');

        let recipeCardMorph = false;
        let recipeMorphMatchesClick = false;
        if (card) {          card.click();
          await wait(380);
          const origin = window.BentoModal.getTop()?.morphOrigin;
          recipeCardMorph = Boolean(origin);
          // 只验「有 origin」会放过指向别处的错误源：必须确认源就是刚点的卡片
          recipeMorphMatchesClick = Boolean(origin && origin.element === card);
          window.BentoModal.close(true);
          await wait(280);
        }
        let calendarMorph = false;
        let calendarMorphMatchesClick = false;
        if (calendarCell) {
          // morphOrigin 合法性过滤要求源卡片与视口有交集：真实用户必须先滚动看到才能点。
          calendarCell.scrollIntoView({ block: 'center' });
          await wait(420);
          calendarCell.click();
          await wait(380);
          const origin = window.BentoModal.getTop()?.morphOrigin;
          calendarMorph = Boolean(origin);
          calendarMorphMatchesClick = Boolean(origin && origin.element === calendarCell);
          window.BentoModal.close(true);
          await wait(280);
        }

        window.setAppTheme('dark');
        await wait(460);
        const page = document.getElementById('page-home');
        const clone = page.cloneNode(true);
        clone.querySelectorAll('.h-24').forEach((el) => el.remove());
        const buttons = Array.from(page.querySelectorAll('button')).map((btn) => ({
          label: (btn.textContent || '').trim().slice(0, 10),
          whiteSpace: getComputedStyle(btn).whiteSpace,
          overflow: btn.scrollWidth - btn.clientWidth,
        }));
        return {
          recipeCardLip,
          calendarLip,
          expiringLip,
          quickLip,
          recipeCardMorph,
          calendarMorph,
          recipeMorphMatchesClick,
          calendarMorphMatchesClick,
          darkOverflowDocument: document.body.scrollWidth - document.documentElement.clientWidth,
          darkRibbon: page.querySelectorAll('.home-hero-ribbon').length,
          darkBoardCount: page.querySelectorAll('[data-home-board]').length,
          darkEmoji: ((clone.textContent || '').match(/\\p{Extended_Pictographic}/gu) || []).join(''),
          darkButtons: buttons.filter((b) => b.whiteSpace !== 'nowrap' || b.overflow > 1),
          errors,
        };
      })()`);
    console.info(`[chromium-safe-area] M5-AC2 morph/dark ${JSON.stringify(morphResult)}`);
    expect(morphResult.errors, `页面内错误：${morphResult.errors.join('; ')}`).toEqual([]);
    expect(morphResult.recipeCardLip, '推荐卡必须挂 .lip-card').toBe(true);
    expect(morphResult.calendarLip, '周历格必须挂 .lip-card').toBe(true);
    expect(morphResult.expiringLip, '临期行必须挂 .lip-card').toBe(true);
    expect(morphResult.quickLip, '快捷入口必须挂 .lip-card').toBe(true);
    expect(morphResult.recipeCardMorph, '点击推荐卡必须命中 morphOrigin').toBe(true);
    expect(
      morphResult.recipeMorphMatchesClick,
      'morphOrigin 必须指向被点击的推荐卡，而不是任意卡片',
    ).toBe(true);
    expect(morphResult.calendarMorph, '点击周历格必须命中 morphOrigin').toBe(true);
    expect(morphResult.calendarMorphMatchesClick, 'morphOrigin 必须指向被点击的周历格').toBe(true);
    expect(morphResult.darkBoardCount).toBe(7);
    expect(morphResult.darkOverflowDocument, '暗色态文档级横向溢出').toBeLessThanOrEqual(1);
    expect(morphResult.darkRibbon, '暗色态黄油书签仍唯一').toBe(1);
    expect(morphResult.darkEmoji, '暗色态零骨架 Emoji').toBe('');
    expect(
      morphResult.darkButtons,
      `暗色态折行按钮=${JSON.stringify(morphResult.darkButtons)}`,
    ).toEqual([]);

    await navigate(baseUrl);
  }, 240000);

  /** 统计全文档重复 ID（出现 >1 次的 id 数量）。 */
  const M4_DUPLICATE_ID_PROBE = `(() => {
    const seen = new Map();
    document.querySelectorAll('[id]').forEach((el) => {
      const id = el.id;
      if (!id) return;
      seen.set(id, (seen.get(id) || 0) + 1);
    });
    let dups = 0;
    const names = [];
    seen.forEach((count, id) => {
      if (count > 1) { dups += 1; if (names.length < 6) names.push(id + '×' + count); }
    });
    return { dups, names };
  })()`;

  it('M4-AC3 流态展开 + 无 ID 幻影退场 + 返回键连按零竞态 + PIN 弹开/急震 + 减动效降级', async () => {
    if (!requireRuntime()) return;

    await setDeviceMetrics(360, 800, true, 2);
    await navigate(baseUrl);
    await installM4RemoteStubs();
    await installBackDecisionProbe();
    await chrome!.ws.evaluate<void>(`window.setAppTheme('light')`);
    await chrome!.ws.evaluate<void>(`new Promise((r) => setTimeout(r, 460))`);
    // 恢复默认（不减弱动效）媒体特性，确保动效分支真实执行
    await chrome!.ws.send('Emulation.setEmulatedMedia', { features: [] });

    interface M4MotionResult {
      morphOriginCaptured: boolean;
      transformAfterOpen: string;
      inlineTransformAfterOpen: string;
      inlineOpacityAfterOpen: string;
      inlineWillChangeAfterOpen: string;
      depthAfterFirstBack: number;
      depthAfterSecondBack: number;
      planPickerHiddenAfterFirst: boolean;
      recipeDetailHiddenAfterSecond: boolean;
      recipeDetailHiddenSync: boolean;
      depthSyncAfterSecond: number;
      phantomCountSync: number;
      phantomPointerEvents: string;
      phantomLayerPointerEvents: string;
      phantomLayerAriaHidden: string;
      phantomLayerInert: boolean;
      phantomLayerOutsideStage: boolean;
      duplicateIdsSync: number;
      duplicateNames: string[];
      phantomDanglingRefs: string;
      phantomCountSettled: number;
      pinInitialIcon: string;
      pinIconAfterOpen: string;
      pinShakeOnInvalid: boolean;
      pinShakeOnWrong: boolean;
      pinHiddenSyncOnSuccess: boolean;
      pinPhantomPresent: boolean;
      pinPhantomUnlockIcon: string;
      pinPhantomPasswordLeak: string;
      pinPhantomInputValues: string;
      pinPhantomDanglingRefs: string;
      pinPhantomCountSettled: number;
      reducedMatchesNow: boolean;
      errors: string[];
    }

    const result = await chrome!.ws.evaluate<M4MotionResult>(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const nextFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const errors = [];

        // ---- 1. 真实点击列表卡片 → 详情流态展开 ----
        const seedRecipe = {
          id: 'm4-morph-recipe',
          name: '流态动效验证菜谱',
          category: '快手家常',
          icon: '🥘',
          cookTimeMinutes: 15,
          difficulty: '简单',
          calories: 260,
          favorite: false,
          ingredients: [{ name: '鸡蛋', amount: '2 个', ingredientId: null }],
          steps: [{ title: '翻炒', desc: '快速翻炒。', timerMinutes: 2 }],
          version: 1
        };
        const recipeList = window.BentoService.recipes.getAll();
        const rIdx = recipeList.findIndex((r) => r.id === seedRecipe.id);
        if (rIdx >= 0) recipeList[rIdx] = seedRecipe; else recipeList.unshift(seedRecipe);
        window.switchPage('recipes');
        await wait(320);
        const card = document.querySelector('#recipesCardGrid .neo-card');
        if (!card) errors.push('morph: 菜谱列表卡片缺失');
        if (card) card.click();
        await wait(340);

        const detailModal = document.getElementById('modalRecipeDetail');
        const dialog = detailModal ? detailModal.querySelector('.modal-dialog') : null;
        const morphOriginCaptured = Boolean(window.BentoModal.getTop()?.morphOrigin);
        const transformAfterOpen = dialog ? getComputedStyle(dialog).transform : 'missing';
        const inlineTransformAfterOpen = dialog ? dialog.style.transform : 'missing';
        const inlineOpacityAfterOpen = dialog ? dialog.style.opacity : 'missing';
        const inlineWillChangeAfterOpen = dialog ? dialog.style.willChange : 'missing';

        // ---- 2. 叠加 planPicker，同一同步帧连按两次返回键 ----
        window.BentoModal.open('planPicker', { targetType: 'recipe', targetId: seedRecipe.id });
        await nextFrame();
        const backHost = window.DafanBackButtonHost;
        const backNow = window.__m4DecideBack;
        if (typeof backNow !== 'function') errors.push('back: 决策器未注入');

        let depthAfterFirstBack = -1;
        let depthAfterSecondBack = -1;
        let planPickerHiddenAfterFirst = false;
        let recipeDetailHiddenAfterSecond = false;
        let recipeDetailHiddenSync = false;
        let depthSyncAfterSecond = -1;
        let phantomCountSync = 0;
        let phantomPointerEvents = 'missing';
        let phantomLayerPointerEvents = 'missing';
        let phantomLayerAriaHidden = 'n/a';
        let phantomLayerInert = false;
        let phantomLayerOutsideStage = false;
        let duplicateIdsSync = -1;
        let duplicateNames = [];
        let phantomDanglingRefs = 'n/a';
        if (typeof backNow === 'function') {
          const act1 = backNow(backHost.getState());
          backHost.perform(act1);
          depthAfterFirstBack = window.BentoModal.modalStack.length;
          planPickerHiddenAfterFirst = document
            .getElementById('modalPlanPicker')
            .classList.contains('hidden');
          // 同一同步帧（无任何 await / rAF）立刻再按第二次
          const act2 = backNow(backHost.getState());
          backHost.perform(act2);
          depthAfterSecondBack = window.BentoModal.modalStack.length;
          depthSyncAfterSecond = window.DafanBackButtonHost.getState().bentoModalDepth;
          recipeDetailHiddenSync = detailModal.classList.contains('hidden');
          recipeDetailHiddenAfterSecond = recipeDetailHiddenSync;
          const layer = document.getElementById('m4PhantomLayer');
          const ghosts = layer ? layer.querySelectorAll('.m4-phantom') : [];
          phantomCountSync = ghosts.length;
          if (ghosts[0]) phantomPointerEvents = getComputedStyle(ghosts[0]).pointerEvents;
          if (layer) {
            phantomLayerPointerEvents = getComputedStyle(layer).pointerEvents;
            phantomLayerAriaHidden = layer.getAttribute('aria-hidden');
            phantomLayerInert = layer.inert === true || layer.hasAttribute('inert');
            phantomLayerOutsideStage = !document.getElementById('appStageShell').contains(layer);
          }
          const dupProbe = ${M4_DUPLICATE_ID_PROBE};
          duplicateIdsSync = dupProbe.dups;
          duplicateNames = dupProbe.names;
          // 引用属性检查：退场幻影里任何 id/for/name/form/list/aria-* 引用都会指向真实 DOM
          // （只扫描幻影克隆体，层自身合法的 id 不算）
          {
            const dangling = [];
            for (const ghostNode of Array.from(
              document.querySelectorAll('#m4PhantomLayer .m4-phantom'),
            )) {
              for (const node of Array.from(ghostNode.querySelectorAll('*')).concat([ghostNode])) {
                for (const attr of [
                  'id',
                  'for',
                  'name',
                  'form',
                  'list',
                  'aria-labelledby',
                  'aria-describedby',
                  'aria-controls',
                  'aria-owns',
                  'aria-activedescendant',
                ]) {
                  if (node.hasAttribute(attr)) dangling.push(attr);
                }
              }
            }
            phantomDanglingRefs = dangling.length === 0 ? 'clean' : 'DIRTY:' + dangling.join(',');
          }
        }

        await wait(420);
        const phantomCountSettled = document.querySelectorAll('#m4PhantomLayer .m4-phantom').length;

        // ---- 3. PIN 锁：初始 lock → 输错急震 → 成功同步关闭 + 无明文幻影弹开 ----
        const pinRoot = document.getElementById('modalPinUnlock');
        const pinBadge = pinRoot.querySelector('.pin-lock-badge');
        const pinInput = document.getElementById('google2PinInput');
        // 静态初始图标（弹窗尚未打开时读取，验证 HTML 默认是闭合 lock）
        const pinInitialIcon =
          (pinBadge.querySelector('[data-dafan-icon]')?.getAttribute('data-dafan-icon') || 'missing');

        const pinAdapter = window.DafanPinAdapter;
        const pinMotion = window.DafanPinMotion;
        if (!pinAdapter || !pinMotion) errors.push('pin: 动效/适配器接口缺失');

        // 拦截 PIN verify：只回成功 token，其余请求原样透传
        const realFetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const url = typeof input === 'string' ? input : (input && input.url) || '';
          if (url.indexOf('/settings/pin/verify') >= 0) {
            return new Response(
              JSON.stringify({
                success: true,
                data: { valid: true, required: true, token: 'm4-pin-token' }
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
          return realFetch(input, init);
        };

        // 记录 popUnlock 被调用时真实弹窗是否仍可见（证明它在 .hidden 之前同步执行）
        let popUnlockSawVisible = false;
        if (pinMotion) {
          const originalPopUnlock = pinMotion.popUnlock;
          pinMotion.popUnlock = function (root) {
            popUnlockSawVisible = Boolean(root && !root.classList.contains('hidden'));
            return originalPopUnlock.call(this, root);
          };
        }

        let pinUnlockPromise = null;
        if (pinAdapter && typeof pinAdapter.ensurePinUnlock === 'function') {
          pinUnlockPromise = pinAdapter.ensurePinUnlock().catch(() => undefined);
        }
        await nextFrame();
        const pinIconAfterOpen =
          pinBadge.querySelector('[data-dafan-icon]')?.getAttribute('data-dafan-icon') || 'missing';

        const submitPinForm = () =>
          document
            .getElementById('google2PinUnlockForm')
            .dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));

        // 格式错误（非 4~8 位数字）：校验分支必须急震
        pinInput.value = '12';
        let pinShakeOnInvalid = false;
        if (typeof window.DafanPinMotion?.shake === 'function') {
          const originalShake = window.DafanPinMotion.shake;
          let shakeCalls = 0;
          window.DafanPinMotion.shake = function (root, input) {
            shakeCalls += 1;
            return originalShake.call(this, root, input);
          };
          submitPinForm();
          pinShakeOnInvalid = shakeCalls > 0 && pinInput.classList.contains('is-pin-shake');
          window.DafanPinMotion.shake = originalShake;
        }
        await wait(420);

        // 错误 PIN：verify 回 401，适配器 catch 分支必须再次急震且可干净重触发
        window.fetch = async (input, init) => {
          const url = typeof input === 'string' ? input : (input && input.url) || '';
          if (url.indexOf('/settings/pin/verify') >= 0) {
            return new Response(
              JSON.stringify({ success: false, error: { code: 'PIN_INVALID', message: 'PIN 不正确' } }),
              { status: 401, headers: { 'Content-Type': 'application/json' } }
            );
          }
          return realFetch(input, init);
        };
        pinInput.value = '9999';
        let pinShakeOnWrong = false;
        if (typeof window.DafanPinMotion?.shake === 'function') {
          const originalShake = window.DafanPinMotion.shake;
          let shakeCalls = 0;
          window.DafanPinMotion.shake = function (root, input) {
            shakeCalls += 1;
            return originalShake.call(this, root, input);
          };
          submitPinForm();
          await wait(220);
          pinShakeOnWrong = shakeCalls > 0 && pinInput.classList.contains('is-pin-shake');
          window.DafanPinMotion.shake = originalShake;
        }
        await wait(400);

        // 恢复成功响应，走真实 finishPinUnlock 链路（popUnlock → closePinUnlockDialog 同步）
        window.fetch = async (input, init) => {
          const url = typeof input === 'string' ? input : (input && input.url) || '';
          if (url.indexOf('/settings/pin/verify') >= 0) {
            return new Response(
              JSON.stringify({
                success: true,
                data: { valid: true, required: true, token: 'm4-pin-token' }
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
          return realFetch(input, init);
        };
        pinInput.value = '2468';
        let pinHiddenSyncOnSuccess = false;
        let pinPhantomPresent = false;
        let pinPhantomUnlockIcon = 'n/a';
        let pinPhantomPasswordLeak = 'n/a';
        let pinPhantomInputValues = 'n/a';
        let pinPhantomDanglingRefs = 'n/a';
        let pinPhantomCountSettled = 0;
        if (pinUnlockPromise) {
          submitPinForm();
          await wait(160);
          pinHiddenSyncOnSuccess =
            pinRoot.classList.contains('hidden') && popUnlockSawVisible === true;
          const pinGhosts = document.querySelectorAll('#m4PhantomLayer .m4-phantom');
          pinPhantomPresent = pinGhosts.length > 0;
          if (pinGhosts.length > 0) {
            const ghostNode = pinGhosts[pinGhosts.length - 1];
            const ghostBadge = ghostNode.querySelector('.pin-lock-badge [data-dafan-icon]');
            pinPhantomUnlockIcon = ghostBadge ? ghostBadge.getAttribute('data-dafan-icon') : 'missing';
            const values = Array.from(ghostNode.querySelectorAll('input, textarea'))
              .map((node) => node.value)
              .join('|');
            pinPhantomInputValues = values === '' ? 'empty' : 'LEAK:' + values;
            // 元信息泄漏面：aria-label / title / placeholder / dataset 也可能带出明文或敏感上下文
            const metaValues = Array.from(ghostNode.querySelectorAll('*'))
              .concat([ghostNode])
              .map((node) =>
                [
                  node.getAttribute('aria-label') || '',
                  node.getAttribute('title') || '',
                  node.getAttribute('placeholder') || '',
                  node.getAttribute('value') || '',
                  node.getAttribute('data-value') || '',
                ].join('|'),
              )
              .join('|');
            // 引用型属性残留：克隆体若有 id/for/name/form/list/aria-* 引用，
            // 会指向真实 DOM 造成重复 ID 或读屏串联。
            const dangling = [];
            for (const node of Array.from(ghostNode.querySelectorAll('*')).concat([ghostNode])) {
              for (const attr of [
                'id',
                'for',
                'name',
                'form',
                'list',
                'aria-labelledby',
                'aria-describedby',
                'aria-controls',
                'aria-owns',
                'aria-activedescendant',
              ]) {
                if (node.hasAttribute(attr)) dangling.push(attr);
              }
            }
            pinPhantomDanglingRefs = dangling.length === 0 ? 'clean' : 'DIRTY:' + dangling.join(',');
            const haystack =
              (ghostNode.textContent || '') + '|' + values + '|' + metaValues;
            pinPhantomPasswordLeak = /2468|9999/.test(haystack) ? 'LEAK' : 'none';
          }
          await wait(520);
          pinPhantomCountSettled = document.querySelectorAll('#m4PhantomLayer .m4-phantom').length;
        }
        window.fetch = realFetch;
        await pinUnlockPromise;
        await wait(120);

        // ---- 4. 减动效门控：同一守卫函数在 reduce 下必须为 true（真实 reduce 由 Node 侧模拟） ----
        const reducedMatchesNow = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

        return {
          morphOriginCaptured, transformAfterOpen, inlineTransformAfterOpen, inlineOpacityAfterOpen,
          inlineWillChangeAfterOpen, depthAfterFirstBack, depthAfterSecondBack,
          planPickerHiddenAfterFirst, recipeDetailHiddenAfterSecond, recipeDetailHiddenSync,
          depthSyncAfterSecond, phantomCountSync, phantomPointerEvents, phantomLayerPointerEvents,
          phantomLayerAriaHidden, phantomLayerInert, phantomLayerOutsideStage,
          duplicateIdsSync, duplicateNames, phantomDanglingRefs, phantomCountSettled,
          pinInitialIcon, pinIconAfterOpen, pinShakeOnInvalid, pinShakeOnWrong,
          pinHiddenSyncOnSuccess, pinPhantomPresent, pinPhantomUnlockIcon,
          pinPhantomPasswordLeak, pinPhantomInputValues, pinPhantomDanglingRefs,
          pinPhantomCountSettled,
          reducedMatchesNow,
          errors,
        };
      })()`);

    console.info(`[chromium-safe-area] M4-AC3 实际值 ${JSON.stringify(result)}`);
    expect(result.errors, `M4-AC3 页面内错误：${result.errors.join('; ')}`).toEqual([]);

    // 流态展开：捕获到源卡片 + 动画结束后 .modal-dialog 零内联残留
    expect(result.morphOriginCaptured, '从列表卡片打开详情必须捕获到 morphOrigin').toBe(true);
    expect(result.transformAfterOpen, '动画结束后 dialog 常态 transform 必须为 none').toBe('none');
    expect(result.inlineTransformAfterOpen, '动画结束后不得残留内联 transform').toBe('');
    expect(result.inlineOpacityAfterOpen, '动画结束后不得残留内联 opacity').toBe('');
    expect(result.inlineWillChangeAfterOpen, '动画结束后不得残留内联 will-change').toBe('');

    // 11 级返回键连按：两次都必须在同一同步栈内完成出栈与 .hidden
    expect(result.depthAfterFirstBack, '第 1 次返回后栈深应为 1').toBe(1);
    expect(result.planPickerHiddenAfterFirst, '第 1 次返回必须同步隐藏 planPicker').toBe(true);
    expect(result.depthAfterSecondBack, '第 2 次返回后栈深应同步为 0').toBe(0);
    expect(result.depthSyncAfterSecond, '返回键宿主状态必须同步为 0').toBe(0);
    expect(result.recipeDetailHiddenSync, '第 2 次返回必须同步加上 .hidden').toBe(true);
    expect(result.recipeDetailHiddenAfterSecond).toBe(true);

    // 无 ID 幻影退场 + 层自身无交互/无读屏
    expect(result.phantomCountSync, '同步帧内应存在 1 层退场幻影').toBe(1);
    expect(result.phantomPointerEvents, '幻影必须 pointer-events: none').toBe('none');
    expect(result.phantomLayerPointerEvents, '幻影层必须 pointer-events: none').toBe('none');
    expect(result.phantomLayerAriaHidden, '幻影层必须 aria-hidden="true"').toBe('true');
    expect(result.phantomLayerInert, '幻影层必须 inert').toBe(true);
    expect(result.phantomLayerOutsideStage, '幻影层必须在 #appStageShell 之外').toBe(true);
    expect(
      result.duplicateIdsSync,
      `幻影退场期间全文档重复 ID 必须为 0，实际重复：${result.duplicateNames.join(',')}`,
    ).toBe(0);
    expect(result.phantomDanglingRefs, '幻影退场期间不得残留指向真实 DOM 的引用属性').toBe('clean');
    expect(result.phantomCountSettled, '动画结束后幻影层必须清空').toBe(0);

    // PIN：初始闭合 lock → 输错急震 → 成功同步关闭 + 无明文幻影锁扣弹开
    expect(result.pinInitialIcon, '#modalPinUnlock 静态初始图标必须是 lock').toBe('lock');
    expect(result.pinIconAfterOpen, 'ensurePinUnlock 打开时应复位为 lock').toBe('lock');
    expect(result.pinShakeOnInvalid, '非 4~8 位数字提交必须触发水平急震').toBe(true);
    expect(result.pinShakeOnWrong, 'PIN 错误必须再次触发水平急震').toBe(true);
    expect(
      result.pinHiddenSyncOnSuccess,
      '解锁成功必须同步 .hidden，且 popUnlock 在隐藏前执行',
    ).toBe(true);
    expect(result.pinPhantomPresent, '解锁成功应生成锁扣弹开幻影').toBe(true);
    expect(result.pinPhantomUnlockIcon, '幻影锁扣必须切换为 unlock').toBe('unlock');
    expect(result.pinPhantomInputValues, '幻影内输入框必须全部为空').toBe('empty');
    expect(result.pinPhantomPasswordLeak, '幻影内绝不得残留 PIN 明文').toBe('none');
    expect(
      result.pinPhantomDanglingRefs,
      '幻影克隆不得残留 id/for/name/form/list/aria-* 引用属性',
    ).toBe('clean');
    expect(result.pinPhantomCountSettled, '锁扣动画结束后幻影必须清空').toBe(0);

    // 默认媒体特性下 reduce 必须为 false（证明上面的动效分支真实执行而非被降级）
    expect(result.reducedMatchesNow, '默认环境不应处于 prefers-reduced-motion').toBe(false);

    // ---- 减动效：关闭详情不得生成任何幻影克隆 ----
    await chrome!.ws.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    await navigate(baseUrl);
    await installM4RemoteStubs();
    await installBackDecisionProbe();
    const reducedResult = await chrome!.ws.evaluate<{
      reduced: boolean;
      morphOrigin: boolean;
      phantomOnClose: number;
      hiddenSync: boolean;
      depth: number;
    }>(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const seed = {
          id: 'm4-reduced-recipe',
          name: '减动效验证菜谱',
          category: '快手家常',
          icon: '🥘',
          cookTimeMinutes: 10,
          difficulty: '简单',
          calories: 200,
          favorite: false,
          ingredients: [],
          steps: [{ title: '快炒', desc: '快速翻炒。', timerMinutes: 1 }],
          version: 1
        };
        const list = window.BentoService.recipes.getAll();
        const idx = list.findIndex((r) => r.id === seed.id);
        if (idx >= 0) list[idx] = seed; else list.unshift(seed);
        window.BentoModal.open('recipeDetail', seed.id);
        await wait(90);
        const morphOrigin = Boolean(window.BentoModal.getTop()?.morphOrigin);
        window.BentoModal.close(true);
        const phantomOnClose = document.querySelectorAll('#m4PhantomLayer *').length;
        const hiddenSync = document.getElementById('modalRecipeDetail').classList.contains('hidden');
        const depth = window.BentoModal.modalStack.length;
        await wait(420);
        return {
          reduced: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
          morphOrigin,
          phantomOnClose,
          hiddenSync,
          depth,
        };
      })()`);

    console.info(`[chromium-safe-area] M4-AC3 减动效实际值 ${JSON.stringify(reducedResult)}`);
    expect(reducedResult.reduced, 'reduce 媒体特性应生效').toBe(true);
    expect(reducedResult.morphOrigin, 'reduce 下不得捕获 morphOrigin').toBe(false);
    expect(reducedResult.phantomOnClose, 'reduce 下关闭详情不得生成幻影克隆').toBe(0);
    expect(reducedResult.hiddenSync, 'reduce 下仍必须同步 .hidden').toBe(true);
    expect(reducedResult.depth, 'reduce 下仍必须同步出栈').toBe(0);

    await chrome!.ws.send('Emulation.setEmulatedMedia', { features: [] });
    await navigate(baseUrl);
  }, 200000);

  interface M4Ac4Result {
    addRequestName: string | null;
    addRequestAmount: string | null;
    shoppingNames: string[];
    shoppingQuantity: number | null;
    shoppingUnit: string | null;
    detailClosedAfterAdd: boolean;
    stockBefore: string;
    stockAfterSave: string;
    versionBeforeEdit: number | null;
    versionAfterSave: number | null;
    formClosedAfterSave: boolean;
    consumeVersion: number | null;
    consumeStatus: number | null;
    conflictCount: number;
    stockAfterConsume: string;
    detailVisibleAfterConsume: boolean;
    ingredientNameAfterEmit: string;
    recipeNameAfterEmit: string;
    topAfterEmit: string;
    favIconBefore: string | null;
    favIconAfter: string | null;
    favSvgMounted: boolean;
    favSvgFill: boolean;
    favPressed: string | null;
    storeVersionAfterFav: number | null;
    storeNameAfterSave: string;
    storeVersionAfterSave: number | null;
    recipeFavIcon: string | null;
    recipeFavSvgMounted: boolean;
    recipeFavPressed: string | null;
    channelSheetVisible: boolean;
    channelCardCount: number;
    secondCardKeepsM4Card: boolean;
    secondCardSelected: boolean;
    firstCardDeselected: boolean;
    secondCardBorderWidth: number;
    fridgeSvgMounted: boolean;
    comboboxOpen: boolean;
    recipeChipOk: boolean;
    recipeChipMuted: boolean;
    darkChipColor: string;
    darkChipBackground: string;
    darkChipContrast: number;
    errors: string[];
  }

  it('M4-AC4 真实适配器联动：加入清单 / 编辑返回版本递增 / 收藏 SVG / 渠道卡与空态', async () => {
    if (!requireRuntime()) return;

    await setDeviceMetrics(360, 800, true, 2);
    await navigate(baseUrl);
    await chrome!.ws.evaluate<void>(`window.setAppTheme('light')`);
    await chrome!.ws.evaluate<void>(`new Promise((r) => setTimeout(r, 460))`);
    const installed = await chrome!.ws.evaluate<boolean>(M4_AC4_INSTALL_MOCK);
    expect(installed, 'M4-AC4 fetch 契约夹具安装失败').toBe(true);
    await chrome!.ws.evaluate<void>(`window.__m4Ac4.reload()`);
    await chrome!.ws.evaluate<void>(`new Promise((r) => setTimeout(r, 320))`);

    const result = await chrome!.ws.evaluate<M4Ac4Result>(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const errors = [];
        const mock = window.__m4Ac4;
        const requests = mock.state.requests;
        const hidden = (id) => {
          const el = document.getElementById(id);
          return !el || el.classList.contains('hidden');
        };
        const frameOf = (name) =>
          window.BentoModal.modalStack.find((entry) => entry.name === name) || null;

        // ---- 1. 食材详情底栏「加入清单」：对象入参必须归一为真实 ID ----
        window.BentoModal.closeAll();
        await wait(160);
        window.BentoModal.open('ingredientDetail', 'm4-ac4-pantry');
        await wait(460);
        const addMark = requests.length;
        const addButton = document.querySelector(
          '#modalIngredientDetail .m4-detail-foot .lip-btn-primary',
        );
        if (!addButton) errors.push('addToShopping: 底栏「加入清单」按钮缺失');
        if (addButton) addButton.click();
        await wait(680);
        const addRequest = requests
          .slice(addMark)
          .find(
            (entry) => entry.method === 'POST' && entry.path.endsWith('/items'),
          );
        const shoppingItems = window.BentoService.shopping.getAll();
        const shoppingFirst = shoppingItems[0] || null;

        // ---- 2. 编辑保存返回 → 快捷消耗版本递增 + 叠栈不跨层污染 ----
        window.BentoModal.open('ingredientDetail', 'm4-ac4-pantry');
        await wait(460);
        const stockBefore = document.getElementById('ingredientDetailStock').textContent.trim();
        const versionBeforeEdit = frameOf('ingredientDetail')?.payload?.version ?? null;
        document.getElementById('btnEditIngredientDetail').click();
        await wait(320);
        if (hidden('modalIngredientForm')) errors.push('ingredientForm: 编辑弹窗未打开');
        document.getElementById('formIngStockNum').value = '600';
        document
          .querySelector('#modalIngredientForm form')
          .dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
        await wait(900);
        const stockAfterSave = document.getElementById('ingredientDetailStock').textContent.trim();
        const versionAfterSave = frameOf('ingredientDetail')?.payload?.version ?? null;
        const formClosedAfterSave = hidden('modalIngredientForm');
        const consumeMark = requests.length;
        document.getElementById('ingredientDetailConsume-100').click();
        await wait(1100);
        const consumeRequest = requests
          .slice(consumeMark)
          .find((entry) => entry.method === 'POST' && entry.path.endsWith('/consume'));
        const conflictCount = requests.filter(
          (entry) =>
            entry.method === 'POST' && entry.path.endsWith('/consume') && entry.status === 409,
        ).length;
        const stockAfterConsume = document.getElementById('ingredientDetailStock').textContent.trim();
        const detailVisibleAfterConsume = !hidden('modalIngredientDetail');

        // 叠开菜谱详情后触发 pantry:changed：食材详情必须仍渲染食材自己
        window.BentoModal.open('recipeDetail', 'm4-ac4-recipe');
        await wait(520);
        window.BentoBus.emit('pantry:changed');
        await wait(220);
        const ingredientNameAfterEmit = document
          .getElementById('ingredientDetailName')
          .textContent.trim();
        const recipeNameAfterEmit = document.getElementById('recipeDetailName').textContent.trim();
        const topAfterEmit = window.BentoModal.getTop()?.name || 'none';
        window.BentoModal.closeAll();
        await wait(240);

        // ---- 3. 店铺/菜谱详情顶栏收藏 SVG 与 storeForm 返回刷新 ----
        window.BentoModal.open('storeDetail', 'm4-ac4-store');
        await wait(520);
        const favIconBefore = document
          .getElementById('storeDetailFavIcon')
          .getAttribute('data-dafan-icon');
        document.getElementById('btnStoreDetailFav').click();
        await wait(700);
        const favIconNode = document.getElementById('storeDetailFavIcon');
        const favIconAfter = favIconNode.getAttribute('data-dafan-icon');
        const favSvgNode = favIconNode.querySelector('svg');
        const favSvgMounted = !!favSvgNode;
        const favSvgFill = favSvgNode
          ? favSvgNode.innerHTML.indexOf('fill="currentColor"') >= 0
          : false;
        const favPressed = document
          .getElementById('btnStoreDetailFav')
          .getAttribute('aria-pressed');
        const storeVersionAfterFav = frameOf('storeDetail')?.payload?.version ?? null;
        document.getElementById('btnEditStoreDetail').click();
        await wait(420);
        if (hidden('modalStoreForm')) errors.push('storeForm: 编辑弹窗未打开');
        document.getElementById('formStoreName').value = '巷口汤铺·新店';
        document
          .querySelector('#modalStoreForm form')
          .dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
        await wait(980);
        const storeNameAfterSave = document.getElementById('storeDetailName').textContent.trim();
        const storeVersionAfterSave = frameOf('storeDetail')?.payload?.version ?? null;

        window.BentoModal.closeAll();
        await wait(240);
        window.BentoModal.open('recipeDetail', 'm4-ac4-recipe');
        await wait(520);
        document.getElementById('btnRecipeDetailFav').click();
        await wait(700);
        const recipeFavIcon = document
          .getElementById('recipeDetailFavIcon')
          .getAttribute('data-dafan-icon');
        const recipeFavSvgMounted = !!document.querySelector('#recipeDetailFavIcon svg');
        const recipeFavPressed = document
          .getElementById('btnRecipeDetailFav')
          .getAttribute('aria-pressed');
        window.BentoModal.closeAll();
        await wait(240);
        // ---- 4a. 渠道确认底页：切换后必须保留 .m4-card ----
        window.BentoModal.openChannelConfirmSheet('m4-ac4-plan');
        await wait(420);
        const channelSheetVisible = !hidden('sheetChannelConfirm');
        const cards = Array.from(
          document.querySelectorAll('#channelConfirmOptions .channel-option-card'),
        );
        const channelCardCount = cards.length;
        if (cards[1]) cards[1].click();
        await wait(180);
        const secondCardKeepsM4Card = cards[1] ? cards[1].classList.contains('m4-card') : false;
        const secondCardSelected = cards[1] ? cards[1].classList.contains('is-selected') : false;
        const firstCardDeselected = cards[0] ? !cards[0].classList.contains('is-selected') : false;
        const secondCardBorderWidth = cards[1]
          ? parseFloat(getComputedStyle(cards[1]).borderTopWidth) || 0
          : 0;
        window.BentoModal.closeAll();
        await wait(240);

        // ---- 4b. 空冰箱配菜 SVG + 排餐下拉自烹徽标 + 深色 chip 对比度 ----
        window.BentoService.pantry.data = [];
        window.BentoModal.open('pantryRecommend');
        await wait(720);
        const fridgeSlot = document.querySelector(
          '#pantryRecommendContent [data-dafan-icon="fridge"]',
        );
        const fridgeSvgMounted = !!fridgeSlot && !!fridgeSlot.querySelector('svg');
        window.BentoModal.closeAll();
        await wait(240);

        window.BentoModal.open('planPicker', {
          targetType: 'recipe',
          targetId: 'm4-ac4-recipe',
        });
        await wait(440);
        document.getElementById('comboboxTriggerBtn').click();
        await wait(300);
        const comboboxOpen = !hidden('comboboxDropdown');
        const rows = Array.from(
          document.querySelectorAll('#comboboxOptionsList .bento-combobox-item'),
        );
        const recipeRows = rows.filter(
          (row) => (row.textContent || '').indexOf('自烹菜谱') >= 0,
        );
        const recipeChipOk =
          recipeRows.length > 0 && recipeRows.every((row) => !!row.querySelector('.m4-chip-ok'));
        const recipeChipMuted = recipeRows.some((row) => !!row.querySelector('.m4-chip-muted'));
        const chip = recipeRows.length ? recipeRows[0].querySelector('.m4-chip-ok') : null;

        window.setAppTheme('dark');
        await wait(700);
        const darkChipColor = chip ? getComputedStyle(chip).color : '';
        const darkChipBackground = chip ? getComputedStyle(chip).backgroundColor : '';
        const darkChipContrast = (() => {
          const parse = (value) => {
            const match = /rgba?\\(([^)]+)\\)/.exec(value || '');
            if (!match) return null;
            const parts = match[1].split(',').map((part) => parseFloat(part.trim()));
            return parts.length >= 3 ? parts.slice(0, 3) : null;
          };
          const lin = (channel) => {
            const value = channel / 255;
            return value <= 0.04045 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4);
          };
          const lum = (rgb) => 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
          const fg = parse(darkChipColor);
          const bg = parse(darkChipBackground);
          if (!fg || !bg) return 0;
          const l1 = lum(fg);
          const l2 = lum(bg);
          return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        })();
        window.setAppTheme('light');
        window.BentoModal.closeAll();
        await wait(420);

        return {
          addRequestName: addRequest && addRequest.body ? addRequest.body.ingredientName : null,
          addRequestAmount:
            addRequest && addRequest.body
              ? addRequest.body.amountText ||
                String(addRequest.body.quantity || '') + String(addRequest.body.unit || '')
              : null,
          shoppingNames: shoppingItems.map((item) => item.name),
          shoppingQuantity: shoppingFirst ? shoppingFirst.quantity : null,
          shoppingUnit: shoppingFirst ? shoppingFirst.unitKey : null,
          detailClosedAfterAdd: hidden('modalIngredientDetail'),
          stockBefore,
          stockAfterSave,
          versionBeforeEdit,
          versionAfterSave,
          formClosedAfterSave,
          consumeVersion:
            consumeRequest && consumeRequest.body ? consumeRequest.body.ingredientVersion : null,
          consumeStatus: consumeRequest ? consumeRequest.status : null,
          conflictCount,
          stockAfterConsume,
          detailVisibleAfterConsume,
          ingredientNameAfterEmit,
          recipeNameAfterEmit,
          topAfterEmit,
          favIconBefore,
          favIconAfter,
          favSvgMounted,
          favSvgFill,
          favPressed,
          storeVersionAfterFav,
          storeNameAfterSave,
          storeVersionAfterSave,
          recipeFavIcon,
          recipeFavSvgMounted,
          recipeFavPressed,
          channelSheetVisible,
          channelCardCount,
          secondCardKeepsM4Card,
          secondCardSelected,
          firstCardDeselected,
          secondCardBorderWidth,
          fridgeSvgMounted,
          comboboxOpen,
          recipeChipOk,
          recipeChipMuted,
          darkChipColor,
          darkChipBackground,
          darkChipContrast,
          errors,
        };
      })()`);

    console.info(`[chromium-safe-area] M4-AC4 实际值 ${JSON.stringify(result)}`);
    expect(result.errors, `M4-AC4 页面内错误：${result.errors.join('; ')}`).toEqual([]);

    // 1. 加入清单：对象入参归一为 ID，真实发出购物清单新增请求，名称不得被污染
    expect(result.addRequestName, '加入清单必须按真实食材名创建购物项').toBe('番茄');
    expect(String(result.addRequestName), '购物项名称不得拼接「手动补货」等污染串').not.toContain(
      '手动补货',
    );
    // 购物项规格：结构化 quantity+unit 直传后端（amountText 仅保留用户原文，标准写法不带）
    expect(
      String(result.addRequestAmount || '').replace('GRAM', 'g'),
      '购物项规格必须为 1g（允许后端枚举写法 1GRAM）',
    ).toBe('1g');
    expect(result.shoppingNames, '缓存应收到纯净食材名条目').toContain('番茄');
    expect(result.shoppingQuantity, '购物项应携带结构化数量 1').toBe(1);
    expect(result.shoppingUnit, '购物项应携带标准单位 GRAM').toBe('GRAM');
    expect(result.detailClosedAfterAdd, '加入清单成功后食材详情必须自动关闭').toBe(true);

    // 2. 编辑返回后余量刷新 + 快捷消耗携带递增版本 + 叠栈不跨层污染
    expect(result.stockBefore, '初始余量应为 500 g').toBe('500 g');
    expect(result.versionBeforeEdit, '初始栈帧版本应为 1').toBe(1);
    expect(result.formClosedAfterSave, '保存成功后食材表单必须关闭').toBe(true);
    expect(result.stockAfterSave, '编辑保存返回后余量应刷新为 600 g').toBe('600 g');
    expect(result.versionAfterSave, '保存返回后栈帧 version 必须递增到 2').toBe(2);
    expect(result.consumeVersion, '快捷消耗必须携带最新版本 2（零 409）').toBe(2);
    expect(result.consumeStatus, '快捷消耗请求必须成功').toBe(200);
    expect(result.conflictCount, '任意一次消耗都不得触发版本冲突').toBe(0);
    expect(result.detailVisibleAfterConsume, '消耗完成后食材详情应仍可见').toBe(true);
    expect(result.stockAfterConsume, '消耗 100g 后余量应刷新为 500 g').toBe('500 g');
    expect(result.topAfterEmit, '叠栈后栈顶必须是菜谱详情').toBe('recipeDetail');
    expect(result.ingredientNameAfterEmit, 'pantry:changed 不得把菜谱对象渲染进食材详情').toBe(
      '番茄',
    );
    expect(result.recipeNameAfterEmit, '菜谱详情自身内容必须正确').toBe('番茄炖牛腩');

    // 3. 收藏 SVG 切换与表单返回刷新
    expect(result.favIconBefore, '店铺详情初始收藏图标必须是 heart').toBe('heart');
    expect(result.favIconAfter, '收藏后图标必须切换为 heart-filled').toBe('heart-filled');
    expect(result.favSvgMounted, '收藏图标必须真实挂载 <svg>').toBe(true);
    expect(result.favSvgFill, 'heart-filled 路径必须带 fill="currentColor"').toBe(true);
    expect(result.favPressed, '收藏按钮 aria-pressed 必须同步为 true').toBe('true');
    expect(result.storeVersionAfterFav, '收藏后店铺栈帧版本必须递增到 2').toBe(2);
    expect(result.storeNameAfterSave, 'storeForm 返回后店名必须立即刷新').toBe('巷口汤铺·新店');
    expect(result.storeVersionAfterSave, 'storeForm 保存后栈帧版本必须递增到 3').toBe(3);
    expect(result.recipeFavIcon, '菜谱收藏后图标必须切换为 heart-filled').toBe('heart-filled');
    expect(result.recipeFavSvgMounted, '菜谱收藏图标必须真实挂载 <svg>').toBe(true);
    expect(result.recipeFavPressed, '菜谱收藏按钮 aria-pressed 必须同步为 true').toBe('true');

    // 4. 渠道确认卡 + 空冰箱 SVG + 排餐下拉徽标 + 深色对比度
    expect(result.channelSheetVisible, '渠道确认底页必须打开').toBe(true);
    expect(result.channelCardCount, '双渠道店铺应渲染 2 张渠道卡').toBe(2);
    expect(result.secondCardKeepsM4Card, '切换选中不得移除 .m4-card').toBe(true);
    expect(result.secondCardSelected, '第 2 张卡必须获得 is-selected').toBe(true);
    expect(result.firstCardDeselected, '第 1 张卡必须取消 is-selected').toBe(true);
    expect(result.secondCardBorderWidth, '选中卡边框宽度必须 > 0').toBeGreaterThan(0);
    expect(result.fridgeSvgMounted, '空冰箱分支必须挂载 fridge SVG').toBe(true);
    expect(result.comboboxOpen, '排餐下拉必须展开').toBe(true);
    expect(result.recipeChipOk, '自烹菜谱项徽标必须为 m4-chip-ok').toBe(true);
    expect(result.recipeChipMuted, '自烹菜谱项不得回落到 m4-chip-muted').toBe(false);
    expect(
      result.darkChipContrast,
      `深色 .m4-chip-ok 对比度 ${result.darkChipContrast.toFixed(2)}（${result.darkChipColor} on ${result.darkChipBackground}）必须 ≥ 4.5:1`,
    ).toBeGreaterThanOrEqual(4.5);

    await navigate(baseUrl);
  }, 240000);
  /** 首页 dashboard 夹具：7 天日历 + 3 餐 + 6 推荐 + 库存/统计，四态齐全。 */
  const M5_HOME_DTO_BUILDER = `(recordedDays, totalMeals, totalIngredients = 12) => ({
    branding: { appName: '搭饭小馆' },
    currentDate: '2026-12-13',
    greetingPeriod: 'morning',
    greetingTitle: '早上好，馆主',
    greetingText: '今天也要好好吃饭呀～',
    tip: '记得记录今天吃过的每一餐。',
    recommendedRecipes: Array.from({ length: 6 }, (_, i) => ({
      id: 'm5-recipe-' + i,
      name: '短标题' + (i + 1),
      imagePath: null,
      category: i === 0 ? null : '快手家常',
      cookingTimeMinutes: 15 + i,
      rating: i === 5 ? null : 4.5,
      tags: ['快手'],
    })),
    todayRecords: [
      { mealType: 'BREAKFAST', label: '早餐', recorded: true, title: '小米粥', status: 'recorded' },
      { mealType: 'LUNCH', label: '午餐', recorded: false, title: null, status: 'empty' },
      { mealType: 'DINNER', label: '晚餐', recorded: false, title: null, status: 'empty' },
    ],
    inventory: {
      totalIngredients,
      expiringSoon: 2,
      insufficient: 1,
      expiringIngredients: [
        { id: 'm5-ing-1', name: '嫩豆腐', expiryDate: '2026-12-15' },
        { id: 'm5-ing-2', name: '菠菜', expiryDate: '2026-12-16' },
      ],
    },
    weeklyStats: {
      recordedDays: recordedDays,
      streakDays: 3,
      totalMeals: totalMeals,
      averageRating: 4.5,
      consumedIngredientCount: 5,
    },
    calendarDays: [
      ['2026-12-07', '一', 7, true, 'recorded'],
      ['2026-12-08', '二', 8, false, 'planned'],
      ['2026-12-09', '三', 9, false, 'recorded'],
      ['2026-12-10', '四', 10, false, 'empty'],
      ['2026-12-11', '五', 11, false, 'empty'],
      ['2026-12-12', '六', 12, false, 'empty'],
      ['2026-12-13', '日', 13, false, 'empty'],
    ].map((row) => ({
      date: row[0],
      weekday: row[1],
      dayOfMonth: row[2],
      isToday: row[3],
      status: row[4],
    })),
  })`;

  /**
   * T-M5-1 首页概览专项：真实 adapter + 360×800 明暗双态契约。
   * 覆盖 AC1（TDZ / 四态 / 数据契约）、AC2（时段氛围）、AC3（书签 / 2×2 / morph 源）、
   * AC4（滚筒跳字 / 减动效降级）。
   */
  it('M5-AC1 首页 7 板块布局 · 时段氛围 · Hero 书签 · 360px 双态零溢出', async () => {
    if (!requireRuntime()) return;

    await setDeviceMetrics(360, 800, true, 2);
    await navigate(baseUrl);
    await installM4RemoteStubs();
    await chrome!.ws.evaluate<void>(`window.setAppTheme('light')`);
    await chrome!.ws.evaluate<void>(`new Promise((r) => setTimeout(r, 460))`);

    const dtoFor = (recordedDays: number, totalMeals: number) => `(() => ({
        branding: { appName: '搭饭小馆' },
        currentDate: '2026-12-13',
        greetingPeriod: 'morning',
        greetingTitle: '早上好，馆主',
        greetingText: '今天也要好好吃饭呀～',
        tip: '记得记录今天吃过的每一餐。',
        recommendedRecipes: Array.from({ length: 6 }, (_, i) => ({
          id: 'm5-recipe-' + i,
          name: '短标题' + (i + 1),
          imagePath: null,
          category: i === 0 ? null : '快手家常',
          cookingTimeMinutes: 15 + i,
          rating: i === 5 ? null : 4.5,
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
            { id: 'm5-ing-1', name: '嫩豆腐', expiryDate: '2026-12-15' },
            { id: 'm5-ing-2', name: '菠菜', expiryDate: '2026-12-16' },
          ],
        },
        weeklyStats: {
          recordedDays: ${recordedDays},
          streakDays: 3,
          totalMeals: ${totalMeals},
          averageRating: 4.5,
          consumedIngredientCount: 5,
        },
        calendarDays: [
          ['2026-12-07', '一', 7, true, 'recorded'],
          ['2026-12-08', '二', 8, false, 'planned'],
          ['2026-12-09', '三', 9, false, 'recorded'],
          ['2026-12-10', '四', 10, false, 'empty'],
          ['2026-12-11', '五', 11, false, 'empty'],
          ['2026-12-12', '六', 12, false, 'empty'],
          ['2026-12-13', '日', 13, false, 'empty'],
        ].map(([date, weekday, dayOfMonth, isToday, status]) => ({
          date: date,
          weekday: weekday,
          dayOfMonth: dayOfMonth,
          isToday: isToday,
          status: status,
        })),
      }))()`;

    interface HomeSnapshot {
      innerWidth: number;
      overflowX: number;
      boards: Array<{ name: string; left: number; right: number }>;
      boardCount: number;
      buttons: Array<{ label: string; whiteSpace: string; overflow: number }>;
      quick: { columns: number; rows: number; minWidth: number; minHeight: number };
      hero: {
        count: number;
        radius: string;
        lip: string;
        ribbon: number;
        ribbonGap: number;
        ribbonFill: string;
        currentSlots: number;
      };
      greeting: {
        period: string;
        label: string;
        bubbleRadius: string;
        bubbleShadow: string;
        bubbleBorder: string;
        bubbleStyle: string;
        bubbleColor: string;
        sprout: string;
        transition: string;
        mascotSvg: boolean;
      };
      week: {
        states: string[];
        nav: Array<{
          w: number;
          h: number;
          svg: boolean;
          aria: string;
          title: string;
          onclick: string;
        }>;
        range: string;
        rangeSingleLine: boolean;
      };
      documentOverflowX: number;
      railScrollable: boolean;
      skeletonEmoji: string;
      coverIconFilters: string[];
      coverIconCount: number;
      coverStraySpanCount: number;
      coverImageFiltered: boolean;
      fontBlack: number;
      oldGlyphs: string;
      themeAttr: string | null;
    }

    const snapshot = (theme: 'light' | 'dark') => `(async () => {
        window.setAppTheme('${theme}');
        await new Promise((r) => setTimeout(r, 460));
        const page = document.getElementById('page-home');
        const boards = Array.from(page.querySelectorAll('[data-home-board]')).map((el) => {
          const r = el.getBoundingClientRect();
          return { name: el.dataset.homeBoard, left: r.left, right: r.right };
        });
        const buttons = Array.from(page.querySelectorAll('button')).map((btn) => ({
          label: (btn.textContent || '').trim().slice(0, 10),
          whiteSpace: getComputedStyle(btn).whiteSpace,
          overflow: btn.scrollWidth - btn.clientWidth,
        }));
        const quickBoxes = Array.from(page.querySelectorAll('.home-quick-card')).map((el) => {
          const r = el.getBoundingClientRect();
          return { top: Math.round(r.top), left: Math.round(r.left), width: r.width, height: r.height };
        });
        const hero = document.getElementById('homeHeroMeal');
        const heroRect = hero.getBoundingClientRect();
        const ribbon = hero.querySelector('.home-hero-ribbon');
        const ribbonSvg = ribbon ? ribbon.querySelector('svg') : null;
        const ribbonRect = ribbon ? ribbon.getBoundingClientRect() : null;
        const card = document.getElementById('homeGreetingCard');
        const bubbleCs = getComputedStyle(card.querySelector('.home-greeting-bubble'));
        const sproutCs = getComputedStyle(card.querySelector('.home-sprout'));
        const weekCells = Array.from(
          page.querySelectorAll('[data-binding="calendarDays"] [data-binding^="calendarDay-"]'),
        );
        const range = document.getElementById('weeklyCalendarRange');
        const clone = page.cloneNode(true);
        clone.querySelectorAll('.h-24').forEach((el) => el.remove());
        // 推荐卡兜底 Emoji 的色相：Windows 下 🥘 自带紫色圆底，必须被压成低饱和暖色，
        // 否则会直接违反「无蓝紫」硬约束。这里读计算滤镜，确保样式真的生效。
        const coverSpans = Array.from(
          page.querySelectorAll('.home-recommend-cover > span.home-recommend-fallback-icon'),
        ).filter((el) => (el.textContent || '').trim() !== '');
        // 封面容器里若出现非兜底 span，说明滤镜选择器可能误伤：必须是 0
        const strayCoverSpans = page.querySelectorAll(
          '.home-recommend-cover > span:not(.home-recommend-fallback-icon)',
        ).length;
        const coverImgFiltered = Array.from(
          page.querySelectorAll('.home-recommend-cover > img'),
        ).some((img) => getComputedStyle(img).filter !== 'none');
        return {
          innerWidth: window.innerWidth,
          overflowX: page.scrollWidth - page.clientWidth,
          boards: boards.filter((b) => b.left < -0.5 || b.right > window.innerWidth + 0.5),
          boardCount: boards.length,
          buttons: buttons.filter((b) => b.whiteSpace !== 'nowrap' || b.overflow > 1),
          quick: {
            columns: new Set(quickBoxes.map((b) => b.left)).size,
            rows: new Set(quickBoxes.map((b) => b.top)).size,
            minWidth: Math.min.apply(null, quickBoxes.map((b) => b.width)),
            minHeight: Math.min.apply(null, quickBoxes.map((b) => b.height)),
          },
          hero: {
            count: page.querySelectorAll('#homeHeroMeal').length,
            radius: getComputedStyle(hero).borderRadius,
            lip: getComputedStyle(hero).boxShadow,
            ribbon: page.querySelectorAll('.home-hero-ribbon').length,
            ribbonGap: heroRect.top - (ribbonRect ? ribbonRect.top : heroRect.top),
            ribbonFill: ribbonSvg ? getComputedStyle(ribbonSvg).fill : '',
            currentSlots: hero.querySelectorAll('.home-hero-slot.is-current').length,
          },
          greeting: {
            period: card.getAttribute('data-home-period') || '',
            label: (card.querySelector('.home-period-label').textContent || '').trim(),
            bubbleRadius: bubbleCs.borderRadius,
            bubbleShadow: bubbleCs.boxShadow,
            bubbleBorder: bubbleCs.borderTopWidth,
            bubbleStyle: bubbleCs.borderTopStyle,
            bubbleColor: bubbleCs.borderTopColor,
            sprout: sproutCs.animationName + '/' + sproutCs.animationDuration,
            transition: getComputedStyle(card).transitionDuration,
            mascotSvg: Boolean(card.querySelector('[data-dafan-illustration="mascot-pip"] svg')),
          },
          week: {
            states: weekCells.map((c) => c.dataset.weekState || ''),
            nav: Array.from(page.querySelectorAll('.home-week-nav .lip-icon-btn')).map((btn) => {
              const r = btn.getBoundingClientRect();
              return {
                w: r.width,
                h: r.height,
                svg: Boolean(btn.querySelector('svg')),
                aria: btn.getAttribute('aria-label') || '',
                title: btn.getAttribute('title') || '',
                onclick: btn.getAttribute('onclick') || '',
              };
            }),
            range: (range.textContent || '').trim(),
            rangeSingleLine:
              range.scrollWidth <= range.clientWidth + 1 &&
              getComputedStyle(range).whiteSpace === 'nowrap',
          },
          skeletonEmoji: ((clone.textContent || '').match(/\\p{Extended_Pictographic}/gu) || []).join(''),
          coverIconFilters: Array.from(new Set(coverSpans.map((el) => getComputedStyle(el).filter))),
          coverIconCount: coverSpans.length,
          coverStraySpanCount: strayCoverSpans,
          coverImageFiltered: coverImgFiltered,
          // 推荐轨道是设计上的横向滑动区（scroll-snap）：页面级零溢出以 body 为准，
          // 轨道自身则必须真的可横向滚动且不撑破页面。
          documentOverflowX: document.body.scrollWidth - document.documentElement.clientWidth,
          railScrollable: (() => {
            const rail = document.querySelector('[data-binding="recommendedRecipes"]');
            if (!rail) return false;
            return rail.scrollWidth > rail.clientWidth && getComputedStyle(rail).overflowX !== 'visible';
          })(),
          fontBlack: Array.from(page.querySelectorAll('*')).filter(
            (el) => getComputedStyle(el).fontWeight === '900',
          ).length,
          oldGlyphs: ['◀', '▶', '💡', '⚡', '🎲', '🧺', '🥫'].filter((g) =>
            (page.textContent || '').includes(g),
          ).join(''),
          themeAttr: document.documentElement.getAttribute('data-theme'),
        };
      })()`;

    const injectDashboard = (dto: string) => `(async () => {
        const realFetch = window.fetch.bind(window);
        const payload = ${dto};
        window.fetch = async (input, init) => {
          const url = typeof input === 'string' ? input : (input && input.url) || '';
          if (url.indexOf('/dashboard') >= 0) {
            return new Response(JSON.stringify({ success: true, data: payload }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return realFetch(input, init);
        };
        try {
          await window.DafanDashboardAdapter.loadDashboard();
          return null;
        } catch (error) {
          return String(error && error.message ? error.message : error);
        }
      })()`;

    const lightError = await chrome!.ws.evaluate<string | null>(injectDashboard(dtoFor(3, 4)));
    const light = await chrome!.ws.evaluate<HomeSnapshot>(snapshot('light'));
    console.info(`[chromium-safe-area] M5-AC1 light ${JSON.stringify(light)}`);
    expect(lightError, `mapDashboard 不得抛 TDZ：${lightError}`).toBeNull();

    // AC1：7 板块 + 四态周历 + 单行周区间
    expect(light.boardCount, '首页必须 7 个板块').toBe(7);
    expect(light.week.states.slice(0, 3)).toEqual(['today', 'planned', 'recorded']);
    expect(light.week.states.slice(3)).toEqual(['normal', 'normal', 'normal', 'normal']);
    expect(light.week.range, `周区间=${light.week.range}`).toMatch(/\d+月\d+日 – \d+月\d+日/);
    expect(light.week.rangeSingleLine, '周区间必须单行不折字').toBe(true);

    // AC1/AC3：360px 零横向溢出、零折字、2×2 快捷入口
    expect(light.innerWidth).toBe(360);
    expect(light.documentOverflowX, '#page-home 不得撑破文档宽度').toBeLessThanOrEqual(1);
    expect(light.railScrollable, '推荐轨道必须自身横向可滑动，不撑破页面').toBe(true);
    expect(light.boards, `越界板块=${JSON.stringify(light.boards)}`).toEqual([]);
    expect(light.buttons, `折行/溢出按钮=${JSON.stringify(light.buttons)}`).toEqual([]);
    expect(light.quick.columns, '快捷入口必须 2 列').toBe(2);
    expect(light.quick.rows, '快捷入口必须 2 行').toBe(2);
    expect(light.quick.minWidth, `双列卡宽=${light.quick.minWidth}`).toBeGreaterThan(140);
    expect(light.quick.minHeight, '快捷入口热区 ≥48px').toBeGreaterThanOrEqual(48);

    // AC3：Hero 28px 圆角 + 4px 下唇 + 唯一黄油书签伸出卡顶 6~11px
    expect(light.hero.count).toBe(1);
    expect(light.hero.radius, `Hero 圆角=${light.hero.radius}`).toBe('28px');
    expect(light.hero.lip, `Hero 下唇=${light.hero.lip}`).toContain('4px');
    expect(light.hero.ribbon, '首页黄油书签必须且仅一处').toBe(1);
    expect(light.hero.ribbonGap, `书签伸出=${light.hero.ribbonGap}px`).toBeGreaterThanOrEqual(6);
    expect(light.hero.ribbonGap, `书签伸出=${light.hero.ribbonGap}px`).toBeLessThanOrEqual(11);
    expect(light.hero.ribbonFill, '书签填色必须是黄油 #F8E098').toBe('rgb(248, 224, 152)');
    expect(light.hero.currentSlots, 'Hero 必须唯一高亮当前餐次').toBe(1);

    // AC2：时段氛围 + 小羊绿芽 + 18px 无下唇气泡
    expect(['morning', 'noon', 'dusk', 'night']).toContain(light.greeting.period);
    expect(light.greeting.label, '时段文案必须就位').not.toBe('');
    expect(light.greeting.bubbleRadius, '气泡 18px 圆角').toBe('18px');
    expect(light.greeting.bubbleShadow, '气泡必须无下唇投影').toBe('none');
    // 浏览器会把 1.5px 描边吸附到设备像素栅格（2x 下实测 1px），只校验区间与存在性
    expect(
      Number.parseFloat(light.greeting.bubbleBorder),
      `气泡边框=${light.greeting.bubbleBorder} 必须为 1~1.5px 实线`,
    ).toBeGreaterThanOrEqual(1);
    expect(Number.parseFloat(light.greeting.bubbleBorder)).toBeLessThanOrEqual(1.5);
    // 区间断言只能证明宽度：实线/描边色必须单独校验，否则虚线或无色也会通过
    expect(light.greeting.bubbleStyle, '气泡边框必须是实线 solid').toBe('solid');
    expect(
      light.greeting.bubbleColor,
      `气泡描边色=${light.greeting.bubbleColor} 必须是 lip 描边`,
    ).not.toBe('rgba(0, 0, 0, 0)');
    expect(light.greeting.mascotSvg, '小羊吉祥物必须挂载 SVG').toBe(true);
    expect(light.greeting.sprout, `绿芽动画=${light.greeting.sprout}`).toBe(
      'home-sprout-sway/3.2s',
    );
    expect(light.greeting.transition, `氛围过渡=${light.greeting.transition}`).toBe('0.6s');

    // 覆写四/二：零骨架 Emoji、零 900 字重、零旧箭头
    expect(light.skeletonEmoji, `残留骨架 Emoji：${light.skeletonEmoji}`).toBe('');
    expect(light.fontBlack, '首页禁止 font-weight 900').toBe(0);
    expect(light.oldGlyphs, `残留旧骨架字形：${light.oldGlyphs}`).toBe('');

    // 推荐卡兜底图标必须去色：Windows 的 🥘/🍳 自带紫色圆底，属于「无蓝紫」禁令的红线。
    expect(light.coverIconCount, '6 张推荐卡都必须有兜底分类图标').toBe(6);
    for (const filter of light.coverIconFilters) {
      expect(filter, `封面图标滤镜=${filter} 必须含 grayscale`).toContain('grayscale');
    }
    expect(light.coverImageFiltered, '受控上传封面 <img> 不得被去色').toBe(false);
    expect(light.coverStraySpanCount, '封面内的非兜底 span 不得混入').toBe(0);

    // 暗色快照：同一套滤镜会把图标压黑，必须有独立的暗色覆盖且同样是去色的
    const dark = await chrome!.ws.evaluate<HomeSnapshot>(snapshot('dark'));
    console.info(`[chromium-safe-area] M5-AC1 dark ${JSON.stringify(dark)}`);
    expect(dark.themeAttr).toBe('dark');
    expect(dark.boardCount, '暗色态首页必须 7 个板块').toBe(7);
    expect(dark.documentOverflowX, '暗色态不得撑破文档宽度').toBeLessThanOrEqual(1);
    expect(dark.buttons, `暗色态折行/溢出按钮=${JSON.stringify(dark.buttons)}`).toEqual([]);
    expect(dark.hero.ribbon, '暗色态黄油书签仍唯一').toBe(1);
    expect(dark.quick.columns, '暗色态快捷入口仍 2 列').toBe(2);
    expect(dark.skeletonEmoji, `暗色态残留骨架 Emoji：${dark.skeletonEmoji}`).toBe('');
    expect(dark.fontBlack, '暗色态禁止 font-weight 900').toBe(0);
    expect(dark.greeting.bubbleStyle, `暗色态气泡边框=${dark.greeting.bubbleStyle} 必须实线`).toBe(
      'solid',
    );
    for (const filter of dark.coverIconFilters) {
      expect(filter, `暗色封面图标滤镜=${filter} 必须含 grayscale`).toContain('grayscale');
      // 亮色与暗色的滤镜必须不同：只写一套会在对侧主题下失真
      expect(light.coverIconFilters, '亮/暗必须使用不同亮度补偿的封面滤镜').not.toContain(filter);
    }

    // AC3：周历导航键 ≥36px 且 SVG 化；两个键语义必须与真实行为一致
    expect(light.week.nav).toHaveLength(2);
    for (const nav of light.week.nav) {
      expect(nav.w, `导航键宽 ${nav.w}`).toBeGreaterThanOrEqual(36);
      expect(nav.h, `导航键高 ${nav.h}`).toBeGreaterThanOrEqual(36);
      expect(nav.svg, `导航键「${nav.aria}」必须 SVG`).toBe(true);
      expect(nav.aria, '导航键必须有 aria-label').not.toBe('');
      // 首页周历由 adapter 按本周数据渲染，客户端无法翻周：不得承诺「上一周/下一周」
      expect(nav.aria, `导航键不得谎称可翻周：${nav.aria}`).not.toMatch(/上一?周|下一?周/);
      // 语义必须与真实行为一一对应：两个键都只能「打开饮食日历」，不能有其它动作
      expect(nav.aria, `导航键语义=${nav.aria}`).toBe('打开饮食日历，查看完整月份');
      expect(nav.title, `导航键 title=${nav.title}`).toBe('打开饮食日历');
      expect(nav.onclick, `导航键动作=${nav.onclick}`).toBe("switchPage('calendar')");
    }
    // 两键必须同源同义，避免出现「看起来能翻周」的不对称设计
    expect(light.week.nav[0]!.aria).toBe(light.week.nav[1]!.aria);
    expect(light.week.nav[0]!.title).toBe(light.week.nav[1]!.title);
    expect(light.week.nav[0]!.onclick).toBe(light.week.nav[1]!.onclick);
  }, 180000);

  /**
   * T-M5-2 三内容页（菜谱 / 觅食小馆 / 我的收藏）专项：360×800 明暗双态 + 动效 + 无障碍。
   * 覆盖：零横向溢出 / 按钮单行 / 零 900 字重 / 零骨架 Emoji / Figure Strip 三列同高 /
   * Squiggle 边界 / 书签-收藏对齐 / 动效 #8 搜索聚焦与错峰 / 动效 #14 星屑粒子 /
   * morph 源命中 / 深色态回归 / prefers-reduced-motion 全量降级。
   * 页面内所有错误收集进 errors 数组，最后统一 expect(errors).toEqual([])。
   */
  const M5AC3_FIXTURE_RECIPE = (id: string, name: string, favorite: boolean) => ({
    id,
    name,
    category: '快手家常',
    icon: '🥘',
    cookTimeMinutes: 25,
    difficulty: '简单',
    calories: 320,
    favorite,
    ingredients: [
      { name: '鸡蛋', amount: '2 个', ingredientId: null },
      { name: '番茄', amount: '1 个', ingredientId: null },
    ],
    steps: [{ title: '翻炒', desc: '热锅快炒。', timerMinutes: 3 }],
    version: 1,
  });

  const M5AC3_FIXTURE_STORE = (id: string, name: string, favorite: boolean) => ({
    id,
    name,
    category: '滋补靓汤',
    icon: '🍲',
    price: 38,
    rating: 4.8,
    phone: '021-12345678',
    hours: '11:00-21:00',
    address: '长宁区某某路 123 号 1 层（近地铁站）',
    dishes: '菌菇老鸭汤、山药排骨汤',
    supportsDineIn: true,
    supportsTakeout: true,
    favorite,
    menuItems: [
      { name: '菌菇老鸭汤（大份）', price: 45, icon: '🍲', desc: null, isSignature: true },
    ],
    history: [],
    version: 1,
  });

  const M5AC3_SEED_SCRIPT = `(() => {
        const recipes = window.BentoService.recipes.getAll();
        const seeds = [
          ${JSON.stringify(M5AC3_FIXTURE_RECIPE('m5ac3-recipe-1', '家常番茄鸡蛋面', true))},
          ${JSON.stringify(M5AC3_FIXTURE_RECIPE('m5ac3-recipe-2', '黑木耳虾仁滑蛋豆腐煲（超长菜名防溢出断行压测）', false))},
          ${JSON.stringify(M5AC3_FIXTURE_RECIPE('m5ac3-recipe-3', '快手清炒时蔬', false))},
        ];
        for (const seed of seeds) {
          const idx = recipes.findIndex((r) => r.id === seed.id);
          if (idx >= 0) recipes[idx] = seed; else recipes.unshift(seed);
        }
        const stores = window.BentoService.stores.getAll();
        const storeSeeds = [
          ${JSON.stringify(M5AC3_FIXTURE_STORE('m5ac3-store-1', '巷口老灶炖汤铺', true))},
          ${JSON.stringify(M5AC3_FIXTURE_STORE('m5ac3-store-2', '陈记砂锅粥铺（超长店铺名防溢出断行压测）', false))},
          ${JSON.stringify(M5AC3_FIXTURE_STORE('m5ac3-store-3', '深夜食堂小馆', false))},
        ];
        for (const seed of storeSeeds) {
          const idx = stores.findIndex((s) => s.id === seed.id);
          if (idx >= 0) stores[idx] = seed; else stores.unshift(seed);
        }
        // headless 环境没有本地后端：真实 adapter 的 toggleFavorite 会打失败请求，
        // 而实现要求「异步请求成功后才喷粒」。这里只把「写库成功」这一步收敛为内存翻转，
        // adapter 的 await → 重新读取 → false→true 判定全链路保持真实执行。
        const stubToggleFavorite = (service, changedEvent) => {
          service.toggleFavorite = async (id) => {
            const item = service.getById(id);
            if (!item) return null;
            item.favorite = !item.favorite;
            window.BentoBus.emit(changedEvent);
            window.BentoBus.emit('favorites:changed');
            return item;
          };
        };
        stubToggleFavorite(window.BentoService.recipes, 'recipes:changed');
        stubToggleFavorite(window.BentoService.stores, 'stores:changed');
        window.switchPage('recipes');
        window.renderRecipes();
        window.switchPage('discovery');
        window.renderStores();
        window.switchPage('favorites');
        window.renderFavorites();
        return null;
      })()`;

  it('M5-AC3 三内容页 360×800 明暗双态 · 动效 #8/#14 · Squiggle Tab · 书签角标 · morph 源', async () => {
    if (!requireRuntime()) return;

    await setDeviceMetrics(360, 800, true, 2);
    await navigate(baseUrl);
    await installM4RemoteStubs();

    interface M5Ac3Snapshot {
      theme: string;
      pages: Record<
        string,
        {
          documentOverflowX: number;
          pageOverflowX: number;
          buttonViolations: Array<{
            sel: string;
            text: string;
            whiteSpace: string;
            overflow: number;
          }>;
          font900: number;
          skeletonEmoji: string;
        }
      >;
      figureStrip: { cells: number; tops: number[]; sameRow: boolean; statNums: boolean };
      squiggle: { favVisible: number; favInActiveTab: boolean; others: number };
      bookmarks: { ribbons: number; favorites: number; unfavoriteStray: boolean; match: boolean };
      motion8: {
        searchTransform: string;
        transitionDuration: string;
        enterCount: number;
        firstDelay: string;
        secondDelay: string;
      };
      errors: string[];
    }

    /** 页面内几何/红线探测（①~⑧）。 */
    const probeContentPages = (theme: 'light' | 'dark') => `(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const errors = [];
        const pages = ['recipes', 'discovery', 'favorites'];
        const pageIds = { recipes: 'page-recipes', discovery: 'page-discovery', favorites: 'page-favorites' };
        const result = { theme: '${theme}', pages: {}, errors };

        for (const pageKey of pages) {
          window.switchPage(pageKey);
          if (pageKey === 'recipes') window.renderRecipes();
          if (pageKey === 'discovery') window.renderStores();
          if (pageKey === 'favorites') window.renderFavorites();
          await wait(80);
          const page = document.getElementById(pageIds[pageKey]);
          if (!page) { errors.push(pageKey + ': 页面缺失'); continue; }

          // ① 文档级 + 页面级横向溢出（360px 零溢出）
          const documentOverflowX = document.body.scrollWidth - document.documentElement.clientWidth;
          const pageOverflowX = page.scrollWidth - page.clientWidth;
          if (documentOverflowX > 1) errors.push(pageKey + ': 文档横向溢出 ' + documentOverflowX + 'px');
          if (pageOverflowX > 1) errors.push(pageKey + ': 页面横向溢出 ' + pageOverflowX + 'px');

          // ② 所有按钮单行 nowrap 且不溢出
          const buttonViolations = Array.from(page.querySelectorAll('button')).map((btn) => ({
            sel: btn.id ? '#' + btn.id : String(btn.className || btn.tagName),
            text: (btn.textContent || '').trim().slice(0, 12),
            whiteSpace: getComputedStyle(btn).whiteSpace,
            overflow: btn.scrollWidth - btn.clientWidth,
          })).filter((b) => b.whiteSpace !== 'nowrap' || b.overflow > 1);
          if (buttonViolations.length > 0) {
            errors.push(pageKey + ': 折行/溢出按钮 ' + JSON.stringify(buttonViolations));
          }

          // ③ 零 font-weight: 900
          const font900 = Array.from(page.querySelectorAll('*')).filter(
            (el) => getComputedStyle(el).fontWeight === '900',
          ).length;
          if (font900 > 0) errors.push(pageKey + ': font-weight 900 元素 ' + font900 + ' 个');

          // ④ 零骨架 Emoji：移除数据层受控 Emoji 槽后扫描
          const clone = page.cloneNode(true);
          clone.querySelectorAll('.m5-cover-fallback, .m5-store-icon > span, .m5-fav-icon-tile > span').forEach((el) => el.remove());
          const skeletonEmoji = ((clone.textContent || '').match(/\\p{Extended_Pictographic}/gu) || []).join('');
          if (skeletonEmoji !== '') errors.push(pageKey + ': 骨架 Emoji "' + skeletonEmoji + '"');

          result.pages[pageKey] = { documentOverflowX, pageOverflowX, buttonViolations, font900, skeletonEmoji };

          // ①b 标题不得被右上角绝对定位的收藏键遮挡（360px 下最容易被压住）
          const overlapViolations = [];
          for (const card of Array.from(page.querySelectorAll('.m5-recipe-card, .m5-store-card, .m5-fav-card'))) {
            const favBtn = card.querySelector('.m5-fav-btn');
            const titleEl = card.querySelector('.m5-card-title, .m5-store-name, .m5-fav-title');
            if (!favBtn || !titleEl) continue;
            const btnRect = favBtn.getBoundingClientRect();
            const titleRect = titleEl.getBoundingClientRect();
            if (btnRect.width === 0 || titleRect.width === 0) continue;
            const horizontal = titleRect.right > btnRect.left + 0.5 && titleRect.left < btnRect.right - 0.5;
            const vertical = titleRect.bottom > btnRect.top + 0.5 && titleRect.top < btnRect.bottom - 0.5;
            if (horizontal && vertical) {
              overlapViolations.push({
                title: (titleEl.textContent || '').trim().slice(0, 14),
                titleRight: Math.round(titleRect.right),
                btnLeft: Math.round(btnRect.left),
              });
            }
          }
          if (overlapViolations.length > 0) {
            errors.push(pageKey + ': 标题被收藏键遮挡 ' + JSON.stringify(overlapViolations));
          }
        }

        // ⑤ 收藏页 Figure Strip：3 单元格同一行同顶
        window.switchPage('favorites');
        await wait(80);
        const strip = document.querySelector('#page-favorites .m5-figure-strip');
        const cells = strip ? Array.from(strip.querySelectorAll('.m5-figure-cell')) : [];
        const tops = cells.map((c) => Math.round(c.getBoundingClientRect().top));
        const sameRow = cells.length === 3 && new Set(tops).size === 1;
        if (!sameRow) errors.push('favorites: Figure Strip cells=' + cells.length + ' tops=' + tops.join(','));
        const statNums = ['favCountStatCook', 'favCountStatTakeout', 'favCountStatDineIn'].every((id) => {
          const el = document.getElementById(id);
          return Boolean(el) && /^\\d+$/.test((el.textContent || '').trim());
        });
        if (!statNums) errors.push('favorites: favCountStat* 含非数字文本');

        // ⑥ Squiggle 边界：收藏页仅 is-active Tab 内 1 条可见；另两页为 0
        const favLines = Array.from(document.querySelectorAll('#page-favorites .m5-squiggle-line'));
        const favVisible = favLines.filter((l) => getComputedStyle(l).visibility === 'visible').length;
        const activeTab = document.querySelector('#page-favorites .m5-squiggle-tab.is-active');
        const favInActiveTab = Boolean(activeTab && activeTab.querySelector('.m5-squiggle-line'));
        if (favVisible !== 1) errors.push('favorites: 可见 squiggle=' + favVisible + '（应为 1）');
        if (!favInActiveTab) errors.push('favorites: 可见 squiggle 不在 is-active Tab 内');
        window.switchPage('discovery');
        await wait(80);
        const discoveryLines = document.querySelectorAll('#page-discovery .m5-squiggle-line').length;
        window.switchPage('recipes');
        await wait(80);
        const recipesLines = document.querySelectorAll('#page-recipes .m5-squiggle-line').length;
        const others = discoveryLines + recipesLines;
        if (others !== 0) errors.push('squiggle 越界：discovery=' + discoveryLines + ' recipes=' + recipesLines);

        // ⑦ 书签-收藏对齐：书签数 = 已收藏卡数，未收藏卡零书签
        const bookmarkProbe = (gridId) => {
          const grid = document.getElementById(gridId);
          if (!grid) { errors.push(gridId + ' 缺失'); return { ribbons: 0, favorites: 0, unfavoriteStray: false }; }
          const cards = Array.from(grid.children);
          let ribbons = 0;
          let favorites = 0;
          let unfavoriteStray = false;
          for (const card of cards) {
            const favBtn = card.querySelector('.m5-fav-btn');
            const isFav = Boolean(favBtn && favBtn.classList.contains('is-favorite'));
            const hasRibbon = Boolean(card.querySelector('.m5-bookmark'));
            if (isFav) favorites += 1;
            if (hasRibbon) ribbons += 1;
            if (!isFav && hasRibbon) unfavoriteStray = true;
          }
          return { ribbons, favorites, unfavoriteStray };
        };
        const recipesBookmarks = bookmarkProbe('recipesCardGrid');
        const storesBookmarks = bookmarkProbe('storeCardGrid');
        const favoritesBookmarks = bookmarkProbe('favoritesCardGrid');
        const bookmarks = {
          ribbons: recipesBookmarks.ribbons + storesBookmarks.ribbons + favoritesBookmarks.ribbons,
          favorites: recipesBookmarks.favorites + storesBookmarks.favorites + favoritesBookmarks.favorites,
          unfavoriteStray: recipesBookmarks.unfavoriteStray || storesBookmarks.unfavoriteStray || favoritesBookmarks.unfavoriteStray,
          match:
            recipesBookmarks.ribbons === recipesBookmarks.favorites &&
            storesBookmarks.ribbons === storesBookmarks.favorites &&
            favoritesBookmarks.ribbons === favoritesBookmarks.favorites,
        };
        if (!bookmarks.match) {
          errors.push('书签数 ≠ 已收藏卡数：recipes=' + JSON.stringify(recipesBookmarks) + ' stores=' + JSON.stringify(storesBookmarks) + ' favorites=' + JSON.stringify(favoritesBookmarks));
        }
        if (bookmarks.unfavoriteStray) errors.push('未收藏卡带书签');

        // ⑧ 动效 #8：搜索聚焦放大 + 260ms 过渡；.m5-enter 首项 0ms / 第 2 项 30ms
        window.switchPage('recipes');
        await wait(80);
        const searchField = document.querySelector('#page-recipes .m5-search-field');
        const input = document.getElementById('recipeSearchInput');
        let motion8 = { searchTransform: '', transitionDuration: '', enterCount: 0, firstDelay: '', secondDelay: '' };
        let searchTransformFocused = 'missing';
        if (!searchField || !input) {
          errors.push('recipes: 搜索域缺失');
        } else {
          input.focus();
          await wait(360);
          const fieldCs = getComputedStyle(searchField);
          // 聚焦瞬间记录（blur 之后 transform 会归零，不能拿 blur 后的值当证据）
          searchTransformFocused = fieldCs.transform;
          if (fieldCs.transform === 'none') errors.push('动效#8: 聚焦后搜索框 transform=none');
          const durations = fieldCs.transitionDuration.split(',').map((s) => s.trim());
          if (!durations.some((d) => Math.abs(parseFloat(d) - 0.26) < 0.02)) {
            errors.push('动效#8: transitionDuration=' + fieldCs.transitionDuration + ' 缺 0.26s');
          }
          input.blur();
        }
        await wait(320);
        const enterNodes = Array.from(document.querySelectorAll('#recipesCardGrid .m5-enter'));
        if (enterNodes.length === 0) errors.push('动效#8: .m5-enter 数量为 0');
        const firstDelay = enterNodes.length > 0 ? getComputedStyle(enterNodes[0]).animationDelay : '';
        const secondDelay = enterNodes.length > 1 ? getComputedStyle(enterNodes[1]).animationDelay : '';
        if (firstDelay !== '0ms' && firstDelay !== '0s') {
          errors.push('动效#8: 首项 animationDelay=' + firstDelay);
        }
        if (secondDelay !== '30ms' && secondDelay !== '0.03s') {
          errors.push('动效#8: 第 2 项 animationDelay=' + secondDelay);
        }
        motion8 = {
          searchTransform: searchTransformFocused,
          transitionDuration: searchField ? getComputedStyle(searchField).transitionDuration : '',
          enterCount: enterNodes.length,
          firstDelay,
          secondDelay,
        };

        return {
          ...result,
          figureStrip: { cells: cells.length, tops, sameRow, statNums },
          squiggle: { favVisible, favInActiveTab, others },
          bookmarks,
          motion8,
        };
      })()`;

    /** 动效 #14 星屑粒子 + morph 源探测（独立运行，避免粒子时序被几何探测干扰）。 */
    const probeParticlesAndMorph = () => `(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const errors = [];
        const countParticles = () => document.getElementById('m5FxLayer')?.children.length ?? -1;

        // ⑨a 列表心形键收藏（未收藏 → 已收藏）：喷 1..16 粒，900ms 后归 0
        window.switchPage('recipes');
        window.renderRecipes();
        await wait(120);
        const targetCard = Array.from(document.querySelectorAll('#recipesCardGrid .neo-card')).find((card) => {
          const btn = card.querySelector('.m5-fav-btn');
          return btn && !btn.classList.contains('is-favorite');
        });
        if (!targetCard) {
          errors.push('动效#14a: 未找到未收藏菜谱卡');
        } else {
          const favButton = targetCard.querySelector('.m5-fav-btn');
          const favKey = favButton ? favButton.getAttribute('data-favorite-key') : '';
          const originRect = favButton ? favButton.getBoundingClientRect() : null;
          favButton.click();
          await wait(120);
          const burst = countParticles();
          if (burst < 1 || burst > 16) errors.push('动效#14a: 收藏瞬间粒子数=' + burst + '（应在 1..16）');
          // 粒子必须喷在按钮附近，不能因为列表重绘退化到视口左上角
          if (originRect && burst > 0) {
            const particles = Array.from(document.getElementById('m5FxLayer').children);
            const near = particles.filter((p) => {
              const m = /translate3d\\(([-0-9.]+)px,\\s*([-0-9.]+)px/.exec(p.style.transform || '');
              if (!m) return false;
              const px = Number(m[1]);
              const py = Number(m[2]);
              return (
                Math.abs(px - (originRect.left + originRect.width / 2)) < 80 &&
                Math.abs(py - (originRect.top + originRect.height / 2)) < 80
              );
            }).length;
            if (near < Math.ceil(burst / 2)) {
              errors.push('动效#14a: 粒子落点偏离按钮 ' + near + '/' + burst);
            }
          }
          // 收藏后必须重绘出同键的已收藏心形，并带 Q 弹回弹类。
          // 必须限定在可见按钮上：同一键可能同时存在于隐藏页，取全局首个会断言到错误对象。
          const sameKeyButtons = favKey
            ? Array.from(document.querySelectorAll('[data-favorite-key]')).filter(
                (node) => node.getAttribute('data-favorite-key') === favKey,
              )
            : [];
          const visibleSameKey = sameKeyButtons.filter((node) => node.getClientRects().length > 0);
          const redrawn = visibleSameKey[0] ?? null;
          if (!redrawn) {
            errors.push(
              '动效#14a: 收藏后未重绘出可见同键心形键 ' +
                favKey +
                '（同键总数=' +
                sameKeyButtons.length +
                '）',
            );
          } else {
            if (!redrawn.classList.contains('is-favorite')) {
              errors.push('动效#14a: 重绘后的心形键未进入已收藏态');
            }
            if (!redrawn.classList.contains('is-fav-pop')) {
              errors.push('动效#14a: 重绘后的心形键缺少 is-fav-pop 回弹（回弹打在了隐藏页按钮上）');
            }
          }
          await wait(900);
          const settled = countParticles();
          if (settled !== 0) errors.push('动效#14a: 900ms 后残留粒子=' + settled);
        }

        // ⑨c 取消收藏（确认弹窗）零粒子；⑨b 详情顶栏收藏喷粒
        window.switchPage('recipes');
        window.renderRecipes();
        await wait(120);
        const detailCard = Array.from(document.querySelectorAll('#recipesCardGrid .neo-card')).find((card) => {
          const btn = card.querySelector('.m5-fav-btn');
          return btn && btn.classList.contains('is-favorite');
        });
        if (!detailCard) {
          errors.push('动效#14b/c: 未找到已收藏菜谱卡');
        } else {
          const recipeId = detailCard.getAttribute('data-recipe-id');
          detailCard.querySelector('.m5-fav-btn').click();
          await wait(80);
          const okBtn = document.getElementById('mobileConfirmOkBtn');
          if (!okBtn) {
            errors.push('动效#14c: 确认弹窗按钮缺失');
          } else {
            okBtn.click();
            await wait(120);
            const cancelBurst = countParticles();
            if (cancelBurst !== 0) errors.push('动效#14c: 取消收藏喷粒=' + cancelBurst + '（应为 0）');
          }
          // 该卡已回到未收藏：打开详情，点顶栏按钮重新收藏
          await wait(900);
          window.BentoModal.open('recipeDetail', recipeId);
          await wait(420);
          const detailFavBtn = document.getElementById('btnRecipeDetailFav');
          if (!detailFavBtn) {
            errors.push('动效#14b: 详情顶栏按钮缺失');
          } else {
            detailFavBtn.click();
            await wait(120);
            const detailBurst = countParticles();
            if (detailBurst < 1 || detailBurst > 16) errors.push('动效#14b: 详情收藏粒子数=' + detailBurst + '（应在 1..16）');
            await wait(900);
            if (countParticles() !== 0) errors.push('动效#14b: 详情收藏 900ms 后残留粒子=' + countParticles());
          }
          window.BentoModal.close(true);
          await wait(320);
        }

        // ⑩ morph 源：三页各点一张卡，morphOrigin.element 必须指向被点卡片
        const morphCases = [
          { page: 'recipes', grid: 'recipesCardGrid', selector: '.neo-card' },
          { page: 'discovery', grid: 'storeCardGrid', selector: '.lip-card' },
          { page: 'favorites', grid: 'favoritesCardGrid', selector: '.lip-card' },
        ];
        for (const item of morphCases) {
          window.switchPage(item.page);
          window.renderRecipes();
          window.renderStores();
          window.renderFavorites();
          await wait(160);
          const card = document.querySelector('#' + item.grid + ' ' + item.selector);
          if (!card) { errors.push('morph: ' + item.page + ' 卡片缺失'); continue; }
          card.scrollIntoView({ block: 'center' });
          await wait(420);
          card.click();
          await wait(380);
          const origin = window.BentoModal.getTop()?.morphOrigin;
          if (!origin) errors.push('morph: ' + item.page + ' 未命中 morphOrigin');
          else if (origin.element !== card) errors.push('morph: ' + item.page + ' origin.element ≠ 被点卡片');
          window.BentoModal.close(true);
          await wait(320);
        }
        return { errors };
      })()`;

    // ---------- 亮色态 ----------
    await chrome!.ws.evaluate<void>(`window.setAppTheme('light')`);
    await chrome!.ws.evaluate<void>(`new Promise((r) => setTimeout(r, 460))`);
    await chrome!.ws.evaluate<void>(M5AC3_SEED_SCRIPT);

    const light = await chrome!.ws.evaluate<M5Ac3Snapshot>(probeContentPages('light'));
    console.info(`[chromium-safe-area] M5-AC3 light ${JSON.stringify(light)}`);
    expect(light.theme).toBe('light');
    // ①②③④：逐页零溢出 / 单行 / 零 900 / 零 Emoji（页面内已收集进 errors）
    for (const [pageKey, metrics] of Object.entries(light.pages)) {
      expect(
        metrics.documentOverflowX,
        `${pageKey} 文档横向溢出=${metrics.documentOverflowX}px`,
      ).toBeLessThanOrEqual(1);
      expect(
        metrics.pageOverflowX,
        `${pageKey} 页面横向溢出=${metrics.pageOverflowX}px`,
      ).toBeLessThanOrEqual(1);
      expect(
        metrics.buttonViolations,
        `${pageKey} 折行/溢出按钮=${JSON.stringify(metrics.buttonViolations)}`,
      ).toEqual([]);
      expect(metrics.font900, `${pageKey} font-weight 900 元素=${metrics.font900}`).toBe(0);
      expect(metrics.skeletonEmoji, `${pageKey} 骨架 Emoji="${metrics.skeletonEmoji}"`).toBe('');
    }
    // ⑤ Figure Strip
    expect(light.figureStrip.sameRow, `Figure Strip=${JSON.stringify(light.figureStrip)}`).toBe(
      true,
    );
    expect(light.figureStrip.cells, `Figure Strip 单元格=${light.figureStrip.cells}`).toBe(3);
    expect(light.figureStrip.statNums, 'favCountStat* 必须为纯数字').toBe(true);
    // ⑥ Squiggle
    expect(light.squiggle.favVisible, `可见 squiggle=${light.squiggle.favVisible}`).toBe(1);
    expect(light.squiggle.favInActiveTab, '可见 squiggle 必须在 is-active Tab 内').toBe(true);
    expect(light.squiggle.others, `另两页 squiggle=${light.squiggle.others}`).toBe(0);
    // ⑦ 书签
    expect(light.bookmarks.match, `书签统计=${JSON.stringify(light.bookmarks)}`).toBe(true);
    expect(light.bookmarks.unfavoriteStray, '未收藏卡不得带书签').toBe(false);
    // ⑧ 动效 #8
    expect(light.motion8.enterCount, `.m5-enter=${light.motion8.enterCount}`).toBeGreaterThan(0);
    // 聚焦瞬间必须真实放大（scale(1.015)），不是靠 blur 后的 none 蒙混
    expect(
      light.motion8.searchTransform,
      `聚焦瞬间搜索框 transform=${light.motion8.searchTransform} 必须为有效缩放矩阵`,
    ).not.toBe('none');
    expect(
      light.motion8.transitionDuration,
      `搜索框过渡=${light.motion8.transitionDuration} 必须含 0.26s`,
    ).toContain('0.26s');
    // Chrome 把 0 值的 computed animationDelay 序列化为 '0s'（非 '0ms'），30ms 归一为 '0.03s'：
    // 与页面内探针同一容差，两种等价写法都接受，避免把浏览器序列化差异误判为动效缺失。
    expect(
      ['0ms', '0s'],
      `首项动画延迟=${light.motion8.firstDelay} 必须为 0ms（或等价的 0s）`,
    ).toContain(light.motion8.firstDelay);
    expect(
      ['30ms', '0.03s'],
      `第 2 项延迟=${light.motion8.secondDelay} 必须为 30ms（或等价的 0.03s）`,
    ).toContain(light.motion8.secondDelay);
    expect(light.errors, `亮色态页面内错误：${light.errors.join('; ')}`).toEqual([]);

    // ⑨⑩ 动效 #14 + morph（亮色）
    const lightMotion = await chrome!.ws.evaluate<{ errors: string[] }>(probeParticlesAndMorph());
    console.info(`[chromium-safe-area] M5-AC3 light motion ${JSON.stringify(lightMotion)}`);
    expect(lightMotion.errors, `亮色动效错误：${lightMotion.errors.join('; ')}`).toEqual([]);

    // ---------- 深色态：重复 ①~⑦ 关键断言 ----------
    await chrome!.ws.evaluate<void>(`window.setAppTheme('dark')`);
    await chrome!.ws.evaluate<void>(`new Promise((r) => setTimeout(r, 460))`);
    const dark = await chrome!.ws.evaluate<M5Ac3Snapshot>(probeContentPages('dark'));
    console.info(`[chromium-safe-area] M5-AC3 dark ${JSON.stringify(dark)}`);
    expect(dark.theme).toBe('dark');
    expect(dark.figureStrip.sameRow, `暗色 Figure Strip=${JSON.stringify(dark.figureStrip)}`).toBe(
      true,
    );
    expect(dark.squiggle.favVisible, `暗色可见 squiggle=${dark.squiggle.favVisible}`).toBe(1);
    expect(dark.squiggle.others, `暗色越界 squiggle=${dark.squiggle.others}`).toBe(0);
    expect(dark.bookmarks.match, `暗色书签统计=${JSON.stringify(dark.bookmarks)}`).toBe(true);
    expect(dark.bookmarks.unfavoriteStray, '暗色未收藏卡不得带书签').toBe(false);
    expect(
      dark.errors,
      `暗色态页面内错误（含逐页溢出/单行/900/Emoji）：${dark.errors.join('; ')}`,
    ).toEqual([]);

    // ---------- prefers-reduced-motion 全量降级 ----------
    await chrome!.ws.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    await navigate(baseUrl);
    await installM4RemoteStubs();
    await chrome!.ws.evaluate<void>(`window.setAppTheme('light')`);
    await chrome!.ws.evaluate<void>(M5AC3_SEED_SCRIPT);

    interface M5Ac3Reduced {
      particleBurst: number;
      enterAnimationName: string;
      enterDuration: number;
      searchTransform: string;
      favFilterWorks: boolean;
      cookOnly: boolean;
      cookCount: number;
      totalCards: number;
      errors: string[];
    }
    const reduced = await chrome!.ws.evaluate<M5Ac3Reduced>(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const errors = [];
        const countParticles = () => document.getElementById('m5FxLayer')?.children.length ?? -1;

        // reduce：收藏瞬间必须 0 粒
        window.switchPage('recipes');
        window.renderRecipes();
        await wait(120);
        const targetCard = Array.from(document.querySelectorAll('#recipesCardGrid .neo-card')).find((card) => {
          const btn = card.querySelector('.m5-fav-btn');
          return btn && !btn.classList.contains('is-favorite');
        });
        if (!targetCard) {
          errors.push('reduce: 未找到未收藏菜谱卡');
        } else {
          const reduceBtn = targetCard.querySelector('.m5-fav-btn');
          const reduceKey = reduceBtn ? reduceBtn.getAttribute('data-favorite-key') : '';
          reduceBtn.click();
          await wait(120);
          if (countParticles() !== 0) errors.push('reduce: 收藏瞬间粒子=' + countParticles() + '（应为 0）');
          // reduce 下连回归弹动画都要为 none（CSS 媒体查询已置 animation:none）
          const reduceVisible = reduceKey
            ? Array.from(document.querySelectorAll('[data-favorite-key]')).filter(
                (node) =>
                  node.getAttribute('data-favorite-key') === reduceKey &&
                  node.getClientRects().length > 0,
              )
            : [];
          const reduceRedrawn = reduceVisible[0] ?? null;
          if (!reduceRedrawn) {
            errors.push('reduce: 收藏后未重绘出可见同键心形键 ' + reduceKey);
          } else {
            const popAnimation = getComputedStyle(reduceRedrawn).animationName;
            if (popAnimation !== 'none') {
              errors.push('reduce: 收藏按钮回弹动画=' + popAnimation + '（应为 none）');
            }
          }
        }

        // reduce：.m5-enter 动画关闭（name=none 或时长 ≤0.001s）、搜索框 transform none
        const enterNode = document.querySelector('#recipesCardGrid .m5-enter');
        const enterCs = enterNode ? getComputedStyle(enterNode) : null;
        const enterAnimationName = enterCs ? enterCs.animationName : 'missing';
        const enterDuration = enterCs ? parseFloat(enterCs.animationDuration) || 0 : 0;
        if (enterAnimationName !== 'none' && enterDuration > 0.001) {
          errors.push('reduce: .m5-enter 动画=' + enterAnimationName + '/' + (enterCs ? enterCs.animationDuration : ''));
        }
        const searchField = document.querySelector('#page-recipes .m5-search-field');
        if (!searchField) {
          errors.push('reduce: 搜索域缺失');
        } else {
          const input = document.getElementById('recipeSearchInput');
          input.focus();
          await wait(120);
          if (getComputedStyle(searchField).transform !== 'none') {
            errors.push('reduce: 聚焦后搜索框 transform=' + getComputedStyle(searchField).transform);
          }
          input.blur();
        }

        // reduce：收藏/筛选功能仍可用（tabFav-cook 过滤后只剩 cook 项且数量与统计一致）
        window.switchPage('favorites');
        await wait(120);
        const totalCards = document.querySelectorAll('#favoritesCardGrid > *').length;
        document.getElementById('tabFav-cook')?.click();
        await wait(200);
        const grid = document.getElementById('favoritesCardGrid');
        const afterCards = grid ? Array.from(grid.children) : [];
        const cookOnly = afterCards.length > 0 && afterCards.every((card) => {
          const kind = card.querySelector('.m5-fav-kind');
          return kind && (kind.textContent || '').includes('自烹');
        });
        const cookCount = Number((document.getElementById('favCountStatCook')?.textContent || '0').trim());
        window.setFavoriteFilter('all');
        return {
          particleBurst: countParticles(),
          enterAnimationName,
          enterDuration,
          searchTransform: searchField ? getComputedStyle(searchField).transform : 'missing',
          favFilterWorks: afterCards.length > 0 && cookOnly && afterCards.length === cookCount,
          cookOnly,
          cookCount,
          totalCards,
          errors,
        };
      })()`);
    console.info(`[chromium-safe-area] M5-AC3 reduced ${JSON.stringify(reduced)}`);
    expect(reduced.particleBurst, `reduce 下粒子=${reduced.particleBurst}`).toBe(0);
    expect(reduced.enterAnimationName, `reduce 下动画名=${reduced.enterAnimationName}`).toBe(
      'none',
    );
    expect(reduced.searchTransform, `reduce 下搜索框 transform=${reduced.searchTransform}`).toBe(
      'none',
    );
    expect(
      reduced.favFilterWorks,
      `reduce 下筛选可用=${JSON.stringify({ cookOnly: reduced.cookOnly, cookCount: reduced.cookCount, totalCards: reduced.totalCards })}`,
    ).toBe(true);
    expect(reduced.errors, `reduce 页面内错误：${reduced.errors.join('; ')}`).toEqual([]);

    // 恢复默认媒体特性并导航回首页态
    await chrome!.ws.send('Emulation.setEmulatedMedia', { features: [] });
    await navigate(baseUrl);
  }, 240000);

  // -------------------------------------------------------------------------
  // M5-3（VAN-273 / VAN-274）：五业务列表页专项几何 + 动效 #13/#15 + 记录表单五星与拍立得
  // -------------------------------------------------------------------------
  const M5AC4_SEED_SCRIPT = `(() => {
        const pad = (n) => String(n).padStart(2, '0');
        const now = new Date();
        const today = now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate());
        const pixel = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';

        window.BentoService.pantry.data = [
          { id: 'm5ac4-pantry-fresh', name: '有机小番茄', category: '蔬菜', icon: '🍅', stock: 12, unit: '个', storageLocation: '冷藏室', expireDaysLeft: 6, version: 1 },
          { id: 'm5ac4-pantry-today', name: '嫩豆腐', category: '蛋奶豆制', icon: '🫘', stock: 2, unit: '盒', storageLocation: '冷藏室', expireDaysLeft: 0, version: 1 },
          { id: 'm5ac4-pantry-expired', name: '内蒙草原牛腩（真空包装）', category: '肉禽', icon: '🥩', stock: 800, unit: 'g', storageLocation: '冷冻室', expireDaysLeft: -3, version: 1 },
        ];
        window.BentoService.shopping.data = [
          { id: 'm5ac4-shop-1', name: '散养土鸡蛋（可生食）', amount: '10 个', category: '蛋奶豆制', source: '菜谱缺料', isChecked: false },
          { id: 'm5ac4-shop-2', name: '有机番茄', amount: '500g', category: '蔬菜', source: '手动备忘', isChecked: false },
        ];
        const toolSeeds = [
          { id: 'm5ac4-tool-1', name: '北鼎珐琅铸铁炖锅（24cm 加厚款长名称压测）', icon: '🍲', category: '慢炖', status: '状态良好', notes: '每周保养一次，避免空烧。' },
          { id: 'm5ac4-tool-2', name: '破壁料理机', icon: '🥤', category: '备菜', status: '需检修', notes: '' },
        ];
        localStorage.setItem('mochi_tools', JSON.stringify(toolSeeds));
        window.BentoService.tools.data = toolSeeds;
        window.BentoService.plans.data = [
          { id: 'm5ac4-plan-overdue', date: today, time: '00:00', slot: '午餐', title: '番茄牛腩煲配糙米饭（超长菜名防竖排压测）', subtext: '自烹营养餐 · 预估 520 kcal', icon: '🍱', isCompleted: false, targetType: 'recipe', targetId: 'm5ac4-recipe', linkedRecordId: null },
          { id: 'm5ac4-plan-done', date: today, time: '08:00', slot: '早餐', title: '燕麦牛奶粥', subtext: '自烹营养餐', icon: '🍱', isCompleted: true, targetType: 'recipe', targetId: 'm5ac4-recipe', linkedRecordId: null },
        ];
        window.BentoService.records.data = [
          { id: 'm5ac4-rec-note', date: today, slot: '午餐', title: '番茄牛腩煲配糙米饭（超长菜名防竖排压测）', type: '自烹', calories: 520, cost: 38, satiety: 8, rating: 4.5, notes: '收汁时加了一勺番茄膏，酸甜更集中。', photos: [pixel, pixel, pixel], status: 'CONFIRMED', icon: '🍱' },
          { id: 'm5ac4-rec-empty-note', date: today, slot: '早餐', title: '燕麦牛奶粥', type: '自烹', calories: 320, satiety: 7, rating: 3, notes: '   ', photos: [], status: 'CONFIRMED', icon: '🍱' },
          { id: 'm5ac4-rec-draft', date: today, slot: '晚餐', title: '计划打卡草稿餐', type: '自烹', calories: 480, satiety: 8, rating: 4, notes: '', photos: [], status: 'DRAFT', icon: '🍱' },
        ];
        // 不写 plans._hydrated：该私有标记只用于 syncSystemNotifications 的注入门禁，
        // 与列表页渲染无关；数据夹具通过公开 data + reload 桩保持稳定即可。
        // 断开 adapter 的异步 reload 覆盖：本用例只验证列表页渲染与交互契约，
        // 数据夹具必须在本用例执行期间保持稳定（否则后台 reload 会重绘 DOM、旧引用归零）。
        ['pantry', 'shopping', 'plans', 'records', 'tools'].forEach((name) => {
          const service = window.BentoService[name];
          if (!service) return;
          service.reload = async () => service.data;
          service.getByIdRemote =
            service.getByIdRemote ||
            (async (id) => service.getById(id) ?? { id, version: 1 });
        });
        // 可控失败的勾选：失败路径走真实 rollback，成功路径只翻转内存并广播总线
        const shoppingService = window.BentoService.shopping;
        shoppingService.__failToggle = false;
        shoppingService.toggle = async function (id) {
          if (this.__failToggle) throw new Error('模拟网络失败');
          const item = this.data.find((x) => x.id === id);
          if (item) item.isChecked = !item.isChecked;
          window.BentoBus.emit('shopping:changed');
          return item;
        };
        return null;
      })()`;

  /** M5-AC4 页面内探针：分段拼接，避免单条 TS 模板过长。 */
  const M5AC4_PROBE_A = `(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const errors = [];
        const rectOf = (el) => el.getBoundingClientRect();
        const intersects = (a, b) =>
          a.width > 0 && b.width > 0 &&
          a.right > b.left + 0.5 && a.left < b.right - 0.5 &&
          a.bottom > b.top + 0.5 && a.top < b.bottom - 0.5;
        /**
         * 入场动效 #8 的 m5-rise 只做 translateY，但卡片同时带 transition:transform；
         * Chrome 在动画/过渡运行期会把渲染变换量化成 26.6 定点数，令子树纵向尺寸出现
         * 0.999999576 的亚像素缩放（36px → 35.99998，实测 60 轮复现 9 次）。
         * 这里在测量静态几何前只快进入场关键帧动画（不触碰按压过渡），再等两帧，
         * 消除量化抖动的同时不改变 36px 热区门槛本身。
         */
        const settleEnterMotion = async (gridSelector) => {
          const grid = document.querySelector(gridSelector);
          if (!grid) return;
          for (const node of Array.from(grid.querySelectorAll('.m5-enter'))) {
            if (typeof node.getAnimations !== 'function') continue;
            for (const animation of node.getAnimations()) {
              if (animation.animationName !== 'm5-rise') continue;
              try {
                animation.finish();
              } catch {}
            }
          }
          await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        };

        // ---------- ① 冰箱食材库 ----------
        window.switchPage('inventory');
        window.setInventoryFilter('all');
        await wait(140);
        const invGrid = document.getElementById('inventoryCardGrid');
        const chips = Array.from(document.querySelectorAll('#inventoryFilterGroup .lip-chip'));
        const chipTops = chips.map((c) => Math.round(rectOf(c).top));
        const track = document.getElementById('inventoryFilterGroup');
        const trackCs = getComputedStyle(track);
        const fillOf = (id) => {
          const card = invGrid.querySelector('[data-pantry-id="' + id + '"]');
          return card ? card.querySelector('.m5-meter-fill') : null;
        };
        const fillFresh = fillOf('m5ac4-pantry-fresh');
        const fillToday = fillOf('m5ac4-pantry-today');
        const fillExpired = fillOf('m5ac4-pantry-expired');
        const freshToneClass = fillFresh ? fillFresh.className : '';
        const todayToneClass = fillToday ? fillToday.className : '';
        const expiredToneClass = fillExpired ? fillExpired.className : '';
        const cardFresh = invGrid.querySelector('[data-pantry-id="m5ac4-pantry-fresh"]');

        // morph 源命中：点击食材卡 → 详情弹窗 morphOrigin 必须指向该卡
        let morphHit = false;
        if (cardFresh) {
          cardFresh.scrollIntoView({ block: 'center' });
          await wait(140);
          cardFresh.click();
          await wait(420);
          const origin = window.BentoModal.getTop()?.morphOrigin;
          morphHit = Boolean(origin && origin.element === cardFresh);
          window.BentoModal.close(true);
          await wait(280);
        } else {
          errors.push('inventory: 种子食材卡缺失');
        }

        // 分类空态：切到无食材的「其他」→ 全宽 col-span-full + empty-fridge 96px 插画
        window.setInventoryFilter('其他');
        await wait(140);
        const invEmpty = invGrid.querySelector('.m5-empty');
        const emptyWidth = invEmpty ? rectOf(invEmpty).width : 0;
        const gridWidth = invGrid ? rectOf(invGrid).width : 0;
        const emptyIllustration = invEmpty
          ? invEmpty.querySelectorAll('[data-dafan-illustration="empty-fridge"] svg').length
          : 0;
        if (!invEmpty || !invEmpty.classList.contains('col-span-full')) {
          errors.push('inventory: 空态缺少 col-span-full');
        }
        if (Math.abs(emptyWidth - gridWidth) > 2) {
          errors.push('inventory: 空态未占满容器宽 ' + emptyWidth + '/' + gridWidth);
        }
        if (emptyIllustration !== 1) errors.push('inventory: 空态 empty-fridge 插画数=' + emptyIllustration);
        window.setInventoryFilter('all');
        await wait(140);

        const entry = invGrid.querySelector('.m5-enter');
        const entryAnimation = entry ? getComputedStyle(entry).animationName : 'missing';
        // 列表重绘后重新取样：旧引用已脱离文档，computedStyle 会返回空串
        const fillFreshFinal = fillOf('m5ac4-pantry-fresh');
        const fillFinalCs = fillFreshFinal ? getComputedStyle(fillFreshFinal) : null;
        const meterTransition = fillFinalCs ? fillFinalCs.transitionDuration : '';
        const meterProperty = fillFinalCs ? fillFinalCs.transitionProperty : '';
        const meterScale = fillFreshFinal
          ? fillFreshFinal.style.getPropertyValue('--m5-meter-scale')
          : '';
        const freshToneFinal = fillFreshFinal ? fillFreshFinal.className : '';

        const inventory = {
          chips: chips.length,
          sameRow: chips.length === 8 && new Set(chipTops).size === 1,
          trackOverflowX: trackCs.overflowX,
          trackFlexWrap: trackCs.flexWrap,
          trackScrollable: track.scrollWidth > track.clientWidth,
          freshTone: freshToneFinal || freshToneClass,
          todayTone: todayToneClass,
          expiredTone: expiredToneClass,
          meterTransition,
          meterProperty,
          meterScale,
          cardIsLipCard: Boolean(cardFresh && cardFresh.classList.contains('lip-card')),
          morphHit,
          emptySpan: { width: emptyWidth, gridWidth, illustration: emptyIllustration },
          entryAnimation,
        };
        if (!inventory.sameRow) errors.push('inventory: 8 颗胶囊不在同一行 tops=' + chipTops.join(','));
        if (inventory.trackOverflowX !== 'auto') errors.push('inventory: 胶囊轨道 overflowX=' + inventory.trackOverflowX);
        if (inventory.trackFlexWrap !== 'nowrap') errors.push('inventory: 胶囊轨道 flexWrap=' + inventory.trackFlexWrap);
        if (!inventory.trackScrollable) errors.push('inventory: 胶囊轨道未横向溢出');
        if (!inventory.freshTone.includes('tone-good')) errors.push('inventory: 新鲜水位未走 tone-good');
        if (!inventory.todayTone.includes('tone-warn')) errors.push('inventory: 今日到期水位未走 tone-warn');
        if (!inventory.expiredTone.includes('tone-danger')) errors.push('inventory: 已过期水位未走 tone-danger');
        if (!inventory.meterTransition.includes('0.42s')) errors.push('inventory: 水位过渡=' + inventory.meterTransition);
        if (!inventory.meterProperty.includes('transform')) errors.push('inventory: 水位动画属性=' + inventory.meterProperty);
        if (!inventory.meterScale) errors.push('inventory: 缺少 --m5-meter-scale');
        if (!inventory.cardIsLipCard) errors.push('inventory: 食材卡缺少 lip-card');
        if (entryAnimation !== 'm5-rise') errors.push('inventory: 列表错峰入场上浮 animation=' + entryAnimation);
`;

  const M5AC4_PROBE_C = `
        // ---------- ④ 饮食计划与排餐 ----------
        window.switchPage('plans');
        window.renderPlans();
        await wait(160);
        const planCards = Array.from(document.querySelectorAll('#plansListContainer .m5-plan-card'));
        const planTitleWidths = planCards.map((card) =>
          Math.round(rectOf(card.querySelector('.m5-row-title')).width),
        );
        const planActionNowrap = Array.from(
          document.querySelectorAll('#plansListContainer .m5-plan-btn'),
        ).map((btn) => getComputedStyle(btn).whiteSpace);
        const overdueSvg = Boolean(document.querySelector('#plansListContainer .plan-overdue-badge svg'));
        const checkSvg = Boolean(document.querySelector('#plansListContainer .m5-plan-btn .m5-meta-icon svg'));
        const upperRows = document.querySelectorAll('#plansListContainer .m5-row-head').length;
        const actionBars = document.querySelectorAll('#plansListContainer .m5-plan-actionbar').length;
        const plansSnapshot = {
          cards: planCards.length,
          upperRows,
          actionBars,
          titleWidths: planTitleWidths,
          actionNowrap: planActionNowrap,
          overdueBadgeSvg: overdueSvg,
          checkSvg,
          emptyIllustration: false,
        };
        if (planCards.length !== 2) errors.push('plans: 排餐卡数量=' + planCards.length);
        if (upperRows !== planCards.length) errors.push('plans: 上层行数=' + upperRows);
        if (actionBars !== planCards.length) errors.push('plans: 下层行动条=' + actionBars);
        for (const width of planTitleWidths) {
          if (width < 140) errors.push('plans: 餐品标题宽度=' + width + '（疑似竖排挤压）');
        }
        for (const ws of planActionNowrap) {
          if (ws !== 'nowrap') errors.push('plans: 行动条按钮 whiteSpace=' + ws);
        }
        if (!overdueSvg) errors.push('plans: 逾期徽标缺少 alert-triangle SVG');
        if (!checkSvg) errors.push('plans: 已打卡按钮缺少 check-circle SVG');
        const savedPlans = window.BentoService.plans.data;
        window.BentoService.plans.data = [];
        window.renderPlans();
        await wait(140);
        const plansEmpty = document.querySelector('#plansListContainer .m5-empty');
        plansSnapshot.emptyIllustration = Boolean(
          plansEmpty && plansEmpty.querySelector('[data-dafan-illustration="empty-plan"] svg'),
        );
        if (!plansSnapshot.emptyIllustration) errors.push('plans: 空态缺少 empty-plan 插画');
        window.BentoService.plans.data = savedPlans;
        window.renderPlans();
        await wait(140);

        // ---------- ⑤ 饮食记录 / 日记 ----------
        window.switchPage('records');
        window.renderRecords();
        await wait(180);
        const recordCards = Array.from(document.querySelectorAll('#recordsListContainer .m5-record-card'));
        const noteCards = document.querySelectorAll('#recordsListContainer .m5-note-card');
        const polaroids = Array.from(document.querySelectorAll('#recordsListContainer .m5-polaroid'));
        const polaroidTilt = polaroids.map((p) => getComputedStyle(p).transform);
        const ratingCells = document.querySelectorAll('#recordsListContainer .m5-rating-fill');
        const recordTitleWidths = recordCards.map((card) =>
          Math.round(rectOf(card.querySelector('.m5-row-title')).width),
        );
        const draftBars = document.querySelectorAll('#recordsListContainer .m5-record-draftbar').length;
        let polaroidOverlap = false;
        for (const polaroid of polaroids) {
          const pRect = rectOf(polaroid);
          const card = polaroid.closest('.m5-record-card');
          const neighbours = Array.from(
            card.querySelectorAll(
              '.m5-row-title, .m5-row-actions button, .m5-record-meta, .m5-note-card, .m5-record-draftbar button',
            ),
          );
          for (const neighbour of neighbours) {
            if (intersects(pRect, rectOf(neighbour))) polaroidOverlap = true;
          }
        }
        if (noteCards.length !== 1) {
          errors.push('records: 非空心得便签数=' + noteCards.length + '（空备注不得渲染便签）');
        }
        if (polaroids.length !== 3) errors.push('records: 拍立得数量=' + polaroids.length);
        if (draftBars !== 1) errors.push('records: 草稿行动条=' + draftBars);
        if (ratingCells.length < 4) errors.push('records: 星级填充节点=' + ratingCells.length);
        for (const width of recordTitleWidths) {
          if (width < 140) errors.push('records: 记录标题宽度=' + width);
        }
        if (polaroidOverlap) errors.push('records: 拍立得贴纸与相邻文字/按钮 BoundingRect 重叠');
        if (polaroids.some((p) => !p.querySelector('img'))) errors.push('records: 拍立得内缺失真实照片 img');
        const savedRecords = window.BentoService.records.data;
        window.BentoService.records.data = [];
        window.renderRecords();
        await wait(140);
        const recordsEmpty = document.querySelector('#recordsListContainer .m5-empty');
        const recordEmptyIllustration = Boolean(
          recordsEmpty && recordsEmpty.querySelector('[data-dafan-illustration="empty-record"] svg'),
        );
        if (!recordEmptyIllustration) errors.push('records: 空态缺少 empty-record 插画');
        window.BentoService.records.data = savedRecords;
        window.renderRecords();
        await wait(140);

        const recordsSnapshot = {
          cards: recordCards.length,
          noteNodes: noteCards.length,
          polaroids: polaroids.length,
          polaroidOverlap,
          polaroidTilt,
          ratingFilled: ratingCells.length,
          titleWidths: recordTitleWidths,
          draftBars,
          emptyIllustration: recordEmptyIllustration,
        };
`;
  const M5AC4_PROBE_B = `
        // ---------- ② 购物补货清单 ----------
        window.switchPage('shopping');
        window.renderShoppingList();
        await wait(160);
        const shopToolbar = document.getElementById('shoppingBulkToolbar');
        const importBtn = document.getElementById('btnShoppingImport');
        const clearBtn = document.getElementById('btnShoppingClear');
        const checkWrap = document.querySelector('#shoppingListContainer .m5-check');
        const checkInput = checkWrap ? checkWrap.querySelector('input[type="checkbox"]') : null;
        let iconButtons = [];

        let checkPopAnimation = 'missing';
        let rollbackWorks = false;
        if (checkInput) {
          const boxEl = checkWrap.querySelector('.m5-check-box');
          const observer = new MutationObserver(() => {
            if (checkWrap.classList.contains('is-check-pop')) {
              checkPopAnimation = boxEl ? getComputedStyle(boxEl).animationName : 'no-box';
            }
          });
          observer.observe(checkWrap, { attributes: true, attributeFilter: ['class'] });
          window.BentoService.shopping.__failToggle = true;
          checkInput.click();
          await wait(180);
          rollbackWorks = checkInput.checked === false;
          window.BentoService.shopping.__failToggle = false;
          observer.disconnect();
        } else {
          errors.push('shopping: 未渲染原生 checkbox');
        }

        const bulkDisabledAtZero =
          Boolean(importBtn && importBtn.disabled) &&
          Boolean(clearBtn && clearBtn.disabled) &&
          importBtn.getAttribute('aria-disabled') === 'true' &&
          clearBtn.getAttribute('aria-disabled') === 'true';
        const disabledAttrs = [importBtn, clearBtn].map((b) =>
          b ? b.getAttribute('aria-disabled') : 'missing',
        );

        const savedShop = window.BentoService.shopping.data;
        window.BentoService.shopping.data = [];
        window.renderShoppingList();
        await wait(140);
        const toolbarHiddenWhenEmpty = shopToolbar.classList.contains('hidden');
        const shopEmpty = document.querySelector('#shoppingListContainer .m5-empty');
        const emptyHasIllustration = Boolean(
          shopEmpty && shopEmpty.querySelector('[data-dafan-illustration="empty-basket"] svg'),
        );
        if (!toolbarHiddenWhenEmpty) errors.push('shopping: 空清单未隐藏批量工具栏');
        if (!emptyHasIllustration) errors.push('shopping: 空态缺少 empty-basket 插画');
        window.BentoService.shopping.data = savedShop;
        window.renderShoppingList();
        await wait(140);

        if (!bulkDisabledAtZero) errors.push('shopping: 零勾选时批量按钮未禁用 ' + JSON.stringify(disabledAttrs));
        // 重绘后旧引用会脱离文档：热区测量必须重新查询当前 DOM
        await settleEnterMotion('#shoppingListContainer');
        const liveCheck = document.querySelector('#shoppingListContainer .m5-check');
        iconButtons = Array.from(
          document.querySelectorAll('#shoppingListContainer .m5-row-actions .lip-icon-btn'),
        ).map((b) => {
          const r = rectOf(b);
          return { w: r.width, h: r.height };
        });
        const wrapRect = liveCheck ? rectOf(liveCheck) : { width: 0, height: 0 };
        if (wrapRect.width < 36 || wrapRect.height < 36) {
          errors.push('shopping: 勾选热区 <36 ' + JSON.stringify({ w: wrapRect.width, h: wrapRect.height }));
        }
        for (const box of iconButtons) {
          if (box.w < 36 || box.h < 36) errors.push('shopping: 编辑/删除圆键 <36 ' + JSON.stringify(box));
        }
        if (checkPopAnimation !== 'm5-check-pop') errors.push('shopping: 勾选弹簧动画=' + checkPopAnimation);
        if (!rollbackWorks) errors.push('shopping: 失败后 checkbox 未回滚');

        const shopping = {
          toolbarHiddenWhenEmpty,
          bulkDisabledAtZero,
          disabledAttrs,
          checkBoxHot: { w: wrapRect.width, h: wrapRect.height },
          iconBtnHot: iconButtons,
          checkPopAnimation,
          rollbackWorks,
          emptyHasIllustration,
        };

        // ---------- ③ 厨房工具与设备库 ----------
        window.switchPage('tools');
        window.renderTools();
        await wait(160);
        await settleEnterMotion('#toolsCardGrid');
        const toolCard = document.querySelector('#toolsCardGrid .m5-tool-card');
        let toolOverlap = false;
        let toolTitleRect = { width: 0, height: 0 };
        const toolIconHot = Array.from(
          document.querySelectorAll('#toolsCardGrid .m5-row-actions .lip-icon-btn'),
        ).map((b) => {
          const r = rectOf(b);
          return { w: r.width, h: r.height };
        });
        if (toolCard) {
          const titleRect = rectOf(toolCard.querySelector('.m5-row-title'));
          toolTitleRect = { width: titleRect.width, height: titleRect.height };
          for (const btn of Array.from(toolCard.querySelectorAll('.m5-row-actions .lip-icon-btn'))) {
            if (intersects(titleRect, rectOf(btn))) toolOverlap = true;
          }
          if (titleRect.width < 120) {
            errors.push('tools: 长设备名标题宽度=' + titleRect.width + '（疑似被圆键挤压）');
          }
        } else {
          errors.push('tools: 工具卡缺失');
        }
        for (const box of toolIconHot) {
          if (box.w < 36 || box.h < 36) errors.push('tools: 圆键 <36 ' + JSON.stringify(box));
        }
        if (toolOverlap) errors.push('tools: 编辑删除圆键与长标题 BoundingRect 重叠');
        const savedTools = localStorage.getItem('mochi_tools');
        localStorage.removeItem('mochi_tools');
        window.BentoService.tools.data = [];
        window.renderTools();
        await wait(140);
        const toolEmpty = document.querySelector('#toolsCardGrid .m5-empty');
        const toolEmptyIllustration = Boolean(
          toolEmpty && toolEmpty.querySelector('[data-dafan-illustration="empty-tool"] svg'),
        );
        const emptyButton = toolEmpty
          ? (toolEmpty.querySelector('.m5-empty-actions button')?.textContent || '').trim()
          : '';
        if (!toolEmptyIllustration) errors.push('tools: 空态缺少 empty-tool 插画');
        if (emptyButton !== '录入设备') errors.push('tools: 空态按钮=' + emptyButton);
        if (savedTools) localStorage.setItem('mochi_tools', savedTools);
        window.BentoService.tools.data = JSON.parse(savedTools || '[]');
        window.renderTools();
        await wait(140);

        const tools = {
          iconBtnHot: toolIconHot,
          titleRect: toolTitleRect,
          overlap: toolOverlap,
          emptyIllustration: toolEmptyIllustration,
          emptyButton,
        };
`;

  const M5AC4_PROBE_D = `
        // ---------- ⑥ #modalRecordForm 五星（动效 #15）+ 3 槽拍立得 ----------
        window.BentoModal.open('recordForm');
        await wait(460);
        const modal = document.getElementById('modalRecordForm');
        const star4 = document.querySelector('#recordRatingStars [data-star="4"]');
        const ratingSelect = document.getElementById('formRecordRating');
        star4.click();
        await wait(120);
        const valueAfterStar4 = ratingSelect.value;
        const stateAfterStar4 = ratingSelect.dataset.valueState || '';
        const pressedCount = document.querySelectorAll('#recordRatingStars .m5-star-btn[aria-pressed="true"]').length;
        const popAnimations = Array.from(document.querySelectorAll('#recordRatingStars .m5-star-btn')).map(
          (btn) => getComputedStyle(btn).animationName,
        );
        if (valueAfterStar4 !== '4') errors.push('modal: 点击第 4 星后 select.value=' + valueAfterStar4);
        if (stateAfterStar4 !== 'filled') errors.push('modal: 点击第 4 星后 valueState=' + stateAfterStar4);
        if (pressedCount !== 4) errors.push('modal: 高亮星数=' + pressedCount);
        if (!popAnimations.some((name) => name === 'm5-star-pop')) {
          errors.push('modal: 未触发 m5-star-pop：' + JSON.stringify(popAnimations));
        }
        await wait(560);

        const dialog = modal.querySelector('.modal-dialog');
        const dialogRect = rectOf(dialog);
        const buttons = Array.from(dialog.querySelectorAll('button'))
          .filter((btn) => {
            const style = getComputedStyle(btn);
            if (style.display === 'none' || style.visibility === 'hidden') return false;
            const r = rectOf(btn);
            return r.width > 0 && r.height > 0;
          })
          .map((btn) => ({
            sel: btn.id ? '#' + btn.id : String(btn.className || btn.tagName),
            text: (btn.textContent || '').trim().slice(0, 24),
            scrollWidth: btn.scrollWidth,
            clientWidth: btn.clientWidth,
            whiteSpace: getComputedStyle(btn).whiteSpace,
          }));
        const starHot = Array.from(document.querySelectorAll('#recordRatingStars .m5-star-btn')).map((btn) => {
          const r = rectOf(btn);
          return { w: r.width, h: r.height };
        });
        for (const box of starHot) {
          if (box.w < 36 || box.h < 36) errors.push('modal: 星键热区 <36 ' + JSON.stringify(box));
        }
        for (const btn of buttons) {
          if (btn.whiteSpace !== 'nowrap') errors.push('modal: 按钮 ' + btn.sel + ' whiteSpace=' + btn.whiteSpace);
          if (btn.scrollWidth > btn.clientWidth + 1) {
            errors.push('modal: 按钮 ' + btn.sel + ' 横向溢出 ' + btn.scrollWidth + '>' + btn.clientWidth);
          }
        }

        // 清除评分：回到未评（select 空值 + 五星全空心）
        document.getElementById('btnClearRecordRating').click();
        await wait(120);
        const valueAfterClear = ratingSelect.value;
        const stateAfterClear = ratingSelect.dataset.valueState || '';
        if (valueAfterClear !== '' || stateAfterClear !== 'empty') {
          errors.push('modal: 清除后 value=' + valueAfterClear + ' state=' + stateAfterClear);
        }
        if (document.querySelectorAll('#recordRatingStars .m5-star-btn[aria-pressed="true"]').length !== 0) {
          errors.push('modal: 清除后仍有高亮星');
        }

        // 不可表示评分 4.5：编辑真实记录，必须 selectedIndex=-1 / unrepresentable / 高亮 floor=4 星
        window.BentoModal.close(true);
        await wait(320);
        window.BentoModal.open('recordForm', window.BentoService.records.getById('m5ac4-rec-note'));
        await wait(460);
        const fracSelect = document.getElementById('formRecordRating');
        const fracState = fracSelect.dataset.valueState || '';
        const fracSelectedIndex = fracSelect.selectedIndex;
        const fracUnrepresentable = fracSelect.dataset.unrepresentableValue || '';
        const fracStateText = (document.getElementById('recordRatingState')?.textContent || '').trim();
        const fracPressed = document.querySelectorAll(
          '#recordRatingStars .m5-star-btn[aria-pressed="true"]',
        ).length;
        const fracHighlight = fracPressed;
        // 重新编辑已有照片的记录：三个槽位都必须保持 is-polaroid-filled（reset 不得一律置空）
        const filledSlotsAfterEditOpen = document.querySelectorAll(
          '#modalRecordForm .m4-photo-slot.is-polaroid-filled',
        ).length;
        const filledImgSlotsAfterEditOpen = ['photoSlotView-0', 'photoSlotView-1', 'photoSlotView-2'].filter(
          (id) => document.getElementById(id)?.querySelector('img'),
        ).length;
        if (filledSlotsAfterEditOpen !== 3) {
          errors.push('modal: 编辑开窗 filled 槽数=' + filledSlotsAfterEditOpen);
        }
        if (filledImgSlotsAfterEditOpen !== 3) {
          errors.push('modal: 编辑开窗回显 img 槽数=' + filledImgSlotsAfterEditOpen);
        }
        if (fracState !== 'unrepresentable') errors.push('modal: 4.5 评分 valueState=' + fracState);
        if (fracSelectedIndex !== -1) errors.push('modal: 4.5 评分 selectedIndex=' + fracSelectedIndex);
        if (fracUnrepresentable !== '4.5') {
          errors.push('modal: 4.5 原值未保留 =' + fracUnrepresentable);
        }
        if (fracHighlight !== 4) errors.push('modal: 4.5 高亮星数=' + fracHighlight + '（应为 floor=4）');
        if (!fracStateText.includes('4.5')) {
          errors.push('modal: 4.5 状态文案=' + fracStateText);
        }
        const fractionalRating = {
          valueState: fracState,
          selectedIndex: fracSelectedIndex,
          unrepresentableValue: fracUnrepresentable,
          highlighted: fracHighlight,
          stateText: fracStateText,
          filledSlotsAfterEditOpen,
          filledImgSlotsAfterEditOpen,
        };
        window.BentoModal.close(true);
        await wait(320);
        window.BentoModal.open('recordForm');
        await wait(420);

        // 选图回显：真实压缩链路 → 相框进入拍立得有图态 + 弹性贴入
        const slotBox = document.querySelector('#modalRecordForm .m4-photo-slot[data-polaroid-index="1"]');
        const slotView = document.getElementById('photoSlotView-0');
        let polaroidPopObserved = false;
        const popObserver = new MutationObserver(() => {
          if (slotBox.classList.contains('is-polaroid-pop')) polaroidPopObserved = true;
        });
        popObserver.observe(slotBox, { attributes: true, attributeFilter: ['class'] });
        const canvas = document.createElement('canvas');
        canvas.width = 24;
        canvas.height = 24;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#1F4D40';
        ctx.fillRect(0, 0, 24, 24);
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.9));
        const photoFile = new File([blob], 'm5ac4.jpg', { type: 'image/jpeg' });
        const transfer = new DataTransfer();
        transfer.items.add(photoFile);
        const fileInput = document.getElementById('recordFileInput');
        window.triggerRecordPhoto(0);
        fileInput.files = transfer.files;
        fileInput.dispatchEvent(new Event('change', { bubbles: true }));
        const deadline = Date.now() + 6000;
        while (Date.now() < deadline && !slotView.querySelector('img')) {
          await wait(80);
        }
        await wait(100);
        popObserver.disconnect();
        const photoImg = slotView.querySelector('img');
        const polaroidFilled = slotBox.classList.contains('is-polaroid-filled');
        const polaroidBackground = getComputedStyle(slotBox).backgroundColor;
        const imageSrcPrefix = Boolean(
          photoImg && (photoImg.getAttribute('src') || '').startsWith('data:image/jpeg'),
        );
        if (!photoImg) errors.push('modal: 选图后相框未回显 img');
        if (!polaroidFilled) errors.push('modal: 选图后缺少 is-polaroid-filled');
        if (!polaroidPopObserved) errors.push('modal: 选图后未观察到 is-polaroid-pop 贴入动画');
        if (!imageSrcPrefix) errors.push('modal: 回显 img[src] 契约异常');
        if (!/rgb\\(253, 252, 247\\)|rgb\\(232, 228, 216\\)/.test(polaroidBackground)) {
          errors.push('modal: 拍立得纸底=' + polaroidBackground);
        }

        // ① 移除照片点「取消」：确认框取消后 img 与 is-polaroid-filled 必须原样保留
        window.removeRecordPhoto(new Event('click'), 0);
        await wait(160);
        const cancelOverlay = document.getElementById('mobileDestructiveConfirmOverlay');
        const cancelBtn = document.getElementById('mobileConfirmCancelBtn');
        const cancelOverlayShown = Boolean(
          cancelOverlay && !cancelOverlay.classList.contains('hidden') && cancelBtn,
        );
        if (cancelOverlayShown && cancelBtn) cancelBtn.click();
        await wait(240);
        const cancelKeptImg = Boolean(slotView.querySelector('img'));
        const cancelKeptFilled = slotBox.classList.contains('is-polaroid-filled');
        const removeCancel = {
          overlayShown: cancelOverlayShown,
          imgKept: cancelKeptImg,
          filledKept: cancelKeptFilled,
        };
        if (!cancelOverlayShown) errors.push('modal: 移除照片未弹出破坏性确认框（取消路径）');
        if (!cancelKeptImg) errors.push('modal: 点「取消」后照片 img 被清空');
        if (!cancelKeptFilled) errors.push('modal: 点「取消」后拍立得 is-polaroid-filled 被剥离');

        // 真实移除路径：走 removeRecordPhoto -> 破坏性确认 -> 清空 img / 圆键隐藏 / filled 撤除
        const removeBefore = Boolean(slotView.querySelector('img'));
        window.removeRecordPhoto(new Event('click'), 0);
        await wait(160);
        const confirmOk = document.getElementById('mobileConfirmOkBtn');
        const removeOverlayShown = Boolean(
          document.getElementById('mobileDestructiveConfirmOverlay') &&
            !document
              .getElementById('mobileDestructiveConfirmOverlay')
              .classList.contains('hidden') &&
            confirmOk,
        );
        if (removeOverlayShown && confirmOk) {
          confirmOk.click();
        }
        await wait(320);
        const removeAfterImg = slotView.querySelector('img');
        const removeAfterFilled = slotBox.classList.contains('is-polaroid-filled');
        const removeBtnHidden = Boolean(
          slotBox.querySelector('button.m4-photo-remove')?.classList.contains('hidden'),
        );
        const polaroidRemove = {
          removeBefore,
          overlayShown: removeOverlayShown,
          imgCleared: removeAfterImg == null,
          filledCleared: !removeAfterFilled,
          removeBtnHidden,
          popClassCleared: !slotBox.classList.contains('is-polaroid-pop'),
        };
        if (!removeBefore) errors.push('modal: 移除前照片缺失');
        if (!removeOverlayShown) errors.push('modal: 移除未走破坏性确认');
        if (!polaroidRemove.imgCleared) errors.push('modal: 移除后仍残留 img');
        if (!polaroidRemove.filledCleared) errors.push('modal: 移除后未撤 is-polaroid-filled');
        if (!polaroidRemove.removeBtnHidden) errors.push('modal: 移除后移除圆键未隐藏');
        if (!polaroidRemove.popClassCleared) errors.push('modal: 移除后弹跳类未清理');
        window.BentoModal.close(true);
        await wait(320);

        // ---------- ⑦ 脏表单拦截：继续编辑必须保住照片与日记选中日期 ----------
        // 真实链路：日记（2026-05-01）→ 补记一餐 → 传图 → BentoModal.close() 被 FormGuard
        // 拦下 → 点「继续编辑」。修复前 adapter 会无条件清空三槽与日记日期。
        const captured = [];
        const realFetch = window.fetch.bind(window);
        const jsonOk = (data) =>
          new Response(JSON.stringify({ success: true, data }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        window.fetch = async (input, init) => {
          const raw = typeof input === 'string' ? input : (input && input.url) || '';
          let url = null;
          try {
            url = new URL(raw, location.origin);
          } catch (e) {
            url = null;
          }
          if (!url || url.origin !== location.origin || url.pathname.indexOf('/api/v1/') !== 0) {
            return realFetch(input, init);
          }
          const method = String(
            (init && init.method) || (input && input.method) || 'GET',
          ).toUpperCase();
          let body = null;
          try {
            body = init && typeof init.body === 'string' ? JSON.parse(init.body) : null;
          } catch (e) {
            body = null;
          }
          if (url.pathname === '/api/v1/uploads/images') {
            return jsonOk({ url: '/uploads/m5ac4-guard.jpg' });
          }
          if (url.pathname === '/api/v1/records' && method === 'POST') {
            captured.push({ method, path: url.pathname, body });
            const photos = Array.isArray(body.photos) ? body.photos : [];
            return jsonOk({
              id: 'm5ac4-rec-guard',
              recordDate: body.recordDate || null,
              mealType: body.mealType || 'LUNCH',
              sourceType: body.sourceType || 'HOMEMADE',
              title: body.title || '',
              rating: body.rating === undefined ? null : body.rating,
              calories: body.calories == null ? 550 : body.calories,
              cost: body.cost == null ? 0 : body.cost,
              satiety: body.satiety == null ? 8 : body.satiety,
              notes: body.notes || null,
              photos,
              imagePath: photos[0] || null,
              version: 1,
            });
          }
          const recordMatch = url.pathname.match(/^\\/api\\/v1\\/records\\/([^/]+)$/);
          if (recordMatch) {
            captured.push({ method, path: url.pathname, body });
            const id = decodeURIComponent(recordMatch[1]);
            const photos = Array.isArray(body.photos) ? body.photos : [];
            // rating 被省略 = 后端保留原值（4.5），如实模拟后端语义
            return jsonOk({
              id,
              recordDate: body.recordDate || '2026-12-13',
              mealType: body.mealType || 'LUNCH',
              sourceType: body.sourceType || 'HOMEMADE',
              title: body.title || '',
              rating: Object.prototype.hasOwnProperty.call(body, 'rating') ? body.rating : 4.5,
              calories: body.calories == null ? 400 : body.calories,
              cost: body.cost == null ? 20 : body.cost,
              satiety: body.satiety == null ? 8 : body.satiety,
              notes: body.notes || null,
              photos,
              imagePath: photos[0] || null,
              version: 2,
            });
          }
          return realFetch(input, init);
        };

        window.BentoModal.closeAll();
        await wait(240);
        await window.BentoModal.open('dailyDiary', { year: 2026, month: 5, day: 1 });
        await wait(320);
        const diaryVisible = !document
          .getElementById('modalDailyDiary')
          .classList.contains('hidden');
        await window.BentoModal.open('recordForm', null, '__dailyDiaryEntry__');
        await wait(360);
        const dirtyModal = document.getElementById('modalRecordForm');
        const dirtySlotBox = document.querySelector(
          '#modalRecordForm .m4-photo-slot[data-polaroid-index="1"]',
        );
        const dirtySlotView = document.getElementById('photoSlotView-0');
        // 必填标题先填好（否则浏览器约束校验会直接拦下 requestSubmit）
        document.getElementById('formRecordTitle').value = '补记：五月的番茄牛腩';
        // 先让表单真正变脏：标题输入 + 照片，二者都不依赖 adapter 的额外状态。
        document.getElementById('formRecordCalories').value = '480';
        const dirtyCanvas = document.createElement('canvas');
        dirtyCanvas.width = 24;
        dirtyCanvas.height = 24;
        const dirtyCtx = dirtyCanvas.getContext('2d');
        dirtyCtx.fillStyle = '#3D6B52';
        dirtyCtx.fillRect(0, 0, 24, 24);
        const dirtyBlob = await new Promise((resolve) =>
          dirtyCanvas.toBlob(resolve, 'image/jpeg', 0.9),
        );
        const dirtyTransfer = new DataTransfer();
        dirtyTransfer.items.add(new File([dirtyBlob], 'm5ac4-guard.jpg', { type: 'image/jpeg' }));
        const dirtyInput = document.getElementById('recordFileInput');
        window.triggerRecordPhoto(0);
        dirtyInput.files = dirtyTransfer.files;
        dirtyInput.dispatchEvent(new Event('change', { bubbles: true }));
        const dirtyPhotoDeadline = Date.now() + 6000;
        while (Date.now() < dirtyPhotoDeadline && !dirtySlotView.querySelector('img')) {
          await wait(80);
        }
        await wait(120);
        const photoBeforeGuard = Boolean(dirtySlotView.querySelector('img'));
        const filledBeforeGuard = dirtySlotBox.classList.contains('is-polaroid-filled');
        // 非 force 关闭：脏表单必须被 FormGuard 拦下，弹窗保持打开
        window.BentoModal.close();
        await wait(260);
        const guardOverlay = document.getElementById('modalFormGuardConfirm');
        const guardShown = Boolean(guardOverlay && !guardOverlay.classList.contains('hidden'));
        document.getElementById('btnFormGuardStay')?.click();
        await wait(220);
        const stillOpenAfterStay = !dirtyModal.classList.contains('hidden');
        const photoAfterStay = Boolean(dirtySlotView.querySelector('img'));
        const filledAfterStay = dirtySlotBox.classList.contains('is-polaroid-filled');
        const topAfterStay = window.BentoModal.getTop()?.name || '';
        // 提交入口：test 侧先同步 preventDefault，再派发可取消的 submit 事件。
        // 原因：inline onsubmit → adapter 的 handleRecordFormSubmit 在微任务里才 preventDefault，
        // 浏览器会在事件派发结束时同步检查 defaultPrevented 并执行原生表单导航；
        // 这里只验证请求载荷，不需要真实导航，因此测试侧显式阻止默认跳转。
        const fireRecordSubmit = () => {
          const form = document.querySelector('#modalRecordForm form');
          const submitEvent = new Event('submit', { bubbles: true, cancelable: true });
          submitEvent.preventDefault();
          form.dispatchEvent(submitEvent);
        };
        // 继续编辑后真实提交：请求体日期必须仍是日记选中的 2026-05-01
        fireRecordSubmit();
        const dirtySubmitDeadline = Date.now() + 8000;
        while (
          Date.now() < dirtySubmitDeadline &&
          !captured.some((entry) => entry.method === 'POST' && entry.path === '/api/v1/records')
        ) {
          await wait(80);
        }
        const dirtySubmit = captured.find(
          (entry) => entry.method === 'POST' && entry.path === '/api/v1/records',
        );
        const dirtyRecordBody = dirtySubmit ? dirtySubmit.body : null;
        await wait(360);
        window.BentoModal.closeAll();
        await wait(220);
        const dirtyGuard = {
          diaryVisible,
          photoBeforeGuard,
          filledBeforeGuard,
          guardShown,
          stillOpenAfterStay,
          photoAfterStay,
          filledAfterStay,
          topAfterStay,
          submitDate: dirtyRecordBody ? dirtyRecordBody.recordDate : null,
          submitPhotos:
            dirtyRecordBody && Array.isArray(dirtyRecordBody.photos)
              ? dirtyRecordBody.photos
              : [],
        };
        if (!diaryVisible) errors.push('dirty: 日记弹窗未打开');
        if (!photoBeforeGuard) errors.push('dirty: 传图后相框未回显 img');
        if (!filledBeforeGuard) errors.push('dirty: 传图后缺少 is-polaroid-filled');
        if (!guardShown) errors.push('dirty: 脏表单关闭未弹出 FormGuard 确认框');
        if (!stillOpenAfterStay) errors.push('dirty: 点「继续编辑」后记录表单被关闭');
        if (!photoAfterStay) errors.push('dirty: 点「继续编辑」后照片 img 丢失');
        if (!filledAfterStay) errors.push('dirty: 点「继续编辑」后 is-polaroid-filled 丢失');
        if (topAfterStay !== 'recordForm') errors.push('dirty: 栈顶=' + topAfterStay);
        if (!dirtyRecordBody) errors.push('dirty: 未捕获到真实 POST /records 请求体');
        if (dirtyRecordBody && dirtyRecordBody.recordDate !== '2026-05-01') {
          errors.push('dirty: 提交日期被重置为 ' + dirtyRecordBody.recordDate);
        }
        if (!dirtyGuard.submitPhotos.some((src) => String(src).indexOf('/uploads/') === 0)) {
          errors.push('dirty: 继续编辑后提交体未携带已选照片');
        }

        // ---------- ⑧ 4.5 分不可表示星级：三条真实提交载荷 ----------
        const pad2 = (n) => String(n).padStart(2, '0');
        const todayKey = (() => {
          const d = new Date();
          return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
        })();
        window.BentoService.records.data = [
          {
            id: 'm5ac4-rec-frac',
            date: todayKey,
            slot: '午餐',
            title: '四点半分记录',
            type: '自烹',
            calories: 400,
            cost: 20,
            satiety: 8,
            rating: 4.5,
            notes: '',
            photos: [],
            status: 'CONFIRMED',
            icon: '🍱',
            version: 1,
          },
          ...window.BentoService.records.data.filter((item) => item.id !== 'm5ac4-rec-frac'),
        ];
        const openFractional = async () => {
          await window.BentoModal.open('recordForm', 'm5ac4-rec-frac');
          await wait(380);
        };
        const submitFractional = async (marker) => {
          fireRecordSubmit();
          const deadline = Date.now() + 8000;
          while (Date.now() < deadline) {
            const found = captured.find(
              (entry, index) =>
                index >= marker &&
                entry.method === 'PUT' &&
                entry.path.indexOf('/api/v1/records/m5ac4-rec-frac') === 0,
            );
            if (found) return found;
            await wait(80);
          }
          return null;
        };

        // [MINOR-3] 4.5 编辑态仅点「清除」：valueState unrepresentable → empty 也必须算脏
        await openFractional();
        document.getElementById('btnClearRecordRating').click();
        await wait(180);
        window.BentoModal.close();
        await wait(260);
        const fracGuardOverlay = document.getElementById('modalFormGuardConfirm');
        const fracGuardShown = Boolean(
          fracGuardOverlay && !fracGuardOverlay.classList.contains('hidden'),
        );
        document.getElementById('btnFormGuardStay')?.click();
        await wait(180);
        const fracStillOpen = !document
          .getElementById('modalRecordForm')
          .classList.contains('hidden');
        window.BentoModal.close(true);
        await wait(320);

        // a) 不触碰星级直接提交 → rating 字段必须被省略（后端保留 4.5）
        await openFractional();
        const untouchedState = document.getElementById('formRecordRating').dataset.valueState || '';
        const markerA = captured.length;
        const entryA = await submitFractional(markerA);
        const payloadUntouched = entryA
          ? {
              hasRating: Object.prototype.hasOwnProperty.call(entryA.body, 'rating'),
              rating: entryA.body.rating === undefined ? 'undefined' : entryA.body.rating,
              valueState: untouchedState,
            }
          : null;
        await wait(360);

        // b) 点击第 5 颗星提交 → rating === 5
        await openFractional();
        document.querySelector('#recordRatingStars [data-star="5"]').click();
        await wait(180);
        const star5State = document.getElementById('formRecordRating').dataset.valueState || '';
        const star5Value = document.getElementById('formRecordRating').value;
        const markerB = captured.length;
        const entryB = await submitFractional(markerB);
        const payloadStar5 = entryB
          ? {
              hasRating: Object.prototype.hasOwnProperty.call(entryB.body, 'rating'),
              rating: entryB.body.rating === undefined ? 'undefined' : entryB.body.rating,
              valueState: star5State,
              selectValue: star5Value,
            }
          : null;
        await wait(360);

        // c) 点清除后提交 → rating === null（真实清空）
        await openFractional();
        document.getElementById('btnClearRecordRating').click();
        await wait(180);
        const clearedState = document.getElementById('formRecordRating').dataset.valueState || '';
        const markerC = captured.length;
        const entryC = await submitFractional(markerC);
        const payloadCleared = entryC
          ? {
              hasRating: Object.prototype.hasOwnProperty.call(entryC.body, 'rating'),
              rating: entryC.body.rating === undefined ? 'undefined' : entryC.body.rating,
              valueState: clearedState,
            }
          : null;
        await wait(360);
        window.BentoModal.closeAll();
        window.fetch = realFetch;

        const fractionalPayloads = {
          guard: { shown: fracGuardShown, stillOpen: fracStillOpen },
          untouched: payloadUntouched,
          star5: payloadStar5,
          cleared: payloadCleared,
        };
        if (!fracGuardShown) {
          errors.push('rating: 仅点清除后关闭未触发脏检查（valueState 未纳入快照）');
        }
        if (!fracStillOpen) errors.push('rating: 清除后继续编辑，记录表单被关闭');
        if (!payloadUntouched) errors.push('rating: 未捕获「不触碰星级」提交载荷');
        if (payloadUntouched && payloadUntouched.hasRating) {
          errors.push('rating: 不触碰星级提交却带上了 rating=' + payloadUntouched.rating);
        }
        if (payloadUntouched && payloadUntouched.valueState !== 'unrepresentable') {
          errors.push('rating: 4.5 回显 valueState=' + payloadUntouched.valueState);
        }
        if (!payloadStar5) errors.push('rating: 未捕获「点击第 5 星」提交载荷');
        if (payloadStar5 && (payloadStar5.rating !== 5 || !payloadStar5.hasRating)) {
          errors.push('rating: 点击第 5 星提交 rating=' + payloadStar5.rating);
        }
        if (!payloadCleared) errors.push('rating: 未捕获「清除后」提交载荷');
        if (payloadCleared && (!payloadCleared.hasRating || payloadCleared.rating !== null)) {
          errors.push('rating: 清除后提交 rating=' + payloadCleared.rating);
        }

        return {
          inventory,
          shopping,
          tools,
          plans: plansSnapshot,
          records: recordsSnapshot,
          modal: {
            valueAfterStar4,
            stateAfterStar4,
            pressedCount,
            popAnimations,
            valueAfterClear,
            stateAfterClear,
            starHot,
            buttons,
            dialog: {
              left: dialogRect.left,
              right: dialogRect.right,
              width: dialogRect.width,
              viewportWidth: window.innerWidth,
            },
            polaroidFilled,
            polaroidPopObserved,
            polaroidBackground,
            imageSrcPrefix,
            polaroidRemove,
            removeCancel,
            fractionalRating,
            dirtyGuard,
            fractionalPayloads,
          },
          errors,
        };
      })()`;

  interface M5Ac4Snapshot {
    inventory: {
      chips: number;
      sameRow: boolean;
      trackOverflowX: string;
      trackFlexWrap: string;
      trackScrollable: boolean;
      freshTone: string;
      todayTone: string;
      expiredTone: string;
      meterTransition: string;
      meterProperty: string;
      meterScale: string;
      cardIsLipCard: boolean;
      morphHit: boolean;
      emptySpan: { width: number; gridWidth: number; illustration: number };
      entryAnimation: string;
    };
    shopping: {
      toolbarHiddenWhenEmpty: boolean;
      bulkDisabledAtZero: boolean;
      disabledAttrs: string[];
      checkBoxHot: { w: number; h: number };
      iconBtnHot: Array<{ w: number; h: number }>;
      checkPopAnimation: string;
      rollbackWorks: boolean;
      emptyHasIllustration: boolean;
    };
    tools: {
      iconBtnHot: Array<{ w: number; h: number }>;
      titleRect: { width: number; height: number };
      overlap: boolean;
      emptyIllustration: boolean;
      emptyButton: string;
    };
    plans: {
      cards: number;
      upperRows: number;
      actionBars: number;
      titleWidths: number[];
      actionNowrap: string[];
      overdueBadgeSvg: boolean;
      checkSvg: boolean;
      emptyIllustration: boolean;
    };
    records: {
      cards: number;
      noteNodes: number;
      polaroids: number;
      polaroidOverlap: boolean;
      polaroidTilt: string[];
      ratingFilled: number;
      titleWidths: number[];
      draftBars: number;
      emptyIllustration: boolean;
    };
    modal: {
      valueAfterStar4: string;
      stateAfterStar4: string;
      pressedCount: number;
      popAnimations: string[];
      valueAfterClear: string;
      stateAfterClear: string;
      starHot: Array<{ w: number; h: number }>;
      buttons: Array<{
        sel: string;
        text: string;
        scrollWidth: number;
        clientWidth: number;
        whiteSpace: string;
      }>;
      dialog: { left: number; right: number; width: number; viewportWidth: number };
      polaroidFilled: boolean;
      polaroidPopObserved: boolean;
      polaroidBackground: string;
      imageSrcPrefix: boolean;
      polaroidRemove: {
        removeBefore: boolean;
        overlayShown: boolean;
        imgCleared: boolean;
        filledCleared: boolean;
        removeBtnHidden: boolean;
        popClassCleared: boolean;
      };
      removeCancel: {
        overlayShown: boolean;
        imgKept: boolean;
        filledKept: boolean;
      };
      dirtyGuard: {
        diaryVisible: boolean;
        photoBeforeGuard: boolean;
        filledBeforeGuard: boolean;
        guardShown: boolean;
        stillOpenAfterStay: boolean;
        photoAfterStay: boolean;
        filledAfterStay: boolean;
        topAfterStay: string;
        submitDate: string | null;
        submitPhotos: string[];
      };
      fractionalPayloads: {
        guard: { shown: boolean; stillOpen: boolean };
        untouched: {
          hasRating: boolean;
          rating: number | string | null;
          valueState: string;
        } | null;
        star5: {
          hasRating: boolean;
          rating: number | string | null;
          valueState: string;
          selectValue: string;
        } | null;
        cleared: { hasRating: boolean; rating: number | string | null; valueState: string } | null;
      };
      fractionalRating: {
        valueState: string;
        selectedIndex: number;
        unrepresentableValue: string;
        highlighted: number;
        stateText: string;
        filledSlotsAfterEditOpen: number;
        filledImgSlotsAfterEditOpen: number;
      };
    };
    errors: string[];
  }

  it('M5-AC4 五业务列表页 360×800 专项几何 + 动效 #13/#15 + 记录表单五星拍立得', async () => {
    if (!requireRuntime()) return;

    await setDeviceMetrics(360, 800, true, 2);
    await navigate(baseUrl);
    await installM4RemoteStubs();
    await chrome!.ws.evaluate<void>(`window.setAppTheme('light')`);
    await chrome!.ws.evaluate<void>(`new Promise((r) => setTimeout(r, 460))`);
    await chrome!.ws.evaluate<void>(M5AC4_SEED_SCRIPT);

    const result = await chrome!.ws.evaluate<M5Ac4Snapshot>(
      M5AC4_PROBE_A + M5AC4_PROBE_B + M5AC4_PROBE_C + M5AC4_PROBE_D,
    );
    console.info(`[chromium-safe-area] M5-AC4 实测 ${JSON.stringify(result)}`);

    expect(result.inventory.chips, '分类胶囊数量').toBe(8);
    expect(result.inventory.sameRow, '8 颗胶囊必须单行横滑').toBe(true);
    expect(result.inventory.trackOverflowX).toBe('auto');
    expect(result.inventory.trackFlexWrap).toBe('nowrap');
    expect(result.inventory.trackScrollable, '胶囊轨道应可横向滑动').toBe(true);
    expect(result.inventory.meterScale, '水位比例必须写入 --m5-meter-scale').not.toBe('');
    expect(result.inventory.emptySpan.width).toBeGreaterThan(0);
    expect(
      Math.abs(result.inventory.emptySpan.width - result.inventory.emptySpan.gridWidth),
      `空态宽度 ${result.inventory.emptySpan.width} vs 容器 ${result.inventory.emptySpan.gridWidth}`,
    ).toBeLessThanOrEqual(2);
    expect(result.inventory.morphHit, '食材卡点击必须命中 morphOrigin').toBe(true);
    expect(result.shopping.rollbackWorks, '勾选失败必须回滚').toBe(true);
    expect(result.shopping.checkPopAnimation).toBe('m5-check-pop');
    expect(result.shopping.iconBtnHot.length).toBeGreaterThan(0);
    for (const box of result.shopping.iconBtnHot) {
      expect(box.w).toBeGreaterThanOrEqual(36);
      expect(box.h).toBeGreaterThanOrEqual(36);
    }
    expect(result.tools.overlap, '工具卡圆键不得与长标题重叠').toBe(false);
    expect(result.tools.titleRect.width).toBeGreaterThanOrEqual(120);
    for (const box of result.tools.iconBtnHot) {
      expect(box.w, '工具卡圆键宽').toBeGreaterThanOrEqual(36);
      expect(box.h, '工具卡圆键高').toBeGreaterThanOrEqual(36);
    }
    expect(result.plans.cards).toBe(2);
    expect(result.plans.actionBars).toBe(2);
    expect(result.plans.overdueBadgeSvg).toBe(true);
    expect(result.plans.checkSvg).toBe(true);
    for (const width of result.plans.titleWidths) expect(width).toBeGreaterThanOrEqual(140);
    expect(result.records.noteNodes, '空备注不得渲染便签').toBe(1);
    expect(result.records.polaroids).toBe(3);
    expect(result.records.polaroidOverlap, '拍立得不得遮挡相邻文字/按钮').toBe(false);
    expect(result.records.draftBars).toBe(1);
    for (const width of result.records.titleWidths) expect(width).toBeGreaterThanOrEqual(140);
    expect(result.modal.valueAfterStar4).toBe('4');
    expect(result.modal.stateAfterStar4).toBe('filled');
    expect(result.modal.pressedCount).toBe(4);
    expect(result.modal.valueAfterClear).toBe('');
    expect(result.modal.stateAfterClear).toBe('empty');
    expect(result.modal.dialog.left).toBeGreaterThanOrEqual(-0.5);
    expect(result.modal.dialog.right).toBeLessThanOrEqual(result.modal.dialog.viewportWidth + 0.5);
    expect(result.modal.polaroidFilled).toBe(true);
    expect(result.modal.polaroidPopObserved, '选图必须触发拍立得贴入动画').toBe(true);
    expect(result.modal.imageSrcPrefix, 'img[src] data URL 契约').toBe(true);
    expect(result.modal.polaroidRemove.removeBefore, '移除前应有照片').toBe(true);
    expect(result.modal.polaroidRemove.overlayShown, '移除必须走破坏性确认').toBe(true);
    expect(result.modal.polaroidRemove.imgCleared, '移除后不得残留 img').toBe(true);
    expect(result.modal.polaroidRemove.filledCleared, '移除后应撤 is-polaroid-filled').toBe(true);
    expect(result.modal.polaroidRemove.removeBtnHidden, '移除后移除圆键应隐藏').toBe(true);
    expect(result.modal.polaroidRemove.popClassCleared, '移除后弹跳类应清理').toBe(true);
    expect(result.modal.fractionalRating.valueState, '4.5 应标记 unrepresentable').toBe(
      'unrepresentable',
    );
    expect(result.modal.fractionalRating.selectedIndex, '4.5 不得落到某个选项').toBe(-1);
    expect(result.modal.fractionalRating.unrepresentableValue).toBe('4.5');
    expect(result.modal.fractionalRating.highlighted, '4.5 应高亮 floor=4 星').toBe(4);
    expect(result.modal.fractionalRating.stateText, '4.5 状态文案应保留原值').toContain('4.5');
    expect(
      result.modal.fractionalRating.filledSlotsAfterEditOpen,
      '编辑已有照片记录时三槽均应保持 filled',
    ).toBe(3);
    expect(
      result.modal.fractionalRating.filledImgSlotsAfterEditOpen,
      '编辑已有照片记录时三槽均应回显 img',
    ).toBe(3);
    expect(result.modal.removeCancel.overlayShown, '点取消前应弹出确认框').toBe(true);
    expect(result.modal.removeCancel.imgKept, '点「取消」后照片 img 必须保留').toBe(true);
    expect(result.modal.removeCancel.filledKept, '点「取消」后 is-polaroid-filled 必须保留').toBe(
      true,
    );
    expect(result.modal.dirtyGuard.diaryVisible, '日记弹窗应已打开').toBe(true);
    expect(result.modal.dirtyGuard.photoBeforeGuard, '传图后相框应回显 img（前置条件）').toBe(true);
    expect(result.modal.dirtyGuard.guardShown, '脏表单关闭必须被 FormGuard 拦下').toBe(true);
    expect(result.modal.dirtyGuard.stillOpenAfterStay, '点「继续编辑」后记录表单必须保持打开').toBe(
      true,
    );
    expect(result.modal.dirtyGuard.photoAfterStay, '点「继续编辑」后照片 img 必须保留').toBe(true);
    expect(
      result.modal.dirtyGuard.filledAfterStay,
      '点「继续编辑」后 is-polaroid-filled 必须保留',
    ).toBe(true);
    expect(result.modal.dirtyGuard.topAfterStay).toBe('recordForm');
    expect(result.modal.dirtyGuard.submitDate, '继续编辑后提交日期必须仍是日记选中的历史日期').toBe(
      '2026-05-01',
    );
    expect(
      result.modal.dirtyGuard.submitPhotos.some((src) => src.startsWith('/uploads/')),
      '继续编辑后提交体必须携带已上传照片',
    ).toBe(true);
    expect(
      result.modal.fractionalPayloads.guard.shown,
      '4.5 记录仅点清除后关闭也必须触发脏检查',
    ).toBe(true);
    expect(result.modal.fractionalPayloads.guard.stillOpen, '脏检查后表单应保持打开').toBe(true);
    expect(result.modal.fractionalPayloads.untouched, '未捕获不触碰星级的提交载荷').not.toBeNull();
    expect(
      result.modal.fractionalPayloads.untouched!.hasRating,
      '不触碰星级提交必须省略 rating 字段',
    ).toBe(false);
    expect(result.modal.fractionalPayloads.untouched!.valueState).toBe('unrepresentable');
    expect(result.modal.fractionalPayloads.star5, '未捕获第 5 星提交载荷').not.toBeNull();
    expect(result.modal.fractionalPayloads.star5!.hasRating).toBe(true);
    expect(result.modal.fractionalPayloads.star5!.rating).toBe(5);
    expect(result.modal.fractionalPayloads.cleared, '未捕获清除后提交载荷').not.toBeNull();
    expect(result.modal.fractionalPayloads.cleared!.hasRating).toBe(true);
    expect(result.modal.fractionalPayloads.cleared!.rating).toBeNull();
    expect(result.errors, `M5-AC4 页面内错误：${result.errors.join('; ')}`).toEqual([]);
  }, 240000);

  it('M5-AC5 M5 全 9 页 360×800 明暗双态 + reduce 巡检：零溢出 / 按钮单行 / 零 fixed', async () => {
    if (!requireRuntime()) return;

    const NINE_PAGES = [
      'home',
      'recipes',
      'discovery',
      'favorites',
      'inventory',
      'shopping',
      'tools',
      'plans',
      'records',
    ];

    interface M5Ac5PageMetrics {
      missing?: boolean;
      documentOverflowX: number;
      pageOverflowX: number;
      viewportOverflowX: number;
      pageLeft: number;
      pageRight: number;
      fixedDescendantCount: number;
      buttonViolations: Array<{ sel: string; text: string; whiteSpace: string; overflow: number }>;
      font900: number;
      skeletonEmoji: string;
    }

    const probeNine = (theme: 'light' | 'dark') => `(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        window.setAppTheme('${theme}');
        await wait(320);
        const pages = ${JSON.stringify(NINE_PAGES)};
        const out = {};
        const stage = document.getElementById('appStageShell');
        for (const key of pages) {
          window.switchPage(key);
          if (key === 'recipes') window.renderRecipes();
          if (key === 'discovery') window.renderStores();
          if (key === 'favorites') window.renderFavorites();
          if (key === 'inventory') window.renderInventory();
          if (key === 'shopping') window.renderShoppingList();
          if (key === 'tools') window.renderTools();
          if (key === 'plans') window.renderPlans();
          if (key === 'records') window.renderRecords();
          await wait(180);
          const page = document.getElementById('page-' + key);
          if (!page) { out[key] = { missing: true }; continue; }
          page.scrollIntoView({ block: 'start' });
          await wait(80);
          // 逐页重算：fixed 后代可能在 render 后动态插入，不能沿用进循环前的一次性快照
          const fixedDescendantCount = stage
            ? Array.from(stage.querySelectorAll('*')).filter(
                (el) => getComputedStyle(el).position === 'fixed',
              ).length
            : -1;
          const pageRect = page.getBoundingClientRect();
          const viewportOverflowX = Math.max(
            0,
            Math.ceil(pageRect.left * -1),
            Math.ceil(pageRect.right - window.innerWidth),
          );
          const buttonViolations = Array.from(page.querySelectorAll('button'))
            .filter((btn) => {
              const style = getComputedStyle(btn);
              if (style.display === 'none' || style.visibility === 'hidden') return false;
              const rect = btn.getBoundingClientRect();
              return rect.width > 0 && rect.height > 0;
            })
            .map((btn) => ({
              sel: btn.id ? '#' + btn.id : String(btn.className || btn.tagName),
              text: (btn.textContent || '').trim().slice(0, 12),
              whiteSpace: getComputedStyle(btn).whiteSpace,
              overflow: btn.scrollWidth - btn.clientWidth,
            }))
            .filter((b) => b.whiteSpace !== 'nowrap' || b.overflow > 1);
          // 骨架 Emoji：剔除数据层受控槽位（首页推荐/五页图标槽）与记录卡拍立得（真实照片）
          const clone = page.cloneNode(true);
          clone.querySelectorAll(
            '.m5-row-icon > span, .m5-cover-fallback, .m5-store-icon > span, .m5-fav-icon-tile > span, .m5-polaroid, .home-recommend-fallback-icon',
          ).forEach((el) => el.remove());
          const skeletonEmoji = ((clone.textContent || '').match(/\\p{Extended_Pictographic}/gu) || []).join('');
          out[key] = {
            documentOverflowX: document.body.scrollWidth - document.documentElement.clientWidth,
            pageOverflowX: page.scrollWidth - page.clientWidth,
            // 页面级真实几何：page 自身的左右边界相对视口，避免全局/隐藏节点污染归因
            viewportOverflowX,
            pageLeft: Math.round(pageRect.left * 10) / 10,
            pageRight: Math.round(pageRect.right * 10) / 10,
            fixedDescendantCount,
            buttonViolations,
            font900: Array.from(page.querySelectorAll('*')).filter(
              (el) => getComputedStyle(el).fontWeight === '900',
            ).length,
            skeletonEmoji,
          };
        }
        return out;
      })()`;

    await setDeviceMetrics(360, 800, true, 2);
    await navigate(baseUrl);
    await installM4RemoteStubs();
    await chrome!.ws.evaluate<void>(M5AC4_SEED_SCRIPT);

    for (const theme of ['light', 'dark'] as const) {
      const metrics = await chrome!.ws.evaluate<Record<string, M5Ac5PageMetrics>>(probeNine(theme));
      console.info(`[chromium-safe-area] M5-AC5 ${theme} ${JSON.stringify(metrics)}`);
      for (const key of NINE_PAGES) {
        const page = metrics[key];
        expect(page, `${theme}/#page-${key} 未返回巡检结果`).toBeDefined();
        expect(page!.missing, `${theme}/#page-${key} 页面缺失`).toBeUndefined();
        expect(page!.documentOverflowX, `${theme}/#page-${key} 文档横向溢出`).toBeLessThanOrEqual(
          1,
        );
        expect(page!.pageOverflowX, `${theme}/#page-${key} 页面横向溢出`).toBeLessThanOrEqual(1);
        expect(
          page!.viewportOverflowX,
          `${theme}/#page-${key} 页面盒越出视口 left=${page!.pageLeft} right=${page!.pageRight}`,
        ).toBeLessThanOrEqual(1);
        expect(page!.pageLeft, `${theme}/#page-${key} 页面左边界`).toBeGreaterThanOrEqual(-1);
        expect(page!.pageRight, `${theme}/#page-${key} 页面右边界`).toBeLessThanOrEqual(361);
        expect(page!.skeletonEmoji, `${theme}/#page-${key} 骨架 Emoji`).toBe('');
        expect(
          page!.buttonViolations,
          `${theme}/#page-${key} 折行/溢出按钮 ${JSON.stringify(page!.buttonViolations)}`,
        ).toEqual([]);
        expect(page!.font900, `${theme}/#page-${key} font-weight 900`).toBe(0);
        expect(page!.fixedDescendantCount, `${theme}/#page-${key} 舞台内 position: fixed`).toBe(0);
      }
    }

    // ---------- reduce 降级：动效 #13/#15 关闭，业务交互仍可用 ----------
    await chrome!.ws.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    await navigate(baseUrl);
    await installM4RemoteStubs();
    await chrome!.ws.evaluate<void>(`window.setAppTheme('light')`);
    await chrome!.ws.evaluate<void>(M5AC4_SEED_SCRIPT);

    interface M5Ac5Reduced {
      meterTransition: string;
      meterScale: string;
      enterAnimationName: string;
      starPopAnimation: string;
      starValue: string;
      starState: string;
      checkPopAnimation: string;
      polaroidPopAnimation: string;
      polaroidFilled: boolean;
      filterWorks: boolean;
      errors: string[];
    }

    const reduced = await chrome!.ws.evaluate<M5Ac5Reduced>(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const errors = [];

        window.switchPage('inventory');
        window.setInventoryFilter('all');
        await wait(160);
        const fill = document.querySelector('#inventoryCardGrid .m5-meter-fill');
        const meterTransition = fill ? getComputedStyle(fill).transitionDuration : 'missing';
        const meterDurationSeconds = (() => {
          const raw = String(meterTransition).split(',')[0].trim();
          if (raw.endsWith('ms')) return Number.parseFloat(raw) / 1000;
          if (raw.endsWith('s')) return Number.parseFloat(raw);
          return Number.parseFloat(raw);
        })();
        const meterScale = fill ? fill.style.getPropertyValue('--m5-meter-scale') : '';
        const enterNode = document.querySelector('#inventoryCardGrid .m5-enter');
        const enterAnimationName = enterNode ? getComputedStyle(enterNode).animationName : 'missing';
        if (!Number.isFinite(meterDurationSeconds) || meterDurationSeconds > 0.001) {
          errors.push('reduce: 水位过渡=' + meterTransition);
        }
        if (!meterScale) errors.push('reduce: 水位比例缺失（应直出最终态）');
        if (enterAnimationName !== 'none') errors.push('reduce: 列表入场动画=' + enterAnimationName);

        window.setInventoryFilter('肉禽');
        await wait(160);
        const meatCards = Array.from(document.querySelectorAll('#inventoryCardGrid .m5-inventory-card'));
        const filterWorks =
          meatCards.length === 1 &&
          meatCards[0].getAttribute('data-pantry-id') === 'm5ac4-pantry-expired';
        if (!filterWorks) errors.push('reduce: 分类筛选失效 cards=' + meatCards.length);
        window.setInventoryFilter('all');
        await wait(140);

        // 勾选弹簧关闭，但勾选仍可切换
        window.switchPage('shopping');
        window.renderShoppingList();
        await wait(160);
        const check = document.querySelector('#shoppingListContainer .m5-check input');
        let checkPopAnimation = 'none';
        if (check) {
          let popClassSeen = false;
          const checkObserver = new MutationObserver(() => {
            if (document.querySelector('#shoppingListContainer .m5-check.is-check-pop')) {
              popClassSeen = true;
            }
          });
          checkObserver.observe(document.getElementById('shoppingListContainer'), {
            attributes: true,
            subtree: true,
            attributeFilter: ['class'],
          });
          window.BentoService.shopping.toggle = function (id) {
            const item = this.data.find((x) => x.id === id);
            if (item) item.isChecked = !item.isChecked;
            window.BentoBus.emit('shopping:changed');
            return Promise.resolve(item);
          };
          check.click();
          await wait(180);
          checkObserver.disconnect();
          // reduce 下不得添加弹簧弹跳类；即便存在也必须解析为 animation none
          const liveBox = document.querySelector('#shoppingListContainer .m5-check-box');
          const liveAnimation = liveBox ? getComputedStyle(liveBox).animationName : 'none';
          if (popClassSeen || (liveAnimation !== 'none' && liveAnimation !== '')) {
            checkPopAnimation = 'm5-check-pop';
          }
          if (checkPopAnimation !== 'none') errors.push('reduce: 勾选动画=' + checkPopAnimation);
        } else {
          errors.push('reduce: checkbox 缺失');
        }

        // 五星：点击后数值同步，弹跳动画关闭
        window.switchPage('records');
        window.BentoModal.open('recordForm');
        await wait(420);
        const star4 = document.querySelector('#recordRatingStars [data-star="4"]');
        star4.click();
        await wait(180);
        const select = document.getElementById('formRecordRating');
        const starValue = select.value;
        const starState = select.dataset.valueState || '';
        const starPopAnimation = getComputedStyle(star4).animationName;
        if (starValue !== '4' || starState !== 'filled') {
          errors.push('reduce: 星级同步 ' + starValue + '/' + starState);
        }
        if (starPopAnimation !== 'none') errors.push('reduce: 星级弹跳=' + starPopAnimation);

        // 拍立得：走真实选图链路（triggerRecordPhoto -> file change -> adapter 压缩 -> 同步 API）
        const slotBox = document.querySelector('#modalRecordForm .m4-photo-slot[data-polaroid-index="1"]');
        const slotView = document.getElementById('photoSlotView-0');
        const canvas = document.createElement('canvas');
        canvas.width = 24;
        canvas.height = 24;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#2E5B4B';
        ctx.fillRect(0, 0, 24, 24);
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.9));
        const transfer = new DataTransfer();
        transfer.items.add(new File([blob], 'm5ac5-reduce.jpg', { type: 'image/jpeg' }));
        const fileInput = document.getElementById('recordFileInput');
        window.triggerRecordPhoto(0);
        fileInput.files = transfer.files;
        fileInput.dispatchEvent(new Event('change', { bubbles: true }));
        const photoDeadline = Date.now() + 6000;
        while (Date.now() < photoDeadline && !slotView.querySelector('img')) {
          await wait(80);
        }
        await wait(140);
        const polaroidImg = Boolean(
          slotView.querySelector('img[src^="data:image/jpeg"]'),
        );
        const liveSlotBox = document.querySelector('#modalRecordForm .m4-photo-slot[data-polaroid-index="1"]');
        const polaroidPopAnimation = liveSlotBox
          ? getComputedStyle(liveSlotBox).animationName
          : 'missing';
        const polaroidFilled = Boolean(liveSlotBox && liveSlotBox.classList.contains('is-polaroid-filled'));
        if (!polaroidImg) errors.push('reduce: 选图后未回显真实 img');
        if (polaroidPopAnimation !== 'none') errors.push('reduce: 拍立得贴入动画=' + polaroidPopAnimation);
        if (!polaroidFilled) errors.push('reduce: 拍立得有图态丢失');
        window.BentoModal.close(true);
        await wait(280);

        return {
          meterTransition,
          meterScale,
          enterAnimationName,
          starPopAnimation,
          starValue,
          starState,
          checkPopAnimation,
          polaroidPopAnimation,
          polaroidFilled,
          filterWorks,
          errors,
        };
      })()`);
    console.info(`[chromium-safe-area] M5-AC5 reduced ${JSON.stringify(reduced)}`);
    expect(reduced.meterTransition, `reduce 水位过渡=${reduced.meterTransition}`).toMatch(
      /^(0s|0ms|1e-05s)$/,
    );
    expect(reduced.enterAnimationName, `reduce 列表入场=${reduced.enterAnimationName}`).toBe(
      'none',
    );
    expect(reduced.starValue, 'reduce 星级数值仍须同步').toBe('4');
    expect(reduced.starState).toBe('filled');
    expect(reduced.starPopAnimation, 'reduce 星级弹跳').toBe('none');
    expect(reduced.checkPopAnimation, 'reduce 勾选弹跳').toBe('none');
    expect(reduced.polaroidPopAnimation, 'reduce 拍立得贴入').toBe('none');
    expect(reduced.polaroidFilled, 'reduce 仍保留静态微倾有图态').toBe(true);
    expect(reduced.filterWorks, 'reduce 下分类筛选仍可用').toBe(true);
    expect(reduced.errors, `M5-AC5 reduce 错误：${reduced.errors.join('; ')}`).toEqual([]);

    await chrome!.ws.send('Emulation.setEmulatedMedia', { features: [] });
    await navigate(baseUrl);
  }, 240000);

  // ==========================================================================
  // T-M6-1（VAN-275）：M6 转盘真实 Chromium 用例
  // AC1 一屏完整性 / AC2 Pointer 拖拽吸附 / AC3 真实推荐链路 + 3D 翻牌 + reduce 降级
  // ==========================================================================

  /**
   * M6 转盘 fetch 夹具：
   * - GET /diners 先行成功（allowsDinerCandidate 需 dinersReady=true，否则候选全被过滤）；
   * - POST /recommendations/random 记录 {url, body} 并返回固定 recipe（真实 fetch 链路驱动）；
   * - 种子直接写入 BentoService 缓存（adapter getByIdRemote 读这里），reload 收敛为内存直读。
   */
  const M6_WHEEL_FETCH_STUB = `(() => {
        const realFetch = window.fetch.bind(window);
        const state = { recommends: [] };
        window.__m6FetchState = state;
        window.fetch = async (input, init) => {
          const url = String(typeof input === 'string' ? input : (input && input.url) || '');
          const method = String((init && init.method) || 'GET').toUpperCase();
          const json = (data, status) =>
            new Response(JSON.stringify({ success: true, data, error: null }), {
              status: status || 200,
              headers: { 'Content-Type': 'application/json' },
            });
          if (url.indexOf('/diners') >= 0 && method === 'GET') {
            return json({ items: [], total: 0, page: 1, pageSize: 100 });
          }
          if (url.indexOf('/recommendations/random') >= 0 && method === 'POST') {
            let body = {};
            try { body = JSON.parse(String((init && init.body) || '{}')); } catch (e) {}
            state.recommends.push({ url, body });
            return json({
              results: [{ resultType: 'RECIPE', resultId: 'm6-recipe-b', title: 'M6 番茄牛腩煲' }],
            });
          }
          if (url.indexOf('/dashboard') >= 0) return json({});
          return realFetch(input, init);
        };
        window.BentoService.recipes.data = [
          { id: 'm6-recipe-a', name: 'M6 香煎三文鱼', category: '特色正餐', icon: '🐟', cookTimeMinutes: 25, cuisine: '家常', version: 1, favorite: false },
          { id: 'm6-recipe-b', name: 'M6 番茄牛腩煲', category: '特色正餐', icon: '🥘', cookTimeMinutes: 45, cuisine: '家常', version: 1, favorite: false },
          { id: 'm6-recipe-c', name: 'M6 蒜香西兰花', category: '素菜', icon: '🥦', cookTimeMinutes: 12, cuisine: '清爽', version: 1, favorite: false },
        ];
        window.BentoService.stores.data = [
          { id: 'm6-store-a', name: 'M6 巷口小馆', category: '家常菜', icon: '🍚', price: 32, supportsDineIn: true, supportsTakeout: true, version: 1 },
        ];
        ['recipes', 'stores'].forEach((name) => {
          const service = window.BentoService[name];
          if (!service) return;
          service.reload = async () => service.data;
          service.getByIdRemote = async (id) => service.getById(id) || { id, version: 1 };
        });
        return state;
      })()`;

  /**
   * M5 种子含「已过期排餐」：页面获得焦点时 PlanReminderScheduler 会弹出
   * #modalExpiredPlanAlert（z-160 全屏 fixed），把所有 Pointer 事件吃掉。
   * 轮盘用例只关心滚轮交互，切页后必须显式收掉该提醒，否则拖拽/点击全被拦截。
   */
  const M6_DISMISS_EXPIRED = `(() => {
        if (typeof PlanReminderScheduler !== 'undefined' && PlanReminderScheduler.handleModalDismiss) {
          PlanReminderScheduler.handleModalDismiss();
        }
        const expired = document.getElementById('modalExpiredPlanAlert');
        if (expired) expired.classList.add('hidden');
        return null;
      })()`;

  /** M6 公共前置：设视口 → 导航 → M4 详情桩 → fetch 夹具 → 重建 dinersReady → 种子 → 切页等待。 */
  const M6_WHEEL_SETUP = async (): Promise<void> => {
    await setDeviceMetrics(360, 800, true, 2);
    await navigate(baseUrl);
    await installM4RemoteStubs();
    await chrome!.ws.evaluate<void>(M6_WHEEL_FETCH_STUB);
    await chrome!.ws.evaluate<void>(
      `window.DafanDinerAdapter && window.DafanDinerAdapter.loadActiveDiners ? window.DafanDinerAdapter.loadActiveDiners().catch(() => undefined) : null`,
    );
    await chrome!.ws.evaluate<void>(M5AC4_SEED_SCRIPT);
    await chrome!.ws.evaluate<void>(`window.switchPage('wheel'); null`);
    // headless Chrome 的页面若不置前台会失焦：CDP Input 鼠标/指针事件全部被丢弃
    // （实测 pointerdown 计数恒为 0）。真实 Pointer 拖拽用例必须先置前台。
    await chrome!.ws.send('Page.bringToFront');
    await chrome!.ws.evaluate<void>(`window.focus(); null`);
    // 顺序关键：window.focus() 会让 PlanReminderScheduler 重新弹出已过期的
    // #modalExpiredPlanAlert（z-160 全屏 fixed），必须在置前台之后再关闭一次。
    await chrome!.ws.evaluate<void>(`new Promise((r) => setTimeout(r, 120))`);
    await chrome!.ws.evaluate<void>(M6_DISMISS_EXPIRED);
    await chrome!.ws.evaluate<void>(`new Promise((r) => setTimeout(r, 220))`);
    const expiredVisible = await chrome!.ws.evaluate<boolean>(
      `Boolean(document.getElementById('modalExpiredPlanAlert') && !document.getElementById('modalExpiredPlanAlert').classList.contains('hidden'))`,
    );
    expect(
      expiredVisible,
      'M6 前置：#modalExpiredPlanAlert 必须已关闭，否则指针事件会被全屏层拦截',
    ).toBe(false);
  };

  interface M6Ac1Tab {
    label: string;
    active: boolean;
    minHeight: number;
    scrollWidth: number;
    clientWidth: number;
    whiteSpace: string;
    top: number;
    lineVisibility: string;
    lineRectH: number;
    hasSvg: boolean;
  }

  interface M6Ac1Snapshot {
    missing?: string;
    tabs: M6Ac1Tab[];
    activeCount: number;
    activeHasSquiggleSvg: boolean;
    stageVisible: boolean;
    stageRect: { left: number; right: number; top: number; bottom: number; height: number };
    cardCount: number;
    focusCount: number;
    focusLeft: number;
    focusRight: number;
    goRect: {
      left: number;
      right: number;
      top: number;
      bottom: number;
      width: number;
      height: number;
    } | null;
    goZ: number;
    cardMaxZ: number;
    spin: {
      visible: boolean;
      height: number;
      whiteSpace: string;
      scrollWidth: number;
      clientWidth: number;
      text: string;
    } | null;
    spinBottom: number;
    dockTop: number;
    viewportOverflowX: number;
    font900: number;
    skeletonEmoji: string;
    fixedDescendantCount: number;
    candidateCountText: string;
    candidateCountClass: string;
    candidateCountFamily: string;
  }

  const M6_AC1_PROBE = (theme: 'light' | 'dark'): string => `(() => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        return (async () => {
          window.setAppTheme('${theme}');
          await wait(260);
          const rectOf = (el) => el.getBoundingClientRect();
          const stage = document.getElementById('wheelStage');
          const stageRect = rectOf(stage);
          const tabs = Array.from(
            document.querySelectorAll('#wheelModeGroup .m5-squiggle-tab'),
          ).map((tab) => {
            const cs = getComputedStyle(tab);
            const line = tab.querySelector('.m5-squiggle-line');
            const lineRect = line ? rectOf(line) : null;
            return {
              label: (tab.querySelector('.m5-squiggle-label') || tab).textContent.trim(),
              active: tab.classList.contains('is-active'),
              minHeight: Number.parseFloat(cs.minHeight) || 0,
              scrollWidth: tab.scrollWidth,
              clientWidth: tab.clientWidth,
              whiteSpace: cs.whiteSpace,
              top: rectOf(tab).top,
              lineVisibility: line ? getComputedStyle(line).visibility : 'missing',
              lineRectH: lineRect ? lineRect.height : 0,
              hasSvg: Boolean(line && line.querySelector('svg')),
            };
          });
          const focusCards = Array.from(
            document.querySelectorAll('#wheelRotor .wl-card.is-focus'),
          );
          const focusRect = focusCards[0] ? rectOf(focusCards[0]) : null;
          const goBtn = document.getElementById('wheelGoBtn');
          const goRect = goBtn ? rectOf(goBtn) : null;
          const spinBtn = document.getElementById('btnSpinBottom');
          const spinRect = spinBtn ? rectOf(spinBtn) : null;
          const dock = document.querySelector('.mobile-floating-dock');
          const dockRect = dock ? rectOf(dock) : null;
          const page = document.getElementById('page-wheel');
          const pageRect = rectOf(page);
          const clone = page.cloneNode(true);
          clone.querySelectorAll('.wl-card-tile').forEach((el) => el.remove());
          const fixedDescendantCount = Array.from(page.querySelectorAll('*')).filter((el) => {
            try {
              return getComputedStyle(el).position === 'fixed';
            } catch (e) {
              return false;
            }
          }).length;
          const countEl = document.getElementById('wheelCandidateCount');
          return {
            tabs,
            activeCount: tabs.filter((t) => t.active).length,
            activeHasSquiggleSvg: tabs.some((t) => t.active && t.hasSvg),
            stageVisible: !!(stage.offsetParent !== null || getComputedStyle(stage).position === 'fixed'),
            stageRect: {
              left: Math.round(stageRect.left * 10) / 10,
              right: Math.round(stageRect.right * 10) / 10,
              top: Math.round(stageRect.top * 10) / 10,
              bottom: Math.round(stageRect.bottom * 10) / 10,
              height: Math.round(stageRect.height * 10) / 10,
            },
            cardCount: document.querySelectorAll('#wheelRotor .wl-card').length,
            focusCount: focusCards.length,
            focusLeft: focusRect ? focusRect.left : -999,
            focusRight: focusRect ? focusRect.right : -999,
            goRect: goRect
              ? {
                  left: goRect.left,
                  right: goRect.right,
                  top: goRect.top,
                  bottom: goRect.bottom,
                  width: goRect.width,
                  height: goRect.height,
                }
              : null,
            goZ: goBtn ? Number(getComputedStyle(goBtn).zIndex) || 0 : 0,
            cardMaxZ: Math.max(
              0,
              ...Array.from(document.querySelectorAll('#wheelRotor .wl-card')).map(
                (card) => Number(getComputedStyle(card).zIndex) || 0,
              ),
            ),
            spin: spinBtn && spinRect
              ? {
                  visible: spinBtn.offsetParent !== null && !spinBtn.classList.contains('hidden'),
                  height: spinRect.height,
                  whiteSpace: getComputedStyle(spinBtn).whiteSpace,
                  scrollWidth: spinBtn.scrollWidth,
                  clientWidth: spinBtn.clientWidth,
                  text: (spinBtn.textContent || '').trim(),
                }
              : null,
            spinBottom: spinRect ? spinRect.bottom : -999,
            dockTop: dockRect ? dockRect.top : -999,
            viewportOverflowX: Math.max(
              0,
              Math.ceil(-pageRect.left),
              Math.ceil(pageRect.right - window.innerWidth),
            ),
            font900: Array.from(page.querySelectorAll('*')).filter(
              (el) => getComputedStyle(el).fontWeight === '900',
            ).length,
            skeletonEmoji: ((clone.textContent || '').match(/\\p{Extended_Pictographic}/gu) || []).join(''),
            fixedDescendantCount,
            candidateCountText: countEl ? (countEl.textContent || '').trim() : 'missing',
            candidateCountClass: countEl ? countEl.className : 'missing',
            candidateCountFamily: countEl ? getComputedStyle(countEl).fontFamily : 'missing',
          };
        })();
      })()`;

  it('M6-AC1 转盘 360×740/800 明暗双态一屏完整性：Tab/舞台/GO/底键/底栏间距/零越界', async () => {
    if (!requireRuntime()) return;

    const sizes: Array<[number, number]> = [
      [360, 740],
      [360, 800],
    ];
    for (const [w, h] of sizes) {
      await setDeviceMetrics(w, h, true, 2);
      await navigate(baseUrl);
      await installM4RemoteStubs();
      await chrome!.ws.evaluate<void>(M6_WHEEL_FETCH_STUB);
      await chrome!.ws.evaluate<void>(
        `window.DafanDinerAdapter && window.DafanDinerAdapter.loadActiveDiners ? window.DafanDinerAdapter.loadActiveDiners().catch(() => undefined) : null`,
      );
      await chrome!.ws.evaluate<void>(M5AC4_SEED_SCRIPT);
      await chrome!.ws.evaluate<void>(`window.switchPage('wheel'); null`);
      await chrome!.ws.evaluate<void>(M6_DISMISS_EXPIRED);
      await chrome!.ws.evaluate<void>(`new Promise((r) => setTimeout(r, 220))`);

      for (const theme of ['light', 'dark'] as const) {
        const snap = await chrome!.ws.evaluate<M6Ac1Snapshot>(M6_AC1_PROBE(theme));
        console.info(`[chromium-safe-area] M6-AC1 ${w}x${h} ${theme} ${JSON.stringify(snap)}`);
        const label = `${w}x${h}/${theme}`;
        expect(snap, `${label} 未返回巡检结果`).toBeDefined();

        // Tab 组：4 个 / min-height>=44 / 单行 nowrap / 顶部对齐不折行
        expect(snap.tabs, `${label} Tab 数量应为 4`).toHaveLength(4);
        const tops = snap.tabs.map((t) => t.top);
        for (const tab of snap.tabs) {
          expect(
            tab.minHeight,
            `${label} Tab「${tab.label}」min-height=${tab.minHeight}`,
          ).toBeGreaterThanOrEqual(44);
          expect(
            tab.scrollWidth,
            `${label} Tab「${tab.label}」横向溢出 scrollWidth=${tab.scrollWidth} > clientWidth=${tab.clientWidth}`,
          ).toBeLessThanOrEqual(tab.clientWidth + 1);
          expect(tab.whiteSpace, `${label} Tab「${tab.label}」whiteSpace`).toBe('nowrap');
        }
        expect(
          Math.max(...tops) - Math.min(...tops),
          `${label} Tab 顶部极差 ${JSON.stringify(tops)}`,
        ).toBeLessThanOrEqual(1);

        // Squiggle：仅激活 Tab 的 line 可见（其余 hidden），激活 Tab 内 SVG 已 mount
        expect(snap.activeCount, `${label} 激活 Tab 数`).toBe(1);
        expect(snap.activeHasSquiggleSvg, `${label} 激活 Tab squiggle SVG 已 mount`).toBe(true);
        for (const tab of snap.tabs) {
          if (tab.active) {
            expect(tab.lineVisibility, `${label} 激活 Tab squiggle-line 可见`).toBe('visible');
            expect(tab.lineRectH, `${label} 激活 Tab squiggle-line 有几何高度`).toBeGreaterThan(0);
          } else {
            expect(tab.lineVisibility, `${label} 非激活 Tab squiggle-line 应 hidden`).toBe(
              'hidden',
            );
          }
        }

        // 舞台与卡片
        expect(snap.stageVisible, `${label} #wheelStage 可见`).toBe(true);
        expect(
          snap.stageRect.height,
          `${label} #wheelStage 高度 ${snap.stageRect.height}`,
        ).toBeGreaterThanOrEqual(230);
        expect(snap.cardCount, `${label} 卡片数 ${snap.cardCount}`).toBeGreaterThanOrEqual(2);
        expect(snap.focusCount, `${label} 焦点卡数量 ${snap.focusCount}`).toBe(1);
        expect(snap.focusLeft, `${label} 焦点卡 left=${snap.focusLeft}`).toBeGreaterThanOrEqual(0);
        expect(
          snap.focusRight,
          `${label} 焦点卡 right=${snap.focusRight} 不得越出视口`,
        ).toBeLessThanOrEqual(360.5);

        // GO 键：完全落在舞台矩形内 + 边长>=44
        expect(snap.goRect, `${label} #wheelGoBtn 缺失`).not.toBeNull();
        const go = snap.goRect!;
        expect(go.width, `${label} GO 键宽 ${go.width}`).toBeGreaterThanOrEqual(44);
        expect(go.height, `${label} GO 键高 ${go.height}`).toBeGreaterThanOrEqual(44);
        expect(go.left, `${label} GO left=${go.left}`).toBeGreaterThanOrEqual(
          snap.stageRect.left - 0.5,
        );
        expect(go.right, `${label} GO right=${go.right}`).toBeLessThanOrEqual(
          snap.stageRect.right + 0.5,
        );
        expect(go.top, `${label} GO top=${go.top}`).toBeGreaterThanOrEqual(
          snap.stageRect.top - 0.5,
        );
        expect(go.bottom, `${label} GO bottom=${go.bottom}`).toBeLessThanOrEqual(
          snap.stageRect.bottom + 0.5,
        );
        // GO 必须压在卡片之上：圆弧卡片（z 档位最高 40）下沿会扫过舞台右下角，
        // GO 若层叠在卡片之下会被整块盖住而无法点击。
        expect(
          snap.goZ,
          `${label} #wheelGoBtn z-index=${snap.goZ} 必须高于卡片最大 z=${snap.cardMaxZ}`,
        ).toBeGreaterThan(snap.cardMaxZ);

        // 底部主键：可见 / 高度>=55 / 单行 / 文案
        expect(snap.spin, `${label} #btnSpinBottom 缺失`).not.toBeNull();
        const spin = snap.spin!;
        expect(spin.visible, `${label} 底键可见`).toBe(true);
        expect(spin.height, `${label} 底键高度 ${spin.height}`).toBeGreaterThanOrEqual(55);
        expect(spin.whiteSpace, `${label} 底键 whiteSpace`).toBe('nowrap');
        expect(
          spin.scrollWidth,
          `${label} 底键横向溢出 scrollWidth=${spin.scrollWidth} > clientWidth=${spin.clientWidth}`,
        ).toBeLessThanOrEqual(spin.clientWidth + 1);
        expect(spin.text, `${label} 底键文案`).toBe('开始推荐');

        // 底键不得被浮动底栏遮挡（半遮挡也算失败）
        expect(snap.spinBottom, `${label} 底键 bottom=${snap.spinBottom}`).toBeLessThanOrEqual(
          snap.dockTop + 0.5,
        );

        // 页面级：零越界 / 零 900 字重 / 零骨架 Emoji / 零 fixed 后代
        expect(
          snap.viewportOverflowX,
          `${label} #page-wheel viewportOverflowX=${snap.viewportOverflowX}`,
        ).toBe(0);
        expect(snap.font900, `${label} font-weight 900 元素数`).toBe(0);
        expect(snap.skeletonEmoji, `${label} 骨架 Emoji 残留「${snap.skeletonEmoji}」`).toBe('');
        expect(snap.fixedDescendantCount, `${label} #page-wheel 内 position: fixed 后代数`).toBe(0);

        // 页头候选数：纯数字且 > 0，衬线展示字体
        expect(snap.candidateCountText, `${label} #wheelCandidateCount 文本`).toMatch(/^\d+$/);
        expect(Number(snap.candidateCountText), `${label} 候选数`).toBeGreaterThan(0);
        expect(
          snap.candidateCountClass.includes('font-serif-display') ||
            /serif/i.test(snap.candidateCountFamily),
          `${label} 候选数字体 class=${snap.candidateCountClass} family=${snap.candidateCountFamily}`,
        ).toBe(true);
      }
    }

    await chrome!.ws.evaluate<void>(`window.setAppTheme('light')`);
    await navigate(baseUrl);
  }, 240000);

  it('M6-AC2 空闲态 Pointer 拖拽跟手 + 松手吸附归位 + 轻点不动格', async () => {
    if (!requireRuntime()) return;

    await M6_WHEEL_SETUP();
    const debugProbe = await chrome!.ws.evaluate<string>(
      `String(typeof window.DafanWheelDebug) + ',' + String(typeof window.DafanWheelDebug?.getPosition)`,
    );
    expect(
      debugProbe,
      `window.DafanWheelDebug.getPosition 不可用（实测 ${debugProbe}），无法执行拖拽断言`,
    ).toBe('object,function');

    // 舞台中心（CSS 像素）+ 焦点卡基线
    const center = await chrome!.ws.evaluate<{ x: number; y: number }>(`(() => {
        const stage = document.getElementById('wheelStage');
        const rect = stage.getBoundingClientRect();
        return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
      })()`);
    const dragCard = await chrome!.ws.evaluate<{ transform: string; p0: number }>(`(() => {
        const card = document.querySelector('#wheelRotor .wl-card.is-focus') || document.querySelector('#wheelRotor .wl-card');
        return {
          transform: card ? getComputedStyle(card).transform : 'missing',
          p0: window.DafanWheelDebug.getPosition(),
        };
      })()`);
    expect(dragCard.transform, '拖拽基线焦点卡 transform').not.toBe('missing');

    // CDP 真实指针拖拽：mousePressed → 7 步 mouseMoved（总位移约 -154px，> 6px 阈值）→ mouseReleased
    await chrome!.ws.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: center.x,
      y: center.y,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    });
    const positions: number[] = [];
    const inlineStyles: string[] = [];
    let cy = center.y;
    for (let step = 0; step < 7; step += 1) {
      cy -= 22;
      await chrome!.ws.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: center.x,
        y: cy,
        button: 'left',
        buttons: 1,
      });
      // 采样必须在页面内完成：跨 CDP evaluate 的 rAF 帧间隙会让 pointermove 在
      // pointerdown 所在帧被合并，drag.vy/位置推进要在同一 JS turn 内连续读取。
      const sample = await chrome!.ws.evaluate<{ p: number; style: string }>(`(() => {
        const card = document.querySelector('#wheelRotor .wl-card.is-focus') || document.querySelector('#wheelRotor .wl-card');
        return {
          p: window.DafanWheelDebug.getPosition(),
          style: card ? card.getAttribute('style') || '' : '',
        };
      })()`);
      positions.push(sample.p);
      inlineStyles.push(sample.style);
    }
    // 逐步采样：相邻位置差 >= 0.05（跟手）
    for (let i = 1; i < positions.length; i += 1) {
      expect(
        Math.abs(positions[i] - positions[i - 1]),
        `拖拽步 ${i}: p ${positions[i - 1]} -> ${positions[i]}`,
      ).toBeGreaterThanOrEqual(0.05);
    }
    expect(
      Math.abs(positions[positions.length - 1] - dragCard.p0),
      `拖拽后位置 ${positions[positions.length - 1]} 应偏离基线 ${dragCard.p0}`,
    ).toBeGreaterThanOrEqual(0.05);
    // 逐帧内联 transform 必须变化（逐帧只写 transform/opacity/z-index）
    expect(
      inlineStyles[inlineStyles.length - 1],
      `拖动中卡片内联 transform 应变化：before=${inlineStyles[0]} after=${inlineStyles[inlineStyles.length - 1]}`,
    ).not.toBe(inlineStyles[0]);
    // 被拖动卡片必须有旋转倾角（矩阵 b 分量 !== 0）
    const midMatrix = await chrome!.ws.evaluate<{ b: number }>(`(() => {
        const card = document.querySelector('#wheelRotor .wl-card.is-focus') || document.querySelector('#wheelRotor .wl-card');
        return { b: new DOMMatrix(getComputedStyle(card).transform).b };
      })()`);
    expect(Math.abs(midMatrix.b), `拖动中卡片矩阵旋转分量 b=${midMatrix.b}`).toBeGreaterThan(0);

    // 松手 → 弹簧吸附整数卡位（<= 1200ms 收敛）
    await chrome!.ws.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: center.x,
      y: cy,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    });
    const settle = await chrome!.ws.waitFor<number>(
      `window.DafanWheelDebug.getPosition()`,
      (p) => Math.abs(p - Math.round(p)) < 0.01,
      1200,
    );
    expect(Math.abs(settle - Math.round(settle)), `松手后位置未吸附整数：${settle}`).toBeLessThan(
      0.01,
    );
    const focusAfter = await chrome!.ws.evaluate<number>(
      `document.querySelectorAll('#wheelRotor .wl-card.is-focus').length`,
    );
    expect(focusAfter, `吸附后焦点卡数量 ${focusAfter}`).toBe(1);
    const spinText = await chrome!.ws.evaluate<string>(
      `(document.getElementById('btnSpinBottom').textContent || '').trim()`,
    );
    expect(spinText, `吸附后底键文案`).toBe('开始推荐');

    // 反向：轻点（位移 0 < 6px 阈值）焦点卡中心不得改变 position（容差 0.02）
    const beforeTap = await chrome!.ws.evaluate<number>(`window.DafanWheelDebug.getPosition()`);
    const focusCenter = await chrome!.ws.evaluate<{ x: number; y: number } | null>(`(() => {
        const card = document.querySelector('#wheelRotor .wl-card.is-focus');
        if (!card) return null;
        const r = card.getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      })()`);
    expect(focusCenter, '轻点目标焦点卡缺失').not.toBeNull();
    const fc = focusCenter!;
    await chrome!.ws.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: fc.x,
      y: fc.y,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    });
    await chrome!.ws.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: fc.x,
      y: fc.y,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    });
    await chrome!.ws.evaluate<void>(`new Promise((r) => setTimeout(r, 450))`);
    const afterTap = await chrome!.ws.evaluate<number>(`window.DafanWheelDebug.getPosition()`);
    expect(
      Math.abs(afterTap - beforeTap),
      `轻点焦点卡不得改变位置：before=${beforeTap} after=${afterTap}`,
    ).toBeLessThanOrEqual(0.02);

    await navigate(baseUrl);
  }, 240000);

  it('M6-AC3 真实推荐链路定格 + 3D 翻牌 + 彩屑层级 + reduce 降级', async () => {
    if (!requireRuntime()) return;

    await M6_WHEEL_SETUP();

    // ---------- ① 点击 GO：真实 /recommendations/random 请求 → 定格 → 命中弹窗翻牌 ----------
    const clicked = await chrome!.ws.evaluate<boolean>(
      `(() => { const b = document.getElementById('wheelGoBtn'); if (!b) return false; b.click(); return true; })()`,
    );
    expect(clicked, '#wheelGoBtn 缺失或点击失败').toBe(true);
    await chrome!.ws.waitFor<boolean>(
      `(() => { const m = document.getElementById('modalWheelWinner'); return Boolean(m && !m.classList.contains('hidden')); })()`,
      (visible) => visible === true,
      5000,
    );

    interface M6Ac3Flip {
      requests: Array<{ url: string; body: Record<string, unknown> }>;
      transformStyle: string;
      backfaceBack: string;
      backfaceFront: string;
      cardTransform: string;
      matrixM11: number | null;
      isRevealed: boolean;
      confettiZ: string;
      confettiPosition: string;
      canvasW: number;
      canvasH: number;
      innerW: number;
      innerH: number;
      modalZ: string;
      particles: number;
      dialogLeft: number;
      dialogRight: number;
      viewportWidth: number;
      buttons: Array<{
        sel: string;
        text: string;
        whiteSpace: string;
        scrollWidth: number;
        clientWidth: number;
      }>;
      texts: Record<string, boolean>;
    }
    const flip = await chrome!.ws.evaluate<M6Ac3Flip>(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        await wait(760);
        const card = document.getElementById('winnerFlipCard');
        const back = document.getElementById('winnerFlipBack');
        const front = document.getElementById('winnerFlipFront');
        const canvas = document.getElementById('confettiCanvas');
        const modal = document.getElementById('modalWheelWinner');
        const cs = getComputedStyle(card);
        const matrix = new DOMMatrix(cs.transform);
        const dialog = modal.querySelector('.modal-dialog');
        const dialogRect = dialog ? dialog.getBoundingClientRect() : null;
        const state = window.__m6FetchState || { recommends: [] };
        const expected = ['查看详情', '排入计划', '换一个', '排除再抽'];
        const bodyText = modal.textContent || '';
        return {
          requests: state.recommends,
          transformStyle: cs.transformStyle,
          backfaceBack: back ? getComputedStyle(back).backfaceVisibility : 'missing',
          backfaceFront: front ? getComputedStyle(front).backfaceVisibility : 'missing',
          cardTransform: cs.transform,
          matrixM11: Number.isNaN(matrix.m11) ? null : matrix.m11,
          isRevealed: card.classList.contains('is-revealed'),
          confettiZ: canvas ? getComputedStyle(canvas).zIndex : 'missing',
          confettiPosition: canvas ? getComputedStyle(canvas).position : 'missing',
          canvasW: canvas ? canvas.width : 0,
          canvasH: canvas ? canvas.height : 0,
          innerW: window.innerWidth,
          innerH: window.innerHeight,
          modalZ: getComputedStyle(modal).zIndex,
          particles: window.DafanWheelDebug.getParticles().length,
          dialogLeft: dialogRect ? dialogRect.left : -999,
          dialogRight: dialogRect ? dialogRect.right : -999,
          viewportWidth: window.innerWidth,
          buttons: Array.from(modal.querySelectorAll('button'))
            .filter((b) => b.offsetParent !== null)
            .map((b) => ({
              sel: b.className || b.tagName,
              text: (b.textContent || '').trim(),
              whiteSpace: getComputedStyle(b).whiteSpace,
              scrollWidth: b.scrollWidth,
              clientWidth: b.clientWidth,
            })),
          texts: expected.reduce((acc, t) => ((acc[t] = bodyText.indexOf(t) >= 0), acc), {}),
        };
      })()`);
    console.info(
      `[chromium-safe-area] M6-AC3 flip ${JSON.stringify({
        requests: flip.requests,
        m11: flip.matrixM11,
        isRevealed: flip.isRevealed,
        canvas: [flip.canvasW, flip.canvasH],
        modalZ: flip.modalZ,
        confettiZ: flip.confettiZ,
      })}`,
    );

    // 推荐请求确实走了真实 fetch 链路
    const recRequests = flip.requests.filter((r) => r.url.indexOf('/recommendations/random') >= 0);
    expect(
      recRequests.length,
      `recommend 请求记录 ${JSON.stringify(flip.requests)}`,
    ).toBeGreaterThanOrEqual(1);
    for (const req of recRequests) {
      expect(
        Array.isArray(req.body.dinerIds),
        `recommend body.dinerIds 应为数组: ${JSON.stringify(req.body)}`,
      ).toBe(true);
    }

    // 3D 翻牌契约：preserve-3d + 双面 backface hidden + 终态 rotateY 180°（m11 ≈ -1）
    expect(flip.transformStyle, `#winnerFlipCard transformStyle`).toBe('preserve-3d');
    expect(flip.backfaceBack, `#winnerFlipBack backfaceVisibility`).toBe('hidden');
    expect(flip.backfaceFront, `#winnerFlipFront backfaceVisibility`).toBe('hidden');
    expect(
      flip.matrixM11,
      `翻牌终态 m11=${flip.matrixM11}（transform=${flip.cardTransform}）应接近 -1`,
    ).toBeLessThan(-0.85);
    expect(flip.isRevealed, `is-revealed 类`).toBe(true);

    // 彩屑：z-index 165 / fixed / 高于弹窗层级 / 画布全屏
    expect(flip.confettiZ, `#confettiCanvas z-index`).toBe('165');
    expect(flip.confettiPosition, `#confettiCanvas position`).toBe('fixed');
    const modalZNumber = Number(flip.modalZ) || 150;
    expect(modalZNumber, `弹窗 z-index ${flip.modalZ} 应低于 165`).toBeLessThan(165);
    expect(
      Math.abs(flip.canvasW - flip.innerW),
      `canvas.width ${flip.canvasW} vs innerWidth ${flip.innerW}`,
    ).toBeLessThanOrEqual(1);
    expect(
      Math.abs(flip.canvasH - flip.innerH),
      `canvas.height ${flip.canvasH} vs innerHeight ${flip.innerH}`,
    ).toBeLessThanOrEqual(1);

    // 弹窗按钮零折行（复用 M4 断言）+ 四个动作文案齐全
    assertM4ButtonsFit('M6 命中弹窗', {
      dialogLeft: flip.dialogLeft,
      dialogRight: flip.dialogRight,
      viewportWidth: flip.viewportWidth,
      buttons: flip.buttons,
    });
    expect(flip.texts['查看详情'], '文案 查看详情').toBe(true);
    expect(flip.texts['排入计划'], '文案 排入计划').toBe(true);
    expect(flip.texts['换一个'], '文案 换一个').toBe(true);
    expect(flip.texts['排除再抽'], '文案 排除再抽').toBe(true);

    // ---------- ② 关闭弹窗：翻牌复位 rotateY(0) ----------
    await chrome!.ws.evaluate<void>(`window.BentoModal.close(true); null`);
    await chrome!.ws.waitFor<boolean>(
      `(() => { const m = document.getElementById('modalWheelWinner'); return Boolean(m && m.classList.contains('hidden')); })()`,
      (hidden) => hidden === true,
      3000,
    );
    const reset = await chrome!.ws.evaluate<{ m11: number; isRevealed: boolean }>(`(() => {
        const card = document.getElementById('winnerFlipCard');
        return {
          m11: new DOMMatrix(getComputedStyle(card).transform).m11,
          isRevealed: card.classList.contains('is-revealed'),
        };
      })()`);
    expect(reset.m11, `复位后 m11=${reset.m11} 应接近 1`).toBeGreaterThan(0.85);
    expect(reset.isRevealed, `复位后 is-revealed 应移除`).toBe(false);

    // ---------- ③ reduce 降级：跳过飞驰 + 零彩屑 + 过渡关闭 ----------
    await chrome!.ws.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    await navigate(baseUrl);
    await installM4RemoteStubs();
    await chrome!.ws.evaluate<void>(M6_WHEEL_FETCH_STUB);
    await chrome!.ws.evaluate<void>(
      `window.DafanDinerAdapter && window.DafanDinerAdapter.loadActiveDiners ? window.DafanDinerAdapter.loadActiveDiners().catch(() => undefined) : null`,
    );
    await chrome!.ws.evaluate<void>(M5AC4_SEED_SCRIPT);
    await chrome!.ws.evaluate<void>(`window.switchPage('wheel'); null`);
    await chrome!.ws.evaluate<void>(M6_DISMISS_EXPIRED);
    await chrome!.ws.evaluate<void>(`new Promise((r) => setTimeout(r, 220))`);

    const reducedNoConfetti = await chrome!.ws.evaluate<boolean>(
      `window.launchConfetti() === 0 && window.DafanWheelDebug.getParticles().length === 0`,
    );
    expect(reducedNoConfetti, `reduce 下 launchConfetti 应返回 0 且无粒子残留`).toBe(true);

    const reduceStart = Date.now();
    await chrome!.ws.evaluate<void>(
      `(() => { const b = document.getElementById('wheelGoBtn'); if (b) b.click(); })()`,
    );
    await chrome!.ws.waitFor<boolean>(
      `(() => { const m = document.getElementById('modalWheelWinner'); return Boolean(m && !m.classList.contains('hidden')); })()`,
      (visible) => visible === true,
      5000,
    );
    const reduceOpenMs = Date.now() - reduceStart;
    expect(
      reduceOpenMs,
      `reduce 下弹窗打开耗时 ${reduceOpenMs}ms 应 <= 300ms（跳过飞驰）`,
    ).toBeLessThanOrEqual(300);

    const reducedFlip = await chrome!.ws.evaluate<{
      transitionDuration: string;
      isRevealed: boolean;
    }>(`(() => {
        const card = document.getElementById('winnerFlipCard');
        return {
          transitionDuration: getComputedStyle(card).transitionDuration,
          isRevealed: card.classList.contains('is-revealed'),
        };
      })()`);
    // DESIGN 全局降级契约把 transition-duration 压到 0.01ms（计算值 '1e-05s'），
    // 与 M5-AC5 的判定口径一致：逐项换算后必须 <= 0.001s，绝不能是可见的 600ms。
    const flipDurations = reducedFlip.transitionDuration
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) =>
        part.endsWith('ms') ? Number.parseFloat(part) / 1000 : Number.parseFloat(part),
      );
    expect(flipDurations.length, 'reduce 下必须仍有 transition 声明').toBeGreaterThan(0);
    for (const duration of flipDurations) {
      expect(
        duration,
        `reduce 下 #winnerFlipCard transitionDuration=${reducedFlip.transitionDuration} 每一项都必须归零级`,
      ).toBeLessThanOrEqual(0.001);
    }
    expect(reducedFlip.isRevealed, `reduce 下 is-revealed 已加上`).toBe(true);

    // ---------- ④ 复位：清除媒体模拟，避免污染后续 ----------
    await chrome!.ws.send('Emulation.setEmulatedMedia', { features: [] });
    await navigate(baseUrl);
  }, 240000);

  // ==========================================================================
  // T-M6-2（VAN-276）：M6 真实月历 + 统计页 Chromium 用例
  // AC4 日历 morph 直开日记 + 翻月滑入 / AC5 360px 统计几何 / AC6 热量柱契约 + reduce 降级
  // ==========================================================================

  /**
   * M6 日历/统计 fetch 夹具：headless Chrome（非 Android）下 src/local-api/bootstrap.ts
   * 装的是 Capacitor SQLite 本地 API（数据库不可用），必须按 URL 段落拦截 /api/v1/* 返回
   * 确定性数据（真实 fetch 链路驱动 adapter），其余路径透传真实 fetch。
   * 种子：今天（680 kcal 自烹）+ 3 天前（2350 kcal 外卖，超 2000 基准）+ 5 天前（520 堂食），
   * statistics 的 calorieTrend 按 ?start=&end= 逐日生成（adapter week=今天及前 6 天 / month=自然月）。
   * 月初 1~5 日夹具自动切换为当月正向偏移（+1/+3 天），保证 today/d3/d5 恒在同一自然月内
   * 且互不相同，全年 365/366 天稳定（偏移规则与 m6FixtureOffsets 逐字对应）。
   */
  const M6_STATS_FETCH_STUB = `(() => {
        const realFetch = window.fetch.bind(window);
        const state = { requests: [] };
        window.__m6StatsFetchState = state;
        const json = (data) =>
          new Response(JSON.stringify({ success: true, data, error: null }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        const paged = (items) => ({ items: items, total: items.length, page: 1, pageSize: 100, totalPages: 1 });
        const pad = (n) => String(n).padStart(2, '0');
        const dateKey = (d) => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
        const now = new Date();
        const today = dateKey(now);
        const dayShift = (offset) => {
          const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
          d.setDate(d.getDate() + offset);
          return dateKey(d);
        };
        const dayOfMonth = now.getDate();
        const d3 = dayOfMonth >= 6 ? dayShift(-3) : dayShift(1);
        const d5 = dayOfMonth >= 6 ? dayShift(-5) : dayShift(3);
        const records = [
          { id: 'm6-rec-today', recordDate: today, mealType: 'LUNCH', sourceType: 'HOMEMADE', title: 'M6 今日便当', calories: 680, cost: 18, satiety: 7, status: 'CONFIRMED', version: 1 },
          { id: 'm6-rec-3ago', recordDate: d3, mealType: 'DINNER', sourceType: 'TAKEOUT', title: 'M6 外卖夜宵', calories: 2350, cost: 96, satiety: 10, status: 'CONFIRMED', version: 1 },
          { id: 'm6-rec-5ago', recordDate: d5, mealType: 'BREAKFAST', sourceType: 'DINE_IN', title: 'M6 堂食早餐', calories: 520, cost: 88, satiety: 3, status: 'CONFIRMED', version: 1 },
        ];
        window.__m6StatsFixture = { today: today, d3: d3, d5: d5, records: records };
        const queryOf = (apiPath) => {
          const qIndex = apiPath.indexOf('?');
          return new URLSearchParams(qIndex >= 0 ? apiPath.slice(qIndex + 1) : '');
        };
        const calorieTrendFor = (start, end) => {
          const first = new Date(start + 'T00:00:00');
          const last = new Date(end + 'T00:00:00');
          const days = Math.round((last - first) / 86400000) + 1;
          const byDate = {};
          records.forEach((r) => { byDate[r.recordDate] = (byDate[r.recordDate] || 0) + r.calories; });
          const trend = [];
          for (let i = 0; i < days; i++) {
            const d = new Date(first.getFullYear(), first.getMonth(), first.getDate());
            d.setDate(d.getDate() + i);
            const key = dateKey(d);
            const value = byDate[key];
            trend.push({ date: key, calories: value == null ? null : value, recordedCaloriesCount: value == null ? 0 : 1 });
          }
          return trend;
        };
        window.fetch = async (input, init) => {
          const url = String(typeof input === 'string' ? input : (input && input.url) || '');
          const method = String((init && init.method) || 'GET').toUpperCase();
          const marker = url.indexOf('/api/v1/');
          if (marker < 0) return realFetch(input, init);
          const apiPath = url.slice(marker + '/api/v1'.length);
          state.requests.push({ url: url, method: method });
          if (apiPath.indexOf('/records') === 0 && method === 'GET') {
            const params = queryOf(apiPath);
            const from = params.get('from') || '';
            const to = params.get('to') || '';
            if (from && to) {
              return json(paged(records.filter((r) => r.recordDate >= from && r.recordDate <= to)));
            }
            return json(paged([]));
          }
          if (apiPath.indexOf('/statistics') === 0 && method === 'GET') {
            const params = queryOf(apiPath);
            const start = params.get('start') || dayShift(-6);
            const end = params.get('end') || today;
            return json({
              period: { start: start, end: end },
              totalRecords: records.length,
              totalMeals: records.length,
              recordedDays: 3,
              sourceBreakdown: { HOMEMADE: 6, TAKEOUT: 3, DINE_IN: 1, CUSTOM: 0 },
              mealTypeDistribution: {},
              newTryCount: 0,
              favoriteCount: 0,
              averageRating: null,
              topRecipes: [],
              topStores: [],
              trend: [],
              ingredientConsumption: [],
              shoppingCompletionRate: null,
              calorieTrend: calorieTrendFor(start, end),
              costSummary: {
                totalCost: 268,
                pricedRecordCount: 4,
                recordCount: 10,
                takeoutCost: 96,
                takeoutRecordCount: 3,
                takeoutPricedCount: 3,
                takeoutPricedRecordCount: 3,
                dineInCost: 88,
                dineInRecordCount: 1,
                dineInPricedCount: 1,
                dineInPricedRecordCount: 1,
                homemadeCost: 84,
                homemadeRecordCount: 6,
                homemadePricedRecordCount: 3,
                customRecordCount: 0,
              },
              satietySummary: {
                distribution: [
                  { satiety: 3, category: 'LOW', count: 1 },
                  { satiety: 5, category: 'LOW', count: 1 },
                  { satiety: 7, category: 'COMFORTABLE', count: 2 },
                  { satiety: 8, category: 'COMFORTABLE', count: 4 },
                  { satiety: 10, category: 'OVER', count: 2 },
                ],
                recordedCount: 10,
                lowCount: 2,
                comfortableCount: 6,
                overCount: 2,
                lowPercent: 20,
                comfortablePercent: 60,
                overPercent: 20,
              },
            });
          }
          if (apiPath.indexOf('/settings/pin/session') === 0) return json({ valid: true });
          if (apiPath.indexOf('/settings') === 0) {
            return json({
              id: 1,
              appName: '搭饭小馆',
              subtitle: '让每一餐都更美好',
              defaultPort: 8787,
              autoBackupEnabled: false,
              autoDeductInventory: true,
              defaultRepeatDays: 1,
              version: 1,
              pinEnabled: false,
              userNickname: null,
              userAvatarPath: null,
              onboardingCompleted: true,
            });
          }
          if (apiPath.indexOf('/dashboard') === 0) return json({});
          if (
            apiPath.indexOf('/stores') === 0 ||
            apiPath.indexOf('/recipes') === 0 ||
            apiPath.indexOf('/shopping') === 0 ||
            apiPath.indexOf('/pantry') === 0 ||
            apiPath.indexOf('/plans') === 0 ||
            apiPath.indexOf('/tools') === 0 ||
            apiPath.indexOf('/diners') === 0
          ) {
            return json(paged([]));
          }
          return realFetch(input, init);
        };
        return state;
      })()`;

  // 纯 Node 逻辑，不依赖 Chrome：校验月初 1~5 日正向偏移规则与全年自然月稳定性。
  // 偏移规则从 stub 源串反解，避免 mirror 函数（m6FixtureOffsets）与注入脚本漂移。
  it('M6 夹具月初不跨月：2024~2027 全年逐日 today/d3/d5 同月互异且 d3/d5 日落在 1..28', () => {
    const shiftPairs = Array.from(
      M6_STATS_FETCH_STUB.matchAll(/dayOfMonth >= 6 \? dayShift\((-?\d+)\) : dayShift\((-?\d+)\)/g),
      (match) => ({ normal: Number(match[1]), monthStart: Number(match[2]) }),
    );
    expect(shiftPairs, 'stub 必须含 d3/d5 两条 dayOfMonth>=6 三元偏移分支').toEqual([
      { normal: -3, monthStart: 1 },
      { normal: -5, monthStart: 3 },
    ]);
    for (let dayOfMonth = 1; dayOfMonth <= 31; dayOfMonth += 1) {
      const monthStartBranch = dayOfMonth <= 5;
      expect(m6FixtureOffsets(dayOfMonth), `第 ${dayOfMonth} 日偏移`).toEqual({
        d3: monthStartBranch ? shiftPairs[0]!.monthStart : shiftPairs[0]!.normal,
        d5: monthStartBranch ? shiftPairs[1]!.monthStart : shiftPairs[1]!.normal,
      });
    }

    const pad2 = (value: number): string => String(value).padStart(2, '0');
    const keyOf = (date: Date): string =>
      `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
    const shiftedKey = (base: Date, offset: number): string =>
      keyOf(new Date(base.getFullYear(), base.getMonth(), base.getDate() + offset));

    let checkedDays = 0;
    // 2024 为闰年，2025~2027 覆盖平年与月末 31 日
    for (const year of [2024, 2025, 2026, 2027]) {
      for (let month = 0; month < 12; month += 1) {
        const monthPrefix = `${year}-${pad2(month + 1)}-`;
        const lastDay = new Date(year, month + 1, 0).getDate();
        for (let day = 1; day <= lastDay; day += 1) {
          const now = new Date(year, month, day);
          const offsets = m6FixtureOffsets(now.getDate());
          const todayKey = keyOf(now);
          const d3Key = shiftedKey(now, offsets.d3);
          const d5Key = shiftedKey(now, offsets.d5);
          const label = `${todayKey}（偏移 ${offsets.d3}/${offsets.d5}）`;
          for (const [name, key] of [
            ['today', todayKey],
            ['d3', d3Key],
            ['d5', d5Key],
          ] as const) {
            expect(key.startsWith(monthPrefix), `${label} ${name}=${key} 必须同月`).toBe(true);
          }
          expect(new Set([todayKey, d3Key, d5Key]).size, `${label} 三天必须互异`).toBe(3);
          for (const [name, key] of [
            ['d3', d3Key],
            ['d5', d5Key],
          ] as const) {
            const dayOfMonth = Number(key.slice(-2));
            expect(dayOfMonth, `${label} ${name}=${key} 日必须落在 1..28`).toBeGreaterThanOrEqual(
              1,
            );
            expect(dayOfMonth, `${label} ${name}=${key} 日必须落在 1..28`).toBeLessThanOrEqual(28);
          }
          checkedDays += 1;
        }
      }
    }
    expect(checkedDays, '2024~2027 覆盖天数（含 2024 闰年）').toBe(1461);
  });

  /** M6 日历/统计公共前置：360×800 → 导航 → fetch 夹具 → 等 boot 期请求链收敛 → 收掉提醒弹窗。 */
  const M6_STATS_SETUP = async (): Promise<void> => {
    await setDeviceMetrics(360, 800, true, 2);
    await navigate(baseUrl);
    await chrome!.ws.evaluate<void>(M6_STATS_FETCH_STUB);
    // 等待 boot 期（装桩前已发出的）列表 reload 链收敛，避免竞态写脏 service 缓存
    await chrome!.ws.evaluate<void>(`new Promise((r) => setTimeout(r, 260))`);
    await chrome!.ws.evaluate<void>(M6_DISMISS_EXPIRED);
  };

  interface M6Ac4Probe {
    titleText: string;
    titleWeight: string;
    legendCount: number;
    legendTexts: string[];
    legendSwatches: number;
    nav: Array<{ label: string; w: number; h: number; hasSvg: boolean }>;
    labelText: string;
    weekdayCount: number;
    spacerCount: number;
    spacerHidden: boolean;
    cellCount: number;
    todayCount: number;
    recordedCount: number;
    expectedRecorded: number;
    sealOnRecorded: number;
    sealW: number;
    minHeight: number;
    maxOverflowX: number;
    maxOverflowY: number;
    gridHasBadgeText: boolean;
    badChildren: number;
    numSampleClass: string;
    numSampleFontSize: string;
    font900: number;
    skeletonEmoji: string;
    fixedDescendantCount: number;
    pageOverflowX: number;
    docScrollWidth: number;
  }

  const M6_AC4_PROBE = (theme: 'light' | 'dark'): string => `(() => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        return (async () => {
          window.setAppTheme('${theme}');
          await wait(260);
          const rectOf = (el) => el.getBoundingClientRect();
          const page = document.getElementById('page-calendar');
          const title = page.querySelector('.m6-cal-title');
          const legendItems = Array.from(page.querySelectorAll('.m6-cal-legend-item'));
          const swatches = page.querySelectorAll('.m6-cal-legend-swatch-today, .m6-cal-legend-swatch-recorded');
          const navBtns = Array.from(page.querySelectorAll('.m6-cal-nav .lip-icon-btn'));
          const label = document.getElementById('calendarCurrentMonthLabel');
          const weekdays = page.querySelectorAll('.m6-cal-weekdays > span');
          const grid = document.getElementById('calendarDaysGrid');
          const spacers = grid.querySelectorAll('.m6-cal-spacer');
          const cells = Array.from(grid.querySelectorAll('.m6-cal-day'));
          const todayCells = cells.filter((c) => c.dataset.calToday === 'true');
          const recordedCells = cells.filter((c) => c.dataset.calRecorded === 'true');
          const fixture = window.__m6StatsFixture || { records: [], today: '' };
          const monthPrefix = (label.textContent || '').match(/^(\\d{4})年 (\\d{1,2})月$/);
          const monthPrefixKey = monthPrefix ? monthPrefix[1] + '-' + String(Number(monthPrefix[2])).padStart(2, '0') + '-' : '';
          const expectedRecorded = fixture.records.filter((r) => monthPrefixKey && r.recordDate.indexOf(monthPrefixKey) === 0).length;
          let minHeight = 999;
          let maxOverflowX = 0;
          let maxOverflowY = 0;
          let sealOnRecorded = 0;
          let sealW = 0;
          let badChildren = 0;
          let numSampleFontSize = '';
          cells.forEach((c) => {
            const rect = rectOf(c);
            minHeight = Math.min(minHeight, rect.height);
            maxOverflowX = Math.max(maxOverflowX, c.scrollWidth - c.clientWidth);
            maxOverflowY = Math.max(maxOverflowY, c.scrollHeight - c.clientHeight);
            const seal = c.querySelector('.m6-cal-seal');
            if (c.dataset.calRecorded === 'true') {
              if (seal) {
                sealOnRecorded += 1;
                sealW = Math.max(sealW, rectOf(seal).width);
              }
            }
            const bad = Array.from(c.children).some(
              (ch) => !(ch.tagName === 'SPAN' && /^m6-cal-(day-num|seal)/.test(ch.className || '')),
            );
            if (bad) badChildren += 1;
          });
          if (!cells.length) minHeight = 0;
          const firstNum = grid.querySelector('.m6-cal-day-num');
          if (firstNum && !numSampleFontSize) {
            numSampleFontSize = getComputedStyle(firstNum).fontSize;
          }
          const pageRect = rectOf(page);
          const clone = page.cloneNode(true);
          const shell = document.getElementById('appStageShell');
          return {
            titleText: title ? (title.textContent || '').trim() : 'missing',
            titleWeight: title ? getComputedStyle(title).fontWeight : 'missing',
            legendCount: legendItems.length,
            legendTexts: legendItems.map((item) => (item.textContent || '').trim()),
            legendSwatches: swatches.length,
            nav: navBtns.map((btn) => {
              const rect = rectOf(btn);
              return {
                label: btn.getAttribute('aria-label') || '',
                w: rect.width,
                h: rect.height,
                hasSvg: Boolean(btn.querySelector('svg')),
              };
            }),
            labelText: label ? (label.textContent || '') : 'missing',
            weekdayCount: weekdays.length,
            spacerCount: spacers.length,
            spacerHidden: spacers.length ? Array.from(spacers).every((s) => s.getAttribute('aria-hidden') === 'true') : true,
            cellCount: cells.length,
            todayCount: todayCells.length,
            recordedCount: recordedCells.length,
            expectedRecorded: expectedRecorded,
            sealOnRecorded: sealOnRecorded,
            sealW: sealW,
            minHeight: minHeight,
            maxOverflowX: maxOverflowX,
            maxOverflowY: maxOverflowY,
            gridHasBadgeText: (grid.textContent || '').indexOf('已打卡') >= 0,
            badChildren: badChildren,
            numSampleClass: firstNum ? firstNum.className || '' : 'missing',
            numSampleFontSize: numSampleFontSize || 'missing',
            font900: Array.from(page.querySelectorAll('*')).filter(
              (el) => getComputedStyle(el).fontWeight === '900',
            ).length,
            skeletonEmoji: ((clone.textContent || '').match(/\\p{Extended_Pictographic}/gu) || []).join(''),
            fixedDescendantCount: Array.from(shell.querySelectorAll('*')).filter((el) => {
              try {
                return getComputedStyle(el).position === 'fixed';
              } catch (e) {
                return false;
              }
            }).length,
            pageOverflowX: Math.max(0, Math.ceil(-pageRect.left), Math.ceil(pageRect.right - window.innerWidth)),
            docScrollWidth: document.documentElement.scrollWidth,
          };
        })();
      })()`;

  it('M6-AC4 真实月历：morph 直开日记 + 下月滑入 + 360px 明暗双态零溢出零900零Emoji', async () => {
    if (!requireRuntime()) return;

    await M6_STATS_SETUP();
    await chrome!.ws.evaluate<void>(`window.switchPage('calendar'); null`);
    await chrome!.ws.waitFor<number>(
      `document.querySelectorAll('#calendarDaysGrid > .m6-cal-day').length`,
      (count) => count >= 20,
      8000,
    );

    // ---------- ① 明暗双态静态巡检（页头结构 / 44px 格高 / 零文字徽标 / 壳内零 fixed） ----------
    for (const theme of ['light', 'dark'] as const) {
      const snap = await chrome!.ws.evaluate<M6Ac4Probe>(M6_AC4_PROBE(theme));
      console.info(
        `[chromium-safe-area] M6-AC4 ${theme} ${JSON.stringify({
          cells: snap.cellCount,
          today: snap.todayCount,
          recorded: snap.recordedCount,
          minHeight: snap.minHeight,
          font900: snap.font900,
          fixed: snap.fixedDescendantCount,
          emoji: snap.skeletonEmoji,
        })}`,
      );
      const label = `M6-AC4/${theme}`;
      // 页头：标题 700、双图例 + 微型色块、两颗 38×38 SVG 导航键、月标签格式
      expect(snap.titleText, `${label} 标题文案`).toBe('饮食日历');
      expect(snap.titleWeight, `${label} 标题字重 ${snap.titleWeight}`).toBe('700');
      expect(snap.legendCount, `${label} 图例项数`).toBe(2);
      expect(snap.legendTexts, `${label} 图例文案`).toEqual(['今日', '已打卡']);
      expect(snap.legendSwatches, `${label} 图例微型色块`).toBe(2);
      expect(snap.nav, `${label} 导航键数量`).toHaveLength(2);
      expect(snap.nav[0]!.label, `${label} 上月键 aria-label`).toBe('上个月');
      expect(snap.nav[1]!.label, `${label} 下月键 aria-label`).toBe('下个月');
      for (const btn of snap.nav) {
        expect(btn.w, `${label} 导航键「${btn.label}」宽 ${btn.w}`).toBeGreaterThanOrEqual(37.5);
        expect(btn.h, `${label} 导航键「${btn.label}」高 ${btn.h}`).toBeGreaterThanOrEqual(37.5);
        expect(btn.hasSvg, `${label} 导航键「${btn.label}」chevron SVG`).toBe(true);
      }
      expect(snap.labelText, `${label} 月标签格式 ${snap.labelText}`).toMatch(
        /^\d{4}年 \d{1,2}月$/,
      );
      expect(snap.weekdayCount, `${label} 星期表头`).toBe(7);
      // 网格：spacer aria-hidden、真实日期格、今日/已打卡/印章、44px、零文字徽标、格内只有数字+印章
      if (snap.spacerCount > 0) {
        expect(snap.spacerHidden, `${label} spacer aria-hidden`).toBe(true);
      }
      expect(snap.cellCount, `${label} 真实日期格数`).toBeGreaterThanOrEqual(28);
      expect(snap.todayCount, `${label} 今日格数`).toBe(1);
      expect(
        snap.recordedCount,
        `${label} 已打卡格数 ${snap.recordedCount} 应等于夹具本月记录 ${snap.expectedRecorded}`,
      ).toBe(snap.expectedRecorded);
      expect(snap.expectedRecorded, `${label} 夹具本月至少 1 条已打卡`).toBeGreaterThanOrEqual(1);
      expect(snap.sealOnRecorded, `${label} 已打卡格 5px 圆点印章`).toBe(snap.recordedCount);
      expect(snap.sealW, `${label} 印章直径 ${snap.sealW}`).toBeGreaterThanOrEqual(4);
      expect(snap.sealW, `${label} 印章直径 ${snap.sealW}`).toBeLessThanOrEqual(6);
      expect(snap.minHeight, `${label} 日期格最小高度 ${snap.minHeight}`).toBeGreaterThanOrEqual(
        44,
      );
      expect(snap.maxOverflowX, `${label} 日期格横向溢出 ${snap.maxOverflowX}`).toBeLessThanOrEqual(
        1,
      );
      expect(snap.maxOverflowY, `${label} 日期格纵向溢出 ${snap.maxOverflowY}`).toBeLessThanOrEqual(
        1,
      );
      expect(snap.gridHasBadgeText, `${label} 网格内出现「已打卡」文字徽标`).toBe(false);
      expect(snap.badChildren, `${label} 日期格内非法子节点`).toBe(0);
      expect(snap.numSampleClass, `${label} 日期数字类名`).toContain('m6-cal-day-num');
      expect(snap.numSampleFontSize, `${label} 日期数字 15px`).toBe('15px');
      // 页面级：零 900 字重 / 零骨架 Emoji / 零横向溢出 / #appStageShell 壳内零 fixed 后代
      expect(snap.font900, `${label} font-weight 900 元素数`).toBe(0);
      expect(snap.skeletonEmoji, `${label} 骨架 Emoji「${snap.skeletonEmoji}」`).toBe('');
      expect(snap.pageOverflowX, `${label} #page-calendar 越界`).toBe(0);
      expect(snap.docScrollWidth, `${label} document 横向滚动宽`).toBeLessThanOrEqual(361);
      expect(snap.fixedDescendantCount, `${label} #appStageShell 内 position: fixed 后代数`).toBe(
        0,
      );
    }

    // ---------- ② morph 源直开日记：点击已打卡格 → morphOrigin 指向该格 ----------
    interface M6Ac4Morph {
      missingRecordedCell: boolean;
      morphingAtOpen: boolean;
      transformAtOpen: string;
      topName: string | null;
      modalVisible: boolean;
      originElementHit: boolean;
      originRect: { left: number; top: number; width: number; height: number } | null;
      cellRect: { left: number; top: number; width: number; height: number };
      hiddenAfterClose: boolean;
    }
    const morph = await chrome!.ws.evaluate<M6Ac4Morph>(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const grid = document.getElementById('calendarDaysGrid');
        const cell = grid.querySelector('.m6-cal-day[data-cal-recorded="true"]');
        if (!cell) return { missingRecordedCell: true };
        const modal = document.getElementById('modalDailyDiary');
        const dialog = modal.querySelector('.modal-dialog');
        const cellRect = cell.getBoundingClientRect();
        // el.click() 会先触发 document 捕获阶段 trackMorphInteraction（500ms 窗口），
        // adapter open 包装在同步段捕获 morph 源并写入 pending 槽位 → originalOpen 消费。
        cell.click();
        const morphingAtOpen = dialog.classList.contains('is-morphing');
        const transformAtOpen = dialog.style.transform || '';
        await wait(90);
        const top = window.BentoModal.getTop();
        const origin = top ? top.morphOrigin : null;
        const originElementHit = Boolean(origin && origin.element === cell);
        const originRect = origin && origin.rect ? origin.rect : null;
        const modalVisible = !modal.classList.contains('hidden');
        const topName = top ? top.name : null;
        window.BentoModal.close(true);
        await wait(320);
        return {
          missingRecordedCell: false,
          morphingAtOpen: morphingAtOpen,
          transformAtOpen: transformAtOpen,
          topName: topName,
          modalVisible: modalVisible,
          originElementHit: originElementHit,
          originRect: originRect,
          cellRect: { left: cellRect.left, top: cellRect.top, width: cellRect.width, height: cellRect.height },
          hiddenAfterClose: modal.classList.contains('hidden'),
        };
      })()`);
    console.info(
      `[chromium-safe-area] M6-AC4 morph ${JSON.stringify({
        morphing: morph.morphingAtOpen,
        originHit: morph.originElementHit,
        topName: morph.topName,
      })}`,
    );
    expect(morph.missingRecordedCell, 'M6-AC4 已打卡格缺失').toBe(false);
    expect(
      morph.morphingAtOpen || morph.transformAtOpen !== '',
      `打开瞬间 .modal-dialog 必须带 is-morphing 或内联 transform（morphing=${morph.morphingAtOpen} transform=${morph.transformAtOpen}）`,
    ).toBe(true);
    expect(morph.topName, 'BentoModal 栈顶').toBe('dailyDiary');
    expect(morph.modalVisible, '#modalDailyDiary 可见').toBe(true);
    expect(morph.originElementHit, 'morphOrigin.element 必须指向被点击的日期格').toBe(true);
    expect(morph.originRect, 'morphOrigin.rect 缺失').not.toBeNull();
    const originRect = morph.originRect!;
    expect(
      Math.abs(originRect.left - morph.cellRect.left),
      `morph rect.left ${originRect.left} vs cell ${morph.cellRect.left}`,
    ).toBeLessThanOrEqual(1.5);
    expect(
      Math.abs(originRect.top - morph.cellRect.top),
      `morph rect.top ${originRect.top} vs cell ${morph.cellRect.top}`,
    ).toBeLessThanOrEqual(1.5);
    expect(
      Math.abs(originRect.width - morph.cellRect.width),
      `morph rect.width ${originRect.width} vs cell ${morph.cellRect.width}`,
    ).toBeLessThanOrEqual(1.5);
    expect(
      Math.abs(originRect.height - morph.cellRect.height),
      `morph rect.height ${originRect.height} vs cell ${morph.cellRect.height}`,
    ).toBeLessThanOrEqual(1.5);
    expect(morph.hiddenAfterClose, '关闭后 #modalDailyDiary 已 hidden').toBe(true);

    // ---------- ③ 翻月：下月按钮 → 右滑入动画 + 月标签推进 + 日期集合推进 ----------
    interface M6Ac4Month {
      beforeLabel: string;
      midLabel: string;
      afterLabel: string;
      sawEnterNext: boolean;
      expectedPrefix: string;
      afterDates: string[];
      recordedAfter: number;
    }
    const month = await chrome!.ws.evaluate<M6Ac4Month>(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const grid = document.getElementById('calendarDaysGrid');
        const label = document.getElementById('calendarCurrentMonthLabel');
        const pad = (n) => String(n).padStart(2, '0');
        const parseLabel = (text) => {
          const m = /^(\\d{4})年 (\\d{1,2})月$/.exec(text || '');
          return m ? { y: Number(m[1]), mo: Number(m[2]) } : null;
        };
        const beforeLabel = label.textContent || '';
        const before = parseLabel(beforeLabel);
        if (!before) return { beforeLabel: beforeLabel, midLabel: '', afterLabel: '', sawEnterNext: false, expectedPrefix: '', afterDates: [], recordedAfter: -1 };
        const next = before.mo === 12 ? { y: before.y + 1, mo: 1 } : { y: before.y, mo: before.mo + 1 };
        const expectedPrefix = next.y + '-' + pad(next.mo) + '-';
        const classes = new Set();
        const obs = new MutationObserver(() => {
          if (grid.classList.contains('m6-cal-enter-next')) classes.add('m6-cal-enter-next');
          if (grid.classList.contains('m6-cal-enter-prev')) classes.add('m6-cal-enter-prev');
        });
        obs.observe(grid, { attributes: true, attributeFilter: ['class'] });
        const btn = document.querySelector('.m6-cal-nav button[aria-label="下个月"]');
        btn.click();
        // 400ms 滑入动画未结束前采样；MutationObserver 历史保证类被清除后仍可断言
        await wait(160);
        const sawEnterNext = classes.has('m6-cal-enter-next');
        const midLabel = label.textContent || '';
        obs.disconnect();
        await wait(560);
        const afterDates = Array.from(grid.querySelectorAll('.m6-cal-day')).map((c) => c.dataset.date || '');
        const recordedAfter = grid.querySelectorAll('.m6-cal-day[data-cal-recorded="true"]').length;
        return {
          beforeLabel: beforeLabel,
          midLabel: midLabel,
          afterLabel: label.textContent || '',
          sawEnterNext: sawEnterNext,
          expectedPrefix: expectedPrefix,
          afterDates: afterDates,
          recordedAfter: recordedAfter,
        };
      })()`);
    console.info(
      `[chromium-safe-area] M6-AC4 month ${JSON.stringify({
        before: month.beforeLabel,
        mid: month.midLabel,
        after: month.afterLabel,
        enterNext: month.sawEnterNext,
        cells: month.afterDates.length,
        recorded: month.recordedAfter,
      })}`,
    );
    expect(month.beforeLabel, '翻月前月标签格式').toMatch(/^\d{4}年 \d{1,2}月$/);
    expect(
      month.sawEnterNext,
      '点击下月后必须观察到 #calendarDaysGrid.m6-cal-enter-next 滑入类',
    ).toBe(true);
    expect(month.afterLabel, '翻月后月标签格式').toMatch(/^\d{4}年 \d{1,2}月$/);
    expect(month.afterLabel, '翻月后月标签必须推进').not.toBe(month.beforeLabel);
    expect(month.afterDates.length, '下月日期格数量').toBeGreaterThanOrEqual(28);
    for (const date of month.afterDates) {
      expect(
        date.indexOf(month.expectedPrefix),
        `下月日期 ${date} 应以 ${month.expectedPrefix} 开头`,
      ).toBe(0);
    }
    expect(month.recordedAfter, '下月（夹具无记录）不得出现已打卡格').toBe(0);

    await chrome!.ws.evaluate<void>(`window.setAppTheme('light')`);
    await navigate(baseUrl);
  }, 240000);

  interface M6Ac5Probe {
    titleRowRect: { top: number; bottom: number; left: number; right: number };
    hintRect: { top: number; bottom: number; left: number; right: number };
    hintOverlap: boolean;
    hintOverflow: number;
    channelLegendExists: boolean;
    channelItems: number;
    channelMinH: number;
    channelBadWs: number;
    channelMaxOverflow: number;
    channelContainerRight: number;
    channelContainerOverflow: number;
    satietyLegendExists: boolean;
    satietyItems: number;
    satietyMinH: number;
    satietyBadWs: number;
    satietyMaxOverflow: number;
    satietyContainerRight: number;
    satietyHeadOverlap: boolean;
    scoreOverflow: number;
    chipMonth: { h: number; ws: string; overflow: number };
    chipWeek: { h: number; ws: string; overflow: number };
    chipTopSpread: number;
    kpiMaxOverflow: number;
    kpiColWidthSpread: number;
    kpiMinPadding: number;
    kpiSubEllipsis: boolean;
    font900: number;
    skeletonEmoji: string;
    pageOverflowX: number;
    docScrollWidth: number;
  }

  const M6_AC5_PROBE = (theme: 'light' | 'dark'): string => `(() => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        return (async () => {
          window.setAppTheme('${theme}');
          await wait(260);
          const rectOf = (el) => el.getBoundingClientRect();
          const pack = (el) => {
            const rect = rectOf(el);
            return { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right, width: rect.width, height: rect.height };
          };
          const overlaps = (a, b) =>
            a.width > 0 && b.width > 0 &&
            a.right > b.left + 0.5 && a.left < b.right - 0.5 &&
            a.bottom > b.top + 0.5 && a.top < b.bottom - 0.5;
          const page = document.getElementById('page-statistics');
          const titleRow = page.querySelector('.m6-chart-title-row');
          const hint = document.getElementById('calorieReferenceHint');
          const titleRowRect = titleRow ? pack(titleRow) : { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 };
          const hintRectRaw = hint ? pack(hint) : { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 };
          const legendMetric = (listId) => {
            const list = document.getElementById(listId);
            if (!list) return null;
            const items = Array.from(list.querySelectorAll('.m6-legend-item'));
            let minH = 999;
            let badWs = 0;
            let maxOverflow = 0;
            items.forEach((item) => {
              minH = Math.min(minH, rectOf(item).height);
              if (getComputedStyle(item).whiteSpace !== 'nowrap') badWs += 1;
              maxOverflow = Math.max(maxOverflow, item.scrollWidth - item.clientWidth);
            });
            if (!items.length) minH = 0;
            const rect = rectOf(list);
            return {
              exists: true,
              items: items.length,
              minH: minH,
              badWs: badWs,
              maxOverflow: maxOverflow,
              containerRight: rect.right,
              containerOverflow: list.scrollWidth - list.clientWidth,
            };
          };
          const channel = legendMetric('channelLegendList') || { exists: false, items: 0, minH: 0, badWs: 0, maxOverflow: 999, containerRight: 9999, containerOverflow: 999 };
          const satiety = legendMetric('satietyLegendList') || { exists: false, items: 0, minH: 0, badWs: 0, maxOverflow: 999, containerRight: 9999, containerOverflow: 999 };
          const satietyTitle = page.querySelector('.m6-satiety-title');
          const score = document.getElementById('statSatietyScore');
          const satietyTitleRect = satietyTitle ? pack(satietyTitle) : { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 };
          const scoreRect = score ? pack(score) : { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 };
          const chipMetric = (id) => {
            const chip = document.getElementById(id);
            if (!chip) return { h: 0, ws: 'missing', overflow: 999 };
            const rect = rectOf(chip);
            return { h: rect.height, ws: getComputedStyle(chip).whiteSpace, overflow: chip.scrollWidth - chip.clientWidth };
          };
          const chipMonthRaw = chipMetric('btnStatsRangeMonth');
          const chipWeekRaw = chipMetric('btnStatsRangeWeek');
          const monthChip = document.getElementById('btnStatsRangeMonth');
          const weekChip = document.getElementById('btnStatsRangeWeek');
          const chipTopSpread = monthChip && weekChip ? Math.abs(rectOf(monthChip).top - rectOf(weekChip).top) : 999;
          const kpiIds = ['statTotalExpense', 'statTakeoutExpense', 'statDineInExpense', 'statSavedExpense'];
          let kpiMaxOverflow = 0;
          kpiIds.forEach((id) => {
            const el = document.getElementById(id);
            if (el) kpiMaxOverflow = Math.max(kpiMaxOverflow, el.scrollWidth - el.clientWidth);
          });
          const kpiCards = Array.from(document.querySelectorAll('.m6-kpi-grid > .m6-kpi-card'));
          let kpiMinPadding = 999;
          kpiCards.forEach((card) => {
            kpiMinPadding = Math.min(kpiMinPadding, parseFloat(getComputedStyle(card).paddingLeft) || 0);
          });
          if (!kpiCards.length) kpiMinPadding = 0;
          const firstRow = kpiCards.slice(0, 2);
          const kpiColWidthSpread = firstRow.length === 2 ? Math.abs(rectOf(firstRow[0]).width - rectOf(firstRow[1]).width) : 999;
          const sub = document.getElementById('statExpenseSub');
          const pageRect = rectOf(page);
          const clone = page.cloneNode(true);
          return {
            titleRowRect: { top: titleRowRect.top, bottom: titleRowRect.bottom, left: titleRowRect.left, right: titleRowRect.right },
            hintRect: { top: hintRectRaw.top, bottom: hintRectRaw.bottom, left: hintRectRaw.left, right: hintRectRaw.right },
            hintOverlap: overlaps(titleRowRect, hintRectRaw),
            hintOverflow: hint ? hint.scrollWidth - hint.clientWidth : 999,
            channelLegendExists: channel.exists,
            channelItems: channel.items,
            channelMinH: channel.minH,
            channelBadWs: channel.badWs,
            channelMaxOverflow: channel.maxOverflow,
            channelContainerRight: channel.containerRight,
            channelContainerOverflow: channel.containerOverflow,
            satietyLegendExists: satiety.exists,
            satietyItems: satiety.items,
            satietyMinH: satiety.minH,
            satietyBadWs: satiety.badWs,
            satietyMaxOverflow: satiety.maxOverflow,
            satietyContainerRight: satiety.containerRight,
            satietyHeadOverlap: overlaps(satietyTitleRect, scoreRect),
            scoreOverflow: score ? score.scrollWidth - score.clientWidth : 999,
            chipMonth: chipMonthRaw,
            chipWeek: chipWeekRaw,
            chipTopSpread: chipTopSpread,
            kpiMaxOverflow: kpiMaxOverflow,
            kpiColWidthSpread: kpiColWidthSpread,
            kpiMinPadding: kpiMinPadding,
            kpiSubEllipsis: sub ? getComputedStyle(sub).textOverflow === 'ellipsis' : false,
            font900: Array.from(page.querySelectorAll('*')).filter(
              (el) => getComputedStyle(el).fontWeight === '900',
            ).length,
            skeletonEmoji: ((clone.textContent || '').match(/\\p{Extended_Pictographic}/gu) || []).join(''),
            pageOverflowX: Math.max(0, Math.ceil(-pageRect.left), Math.ceil(pageRect.right - window.innerWidth)),
            docScrollWidth: document.documentElement.scrollWidth,
          };
        })();
      })()`;

  it('M6-AC5 统计 360px 明暗双态几何：副标独立行 / 图例零折字 / 周期 chip 对齐 / KPI 等宽', async () => {
    if (!requireRuntime()) return;

    await M6_STATS_SETUP();
    await chrome!.ws.evaluate<void>(`window.switchPage('statistics'); null`);
    await chrome!.ws.waitFor<boolean>(
      `document.querySelectorAll('#channelLegendList .m6-legend-item').length >= 3 && Boolean(document.querySelector('#chartCalorieTrendWrap svg'))`,
      (ready) => ready === true,
      8000,
    );

    for (const theme of ['light', 'dark'] as const) {
      const snap = await chrome!.ws.evaluate<M6Ac5Probe>(M6_AC5_PROBE(theme));
      console.info(
        `[chromium-safe-area] M6-AC5 ${theme} ${JSON.stringify({
          hintOverlap: snap.hintOverlap,
          channel: [snap.channelItems, snap.channelMinH],
          satiety: [snap.satietyItems, snap.satietyMinH],
          chips: [snap.chipMonth.h, snap.chipWeek.h, snap.chipTopSpread],
          kpi: [snap.kpiMaxOverflow, snap.kpiColWidthSpread, snap.kpiMinPadding],
        })}`,
      );
      const label = `M6-AC5/${theme}`;
      // 卡路里头部：标题行与参考基准副标独立两行，矩形不相交且副标零横向溢出
      expect(snap.hintOverlap, `${label} 标题行与副标行重叠`).toBe(false);
      expect(
        snap.hintRect.top,
        `${label} 副标必须位于标题行下方（titleRow.bottom=${snap.titleRowRect.bottom} hint.top=${snap.hintRect.top}）`,
      ).toBeGreaterThanOrEqual(snap.titleRowRect.bottom - 0.5);
      expect(snap.hintOverflow, `${label} 副标横向溢出 ${snap.hintOverflow}`).toBeLessThanOrEqual(
        1,
      );
      // 渠道图例：3 项（CUSTOM=0 被滤）、每颗 ≥36px nowrap 零折字、容器不越 360
      expect(snap.channelLegendExists, `${label} #channelLegendList 存在`).toBe(true);
      expect(snap.channelItems, `${label} 渠道图例项数`).toBe(3);
      expect(
        snap.channelMinH,
        `${label} 渠道图例最小高 ${snap.channelMinH}`,
      ).toBeGreaterThanOrEqual(36);
      expect(snap.channelBadWs, `${label} 渠道图例非 nowrap 项`).toBe(0);
      expect(
        snap.channelMaxOverflow,
        `${label} 渠道图例折字 ${snap.channelMaxOverflow}`,
      ).toBeLessThanOrEqual(1);
      expect(
        snap.channelContainerRight,
        `${label} 渠道图例容器右缘 ${snap.channelContainerRight}`,
      ).toBeLessThanOrEqual(360.5);
      expect(snap.channelContainerOverflow, `${label} 渠道图例容器溢出`).toBeLessThanOrEqual(1);
      // 饱腹图例：恒 3 项短标签，同样的几何契约
      expect(snap.satietyLegendExists, `${label} #satietyLegendList 存在`).toBe(true);
      expect(snap.satietyItems, `${label} 饱腹图例项数`).toBe(3);
      expect(
        snap.satietyMinH,
        `${label} 饱腹图例最小高 ${snap.satietyMinH}`,
      ).toBeGreaterThanOrEqual(36);
      expect(snap.satietyBadWs, `${label} 饱腹图例非 nowrap 项`).toBe(0);
      expect(
        snap.satietyMaxOverflow,
        `${label} 饱腹图例折字 ${snap.satietyMaxOverflow}`,
      ).toBeLessThanOrEqual(1);
      expect(
        snap.satietyContainerRight,
        `${label} 饱腹图例容器右缘 ${snap.satietyContainerRight}`,
      ).toBeLessThanOrEqual(360.5);
      // 饱腹头：标题与分数胶囊 360px 下允许换行但绝不重叠，分数自身零溢出
      expect(snap.satietyHeadOverlap, `${label} 饱腹标题与分数重叠`).toBe(false);
      expect(snap.scoreOverflow, `${label} 分数胶囊溢出 ${snap.scoreOverflow}`).toBeLessThanOrEqual(
        1,
      );
      // 周期 chip：≥36px nowrap 零溢出、两颗顶部对齐
      expect(snap.chipMonth.h, `${label} 本月 chip 高 ${snap.chipMonth.h}`).toBeGreaterThanOrEqual(
        36,
      );
      expect(snap.chipWeek.h, `${label} 近7天 chip 高 ${snap.chipWeek.h}`).toBeGreaterThanOrEqual(
        36,
      );
      expect(snap.chipMonth.ws, `${label} 本月 chip nowrap`).toBe('nowrap');
      expect(snap.chipWeek.ws, `${label} 近7天 chip nowrap`).toBe('nowrap');
      expect(snap.chipMonth.overflow, `${label} 本月 chip 溢出`).toBeLessThanOrEqual(1);
      expect(snap.chipWeek.overflow, `${label} 近7天 chip 溢出`).toBeLessThanOrEqual(1);
      expect(
        snap.chipTopSpread,
        `${label} chip 顶部极差 ${snap.chipTopSpread}`,
      ).toBeLessThanOrEqual(1);
      // KPI：4 张卡金额零溢出、两列等宽（差 ≤1px）、内边距 ≥12px、副标 ellipsis
      expect(
        snap.kpiMaxOverflow,
        `${label} KPI 金额溢出 ${snap.kpiMaxOverflow}`,
      ).toBeLessThanOrEqual(1);
      expect(
        snap.kpiColWidthSpread,
        `${label} KPI 两列宽度差 ${snap.kpiColWidthSpread}`,
      ).toBeLessThanOrEqual(1);
      expect(
        snap.kpiMinPadding,
        `${label} KPI 最小内边距 ${snap.kpiMinPadding}`,
      ).toBeGreaterThanOrEqual(12);
      expect(snap.kpiSubEllipsis, `${label} KPI 副标 text-overflow ellipsis`).toBe(true);
      // 页面级：零 900 / 零 Emoji / 零越界
      expect(snap.font900, `${label} font-weight 900 元素数`).toBe(0);
      expect(snap.skeletonEmoji, `${label} 骨架 Emoji「${snap.skeletonEmoji}」`).toBe('');
      expect(snap.pageOverflowX, `${label} #page-statistics 越界`).toBe(0);
      expect(snap.docScrollWidth, `${label} document 横向滚动宽`).toBeLessThanOrEqual(361);
    }

    await chrome!.ws.evaluate<void>(`window.setAppTheme('light')`);
    await navigate(baseUrl);
  }, 240000);

  interface M6Ac6Probe {
    groupCount: number;
    stubCount: number;
    growCount: number;
    todayExists: boolean;
    todayFill: string;
    lipFill: string;
    lipHeightAttr: string;
    overExists: boolean;
    overStroke: string;
    overStrokeWidth: number;
    normalFill: string;
    stubExists: boolean;
    stubHasCalories: boolean;
    readoutBefore: string;
    readoutAfter: string;
    selectedAfter: boolean;
    weekPressed: string;
    monthPressed: string;
    enterStatsSeen: boolean;
    enterSatietySeen: boolean;
    font900: number;
    skeletonEmoji: string;
    pageOverflowX: number;
  }

  const M6_AC6_PROBE = (theme: 'light' | 'dark'): string => `(() => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        return (async () => {
          window.setAppTheme('${theme}');
          await wait(260);
          // 恢复自然月口径，保证双态循环都从同一数据态出发
          window.switchStatsRange('month');
          await wait(560);
          const rectOf = (el) => el.getBoundingClientRect();
          const wrap = document.getElementById('chartCalorieTrendWrap');
          const fixture = window.__m6StatsFixture;
          const readout = document.getElementById('calorieActiveReadout');
          // ① 点击非今日已记录柱：readoutBefore/After 必须在后续重绘前读取
          const groupsBefore = Array.from(wrap.querySelectorAll('g.m6-cal-bar-group'));
          const target = groupsBefore.find((g) => g.dataset.date === fixture.d3);
          const readoutBefore = readout ? (readout.textContent || '') : '';
          if (target) {
            target.dispatchEvent(new MouseEvent('click', { bubbles: true }));
            await wait(40);
          }
          const readoutAfter = readout ? (readout.textContent || '') : '';
          const selectedAfter = target ? target.classList.contains('is-selected') : false;
          // ② week 切换：MutationObserver 历史记录入场类（fetch 完成后才加类，直接轮询易错过）
          const channelWrap = document.getElementById('chartChannelDonutWrap');
          const satietyBar = document.getElementById('satietyBarContainer');
          const enterSeen = { stats: false, satiety: false };
          const obs = new MutationObserver(() => {
            if (wrap.classList.contains('is-stats-enter') || (channelWrap && channelWrap.classList.contains('is-stats-enter'))) enterSeen.stats = true;
            if (satietyBar && satietyBar.classList.contains('m6-satiety-enter')) enterSeen.satiety = true;
          });
          [wrap, channelWrap, satietyBar].forEach((node) => {
            if (node) obs.observe(node, { attributes: true, attributeFilter: ['class'] });
          });
          const weekBtn = document.getElementById('btnStatsRangeWeek');
          weekBtn.click();
          await wait(620);
          obs.disconnect();
          const weekPressed = weekBtn.getAttribute('aria-pressed');
          const monthBtn = document.getElementById('btnStatsRangeMonth');
          const monthPressed = monthBtn.getAttribute('aria-pressed');
          // ③ 恢复自然月并等 settle：所有元素读取必须在最终重绘之后重新查询，
          //    重绘 replaceChildren 会让旧引用脱离文档（getComputedStyle 返回空串）。
          window.switchStatsRange('month');
          await wait(560);
          const groups = Array.from(wrap.querySelectorAll('g.m6-cal-bar-group'));
          const stubs = Array.from(wrap.querySelectorAll('rect[data-empty-stub="true"]'));
          const todayGroup = wrap.querySelector('g.m6-cal-bar-group[data-is-today="true"]');
          const todayRect = todayGroup ? todayGroup.querySelector('rect[data-calories]') : null;
          const lipRect = todayGroup ? todayGroup.querySelectorAll('rect')[1] : null;
          const overGroup = groups.find((g) => g.dataset.date === fixture.d3);
          const overRect = overGroup ? overGroup.querySelector('rect[data-calories]') : null;
          const normalGroup = groups.find((g) => g.dataset.date === fixture.d5);
          const normalRect = normalGroup ? normalGroup.querySelector('rect[data-calories]') : null;
          const page = document.getElementById('page-statistics');
          const clone = page.cloneNode(true);
          return {
            groupCount: groups.length,
            stubCount: stubs.length,
            growCount: wrap.querySelectorAll('.m6-cal-bar-group.m6-bar-grow').length,
            todayExists: Boolean(todayRect),
            todayFill: todayRect ? getComputedStyle(todayRect).fill : 'missing',
            lipFill: lipRect ? getComputedStyle(lipRect).fill : 'missing',
            lipHeightAttr: lipRect ? lipRect.getAttribute('height') || '' : 'missing',
            overExists: Boolean(overRect),
            overStroke: overRect ? getComputedStyle(overRect).stroke : 'missing',
            overStrokeWidth: overRect ? parseFloat(getComputedStyle(overRect).strokeWidth) || 0 : 0,
            normalFill: normalRect ? getComputedStyle(normalRect).fill : 'missing',
            stubExists: stubs.length > 0,
            stubHasCalories: stubs.some((s) => s.hasAttribute('data-calories')),
            readoutBefore: readoutBefore,
            readoutAfter: readoutAfter,
            selectedAfter: selectedAfter,
            weekPressed: weekPressed || 'missing',
            monthPressed: monthPressed || 'missing',
            enterStatsSeen: enterSeen.stats,
            enterSatietySeen: enterSeen.satiety,
            font900: Array.from(page.querySelectorAll('*')).filter(
              (el) => getComputedStyle(el).fontWeight === '900',
            ).length,
            skeletonEmoji: ((clone.textContent || '').match(/\\p{Extended_Pictographic}/gu) || []).join(''),
            pageOverflowX: Math.max(0, Math.ceil(-rectOf(page).left), Math.ceil(rectOf(page).right - window.innerWidth)),
          };
        })();
      })()`;

  it('M6-AC6 真实统计柱：今日杏橘+暗杏橘下唇 / 超基准描边 / 选中 readout / week 切换 / reduce 降级', async () => {
    if (!requireRuntime()) return;

    await M6_STATS_SETUP();
    await chrome!.ws.evaluate<void>(`window.switchPage('statistics'); null`);
    await chrome!.ws.waitFor<boolean>(
      `Boolean(document.querySelector('#chartCalorieTrendWrap svg'))`,
      (ready) => ready === true,
      8000,
    );

    // ---------- ① 明暗双态：柱色语义 + 交互 + 入场类历史 ----------
    // 语义色 token（index.html L1796/L1809 light、L1836/L1849 dark）
    const forestRgb = (theme: 'light' | 'dark'): string =>
      theme === 'light' ? 'rgb(31, 77, 64)' : 'rgb(143, 205, 182)';
    const dangerRgb = (theme: 'light' | 'dark'): string =>
      theme === 'light' ? 'rgb(180, 83, 60)' : 'rgb(224, 133, 106)';
    for (const theme of ['light', 'dark'] as const) {
      const snap = await chrome!.ws.evaluate<M6Ac6Probe>(M6_AC6_PROBE(theme));
      console.info(
        `[chromium-safe-area] M6-AC6 ${theme} ${JSON.stringify({
          groups: snap.groupCount,
          stubs: snap.stubCount,
          grow: snap.growCount,
          todayFill: snap.todayFill,
          lipFill: snap.lipFill,
          overStroke: snap.overStroke,
          readout: [snap.readoutBefore, snap.readoutAfter],
          enter: [snap.enterStatsSeen, snap.enterSatietySeen],
        })}`,
      );
      const label = `M6-AC6/${theme}`;
      // 结构：month 视图 3 个已记录组 + 若干空桩；
      // adapter renderCalorieChart 给每根已记录柱挂 m6-bar-grow（错峰 ≤20ms，google2-adapter.js:6101）
      expect(snap.groupCount, `${label} 已记录柱组数`).toBe(3);
      expect(snap.stubCount, `${label} 未记录空桩数`).toBeGreaterThanOrEqual(1);
      expect(snap.todayExists, `${label} 今日柱存在`).toBe(true);
      expect(snap.growCount, `${label} 蓄力生长柱数 ${snap.growCount}`).toBe(snap.groupCount);
      // 今日柱：杏橘 #F2A65A 主柱 + #C97F2E 3px 实体下唇
      expect(snap.todayFill, `${label} 今日柱 fill ${snap.todayFill}`).toBe('rgb(242, 166, 90)');
      expect(snap.lipFill, `${label} 今日下唇 fill ${snap.lipFill}`).toBe('rgb(201, 127, 46)');
      expect(snap.lipHeightAttr, `${label} 下唇高度属性`).toBe('3');
      // 超基准（2350 > 2000）：danger 语义色描边 1.5px，随明暗切换
      expect(snap.overExists, `${label} 超基准柱存在`).toBe(true);
      expect(snap.overStroke, `${label} 超基准描边色 ${snap.overStroke}`).toBe(dangerRgb(theme));
      expect(snap.overStrokeWidth, `${label} 超基准描边宽`).toBe(1.5);
      // 普通已记录日：森林绿主柱，随明暗切换
      expect(snap.normalFill, `${label} 普通柱 fill ${snap.normalFill}`).toBe(forestRgb(theme));
      // 未记录日：只有空桩，绝不伪造热量
      expect(snap.stubExists, `${label} 空桩存在`).toBe(true);
      expect(snap.stubHasCalories, `${label} 空桩携带 data-calories`).toBe(false);
      // 点击非今日已记录柱：readout 更新为「MM-DD · N,NNN kcal」且柱组选中
      expect(snap.readoutBefore, `${label} 初始 readout`).toMatch(/^\d{2}-\d{2} · [\d,]+ kcal$/);
      expect(snap.readoutAfter, `${label} 点击后 readout`).toMatch(/^\d{2}-\d{2} · [\d,]+ kcal$/);
      expect(
        snap.readoutAfter,
        `${label} 点击柱组后 readout 必须变化：${snap.readoutBefore} -> ${snap.readoutAfter}`,
      ).not.toBe(snap.readoutBefore);
      expect(snap.selectedAfter, `${label} 柱组 is-selected`).toBe(true);
      // week 切换：aria-pressed 翻转 + 图表入场类被观察到
      expect(snap.weekPressed, `${label} week chip aria-pressed`).toBe('true');
      expect(snap.monthPressed, `${label} month chip aria-pressed`).toBe('false');
      expect(snap.enterStatsSeen, `${label} 图表 is-stats-enter 入场类`).toBe(true);
      expect(snap.enterSatietySeen, `${label} 饱腹条 m6-satiety-enter 入场类`).toBe(true);
      // 页面级
      expect(snap.font900, `${label} font-weight 900 元素数`).toBe(0);
      expect(snap.skeletonEmoji, `${label} 骨架 Emoji「${snap.skeletonEmoji}」`).toBe('');
      expect(snap.pageOverflowX, `${label} #page-statistics 越界`).toBe(0);
    }

    // ---------- ② reduce 降级：零蓄力柱 / 动画归零 / readout 与日记交互保留 ----------
    await chrome!.ws.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    await navigate(baseUrl);
    await chrome!.ws.evaluate<void>(M6_STATS_FETCH_STUB);
    await chrome!.ws.evaluate<void>(`new Promise((r) => setTimeout(r, 260))`);
    await chrome!.ws.evaluate<void>(M6_DISMISS_EXPIRED);
    await chrome!.ws.evaluate<void>(`window.switchPage('statistics'); null`);
    await chrome!.ws.waitFor<boolean>(
      `Boolean(document.querySelector('#chartCalorieTrendWrap svg'))`,
      (ready) => ready === true,
      8000,
    );
    interface M6Ac6Reduced {
      missingTarget: boolean;
      growCount: number;
      animDuration: string;
      readoutBefore: string;
      readoutAfter: string;
      selectedAfter: boolean;
    }
    const reduced = await chrome!.ws.evaluate<M6Ac6Reduced>(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const wrap = document.getElementById('chartCalorieTrendWrap');
        const group = wrap.querySelector('.m6-cal-bar-group');
        const growCount = wrap.querySelectorAll('.m6-bar-grow').length;
        const animDuration = group ? getComputedStyle(group).animationDuration : 'missing';
        const readout = document.getElementById('calorieActiveReadout');
        const readoutBefore = readout ? (readout.textContent || '') : '';
        const target = Array.from(wrap.querySelectorAll('g.m6-cal-bar-group')).find(
          (g) => g.dataset.date === window.__m6StatsFixture.d3,
        );
        if (!target) return { missingTarget: true, growCount: growCount, animDuration: animDuration, readoutBefore: readoutBefore, readoutAfter: '', selectedAfter: false };
        target.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await wait(40);
        return {
          missingTarget: false,
          growCount: growCount,
          animDuration: animDuration,
          readoutBefore: readoutBefore,
          readoutAfter: readout ? (readout.textContent || '') : '',
          selectedAfter: target.classList.contains('is-selected'),
        };
      })()`);
    console.info(
      `[chromium-safe-area] M6-AC6 reduce ${JSON.stringify({
        grow: reduced.growCount,
        anim: reduced.animDuration,
        readout: [reduced.readoutBefore, reduced.readoutAfter],
      })}`,
    );
    expect(reduced.missingTarget, 'reduce 段超基准柱缺失').toBe(false);
    expect(reduced.growCount, `reduce 下 .m6-bar-grow 数量 ${reduced.growCount}`).toBe(0);
    const durations = reduced.animDuration
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) =>
        part.endsWith('ms') ? Number.parseFloat(part) / 1000 : Number.parseFloat(part),
      );
    expect(durations.length, 'reduce 下必须能读到柱组 animationDuration').toBeGreaterThan(0);
    for (const duration of durations) {
      expect(
        duration,
        `reduce 下柱组 animationDuration=${reduced.animDuration} 每一项必须归零级`,
      ).toBeLessThanOrEqual(0.001);
    }
    expect(reduced.readoutAfter, 'reduce 下点击柱组仍更新 readout').toMatch(
      /^\d{2}-\d{2} · [\d,]+ kcal$/,
    );
    expect(reduced.readoutAfter).not.toBe(reduced.readoutBefore);
    expect(reduced.selectedAfter, 'reduce 下柱组 is-selected').toBe(true);

    // reduce 下日历点击日期格仍能打开日记弹窗
    await chrome!.ws.evaluate<void>(`window.switchPage('calendar'); null`);
    await chrome!.ws.waitFor<number>(
      `document.querySelectorAll('#calendarDaysGrid > .m6-cal-day').length`,
      (count) => count >= 20,
      8000,
    );
    const reducedDiary = await chrome!.ws.evaluate<{ visible: boolean; topName: string | null }>(
      `(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const cell = document.querySelector('#calendarDaysGrid .m6-cal-day[data-cal-recorded="true"]');
        if (!cell) return { visible: false, topName: null };
        const modal = document.getElementById('modalDailyDiary');
        cell.click();
        await wait(120);
        const top = window.BentoModal.getTop();
        const visible = !modal.classList.contains('hidden');
        window.BentoModal.close(true);
        await wait(320);
        return { visible: visible, topName: top ? top.name : null };
      })()`,
    );
    expect(reducedDiary.visible, 'reduce 下点击日期格仍打开日记弹窗').toBe(true);
    expect(reducedDiary.topName, 'reduce 下日记弹窗栈顶').toBe('dailyDiary');

    // ---------- ③ 复位：清除媒体模拟，避免污染后续 ----------
    await chrome!.ws.send('Emulation.setEmulatedMedia', { features: [] });
    await navigate(baseUrl);
  }, 240000);
});

describe.skipIf(!enableChromiumSuite)('Chromium 环境门禁', () => {
  it('前置条件（dist 构建产物 + Chrome）', () => {
    expect(distReady).toBe(true);
    expect(Boolean(chromeExe)).toBe(true);
  });
});
