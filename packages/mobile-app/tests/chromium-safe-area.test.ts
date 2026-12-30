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
  drawerBackground?: string;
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
  drawerZIndex: string;
  drawerBackground: string;
  drawerItemCount: number;
  drawerScrollHeight: number;
  drawerClientHeight: number;
  drawerVisibleOpen: boolean;
  drawerVisibleSyncClose: boolean;
  stageTransformSettled: string;
  stageWillChangeSettled: string;
  rapid20Mismatch: number;
  rapid20FinalVisible: boolean;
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
  pillOnShopping: DockPillState | null;
  pillOnSubpage: DockPillState | null;
  aiDockDisplay: string;
  aiFadeDisplay: string;
  restoredDockDisplay: string;
  backFromSubpagePage: string;
  backFromMainTabPage: string;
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

  it('AC3 安全区 insets 驱动滚区顶距/底层抽屉/冲突条/底栏/滚动区底距几何', async (context) => {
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
        const stage = document.getElementById('appStageShell');
        const drawer = document.getElementById('mobileDrawerRoot');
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
          headerPaddingTop: getComputedStyle(scroller).paddingTop,
          headerBackground: getComputedStyle(stage).backgroundColor,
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

    if (!near(metrics.headerPaddingTop, 69)) {
      failures.push(`scroller padding-top=${metrics.headerPaddingTop}，期望 69px（10+59）`);
    }
    if (!near(metrics.drawerPaddingTop, 77)) {
      failures.push(`drawer padding-top=${metrics.drawerPaddingTop}，期望 77px（18+59）`);
    }
    if (!near(metrics.conflictTop, 123)) {
      failures.push(`household-conflict-global top=${metrics.conflictTop}，期望 123px（64+59）`);
    }
    if (toNumber(metrics.dockBottom) < 44 - 0.5) {
      failures.push(`dock bottom=${metrics.dockBottom}，期望 ≥44px（10+34）`);
    }
    if (toNumber(metrics.scrollerPaddingBottom) < 126 - 0.5) {
      failures.push(
        `app-scroller padding-bottom=${metrics.scrollerPaddingBottom}，期望 ≥126px（92+34）`,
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

  it('AC4 明暗主题切换同步主舞台、底层画廊抽屉与底栏背景', async () => {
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
          headerBackground: getComputedStyle(document.getElementById('appStageShell'))
            .backgroundColor,
          drawerBackground: getComputedStyle(document.getElementById('mobileDrawerRoot'))
            .backgroundColor,
          dockBackground: getComputedStyle(document.querySelector('.mobile-floating-dock'))
            .backgroundColor,
          bottomBackground,
          bottomTag: bottomHit ? bottomHit.tagName : null,
        };
      })()`);
    console.info(`[chromium-safe-area] AC4 dark 实际值 ${JSON.stringify(dark)}`);
    expect(dark.themeAttr).toBe('dark');
    const darkStage = parseRgb(dark.headerBackground);
    expect(darkStage).not.toBeNull();
    expect([darkStage!.r, darkStage!.g, darkStage!.b]).toEqual([20, 26, 23]);
    const darkDrawer = parseRgb(dark.drawerBackground ?? '');
    expect(darkDrawer).not.toBeNull();
    expect([darkDrawer!.r, darkDrawer!.g, darkDrawer!.b]).toEqual([14, 19, 17]);
    const darkDock = parseRgb(dark.dockBackground);
    expect(darkDock).not.toBeNull();
    expect([darkDock!.r, darkDock!.g, darkDock!.b]).toEqual([29, 37, 33]);
    const darkBottom = parseRgb(dark.bottomBackground ?? '');
    expect(darkBottom).not.toBeNull();
    expect(darkBottom!.r < 80 && darkBottom!.g < 80 && darkBottom!.b < 80).toBe(true);

    const light = await chrome!.ws.evaluate<ThemeColors>(`(async () => {
        window.setAppTheme('light');
        await new Promise((resolve) => setTimeout(resolve, 400));
        return {
          themeAttr: document.documentElement.getAttribute('data-theme'),
          headerBackground: getComputedStyle(document.getElementById('appStageShell'))
            .backgroundColor,
          drawerBackground: getComputedStyle(document.getElementById('mobileDrawerRoot'))
            .backgroundColor,
          dockBackground: getComputedStyle(document.querySelector('.mobile-floating-dock'))
            .backgroundColor,
        };
      })()`);
    console.info(`[chromium-safe-area] AC4 light 实际值 ${JSON.stringify(light)}`);
    expect(light.themeAttr).not.toBe('dark');
    const lightStage = parseRgb(light.headerBackground);
    expect(lightStage).not.toBeNull();
    expect([lightStage!.r, lightStage!.g, lightStage!.b]).toEqual([249, 245, 235]);
    const lightDrawer = parseRgb(light.drawerBackground ?? '');
    expect(lightDrawer).not.toBeNull();
    expect([lightDrawer!.r, lightDrawer!.g, lightDrawer!.b]).toEqual([239, 233, 218]);
    const lightDock = parseRgb(light.dockBackground);
    expect(lightDock).not.toBeNull();
    expect([lightDock!.r, lightDock!.g, lightDock!.b]).toEqual([255, 255, 255]);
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
        const header = stage.querySelector('.page-hdr');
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

  it('M2-AC2 底层 6 项画廊抽屉退让 + 360×740 零滚动 + 20 次连点无白屏零竞态', async (context) => {
    if (!requireRuntime()) return;
    if (!safeAreaSupported) {
      console.warn(
        `[chromium-safe-area] safeAreaOverrideSupported=false，跳过 insets 精确断言${safeAreaError ? `（${safeAreaError}）` : ''}`,
      );
      context.skip();
      return;
    }

    await setDeviceMetrics(360, 740, true, 2);
    await navigate(baseUrl);

    const result = await chrome!.ws.evaluate<DrawerRaceResult>(`(async () => {
        window.setAppTheme('light');
        await new Promise((resolve) => setTimeout(resolve, 260));
        const stage = document.getElementById('appStageShell');
        const drawer = document.getElementById('mobileDrawerRoot');
        const nextFrame = () =>
          new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const waitForStageSettled = async (check, timeout = 1500) => {
          const start = performance.now();
          let previous = null;
          while (performance.now() - start < timeout) {
            await new Promise((resolve) => requestAnimationFrame(resolve));
            const current = check();
            if (current !== null && current === previous) return current;
            previous = current;
          }
          return null;
        };
        const waitStageRetreatSettled = () =>
          waitForStageSettled(() => {
            const style = getComputedStyle(stage);
            const raw = style.transform;
            if (!raw.startsWith('matrix(') || !raw.endsWith(')')) return null;
            const parts = raw.slice(7, -1).split(',').map(Number);
            if (parts.length !== 6) return null;
            if (Math.abs(parts[0] - 0.925) > 0.002 || Math.abs(parts[3] - 0.925) > 0.002) return null;
            if (parts[4] < 230) return null;
            if (parseFloat(style.borderRadius) !== 26) return null;
            return style.transform + '|' + style.borderRadius;
          });
        const waitStageClosedSettled = () =>
          waitForStageSettled(() => {
            const style = getComputedStyle(stage);
            if (style.transform !== 'none') return null;
            if (style.willChange !== 'auto') return null;
            return 'none|auto';
          });
        window.toggleDrawer(true);
        await nextFrame();
        const stageTransformStarting = getComputedStyle(stage).transform;
        const drawerVisibleOpen = window.DafanBackButtonHost.getState().drawerVisible;
        await waitStageRetreatSettled();
        const stageTransformRetreat = getComputedStyle(stage).transform;
        const stageRadiusRetreat = getComputedStyle(stage).borderRadius;
        const stageWillChangeRetreat = getComputedStyle(stage).willChange;
        const drawerZIndex = getComputedStyle(drawer).zIndex;
        const drawerBackground = getComputedStyle(drawer).backgroundColor;
        const drawerItemCount = drawer.querySelectorAll('.drawer-item').length;
        const drawerScrollHeight = drawer.scrollHeight;
        const drawerClientHeight = drawer.clientHeight;
        window.toggleDrawer(false);
        const drawerVisibleSyncClose = window.DafanBackButtonHost.getState().drawerVisible;
        await waitStageClosedSettled();
        const stageTransformSettled = getComputedStyle(stage).transform;
        const stageWillChangeSettled = getComputedStyle(stage).willChange;
        // 连续 20 次快速开关：零卡顿、零状态竞态、零白屏
        let rapid20Mismatch = 0;
        for (let i = 0; i < 20; i += 1) {
          window.toggleDrawer(true);
          if (window.DafanBackButtonHost.getState().drawerVisible !== true) rapid20Mismatch += 1;
          await new Promise((resolve) => setTimeout(resolve, 16));
          window.toggleDrawer(false);
          if (window.DafanBackButtonHost.getState().drawerVisible !== false) rapid20Mismatch += 1;
          await new Promise((resolve) => setTimeout(resolve, 16));
        }
        const rapid20FinalVisible = window.DafanBackButtonHost.getState().drawerVisible;
        await waitStageClosedSettled();
        const finalStageTransform = getComputedStyle(stage).transform;
        return {
          stageTransformStarting,
          stageTransformRetreat,
          stageRadiusRetreat,
          stageWillChangeRetreat,
          drawerZIndex,
          drawerBackground,
          drawerItemCount,
          drawerScrollHeight,
          drawerClientHeight,
          drawerVisibleOpen,
          drawerVisibleSyncClose,
          stageTransformSettled,
          stageWillChangeSettled,
          rapid20Mismatch,
          rapid20FinalVisible,
          finalStageTransform,
        };
      })()`);
    console.info(`[chromium-safe-area] M2-AC2 实际值 ${JSON.stringify(result)}`);
    const retreat = parseMatrix2d(result.stageTransformRetreat);
    expect(retreat, `退让态 transform 无法解析：${result.stageTransformRetreat}`).not.toBeNull();
    expect(Math.abs(retreat!.a - 0.925), `scaleX=${retreat!.a}`).toBeLessThanOrEqual(0.015);
    expect(Math.abs(retreat!.d - 0.925), `scaleY=${retreat!.d}`).toBeLessThanOrEqual(0.015);
    expect(retreat!.e, `translateX=${retreat!.e}`).toBeGreaterThanOrEqual(230);
    expect(toNumber(result.stageRadiusRetreat), `圆角=${result.stageRadiusRetreat}`).toBe(26);
    expect(result.stageWillChangeRetreat).toBe('transform');
    expect(result.drawerZIndex, '抽屉应位于底层 z-index: 1').toBe('1');
    const drawerBg = parseRgb(result.drawerBackground);
    expect(drawerBg).not.toBeNull();
    expect([drawerBg!.r, drawerBg!.g, drawerBg!.b]).toEqual([239, 233, 218]);
    expect(result.drawerItemCount, '底层画廊抽屉固定 6 项').toBe(6);
    expect(
      result.drawerScrollHeight,
      `360×740 下抽屉零纵向滚动：scrollHeight=${result.drawerScrollHeight} <= clientHeight=${result.drawerClientHeight}`,
    ).toBeLessThanOrEqual(result.drawerClientHeight + 1);
    expect(result.drawerVisibleOpen).toBe(true);
    expect(result.drawerVisibleSyncClose, 'toggleDrawer(false) 必须同步回写返回键状态').toBe(false);
    expect(result.stageTransformSettled, '关闭后 stage transform 必须严格复位为 none').toBe('none');
    expect(result.stageWillChangeSettled, '关闭后 will-change 必须回到 auto').toBe('auto');
    expect(result.rapid20Mismatch, '连续 20 次快速开关抽屉零状态竞态').toBe(0);
    expect(result.rapid20FinalVisible).toBe(false);
    expect(result.finalStageTransform).toBe('none');
  }, 120000);

  it('M2-AC3 360px 4-Tab 均分单行、弹簧片追随、厨房小搭收起底栏与子页物理返回键', async (context) => {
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
          const fade = document.querySelector('.stage-bottom-fade');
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
          const waitForPillStable = async (accept = null, timeout = 1500) => {
            const start = performance.now();
            let previous = null;
            let last = readPill();
            while (performance.now() - start < timeout) {
              await new Promise((resolve) => requestAnimationFrame(resolve));
              const current = readPill();
              last = current;
              if (!current) return null;
              const eligible = !accept || accept(current);
              const signature = eligible
                ? [current.width, current.left, current.transform, current.isVisible, current.opacity].join('|')
                : null;
              if (eligible && previous !== null && signature === previous) return current;
              previous = signature;
            }
            return last;
          };
          const pill = await waitForPillStable(
            (p) => p.isVisible && Math.abs(p.width - tabs[0].width) <= 2.9 && Math.abs(p.left - tabs[0].left) <= 2.9,
          );
          const errors = [];
          try {
            window.switchPage('shopping');
          } catch (e) {
            errors.push('shopping: ' + String(e));
          }
          const pillOnShopping = await waitForPillStable(
            (p) => p.isVisible && Math.abs(p.width - tabs[3].width) <= 2.9 && Math.abs(p.left - tabs[3].left) <= 2.9,
          );
          // 切到「点菜」再进入侧栏子页「美味统计」：验证隐藏滑块 + 返回键回到上一主 Tab「点菜」
          window.switchPage('order');
          await nextFrame();
          window.switchPage('stats');
          const pillOnSubpage = await waitForPillStable((p) => !p.isVisible);
          // 进入厨房小搭：整体隐藏底栏与渐隐层
          window.switchPage('ai');
          await nextFrame();
          const aiDockDisplay = getComputedStyle(dock).display;
          const aiFadeDisplay = getComputedStyle(fade).display;
          // 物理返回键从厨房小搭返回上一主 Tab「点菜」
          window.DafanBackButtonHost.perform({ kind: 'close-subpage' });
          await nextFrame();
          const restoredDockDisplay = getComputedStyle(dock).display;
          const backFromSubpagePage = window.DafanBackButtonHost.getState().activePage;
          // 再按一次返回键从非首栏主 Tab「点菜」回到「吃什么」
          window.DafanBackButtonHost.perform({ kind: 'go-home' });
          await nextFrame();
          const backFromMainTabPage = window.DafanBackButtonHost.getState().activePage;
          return {
            tabs: tabData,
            dockScrollWidth: dock.scrollWidth,
            dockClientWidth: dock.clientWidth,
            pill,
            pillOnShopping,
            pillOnSubpage,
            aiDockDisplay,
            aiFadeDisplay,
            restoredDockDisplay,
            backFromSubpagePage,
            backFromMainTabPage,
            errors,
          };
        } catch (e) {
          return { error: String(e) };
        }
      })()`);
    expect(result.error, `evaluate 抛错：${result.error}`).toBeUndefined();
    console.info(`[chromium-safe-area] M2-AC3 实际值 ${JSON.stringify(result)}`);
    expect(result.tabs.length).toBe(4);
    expect(result.tabs.map((tab) => tab.page)).toEqual(['home', 'order', 'utensils', 'shopping']);
    const widths = result.tabs.map((tab) => tab.width);
    expect(
      Math.max(...widths) - Math.min(...widths),
      `4 格宽度=${widths.join(',')}`,
    ).toBeLessThanOrEqual(1);
    for (const tab of result.tabs) {
      expect(tab.labelWhiteSpace).toBe('nowrap');
      expect(tab.labelScrollWidth).toBeLessThanOrEqual(tab.labelClientWidth + 1);
      expect(tab.labelHeight).toBeLessThanOrEqual(tab.labelLineHeight + 1.5);
      expect(tab.hasIconSvg, `tab=${tab.page} 缺少 1.75px SVG 图标`).toBe(true);
      expect(Math.abs(tab.top - result.tabs[0].top)).toBeLessThanOrEqual(1.5);
    }
    expect(result.dockScrollWidth).toBeLessThanOrEqual(result.dockClientWidth + 1);
    expect(result.pill).not.toBeNull();
    expect(result.pill.pointerEvents).toBe('none');
    expect(Math.abs(result.pill.width - widths[0])).toBeLessThanOrEqual(3);
    expect(result.pill.isVisible).toBe(true);
    expect(result.pillOnShopping?.isVisible).toBe(true);
    expect(Math.abs(result.pillOnShopping!.left - result.tabs[3].left)).toBeLessThanOrEqual(3);
    expect(result.pillOnSubpage?.isVisible ?? false, '侧栏独立子页应隐藏底栏滑块').toBe(false);
    expect(result.aiDockDisplay, '厨房小搭应隐藏底栏').toBe('none');
    expect(result.aiFadeDisplay, '厨房小搭应隐藏底部渐隐层').toBe('none');
    expect(result.restoredDockDisplay, '离开厨房小搭应立即恢复底栏').toBe('grid');
    expect(result.backFromSubpagePage, '子页返回键应回到上一个主 Tab（order）').toBe('order');
    expect(result.backFromMainTabPage, '非首栏主 Tab 返回键应回到吃什么（home）').toBe('home');
    expect(result.errors ?? []).toEqual([]);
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
        window.showToast('再按一次返回键退出陈饱饱饭桌', '🍱');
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

  it('M2-AC6 v3.0 全部有底栏页面滚到底末张卡片不被底栏遮挡', async (context) => {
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
          { route: 'home', panelId: 'page-home' },
          { route: 'order', panelId: 'page-order' },
          { route: 'utensils', panelId: 'page-utensils' },
          { route: 'shopping', panelId: 'page-shopping' },
          { route: 'stats', panelId: 'page-stats' },
          { route: 'wheel', panelId: 'page-wheel' },
          { route: 'settings', panelId: 'page-settings' },
        ];
        const rows = [];
        for (const item of pages) {
          window.switchPage(item.route);
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          scroller.scrollTop = scroller.scrollHeight;
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          const panel = document.getElementById(item.panelId);
          const cards = Array.from(panel.querySelectorAll('.lip-card, .lip-card-lg, .neo-card')).filter(
            (el) => el.getBoundingClientRect().height > 0,
          );
          let anchorRect = panel.getBoundingClientRect();
          for (const card of cards) {
            const rect = card.getBoundingClientRect();
            if (rect.bottom > anchorRect.bottom) anchorRect = rect;
          }
          const dockRect = dock.getBoundingClientRect();
          const scrollerRect = scroller.getBoundingClientRect();
          rows.push({
            page: item.route,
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
    expect(result.rows.length).toBe(7);
    for (const row of result.rows) {
      expect(row.atBottom, `${row.page} 未能滚到底`).toBe(true);
      expect(row.scrollerPaddingBottom, `${row.page} 底部余量不足`).toBeGreaterThanOrEqual(
        146 - 0.5,
      );
      expect(row.gapToDock, `${row.page} 末卡底缘与底栏顶缘间距=${row.gapToDock}`).toBeGreaterThan(
        0,
      );
      expect(row.anchorVisible, `${row.page} 末卡未完整落在滚动视区内`).toBe(true);
    }
    expect(
      result.rows.filter((row) => row.contentScrollable).length,
      '至少需要一页可滚动以验证末卡防遮挡',
    ).toBeGreaterThan(0);
    expect(result.dockHeight, `dock 高度=${result.dockHeight}`).toBeGreaterThanOrEqual(61);
  }, 120000);

  it('M2-AC7 原生宽屏进入满屏移动外壳且冲突条压在安全区与顶栏之下', async (context) => {
    if (!requireRuntime()) return;
    if (!requireSafeArea(context, 'M2-AC7')) return;

    await setDeviceMetrics(1024, 768, false, 1);
    const injected = (await chrome!.ws.send('Page.addScriptToEvaluateOnNewDocument', {
      source: 'window.Capacitor = { isNativePlatform: function () { return true; } };',
    })) as { identifier?: string } | null;
    try {
      await navigate(baseUrl);

      const result = await chrome!.ws.evaluate<NativeWideResult>(`(async () => {
        const viewport = document.getElementById('appViewport');
        const stage = document.getElementById('appStageShell');
        const scroller = document.querySelector('.app-scroller');
        const header = document.querySelector('#page-home .page-hdr');
        const dock = document.querySelector('.mobile-floating-dock');
        const conflict = document.getElementById('householdConflictBar');
        conflict.classList.remove('hidden');
        document.getElementById('householdConflictText').textContent =
          '原生宽屏自检：冲突条必须压在单行顶栏之下，不能压住抽屉圆键。';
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
          headerPaddingTop: getComputedStyle(scroller).paddingTop,
          conflictTop: getComputedStyle(conflict).top,
          conflictRect: rect(conflict),
          headerRect: rect(header),
          dockBottom: getComputedStyle(dock).bottom,
          dockDisplay: getComputedStyle(dock).display,
          scrollerPaddingBottom: Number.parseFloat(getComputedStyle(scroller).paddingBottom),
        };
        conflict.classList.add('hidden');
        return data;
      })()`);
      console.info(`[chromium-safe-area] M2-AC7 实际值 ${JSON.stringify(result)}`);
      expect(result.innerWidth, '本用例需要宽屏视口（>640）').toBeGreaterThan(640);
      expect(result.mobileMode, '原生宽屏也必须进入 mobile-mode 满屏外壳').toBe(true);
      expect(result.isNativeClass).toBe(true);
      expect(Math.abs(result.viewportHeight - 768)).toBeLessThanOrEqual(1);
      expect(result.stageTransform).toBe('none');
      expect(result.headerPaddingTop, `滚区 padding-top=${result.headerPaddingTop}`).toBe('69px');
      expect(result.conflictRect.top).toBeGreaterThanOrEqual(result.headerRect.bottom - 0.5);
      expect(Math.abs(result.conflictRect.top - 123)).toBeLessThanOrEqual(1);
      expect(result.dockDisplay).toBe('grid');
      expect(toNumber(result.dockBottom)).toBeGreaterThanOrEqual(43.5);
      expect(result.scrollerPaddingBottom).toBeGreaterThanOrEqual(112);
    } finally {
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

    expect(result.pin.description).toBe('启用后每次打开本应用需验证本地 PIN');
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
        if (['recipeDetail', 'storeDetail', 'ingredientDetail'].includes(testCase.label)) {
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
    goBtnPresent: boolean;
    stageFade: {
      beforeContent: string;
      beforeHeight: number;
      beforeZ: number;
      beforePointer: string;
      beforeBg: string;
      afterContent: string;
      afterHeight: number;
      afterZ: number;
      afterPointer: string;
      afterBg: string;
    };
    modeStatusHidden: boolean;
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
          const goBtnPresent = Boolean(document.getElementById('wheelGoBtn'));
          const stageBefore = stage ? getComputedStyle(stage, '::before') : null;
          const stageAfter = stage ? getComputedStyle(stage, '::after') : null;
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
          const modeStatus = document.getElementById('wheelModeStatus');
          const modeStatusHidden = Boolean(modeStatus && modeStatus.classList.contains('sr-only'));
          const stageFade = {
            beforeContent: stageBefore ? stageBefore.content : 'missing',
            beforeHeight: stageBefore ? Number.parseFloat(stageBefore.height) || 0 : 0,
            beforeZ: stageBefore ? Number(stageBefore.zIndex) || 0 : 0,
            beforePointer: stageBefore ? stageBefore.pointerEvents : 'missing',
            beforeBg: stageBefore ? stageBefore.backgroundImage : 'missing',
            afterContent: stageAfter ? stageAfter.content : 'missing',
            afterHeight: stageAfter ? Number.parseFloat(stageAfter.height) || 0 : 0,
            afterZ: stageAfter ? Number(stageAfter.zIndex) || 0 : 0,
            afterPointer: stageAfter ? stageAfter.pointerEvents : 'missing',
            afterBg: stageAfter ? stageAfter.backgroundImage : 'missing',
          };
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
            goBtnPresent,
            stageFade,
            modeStatusHidden,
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

  it('M6-AC1 转盘 360×740/800 明暗双态一屏完整性：Tab/舞台/底键/底栏间距/零越界', async () => {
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
        expect(
          snap.stageRect.height,
          `${label} 舞台已放大 #wheelStage 高度 ${snap.stageRect.height}`,
        ).toBeGreaterThanOrEqual(256);
        expect(snap.cardCount, `${label} 卡片数 ${snap.cardCount}`).toBeGreaterThanOrEqual(2);
        expect(snap.focusCount, `${label} 焦点卡数量 ${snap.focusCount}`).toBe(1);
        expect(snap.focusLeft, `${label} 焦点卡 left=${snap.focusLeft}`).toBeGreaterThanOrEqual(0);
        expect(
          snap.focusRight,
          `${label} 焦点卡 right=${snap.focusRight} 不得越出视口`,
        ).toBeLessThanOrEqual(360.5);

        // GO 键已移除，舞台渐隐遮罩与调试态隐藏替代其视觉职责
        expect(snap.goBtnPresent, `${label} 已移除 #wheelGoBtn`).toBe(false);
        const fade = snap.stageFade;
        expect(fade.beforeContent, `${label} 舞台 ::before content=${fade.beforeContent}`).not.toBe(
          'none',
        );
        expect(fade.beforeContent.length, `${label} 舞台 ::before content 为空`).toBeGreaterThan(0);
        expect(fade.afterContent, `${label} 舞台 ::after content=${fade.afterContent}`).not.toBe(
          'none',
        );
        expect(fade.afterContent.length, `${label} 舞台 ::after content 为空`).toBeGreaterThan(0);
        // T-011 AC4 新规范：舞台渐隐遮罩高度统一为 36~56px
        expect(
          fade.beforeHeight,
          `${label} 舞台 ::before 高度 ${fade.beforeHeight}`,
        ).toBeGreaterThanOrEqual(36);
        expect(
          fade.beforeHeight,
          `${label} 舞台 ::before 高度 ${fade.beforeHeight}`,
        ).toBeLessThanOrEqual(56);
        expect(
          fade.afterHeight,
          `${label} 舞台 ::after 高度 ${fade.afterHeight}`,
        ).toBeGreaterThanOrEqual(36);
        expect(
          fade.afterHeight,
          `${label} 舞台 ::after 高度 ${fade.afterHeight}`,
        ).toBeLessThanOrEqual(56);
        expect(
          fade.beforeZ,
          `${label} 舞台 ::before z=${fade.beforeZ} 须高于卡片最大 z=${snap.cardMaxZ}`,
        ).toBeGreaterThan(snap.cardMaxZ);
        expect(
          fade.afterZ,
          `${label} 舞台 ::after z=${fade.afterZ} 须高于卡片最大 z=${snap.cardMaxZ}`,
        ).toBeGreaterThan(snap.cardMaxZ);
        expect(fade.beforePointer, `${label} 舞台 ::before pointerEvents`).toBe('none');
        expect(fade.afterPointer, `${label} 舞台 ::after pointerEvents`).toBe('none');
        expect(fade.beforeBg, `${label} 舞台 ::before 背景`).toContain('linear-gradient');
        expect(fade.afterBg, `${label} 舞台 ::after 背景`).toContain('linear-gradient');
        expect(snap.modeStatusHidden, `${label} #wheelModeStatus 调试态已隐藏`).toBe(true);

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

    // ---------- ① 点击底部开始推荐：真实 /recommendations/random 请求 → 定格 → 命中弹窗翻牌 ----------
    const clicked = await chrome!.ws.evaluate<boolean>(
      `(() => { const b = document.getElementById('btnSpinBottom'); if (!b) return false; b.click(); return true; })()`,
    );
    expect(clicked, '#btnSpinBottom 缺失或点击失败').toBe(true);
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
    await chrome!.ws.evaluate<void>(`window.switchPage('wheel'); null`);
    await chrome!.ws.evaluate<void>(M6_DISMISS_EXPIRED);
    await chrome!.ws.evaluate<void>(`new Promise((r) => setTimeout(r, 220))`);

    const reducedNoConfetti = await chrome!.ws.evaluate<boolean>(
      `window.launchConfetti() === 0 && window.DafanWheelDebug.getParticles().length === 0`,
    );
    expect(reducedNoConfetti, `reduce 下 launchConfetti 应返回 0 且无粒子残留`).toBe(true);

    const reduceStart = Date.now();
    await chrome!.ws.evaluate<void>(
      `(() => { const b = document.getElementById('btnSpinBottom'); if (b) b.click(); })()`,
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
  // M3（VAN-287 / VAN-288）v3.0 纯正 Mossy Spoon 与 4-Tab + 6 项底层画廊抽屉验收
  // ==========================================================================
  it('M3-V3-AC1 360×740 明暗双态全页巡检：零溢出 / 无重复 h1 / 零 hue-rotate / 零热量饱腹', async () => {
    if (!requireRuntime()) return;

    await setDeviceMetrics(360, 740, true, 2);
    await navigate(baseUrl);

    interface M3SweepRow {
      route: string;
      isMainTab: boolean;
      h1Count: number;
      docOverflow: number;
      font900: number;
      hueRotateCount: number;
      forbiddenText: string | null;
      fixedInStage: number;
    }

    const result = await chrome!.ws.evaluate<Record<'light' | 'dark', M3SweepRow[]>>(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const routes = [
          { route: 'home', panelId: 'page-home', isMainTab: true },
          { route: 'order', panelId: 'page-order', isMainTab: true },
          { route: 'utensils', panelId: 'page-utensils', isMainTab: true },
          { route: 'shopping', panelId: 'page-shopping', isMainTab: true },
          { route: 'ai', panelId: 'page-ai', isMainTab: false },
          { route: 'stats', panelId: 'page-stats', isMainTab: false },
          { route: 'family', panelId: 'page-settings', isMainTab: false },
          { route: 'diners', panelId: 'page-settings', isMainTab: false },
          { route: 'security', panelId: 'page-settings', isMainTab: false },
          { route: 'wheel', panelId: 'page-wheel', isMainTab: false },
        ];
        const stage = document.getElementById('appStageShell');
        const out = { light: [], dark: [] };
        for (const theme of ['light', 'dark']) {
          window.setAppTheme(theme);
          await wait(240);
          for (const item of routes) {
            window.switchPage(item.route);
            await wait(80);
            const panel = document.getElementById(item.panelId);
            const allNodes = Array.from(panel ? panel.querySelectorAll('*') : []);
            const hueRotateCount = allNodes.filter((el) =>
              getComputedStyle(el).filter.includes('hue-rotate'),
            ).length;
            const font900 = allNodes.filter((el) => getComputedStyle(el).fontWeight === '900').length;
            const text = (panel ? panel.innerText || panel.textContent || '' : '');
            const forbidden = /\\bkcal\\b|卡路里|饱腹/i.exec(text);
            const fixedInStage = Array.from(stage.querySelectorAll('*')).filter(
              (el) => getComputedStyle(el).position === 'fixed',
            ).length;
            out[theme].push({
              route: item.route,
              isMainTab: item.isMainTab,
              h1Count: panel ? panel.querySelectorAll('h1').length : -1,
              docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
              font900,
              hueRotateCount,
              forbiddenText: forbidden ? forbidden[0] : null,
              fixedInStage,
            });
          }
        }
        window.setAppTheme('light');
        window.switchPage('home');
        return out;
      })()`);

    for (const theme of ['light', 'dark'] as const) {
      for (const row of result[theme]) {
        const label = `M3-V3-AC1/${theme}/${row.route}`;
        if (row.isMainTab) {
          expect(row.h1Count, `${label} 4 主模块禁止重复 <h1> 大标题`).toBe(0);
        }
        expect(row.docOverflow, `${label} 横向溢出 ${row.docOverflow}px`).toBeLessThanOrEqual(1);
        expect(row.font900, `${label} 残留 900 字重`).toBe(0);
        expect(row.hueRotateCount, `${label} 残留 hue-rotate 变绿滤镜`).toBe(0);
        expect(row.forbiddenText, `${label} 残留禁止词 ${row.forbiddenText}`).toBeNull();
        expect(row.fixedInStage, `${label} 舞台内不得出现 position: fixed`).toBe(0);
      }
    }
  }, 120000);

  it('M3-V3-AC2 纯正 Mossy Spoon 明暗双模代币对齐 demo-v3/tokens.css + 抽屉主题切换联动', async () => {
    if (!requireRuntime()) return;

    await setDeviceMetrics(360, 740, true, 2);
    await navigate(baseUrl);

    interface TokenSnap {
      light: Record<string, string>;
      dark: Record<string, string>;
      tagLight: string;
      tagDark: string;
      tagRestored: string;
    }

    const snap = await chrome!.ws.evaluate<TokenSnap>(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const keys = [
          '--color-canvas',
          '--color-card',
          '--color-drawer-bg',
          '--color-forest',
          '--color-border',
          '--color-lip',
          '--color-on-forest',
          '--color-apricot-deep',
          '--tile-apricot',
          '--tile-sage',
          '--tile-oat',
        ];
        const readTokens = () => {
          const cs = getComputedStyle(document.documentElement);
          const rec = {};
          for (const k of keys) rec[k] = cs.getPropertyValue(k).trim().toUpperCase();
          return rec;
        };
        window.setAppTheme('light');
        await wait(240);
        const light = readTokens();
        const tagLight = (document.getElementById('drawerThemeTag')?.textContent || '').trim();
        window.toggleThemeFromDrawer();
        await wait(360);
        const dark = readTokens();
        const tagDark = (document.getElementById('drawerThemeTag')?.textContent || '').trim();
        window.toggleThemeFromDrawer();
        await wait(360);
        const tagRestored = (document.getElementById('drawerThemeTag')?.textContent || '').trim();
        return { light, dark, tagLight, tagDark, tagRestored };
      })()`);

    expect(snap.light).toEqual({
      '--color-canvas': '#F9F5EB',
      '--color-card': '#FFFFFF',
      '--color-drawer-bg': '#EFE9DA',
      '--color-forest': '#1F4D40',
      '--color-border': '#DFD6C3',
      '--color-lip': '#CFC3AA',
      '--color-on-forest': '#FFFFFF',
      '--color-apricot-deep': '#C97F2E',
      '--tile-apricot': '#FBE6CB',
      '--tile-sage': '#E9EFE3',
      '--tile-oat': '#F2EBDD',
    });
    expect(snap.dark).toEqual({
      '--color-canvas': '#141A17',
      '--color-card': '#1D2521',
      '--color-drawer-bg': '#0E1311',
      '--color-forest': '#8FCDB6',
      '--color-border': '#333F39',
      '--color-lip': '#0D1210',
      '--color-on-forest': '#10241D',
      '--color-apricot-deep': '#9A5A12',
      '--tile-apricot': '#35291B',
      '--tile-sage': '#22322B',
      '--tile-oat': '#272C28',
    });
    expect(snap.tagLight).toBe('浅色');
    expect(snap.tagDark).toBe('深色');
    expect(snap.tagRestored).toBe('浅色');
  }, 120000);

  it('M3-V3-AC3 备料纯搜索回车不误新增 + 待买滚筒角标 + 脏表单返回自动暂存草稿零拦截框', async () => {
    if (!requireRuntime()) return;

    await setDeviceMetrics(360, 740, true, 2);
    await navigate(baseUrl);

    interface M3Ac3Result {
      shoppingBefore: number;
      shoppingAfterEnter: number;
      badgeHiddenEmpty: boolean;
      badgeCount: string;
      badgeHiddenNonEmpty: boolean;
      recordModalClosedOnBack: boolean;
      savedDraftTitle: string;
      formGuardExists: boolean;
    }

    const res = await chrome!.ws.evaluate<M3Ac3Result>(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        window.switchPage('shopping');
        await wait(80);
        window.BentoService.shopping.data = [];
        window.renderShoppingList();
        const badge = document.getElementById('prepDockBadge');
        const badgeHiddenEmpty = badge.classList.contains('hidden');
        const shoppingBefore = window.BentoService.shopping.data.length;
        const input = document.getElementById('prepSearchInput');
        const form = document.getElementById('prepSearchForm');
        input.value = '青椒';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await wait(50);
        const shoppingAfterEnter = window.BentoService.shopping.data.length;
        window.BentoService.shopping.data = [
          { id: 'sh-1', name: '青椒', amount: '2 个', isChecked: false },
          { id: 'sh-2', name: '牛肉', amount: '300g', isChecked: false },
          { id: 'sh-3', name: '生姜', amount: '1 块', isChecked: true },
        ];
        window.renderShoppingList();
        const badgeCount = (badge.textContent || '').trim();
        const badgeHiddenNonEmpty = badge.classList.contains('hidden');

        // 脏表单关闭：直接顺滑关闭并自动暂存草稿，绝不弹拦截确认框
        window.BentoModal.open('recordForm');
        await wait(120);
        const titleInput = document.getElementById('formRecordTitle');
        titleInput.value = '草稿测试番茄炒蛋';
        window.DafanBackButtonHost.perform({ kind: 'close-bento-modal' });
        await wait(240);
        const recordModalClosedOnBack = document.getElementById('modalRecordForm').classList.contains('hidden');
        const savedDraftTitle = window.BentoModal.formDrafts?.recordForm?.formRecordTitle || '';
        const formGuardExists = Boolean(document.getElementById('modalFormGuardConfirm'));

        window.clearPrepSearch();
        window.switchPage('home');
        return {
          shoppingBefore,
          shoppingAfterEnter,
          badgeHiddenEmpty,
          badgeCount,
          badgeHiddenNonEmpty,
          recordModalClosedOnBack,
          savedDraftTitle,
          formGuardExists,
        };
      })()`);

    expect(res.shoppingAfterEnter, '备料纯搜索回车严禁自动新增条目').toBe(res.shoppingBefore);
    expect(res.badgeHiddenEmpty).toBe(true);
    expect(res.badgeHiddenNonEmpty).toBe(false);
    expect(res.badgeCount).toBe('2');
    expect(res.recordModalClosedOnBack, '脏表单按返回键应直接关闭不拦截').toBe(true);
    expect(res.savedDraftTitle, '脏表单关闭后应自动暂存草稿').toBe('草稿测试番茄炒蛋');
    expect(res.formGuardExists, '旧版脏表单拦截框节点必须不存在').toBe(false);
  }, 120000);

  it('M4-V3-AC1 吃什么三足鼎立换一批 + 临期提醒联动 + 48项转盘与自由待吃三分组', async () => {
    if (!requireRuntime()) return;

    await setDeviceMetrics(360, 740, true, 2);
    await navigate(baseUrl);

    interface M4Ac1Result {
      nudgeVisible: boolean;
      shortlistHeroExists: boolean;
      shortlistRowsCount: number;
      rotatedChanged: boolean;
      pendingSectionExists: boolean;
      pendingHasTakeoutZeroAddr: boolean;
      pendingHasDineInNavBtn: boolean;
      wheelCandidateCount: number;
    }

    const res = await chrome!.ws.evaluate<M4Ac1Result>(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const rawFetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const url = typeof input === 'string' ? input : String(input?.url || '');
          if (url.includes('/api/v1/diners')) {
            return new Response(JSON.stringify({ success: true, data: { items: [], total: 0, page: 1, pageSize: 100, totalPages: 1 } }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          return rawFetch(input, init);
        };
        await window.DafanDinerAdapter?.loadActiveDiners?.().catch(() => undefined);
        window.BentoService.pantry.data = [
          { id: 'ing-exp', name: '安格斯牛腩', category: '肉禽', stock: 400, unit: 'g', unitKey: 'GRAM', expireDaysLeft: 2, version: 1 },
          { id: 'ing-fresh', name: '大白菜', category: '蔬菜', stock: 500, unit: 'g', unitKey: 'GRAM', expireDaysLeft: 6, version: 1 },
        ];
        window.BentoService.recipes.data = Array.from({ length: 10 }, (_, idx) => ({
          id: 'rec-' + idx,
          name: idx === 0 ? '番茄牛腩煲' : '私房拿手菜 ' + (idx + 1),
          category: '暖胃炖菜',
          cookTimeMinutes: 25,
          favorite: idx % 2 === 0,
          ingredients: idx === 0 ? [{ ingredientId: 'ing-exp', name: '安格斯牛腩', quantity: 200, unit: 'GRAM', amount: '200g' }] : [],
          steps: [],
          tools: [],
        }));
        window.BentoService.stores.data = [
          { id: 'st-tk', name: '深夜烤串外卖', category: '特色正餐', price: 42, supportsTakeout: true, supportsDineIn: false, address: '隐藏禁显地址', menuItems: [{ name: '羊肉串', price: 24, isSignature: true }], favorite: true },
          { id: 'st-di', name: '老城川菜馆', category: '川湘小厨', price: 72, supportsTakeout: false, supportsDineIn: true, address: '长安街12号', menuItems: [{ name: '毛血旺', price: 68, isSignature: true }], favorite: false },
        ];
        window.BentoService.plans.data = [{
          id: 'free-1',
          date: '9999-12-31',
          slot: '自由',
          isFreePending: true,
          isCompleted: false,
          planItems: [
            { itemType: 'RECIPE', recipeId: 'rec-0', title: '番茄牛腩煲' },
            { itemType: 'STORE', storeId: 'st-tk', channel: 'takeout', storeType: 'TAKEOUT', pickedDishes: ['羊肉串'], title: '深夜烤串外卖' },
            { itemType: 'STORE', storeId: 'st-di', channel: 'dinein', storeType: 'DINE_IN', pickedDishes: ['毛血旺'], title: '老城川菜馆' },
          ],
        }];
        window.switchPage('home');
        window.renderEatPipNudge();
        window.renderEatShortlist(true);
        window.renderPlans();
        await wait(120);

        const nudgeVisible = !document.getElementById('eatPipNudge').classList.contains('hidden');
        const shortlistHeroExists = Boolean(document.querySelector('#eatShortlistContainer .hero-pick-card'));
        const shortlistRowsCount = document.querySelectorAll('#eatShortlistContainer .shortlist-row').length;
        const firstHeroKey = document.querySelector('#eatShortlistContainer .hero-pick-card')?.dataset.shortlistKey || '';
        window.rotateEatShortlist();
        await wait(80);
        const secondHeroKey = document.querySelector('#eatShortlistContainer .hero-pick-card')?.dataset.shortlistKey || '';
        const pendingSec = document.getElementById('pendingMealSection');
        const pendingText = pendingSec?.textContent || '';
        const pendingHasTakeoutZeroAddr = !pendingText.includes('隐藏禁显地址');
        const pendingHasDineInNavBtn = Array.from(pendingSec?.querySelectorAll('button') || []).some((b) => b.textContent?.trim() === '导航');

        window.switchPage('wheel');
        window.updateWheelCandidates();
        await wait(80);
        const wheelCandidateCount = window.getDynamicWheelItems().length;
        window.switchPage('home');
        return {
          nudgeVisible,
          shortlistHeroExists,
          shortlistRowsCount,
          rotatedChanged: firstHeroKey !== secondHeroKey,
          pendingSectionExists: Boolean(pendingSec),
          pendingHasTakeoutZeroAddr,
          pendingHasDineInNavBtn,
          wheelCandidateCount,
        };
      })()`);

    expect(res.nudgeVisible).toBe(true);
    expect(res.shortlistHeroExists).toBe(true);
    expect(res.shortlistRowsCount).toBe(3);
    expect(res.rotatedChanged).toBe(true);
    expect(res.pendingSectionExists).toBe(true);
    expect(res.pendingHasTakeoutZeroAddr, '待吃外卖卡严禁露出地址').toBe(true);
    expect(res.pendingHasDineInNavBtn, '待吃堂食卡必须有导航按钮').toBe(true);
    expect(res.wheelCandidateCount, '转盘候选突破8项上限').toBeGreaterThan(8);
  }, 120000);

  it('M4-V3-AC2 点菜双列画册、外卖零地址、草稿红点与多图滑动灯箱（单图隐藏导航）', async () => {
    if (!requireRuntime()) return;

    await setDeviceMetrics(360, 740, true, 2);
    await navigate(baseUrl);

    interface M4Ac2Result {
      albumCols: number;
      takeoutZeroAddressAndNav: boolean;
      dineInHasAddressAndNav: boolean;
      draftDotShown: boolean;
      multiCounterFirst: string;
      multiCounterSecond: string;
      singleHidesNav: boolean;
    }

    const res = await chrome!.ws.evaluate<M4Ac2Result>(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        window.BentoService.recipes.data = [
          { id: 'r-a', name: '宫保鸡丁', category: '快手家常', cookTimeMinutes: 15, ingredients: [], steps: [], tools: [] },
          { id: 'r-b', name: '清蒸鲈鱼', category: '鲜美水产', cookTimeMinutes: 20, ingredients: [], steps: [], tools: [] },
        ];
        window.BentoService.stores.data = [
          { id: 's-tk', name: '快手外卖铺', category: '日式料理', price: 32, supportsTakeout: true, supportsDineIn: false, address: '绝不能显示的外卖地址', menuItems: [{ name: '鳗鱼饭', price: 32, isSignature: true }] },
          { id: 's-di', name: '胡同铜锅', category: '特色正餐', price: 95, supportsTakeout: false, supportsDineIn: true, address: '鼓楼东大街66号', menuItems: [{ name: '手切羊肉', price: 58, isSignature: true }] },
        ];
        window.switchPage('order');
        window.setOrderSegment('cook');
        await wait(80);
        const gridStyle = getComputedStyle(document.getElementById('recipesCardGrid'));
        const albumCols = gridStyle.gridTemplateColumns.split(' ').filter(Boolean).length;

        window.setOrderSegment('takeout');
        await wait(80);
        const tkText = document.getElementById('storeCardGrid').textContent || '';
        const tkHasNav = Array.from(document.querySelectorAll('#storeCardGrid button')).some((b) => b.textContent?.trim() === '导航');
        const takeoutZeroAddressAndNav = !tkText.includes('绝不能显示的外卖地址') && !tkHasNav;

        window.setOrderSegment('dinein');
        await wait(80);
        const diText = document.getElementById('storeCardGrid').textContent || '';
        const diHasNav = Array.from(document.querySelectorAll('#storeCardGrid button')).some((b) => b.textContent?.trim() === '导航');
        const dineInHasAddressAndNav = diText.includes('鼓楼东大街66号') && diHasNav;

        window.setOrderSegment('cook');
        window.DafanFormDrafts?.save?.('recipe_new', { name: '未提交草稿菜' });
        window.syncOrderDraftDot();
        const draftDotShown = !document.getElementById('orderAddDraftDot').classList.contains('hidden');
        window.DafanFormDrafts?.clear?.('recipe_new');
        window.syncOrderDraftDot();

        // 多图灯箱 1/3 -> 2/3 与单图隐藏导航
        const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=';
        window.openImageLightbox({ photos: [tinyPng, tinyPng, tinyPng], index: 0, title: '三图测试' });
        await wait(60);
        const multiCounterFirst = (document.getElementById('lightboxCounter').textContent || '').trim();
        window.stepImageLightbox(1);
        const multiCounterSecond = (document.getElementById('lightboxCounter').textContent || '').trim();
        window.closeImageLightbox();

        window.openImageLightbox(tinyPng);
        const singleHidesNav =
          document.getElementById('lightboxPrevBtn').classList.contains('hidden') &&
          document.getElementById('lightboxCounter').classList.contains('hidden');
        window.closeImageLightbox();

        return { albumCols, takeoutZeroAddressAndNav, dineInHasAddressAndNav, draftDotShown, multiCounterFirst, multiCounterSecond, singleHidesNav };
      })()`);

    expect(res.albumCols, '私房菜谱必须为双列画册').toBe(2);
    expect(res.takeoutZeroAddressAndNav, '外卖好店严禁展示地址与导航').toBe(true);
    expect(res.dineInHasAddressAndNav, '堂食餐厅必须展示地址与导航').toBe(true);
    expect(res.draftDotShown, '有新建草稿时 +新增 必须亮7px红点').toBe(true);
    expect(res.multiCounterFirst).toBe('1 / 3');
    expect(res.multiCounterSecond).toBe('2 / 3');
    expect(res.singleHidesNav, '单图灯箱必须隐藏左右切换与计数器').toBe(true);
  }, 120000);

  it('M4-V3-AC3 器物新鲜食材零临期条 vs <=3天显示临期条 + 双列厨具墙 + 备料双分组手改标', async () => {
    if (!requireRuntime()) return;

    await setDeviceMetrics(360, 740, true, 2);
    await navigate(baseUrl);

    interface M4Ac3Result {
      freshHasMeter: boolean;
      freshHasDaysText: boolean;
      expiringHasMeter: boolean;
      expiringHasDaysText: boolean;
      toolGridCols: number;
      prepHasGapGroup: boolean;
      prepHasDailyGroup: boolean;
      prepHasOverrideTag: boolean;
      freeUnitDisablesQty: boolean;
    }

    const res = await chrome!.ws.evaluate<M4Ac3Result>(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        window.BentoService.pantry.data = [
          { id: 'p-fresh', name: '新鲜西蓝花', category: '蔬菜', stock: 300, unit: 'g', unitKey: 'GRAM', expireDaysLeft: 6 },
          { id: 'p-exp', name: '鲜牛奶', category: '蛋奶豆制', stock: 500, unit: 'ml', unitKey: 'MILLILITER', expireDaysLeft: 2 },
        ];
        window.BentoService.tools.data = [
          { id: 't-1', name: '铸铁锅', icon: '🍲', category: '慢炖', status: '状态良好' },
          { id: 't-2', name: '空气炸锅', icon: '♨', category: '烘烤', status: '待补充' },
        ];
        window.BentoService.shopping.data = [
          { id: 'sh-gap', name: '安格斯牛腩', amount: '500g', category: '肉禽', isChecked: false, sourceType: 'PLAN', source: '待吃餐单缺料', userOverride: true },
          { id: 'sh-daily', name: '厨房纸', amount: '2包', category: '其他', isChecked: false, sourceType: 'MANUAL', source: '手动备忘', userOverride: false },
        ];
        window.switchPage('utensils');
        window.setUtensilsSegment('fridge');
        await wait(80);
        const freshCard = document.querySelector('[data-pantry-id="p-fresh"]');
        const expCard = document.querySelector('[data-pantry-id="p-exp"]');
        const freshHasMeter = Boolean(freshCard?.querySelector('.m5-meter'));
        const freshHasDaysText = /剩\\d+天|余\\s*\\d+\\s*天/.test(freshCard?.textContent || '');
        const expiringHasMeter = Boolean(expCard?.querySelector('.m5-meter-fill'));
        const expiringHasDaysText = (expCard?.textContent || '').includes('剩2天');

        window.setUtensilsSegment('tools');
        await wait(80);
        const toolGridCols = getComputedStyle(document.getElementById('toolsCardGrid')).gridTemplateColumns.split(' ').filter(Boolean).length;

        window.switchPage('shopping');
        await wait(80);
        const prepText = document.getElementById('shoppingListContainer').textContent || '';
        const prepHasGapGroup = prepText.includes('待吃缺料');
        const prepHasDailyGroup = prepText.includes('日常待买');
        const prepHasOverrideTag = prepText.includes('手改');

        window.BentoModal.open('shoppingForm');
        await wait(60);
        const unitSel = document.getElementById('formShopUnit');
        unitSel.value = '适量';
        window.syncShopFormAmountField();
        const freeUnitDisablesQty = document.getElementById('formShopQty').disabled === true;
        window.BentoModal.close(true);
        return { freshHasMeter, freshHasDaysText, expiringHasMeter, expiringHasDaysText, toolGridCols, prepHasGapGroup, prepHasDailyGroup, prepHasOverrideTag, freeUnitDisablesQty };
      })()`);

    expect(res.freshHasMeter, '新鲜(>3天)食材严禁渲染临期进度条').toBe(false);
    expect(res.freshHasDaysText, '新鲜(>3天)食材严禁露出剩余天数徽标').toBe(false);
    expect(res.expiringHasMeter, '<=3天临期食材必须渲染进度条').toBe(true);
    expect(res.expiringHasDaysText, '<=3天临期食材必须显示剩N天').toBe(true);
    expect(res.toolGridCols, '厨房工具必须为双列图标瓷砖墙').toBe(2);
    expect(res.prepHasGapGroup).toBe(true);
    expect(res.prepHasDailyGroup).toBe(true);
    expect(res.prepHasOverrideTag).toBe(true);
    expect(res.freeUnitDisablesQty, '选择适量/少许时必须禁用数量输入框').toBe(true);
  }, 120000);

  it('T-002 五块核心组件防裸奔视觉回归：过期安全·短名单卡态·画册/店铺/冰箱/6图打卡', async () => {
    if (!requireRuntime()) return;
    await setDeviceMetrics(390, 844, true, 2);
    await navigate(baseUrl);
    await installM4RemoteStubs();

    interface T002Result {
      expiredPipShown: boolean;
      expiredPipHasWarning: boolean;
      expiredPipNotToday: boolean;
      expiredPipNoEatPrompt: boolean;
      expiredNotInHits: boolean;
      heroCardOk: boolean;
      shortlistRowsCount: number;
      rowsCardOk: boolean;
      heroSelected: boolean;
      rowsSelected: boolean;
      toneOk: boolean;
      heroAddWidth: number;
      rowAddMinWidth: number;
      albumVisualHeight: number;
      chipOverlapsIcon: boolean;
      chipOverlapsFav: boolean;
      seamSize: { width: number; height: number };
      seamBottomGap: number;
      storeCardRound: boolean;
      storeHasShell: boolean;
      storeAddWidth: number;
      storeMetaWrapOk: boolean;
      storeHoursOk: boolean;
      initialAll: boolean;
      fridgeStackedOk: boolean;
      expBtnActive: boolean;
      otherBtnsInactive: boolean;
      expiredFilteredOut: boolean;
      filterCleared: boolean;
      allRestored: boolean;
      titleClamp: boolean;
      titleWrapOk: boolean;
      sepHidden: boolean;
      noBlankIconCircle: boolean;
      pendingBeforeLabel: string;
      pendingBeforeIcon: string;
      pendingAfterLabel: string;
      pendingAfterIcon: string;
      pendingNoPlus: boolean;
      pendingNoRawTwice: boolean;
      pendingSvgCount: number;
      stripHeight: number;
      gridCols: number;
      thumbCards: number;
      coverPillVisible: boolean;
      rmWidth: number;
      previewVisible: boolean;
      notesAccessible: boolean;
      previewAccessible: boolean;
      coldCtaStyled: boolean;
      toolsOwnedOk: boolean;
      toolsMissingOk: boolean;
    }

    const res = await chrome!.ws.evaluate<T002Result>(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        window.setAppTheme('light');

        // ---- 1. 种子数据（t2- 前缀） ----
        const savedPantry = window.BentoService.pantry.data;
        const fullPantry = [
          { id: 't2-p-expired', name: '过期鲜奶', category: '蛋奶豆制', stock: 200, unit: 'ml', unitKey: 'MILLILITER', expireDaysLeft: -2, version: 1 },
          { id: 't2-p-expiring', name: '鲜香菇', category: '蔬菜', stock: 300, unit: 'g', unitKey: 'GRAM', expireDaysLeft: 1, version: 1 },
          { id: 't2-p-fresh', name: '西蓝花', category: '蔬菜', stock: 500, unit: 'g', unitKey: 'GRAM', expireDaysLeft: 6, version: 1 },
        ];
        window.BentoService.pantry.data = fullPantry;
        window.BentoService.recipes.data = [
          {
            id: 't2-r-expired-use',
            name: '过期奶炖菜（不可优先）',
            icon: '🥘',
            category: '暖胃炖菜',
            cookTimeMinutes: 20,
            favorite: true,
            ingredients: [{ ingredientId: 't2-p-expired', name: '过期鲜奶', quantity: 100, unit: 'MILLILITER', amount: '100ml' }],
            steps: [],
            tools: [],
          },
          {
            id: 't2-r-expiring-use',
            name: '香菇滑鸡',
            icon: '🍳',
            category: '快手家常',
            cookTimeMinutes: 15,
            favorite: false,
            ingredients: [{ ingredientId: 't2-p-expiring', name: '鲜香菇', quantity: 100, unit: 'GRAM', amount: '100g' }],
            steps: [],
            tools: [],
          },
          {
            id: 't2-r-plain',
            name: '清炒时蔬',
            icon: '🥦',
            category: '清爽时蔬',
            cookTimeMinutes: 10,
            favorite: false,
            ingredients: [],
            steps: [],
            tools: [],
          },
        ];
        window.BentoService.stores.data = [
          {
            id: 't2-s-tk',
            name: '巷口外卖铺',
            category: '特色正餐与烧腊小吃',
            price: 32,
            rating: 4.5,
            hours: '09:00-22:00',
            supportsTakeout: true,
            supportsDineIn: false,
            menuItems: [{ name: '招牌烧鹅饭', price: 32, isSignature: true }],
            favorite: true,
          },
          {
            id: 't2-s-di',
            name: '陈记深井烧腊铺',
            category: '粤式烧腊',
            price: 58,
            supportsTakeout: false,
            supportsDineIn: true,
            address: '深井老街88号',
            menuItems: [
              { name: '深井烧鹅', price: 58, isSignature: true },
              { name: '蜜汁叉烧饭', price: 32, icon: '🍱', isSignature: false },
            ],
            favorite: false,
          },
        ];
        window.BentoService.plans.data = [
          {
            id: 't2-free',
            date: '9999-12-31',
            slot: '自由',
            isFreePending: true,
            isCompleted: false,
            planItems: [
              { itemType: 'RECIPE', recipeId: 't2-r-expired-use', title: '过期奶炖菜（不可优先）' },
              { itemType: 'RECIPE', recipeId: 't2-r-expiring-use', title: '香菇滑鸡' },
              { itemType: 'STORE', storeId: 't2-s-tk', channel: 'TAKEOUT', storeType: 'TAKEOUT', pickedDishes: ['招牌烧鹅饭'], title: '巷口外卖铺' },
            ],
          },
        ];

        // ---- 2. 过期安全 pip-nudge ----
        window.BentoService.pantry.data = fullPantry.filter((p) => p.id !== 't2-p-expiring');
        window.renderEatPipNudge();
        const pipNudge = document.getElementById('eatPipNudge');
        const pipText = (document.getElementById('eatPipBubbleText')?.textContent || '').trim();
        const expiredPipShown = !!pipNudge && !pipNudge.classList.contains('hidden');
        const expiredPipHasWarning = pipText.includes('已过期') && pipText.includes('检查处理');
        const expiredPipNotToday = !pipText.includes('今天到期');
        const expiredPipNoEatPrompt = !pipText.includes('先吃掉');
        window.BentoService.pantry.data = fullPantry;
        const insp = window.v3InspectRecipe(window.BentoService.recipes.getById('t2-r-expired-use'));
        const expiredNotInHits = insp.expiringHits.every((h) => Number(h.expireDaysLeft) >= 0);

        // ---- 3. 首页短名单 ----
        const originalFetch = window.fetch;
        window.fetch = (input, init) => {
          const url = typeof input === 'string' ? input : String(input?.url || '');
          if (url.includes('/recommendations/shortlist')) {
            return Promise.reject(new Error('t002 local'));
          }
          if (url.includes('/api/v1/diners')) {
            return Promise.resolve(
              new Response(JSON.stringify({ success: true, data: { items: [], total: 0, page: 1, pageSize: 100, totalPages: 1 } }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              }),
            );
          }
          return originalFetch.call(window, input, init);
        };
        await window.DafanDinerAdapter?.loadActiveDiners?.().catch(() => undefined);
        window.switchPage('home');
        window.renderEatPipNudge();
        window.renderEatShortlist(true);
        window.renderPlans();
        await wait(140);
        window.fetch = originalFetch;

        const shortlistRoot = document.getElementById('eatShortlistContainer');
        const hero = shortlistRoot ? shortlistRoot.querySelector('.hero-pick-card') : null;
        const rows = shortlistRoot ? Array.from(shortlistRoot.querySelectorAll('.shortlist-row')) : [];
        const heroStyle = hero ? getComputedStyle(hero) : null;
        const heroCardOk = !!hero && !!heroStyle && parseFloat(heroStyle.borderRadius) > 0 && heroStyle.boxShadow !== 'none';
        const shortlistRowsCount = rows.length;
        const rowsCardOk =
          rows.length === 3 &&
          rows.every((r) => {
            const st = getComputedStyle(r);
            return parseFloat(st.borderRadius) > 0 && st.boxShadow !== 'none';
          });
        const heroSelected = !!hero && hero.classList.contains('is-selected');
        const rowsSelected = rows.filter((r) => r.classList.contains('is-selected')).length >= 1;
        const toneList = ['tone-sage', 'tone-oat', 'tone-apricot'];
        const rowToneClasses = rows.map((r) => {
          const tile = r.querySelector('.ms-plate-tile');
          const cls = tile ? String(tile.className || '') : '';
          return toneList.filter((tone) => cls.includes(tone));
        });
        const toneOk = rows.length === 3 && rowToneClasses.every((tags) => tags.length > 0);
        const heroAddBtn = hero ? hero.querySelector('button.ms-check-disc') : null;
        const heroAddWidth = heroAddBtn ? heroAddBtn.getBoundingClientRect().width : 0;
        const rowAddMinWidth = rows.length
          ? Math.min(
              ...rows.map((r) => {
                const btn = r.querySelector('button.ms-check-disc');
                return btn ? btn.getBoundingClientRect().width : 0;
              }),
            )
          : 0;

        // ---- 4. 点菜页 ----
        window.switchPage('order');
        window.setOrderSegment('cook');
        await wait(140);
        const albumCards = Array.from(document.querySelectorAll('#recipesCardGrid .album-card'));
        let card = document.querySelector('#recipesCardGrid .album-card[data-recipe-id="t2-r-expiring-use"]');
        if (!card) card = albumCards.find((c) => c.querySelector('.album-status-chip')) || null;
        const albumVisual = card ? card.querySelector('.album-visual') : null;
        const albumVisualHeight = albumVisual ? albumVisual.getBoundingClientRect().height : 0;
        const chip = card ? card.querySelector('.album-status-chip') : null;
        const icon = card ? card.querySelector('.album-icon') : null;
        const fav = card ? card.querySelector('.album-fav-btn') || card.querySelector('.m5-fav-btn') : null;
        const rectOf = (el) => (el ? el.getBoundingClientRect() : null);
        const overlap = (a, b) => {
          if (!a || !b) return false;
          return !(
            a.right <= b.left + 0.5 ||
            a.left >= b.right - 0.5 ||
            a.bottom <= b.top + 0.5 ||
            a.top >= b.bottom - 0.5
          );
        };
        const chipOverlapsIcon = overlap(rectOf(chip), rectOf(icon));
        const chipOverlapsFav = overlap(rectOf(chip), rectOf(fav));
        const seam = card ? card.querySelector('.album-seam-add') : null;
        const seamRect = seam ? seam.getBoundingClientRect() : null;
        const stageRect = albumVisual ? albumVisual.getBoundingClientRect() : null;
        const seamSize = seamRect ? { width: seamRect.width, height: seamRect.height } : { width: 0, height: 0 };
        const seamBottomGap = stageRect && seamRect ? stageRect.bottom - seamRect.bottom : -999;

        window.setOrderSegment('takeout');
        await wait(120);
        const storeCard = document.querySelector('#storeCardGrid .store-ticket');
        const storeCardRound = !!storeCard && parseFloat(getComputedStyle(storeCard).borderRadius) > 0;
        const storeHasShell =
          !!storeCard && !!storeCard.querySelector('.st-top') && !!storeCard.querySelector('.st-thumb') && !!storeCard.querySelector('.st-main');
        const storeAddBtn = storeCard ? storeCard.querySelector('.shortlist-add-btn') : null;
        const storeAddWidth = storeAddBtn ? storeAddBtn.getBoundingClientRect().width : 0;
        const storeMeta = storeCard ? storeCard.querySelector('.st-meta') : null;
        const storeMetaStyle = storeMeta ? getComputedStyle(storeMeta) : null;
        const storeMetaWrapOk =
          !!storeMeta &&
          !!storeMetaStyle &&
          storeMetaStyle.whiteSpace === 'normal' &&
          storeMetaStyle.textOverflow !== 'ellipsis' &&
          storeMeta.scrollWidth <= storeMeta.clientWidth + 1;
        const storeHours = storeCard ? storeCard.querySelector('.st-hours') : null;
        const storeHoursText = storeCard ? storeCard.querySelector('.st-hours-text') : null;
        const storeHoursOk =
          !!storeHours &&
          !!storeHoursText &&
          storeHoursText.textContent === '09:00-22:00' &&
          storeHoursText.scrollWidth <= storeHoursText.clientWidth + 1;

        // ---- 5. 冰箱 ----
        window.switchPage('utensils');
        window.setUtensilsSegment('fridge');
        await wait(120);
        const statBtns = Array.from(document.querySelectorAll('#fridgeStatGrid .fridge-stat-card'));
        const initialAll =
          statBtns.length === 3 &&
          statBtns.every((b) => !b.classList.contains('is-active') && b.getAttribute('aria-pressed') === 'false');
        const stackedFlags = statBtns.map((b) => {
          const num = b.querySelector('.fsc-num');
          const lbl = b.querySelector('.fsc-lbl');
          if (!num || !lbl) return false;
          const numRect = num.getBoundingClientRect();
          const lblRect = lbl.getBoundingClientRect();
          const numFont = parseFloat(getComputedStyle(num).fontSize);
          const lblFont = parseFloat(getComputedStyle(lbl).fontSize);
          const verticalOk = numRect.bottom <= lblRect.top + 1;
          const centerDiff = Math.abs((numRect.left + numRect.right) / 2 - (lblRect.left + lblRect.right) / 2);
          return verticalOk && centerDiff <= 2 && numFont > lblFont;
        });
        const fridgeStackedOk = statBtns.length === 3 && stackedFlags.every(Boolean);
        const expBtn = document.getElementById('fridgeStat-expiring');
        if (expBtn) expBtn.click();
        await wait(100);
        const expBtnActive =
          !!expBtn && expBtn.classList.contains('is-active') && expBtn.getAttribute('aria-pressed') === 'true';
        const otherBtnsInactive = statBtns
          .filter((b) => b !== expBtn)
          .every((b) => !b.classList.contains('is-active') && b.getAttribute('aria-pressed') === 'false');
        const expiredFilteredOut =
          !document.querySelector('#inventoryCardGrid [data-pantry-id="t2-p-expired"]') &&
          !!document.querySelector('#inventoryCardGrid [data-pantry-id="t2-p-expiring"]');
        if (expBtn) expBtn.click();
        await wait(100);
        const filterCleared = statBtns.every(
          (b) => !b.classList.contains('is-active') && b.getAttribute('aria-pressed') === 'false',
        );
        const allRestored =
          !!document.querySelector('#inventoryCardGrid [data-pantry-id="t2-p-expired"]') &&
          !!document.querySelector('#inventoryCardGrid [data-pantry-id="t2-p-expiring"]');

        // ---- 5b. 厨房工具状态：OWNED 与 MISSING 不得混同 ----
        const savedTools = window.BentoService.tools.data;
        window.BentoService.tools.data = [
          { id: 't2-t-owned', name: '台式小烤箱', status: 'OWNED' },
          { id: 't2-t-missing', name: '空气炸锅', status: 'MISSING' },
        ];
        window.renderTools();
        await wait(80);
        const ownedTile = document.querySelector('#toolsCardGrid .tool-tile[data-tool-id="t2-t-owned"]');
        const missingTile = document.querySelector('#toolsCardGrid .tool-tile[data-tool-id="t2-t-missing"]');
        const toolsOwnedOk =
          !!ownedTile &&
          ownedTile.classList.contains('owned') &&
          (ownedTile.querySelector('.m5-state-chip')?.textContent || '').includes('厨房已有');
        const toolsMissingOk =
          !!missingTile &&
          missingTile.classList.contains('unowned') &&
          (missingTile.querySelector('.m5-state-chip')?.textContent || '').includes('待添置');
        window.BentoService.tools.data = savedTools;
        window.renderTools();
        await wait(60);

        // ---- 6. 店铺详情 ----
        window.switchPage('order');
        window.setOrderSegment('dinein');
        await wait(80);
        window.BentoModal.open('storeDetail', 't2-s-di');
        await wait(420);
        const nameEl = document.getElementById('storeDetailName');
        const nameStyle = nameEl ? getComputedStyle(nameEl) : null;
        const titleClampRaw = nameStyle
          ? String(nameStyle.webkitLineClamp || nameStyle.getPropertyValue('-webkit-line-clamp') || '')
          : '';
        const titleClamp = titleClampRaw === '2';
        const titleWrapOk = !!nameStyle && nameStyle.whiteSpace === 'normal';
        const sep1 = document.getElementById('storeDetailMetaSeparator1');
        const sep2 = document.getElementById('storeDetailMetaSeparator2');
        const isSepHidden = (sep) => !sep || getComputedStyle(sep).display === 'none' || sep.classList.contains('hidden');
        const sepHidden = isSepHidden(sep1) && isSepHidden(sep2);
        const menuCards = Array.from(document.querySelectorAll('#storeDetailMenuList .m4-card'));
        const noBlankIconCircle =
          menuCards.length >= 2 &&
          !menuCards[0].querySelector('.m4-icon-tile') &&
          !!menuCards[1].querySelector('.m4-icon-tile');
        const pendingBtn = document.getElementById('btnStoreDetailPending');
        const pendingBeforeLabel = document.getElementById('storeDetailPendingLabel')?.textContent || '';
        const pendingBeforeIcon =
          pendingBtn?.querySelector('[data-dafan-icon]')?.getAttribute('data-dafan-icon') || '';
        window.BentoService.plans.data[0].planItems.push({
          itemType: 'STORE',
          storeId: 't2-s-di',
          channel: 'DINE_IN',
          storeType: 'DINE_IN',
          pickedDishes: ['深井烧鹅'],
          title: '陈记深井烧腊铺',
        });
        window.BentoModal.setupStoreDetail('t2-s-di');
        await wait(120);
        const pendingAfterLabel = document.getElementById('storeDetailPendingLabel')?.textContent || '';
        const pendingAfterIcon = document.getElementById('storeDetailPendingIcon')?.getAttribute('data-dafan-icon') || '';
        const pendingNoPlus = !pendingBtn?.querySelector('[data-dafan-icon="plus"]');
        const pendingText = pendingBtn?.textContent || '';
        const pendingNoRawTwice =
          !(pendingText.includes('+') && pendingText.includes('✓')) && pendingText.trim() === '已在待吃';
        const pendingSvgCount = pendingBtn ? pendingBtn.querySelectorAll('svg').length : 0;
        window.BentoModal.close(true);
        await wait(260);

        // ---- 7. 6 图打卡 ----
        window.switchPage('home');
        window.setAppTheme('light');
        window.BentoModal.open('mealFinish');
        await wait(420);
        const logoRes = await fetch('/assets/images/app-logo-chef-bear.webp');
        const blob = await logoRes.blob();
        const files = Array.from({ length: 6 }, (_, i) => new File([blob], 't2-photo-' + (i + 1) + '.webp', { type: 'image/webp' }));
        await window.onMealFinishPhotosSelected({ target: { files, value: '' } });
        await wait(500);
        const strip = document.getElementById('mfPhotoStrip');
        const stripHeight = strip ? strip.getBoundingClientRect().height : 0;
        const gridCols = strip ? getComputedStyle(strip).gridTemplateColumns.split(' ').filter(Boolean).length : 0;
        const thumbCards = strip ? strip.querySelectorAll('.po-thumb-card').length : 0;
        const coverPill = strip ? strip.querySelector('.po-cover-pill') : null;
        const coverRect = coverPill ? coverPill.getBoundingClientRect() : null;
        const coverPillVisible = !!coverRect && coverRect.width > 0 && coverRect.height > 0;
        const rmEl = strip ? strip.querySelector('.po-thumb-rm') : null;
        const rmWidth = rmEl ? rmEl.getBoundingClientRect().width : 0;
        const notesEl = document.getElementById('mfNotesInput');
        const previewEl = document.getElementById('mfDeductPreview');
        const body = document.querySelector('#modalMealFinish .m4-body');
        const foot = document.querySelector('#modalMealFinish .m4-foot');
        const previewVisible =
          !!previewEl && !previewEl.classList.contains('hidden') && (previewEl.textContent || '').trim().length > 0;
        const reach = (el) => {
          if (!el || !body || !foot || el.classList.contains('hidden')) return false;
          const r = el.getBoundingClientRect();
          const b = body.getBoundingClientRect();
          const f = foot.getBoundingClientRect();
          return r.height > 0 && r.bottom <= f.top + 1 && r.bottom > b.top && r.top < f.top;
        };
        if (body) {
          body.scrollTop = 0;
          await wait(50);
        }
        const notesAccessible = reach(notesEl);
        if (body) {
          body.scrollTop = body.scrollHeight;
          await wait(50);
        }
        const previewAccessible = reach(previewEl);
        window.BentoModal.close(true);
        await wait(120);
        window.BentoService.pantry.data = savedPantry;

        // ---- 8. 首页冷启动空态按钮不得裸奔 ----
        window.renderEatShortlistDom([]);
        await wait(60);
        const coldBtn = document.querySelector('#eatShortlistContainer .m5-empty-actions > .lip-button');
        const coldRect = coldBtn ? coldBtn.getBoundingClientRect() : null;
        const coldCtaStyled =
          !!coldBtn &&
          !!coldRect &&
          coldRect.height >= 40 &&
          coldRect.width >= 220 &&
          coldBtn.scrollWidth <= coldBtn.clientWidth + 1;

        return {
          expiredPipShown,
          expiredPipHasWarning,
          expiredPipNotToday,
          expiredPipNoEatPrompt,
          expiredNotInHits,
          heroCardOk,
          shortlistRowsCount,
          rowsCardOk,
          heroSelected,
          rowsSelected,
          toneOk,
          heroAddWidth,
          rowAddMinWidth,
          albumVisualHeight,
          chipOverlapsIcon,
          chipOverlapsFav,
          seamSize,
          seamBottomGap,
          storeCardRound,
          storeHasShell,
          storeAddWidth,
          storeMetaWrapOk,
          storeHoursOk,
          initialAll,
          fridgeStackedOk,
          expBtnActive,
          otherBtnsInactive,
          expiredFilteredOut,
          filterCleared,
          allRestored,
          titleClamp,
          titleWrapOk,
          sepHidden,
          noBlankIconCircle,
          pendingBeforeLabel,
          pendingBeforeIcon,
          pendingAfterLabel,
          pendingAfterIcon,
          pendingNoPlus,
          pendingNoRawTwice,
          pendingSvgCount,
          stripHeight,
          gridCols,
          thumbCards,
          coverPillVisible,
          rmWidth,
          previewVisible,
          notesAccessible,
          previewAccessible,
          coldCtaStyled,
          toolsOwnedOk,
          toolsMissingOk,
        };
      })()`);

    console.info(`[chromium-safe-area] T-002 实际值 ${JSON.stringify(res)}`);
    expect(res.expiredPipShown, '只有过期食材时必须显示过期安全提醒').toBe(true);
    expect(res.expiredPipHasWarning, '过期提醒必须包含「已过期」与「检查处理」').toBe(true);
    expect(res.expiredPipNotToday, '过期提醒严禁误标为「今天到期」').toBe(true);
    expect(res.expiredPipNoEatPrompt, '过期提醒严禁出现「先吃掉」引导').toBe(true);
    expect(res.expiredNotInHits, 'v3InspectRecipe 临期命中严禁包含过期食材').toBe(true);

    expect(res.heroCardOk, '首页短名单 Hero 卡必须有圆角与投影').toBe(true);
    expect(res.shortlistRowsCount).toBe(3);
    expect(res.rowsCardOk, '首页短名单 3 行卡片必须有圆角与投影').toBe(true);
    expect(res.heroSelected, 'Hero 已加入待吃必须高亮选中态').toBe(true);
    expect(res.rowsSelected, '短名单中已加入待吃的行必须高亮选中态').toBe(true);
    expect(res.toneOk, '短名单每行餐盘瓷砖必须有暖调 tone 类').toBe(true);
    expect(res.heroAddWidth, 'Hero 加待吃按钮必须有可点击尺寸').toBeGreaterThanOrEqual(28);
    expect(res.rowAddMinWidth, '短名单行加待吃按钮必须有可点击尺寸').toBeGreaterThanOrEqual(28);

    expect(res.albumVisualHeight, '画册卡片视觉区必须有高度').toBeGreaterThanOrEqual(90);
    expect(res.chipOverlapsIcon, '状态徽章严禁与菜品图标重叠').toBe(false);
    expect(res.chipOverlapsFav, '状态徽章严禁与收藏按钮重叠').toBe(false);
    expect(res.seamSize.width, '画册加菜圆钮宽度不得裸奔').toBeGreaterThanOrEqual(28);
    expect(res.seamSize.height, '画册加菜圆钮高度不得裸奔').toBeGreaterThanOrEqual(28);
    expect(res.seamBottomGap, '画册加菜圆钮必须贴近视觉区底边').toBeGreaterThanOrEqual(0);
    expect(res.seamBottomGap, '画册加菜圆钮不得远离视觉区底边').toBeLessThanOrEqual(20);
    expect(res.storeCardRound, '外卖店铺卡必须有圆角').toBe(true);
    expect(res.storeHasShell, '外卖店铺卡必须包含 st-top/st-thumb/st-main 壳层').toBe(true);
    expect(res.storeAddWidth, '外卖店铺卡加待吃按钮必须有可点击尺寸').toBeGreaterThanOrEqual(28);
    expect(res.storeMetaWrapOk, '店铺卡 metadata 必须换行完整展示而不是省略截断').toBe(true);
    expect(res.storeHoursOk, '店铺卡营业时间必须完整展示在独立时钟行且不溢出').toBe(true);

    expect(res.initialAll, '冰箱统计卡初始必须全部未选中且 aria-pressed=false').toBe(true);
    expect(res.fridgeStackedOk, '冰箱统计卡数字与标签必须上下分层且字号有层级').toBe(true);
    expect(res.expBtnActive, '点击临期统计卡必须进入选中态').toBe(true);
    expect(res.otherBtnsInactive, '点击临期统计卡后其余统计卡必须保持未选中').toBe(true);
    expect(res.expiredFilteredOut, '临期筛选必须过滤掉已过期食材并保留临期食材').toBe(true);
    expect(res.filterCleared, '再次点击临期统计卡必须清空筛选态').toBe(true);
    expect(res.allRestored, '清空筛选后必须恢复展示过期与临期食材').toBe(true);

    expect(res.titleClamp, '店铺详情标题必须启用 2 行截断').toBe(true);
    expect(res.titleWrapOk, '店铺详情标题必须允许正常换行').toBe(true);
    expect(res.sepHidden, '店铺详情 metadata 分隔符必须永久隐藏').toBe(true);
    expect(res.noBlankIconCircle, '无图标菜单项不得生成空白 m4-icon-tile').toBe(true);
    expect(res.pendingBeforeLabel.includes('整店待吃'), '未加入待吃前按钮文案应为整店待吃').toBe(
      true,
    );
    expect(res.pendingBeforeIcon, '未加入待吃前图标应为 plus').toBe('plus');
    expect(res.pendingAfterLabel, '加入待吃后按钮文案应为已在待吃').toBe('已在待吃');
    expect(res.pendingAfterIcon, '加入待吃后图标应为 check').toBe('check');
    expect(res.pendingNoPlus, '加入待吃后不得残留 plus 图标').toBe(true);
    expect(res.pendingNoRawTwice, '加入待吃后不得出现原始 +/✓ 文本重复').toBe(true);
    expect(res.pendingSvgCount, '加入待吃按钮应挂载且仅挂载 1 枚 SVG 图标').toBe(1);

    expect(res.stripHeight, '6 图打卡缩略条必须有可见高度').toBeGreaterThan(0);
    expect(res.stripHeight, '6 图打卡缩略条高度不得超出 240px').toBeLessThanOrEqual(240);
    expect(res.gridCols, '6 图打卡缩略条必须为 3 列网格').toBe(3);
    expect(res.thumbCards, '6 图打卡必须渲染 6 个缩略卡').toBe(6);
    expect(res.coverPillVisible, '首张照片必须显示封面角标').toBe(true);
    expect(res.rmWidth, '照片删除按钮不得裸奔').toBeGreaterThanOrEqual(20);
    expect(res.previewVisible, '本餐合并扣减预览必须显示且非空').toBe(true);
    expect(res.notesAccessible, '滚动到顶部时心得输入框必须可访问且不被底栏遮挡').toBe(true);
    expect(res.previewAccessible, '滚动到底部时扣减预览必须可访问且不被底栏遮挡').toBe(true);

    expect(res.coldCtaStyled, '首页冷启动空态 CTA 必须有 m5-empty-actions 壳层且尺寸完整').toBe(
      true,
    );
    expect(res.toolsOwnedOk, 'OWNED 工具必须显示厨房已有态').toBe(true);
    expect(res.toolsMissingOk, 'MISSING 工具必须显示待添置未拥有态').toBe(true);
  }, 120000);

  interface T003ColdStart {
    coldCards: number;
    hasMascot: boolean;
    hasMascotDisc: boolean;
    title: string;
    desc: string;
    btnText: string;
    btnBg: string;
    plansChildren: number;
    plansText: string;
    pipHidden: boolean;
    pipMode: string | null;
  }
  interface T003Daily {
    pipVisible: boolean;
    pipMode: string;
    pipText: string;
    plansText: string;
    recommendHiddenBefore: boolean;
    recommendHiddenAfter: boolean;
    wheelActive: boolean;
  }
  interface T003Drawer {
    groupCount: number;
    groupTitles: string[];
    itemCount: number;
    footText: string;
    tagLight: string;
    tagDark: string;
    dataTheme: string | null;
    inkProbe: string;
    inkSecondaryProbe: string;
    inkDarkProbe: string;
    inkSecondaryDarkProbe: string;
    itemColorsLight: string[];
    itemColorsDark: string[];
    contrastLight: number;
    contrastDark: number;
  }
  interface T003DrawerSmall {
    scrollH: number;
    clientH: number;
    scrollW: number;
    clientW: number;
    labelOverflows: boolean;
  }
  interface T003Dock {
    widths: number[];
    fontSizes: string[];
    lineHeights: string[];
    paddings: string[];
    nowrap: boolean;
    labelOverflows: boolean;
    labelHeights: number[];
    labelLineHeights: number[];
    dockHeight: number;
    activeBg: string;
    activeBorder: string;
    activeShadow: string;
    pillPointer: string;
    pillVisible: boolean;
    pillWidth: number;
    tabWidth: number;
  }
  interface T003Copy {
    triedBadge: string;
    statsText: string;
    settingsText: string;
    dinersHelperText: string;
    modalDinerText: string;
    deactBtnText: string;
    deactWrapHidden: boolean;
  }
  interface T003Gaps {
    pendingSectionText: string;
    deductPreviewText: string;
    deductVisible: boolean;
  }
  interface T003Ai {
    idsPresent: boolean;
    labels: string[];
    intro: string;
    rowTopDiff: number;
    footOverflow: number;
    testHeight: number;
    clearText: string;
    clearTopDelta: number;
    dialogOverflow: number;
    docOverflow: number;
  }
  interface T003Form {
    phoneClassOk: boolean;
    phoneAlign: string;
    hoursClassOk: boolean;
    hoursAlign: string;
    categoryValue: string;
    categoryLabel: string;
    categoryOverflow: number;
    categoryChanged: string;
    panelPadBottom: number;
    toolsGap: number;
    addTileVisible: boolean;
    addTileFullyInView: boolean;
    addTileNotClipped: boolean;
    addTileHitSelf: boolean;
    addTileOpensForm: boolean;
    addTileRect: {
      top: number;
      bottom: number;
      left: number;
      right: number;
      width: number;
      height: number;
    } | null;
    shoppingGap: number;
    importText: string;
    clearText: string;
    bulkTopDiff: number;
    bulkNowrap: boolean;
    bulkOverflow: number;
    docOverflow: number;
  }
  interface T003Root {
    docOverflow: number;
    drawerScrollH: number;
    drawerClientH: number;
    drawerScrollW: number;
    drawerClientW: number;
    labelOverflows: boolean;
    pipInViewport: boolean;
    bulkNowrap: boolean;
    bulkOverflow: number;
  }

  // ==========================================================================
  // T-003 真 Chrome 回归：冷启动单卡 / 常驻问候零空弹窗 / 抽屉主题标签与对比度 /
  // 12px 底栏 / 去黑话动态静态 / AI 弹窗 / 表单左对齐 / 末行阴影 / 120% 根字号
  // ==========================================================================
  it('T-003 真冷启动单卡与常驻问候零空弹窗 + 抽屉标签对比度 + 12px 底栏 + 去黑话文案 + AI 弹窗/表单/末行阴影 + 120% 根字号', async () => {
    if (!requireRuntime()) return;

    await setDeviceMetrics(390, 844, true, 2);
    await navigate(baseUrl);

    // ---- A. 真冷启动单卡（初始空数据首屏） ----
    const cold = await chrome!.ws.evaluate<T003ColdStart>(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        window.setAppTheme('light');
        window.switchPage('home');
        await wait(140);
        const cards = Array.from(
          document.querySelectorAll('#eatShortlistContainer .m5-empty.home-cold-start-card'),
        );
        const mascot = cards[0]?.querySelector('.mascot-bear-img');
        const btn = cards[0]?.querySelector('.m5-empty-actions > button.lip-button');
        const pip = document.getElementById('eatPipNudge');
        return {
          coldCards: cards.length,
          hasMascot: !!mascot && String(mascot.getAttribute('src') || '').includes('mascot-sprout-bear.webp'),
          hasMascotDisc: !!cards[0]?.querySelector('.mascot-bear-disc'),
          title: (cards[0]?.querySelector('.m5-empty-title')?.textContent || '').trim(),
          desc: cards[0]?.querySelector('.m5-empty-desc')?.textContent || '',
          btnText: (btn?.textContent || '').trim(),
          btnBg: btn ? getComputedStyle(btn).backgroundColor : '',
          plansChildren: document.getElementById('plansListContainer')?.children.length ?? -1,
          plansText: document.getElementById('plansListContainer')?.textContent || '',
          pipHidden: !!pip && pip.classList.contains('hidden'),
          pipMode: pip && pip.dataset && 'mode' in pip.dataset ? pip.dataset.mode : null,
        };
      })()`);
    console.info(`[chromium-safe-area] T-003 cold-start 实际值 ${JSON.stringify(cold)}`);
    expect(cold.coldCards, '真冷启动首页必须有且只有 1 张小芽熊引导卡').toBe(1);
    expect(cold.hasMascot, '冷启动引导卡必须含小芽熊 mascot 图').toBe(true);
    expect(cold.hasMascotDisc, '冷启动引导卡必须含 .mascot-bear-disc').toBe(true);
    expect(cold.title, '冷启动引导卡标题').toBe('欢迎来陈饱饱饭桌');
    expect(
      cold.desc.includes('两步') && cold.desc.includes('点菜'),
      '说明文案必须含「两步」与「点菜」',
    ).toBe(true);
    expect(cold.btnText, '冷启动 CTA 文案').toBe('去点菜逛逛');
    expect(cold.btnBg, `冷启动 CTA 必须为统一深绿（实际 ${cold.btnBg}）`).toBe('rgb(31, 77, 64)');
    expect(cold.plansChildren, '冷启动 #plansListContainer 必须清空（无第二张空卡）').toBe(0);
    expect(cold.pipHidden, '冷启动 #eatPipNudge 必须带 hidden').toBe(true);
    expect(cold.pipMode, '冷启动 #eatPipNudge 必须删除 dataset.mode').toBeNull();

    // ---- B. 新鲜食材常驻问候 + 点击不弹空弹窗 ----
    const daily = await chrome!.ws.evaluate<T003Daily>(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const svc = window.BentoService;
        svc.recipes.data = [
          { id: 't3-r1', name: '番茄炒蛋', icon: '🍳', category: '快手家常', cookTimeMinutes: 15, favorite: true, ingredients: [], steps: [], tools: [] },
          { id: 't3-r2', name: '青椒肉丝', icon: '🍳', category: '快手家常', cookTimeMinutes: 20, favorite: false, ingredients: [], steps: [], tools: [] },
          { id: 't3-r3', name: '冬瓜汤', icon: '🍳', category: '清爽时蔬', cookTimeMinutes: 10, favorite: false, ingredients: [], steps: [], tools: [] },
        ];
        svc.stores.data = [
          { id: 't3-s1', name: '巷口烧腊档', category: '粤式烧腊', price: 32, rating: 4.5, supportsTakeout: true, supportsDineIn: false, menuItems: [{ name: '招牌烧鹅饭', price: 32, isSignature: true }], favorite: false },
          { id: 't3-s2', name: '老城川菜馆', category: '川湘小厨', price: 45, rating: 4.2, supportsTakeout: false, supportsDineIn: true, menuItems: [{ name: '水煮鱼', price: 45, isSignature: true }], favorite: false },
        ];
        svc.plans.data = [];
        svc.pantry.data = [
          { id: 't3-p1', name: '西蓝花', category: '蔬菜', stock: 500, unit: 'g', unitKey: 'GRAM', expireDaysLeft: 6, version: 1 },
          { id: 't3-p2', name: '鲜牛奶', category: '蛋奶豆制', stock: 250, unit: 'ml', unitKey: 'MILLILITER', expireDaysLeft: 4, version: 1 },
        ];
        const pip = document.getElementById('eatPipNudge');
        window.renderEatPipNudge();
        window.renderEatShortlist(true);
        window.renderPlans();
        await wait(180);
        const pipVisible = !!pip && !pip.classList.contains('hidden');
        const pipMode = pip?.dataset.mode || '';
        const pipText = document.getElementById('eatPipBubbleText')?.textContent || '';
        const plansText = document.getElementById('plansListContainer')?.textContent || '';
        const recommendModal = document.getElementById('modalPantryRecommend');
        const recommendHiddenBefore = !!recommendModal && recommendModal.classList.contains('hidden');
        pip?.click();
        await wait(460);
        const recommendHiddenAfter = !!recommendModal && recommendModal.classList.contains('hidden');
        const wheelActive = document.getElementById('page-wheel')?.classList.contains('active') === true;
        window.switchPage('home');
        await wait(80);
        return { pipVisible, pipMode, pipText, plansText, recommendHiddenBefore, recommendHiddenAfter, wheelActive };
      })()`);
    console.info(
      `[chromium-safe-area] T-003 daily 实际值 ${JSON.stringify({
        pipVisible: daily.pipVisible,
        pipMode: daily.pipMode,
        pipText: daily.pipText,
        plansHasEmptyCard: daily.plansText.includes('待吃餐单还是空的'),
        recommendHiddenBefore: daily.recommendHiddenBefore,
        recommendHiddenAfter: daily.recommendHiddenAfter,
        wheelActive: daily.wheelActive,
      })}`,
    );
    expect(daily.pipVisible, '有新鲜在库食材时 #eatPipNudge 必须常驻可见').toBe(true);
    expect(daily.pipMode, '日常问候态 dataset.mode 必须为 daily').toBe('daily');
    expect(
      daily.pipText.includes('冰箱食材都很新鲜') && daily.pipText.includes('转盘'),
      `日常问候必须含「冰箱食材都很新鲜」与「转盘」（实际 ${daily.pipText}）`,
    ).toBe(true);
    expect(
      daily.plansText.includes('待吃餐单还是空的'),
      '非冷启动且无待吃餐单时必须保留「待吃餐单还是空的」空卡',
    ).toBe(true);
    expect(daily.recommendHiddenBefore, '点击前临期推荐弹窗必须处于隐藏态').toBe(true);
    expect(daily.recommendHiddenAfter, 'daily 态点击 #eatPipNudge 绝不能弹出空临期弹窗').toBe(true);
    expect(daily.wheelActive, 'daily 态点击 #eatPipNudge 必须切到转盘页').toBe(true);

    // ---- C. 抽屉（390×844 浅色→深色：分组/6 项/底注/主题标签/墨色/对比度） ----
    const drawer = await chrome!.ws.evaluate<T003Drawer>(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        window.setAppTheme('light');
        await wait(120);
        window.toggleDrawer(true);
        await wait(420);
        const drawer = document.getElementById('mobileDrawerRoot');
        const probe = document.createElement('span');
        probe.style.display = 'none';
        drawer.appendChild(probe);
        const probeColor = (varName) => {
          probe.style.color = 'var(' + varName + ')';
          return getComputedStyle(probe).color;
        };
        const parseRgb = (str) => {
          const m = String(str).match(/rgba?\\(([^)]+)\\)/);
          if (!m) return null;
          const parts = m[1].split(',').map((s) => Number(s.trim()));
          return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
        };
        const luminance = ({ r, g, b }) => {
          const lin = (c) => {
            const v = c / 255;
            return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
          };
          return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
        };
        const contrast = (c1, c2) => {
          if (!c1 || !c2) return 0;
          const l1 = luminance(c1);
          const l2 = luminance(c2);
          return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        };
        const items = Array.from(drawer.querySelectorAll('.drawer-item'));
        const inkProbe = probeColor('--color-ink');
        const inkSecondaryProbe = probeColor('--color-ink-secondary');
        const drawerBgProbe = probeColor('--color-drawer-bg');
        const itemColorsLight = items.map((it) => getComputedStyle(it).color);
        const bgLight = probeColor('--color-drawer-bg');
        const contrastLight = contrast(parseRgb(itemColorsLight[0]), parseRgb(bgLight));
        const tagLight = (document.getElementById('drawerThemeTag')?.textContent || '').trim();
        window.toggleThemeFromDrawer();
        await wait(480);
        const dataTheme = document.documentElement.getAttribute('data-theme');
        const tagDark = (document.getElementById('drawerThemeTag')?.textContent || '').trim();
        const itemColorsDark = items.map((it) => getComputedStyle(it).color);
        const bgDark = probeColor('--color-drawer-bg');
        const inkDarkProbe = probeColor('--color-ink');
        const inkSecondaryDarkProbe = probeColor('--color-ink-secondary');
        const contrastDark = contrast(parseRgb(itemColorsDark[0]), parseRgb(bgDark));
        window.toggleThemeFromDrawer();
        await wait(320);
        probe.remove();
        return {
          groupCount: drawer.querySelectorAll('.drawer-group').length,
          groupTitles: Array.from(drawer.querySelectorAll('.drawer-group-title')).map((t) =>
            (t.textContent || '').trim(),
          ),
          itemCount: items.length,
          footText: (drawer.querySelector('.drawer-foot')?.textContent || '').trim(),
          tagLight,
          tagDark,
          dataTheme,
          inkProbe,
          inkSecondaryProbe,
          inkDarkProbe,
          inkSecondaryDarkProbe,
          itemColorsLight,
          itemColorsDark,
          contrastLight,
          contrastDark,
        };
      })()`);
    console.info(`[chromium-safe-area] T-003 drawer 实际值 ${JSON.stringify(drawer)}`);
    expect(drawer.groupCount, '抽屉必须恰好 2 个 .drawer-group').toBe(2);
    expect(
      drawer.groupTitles.includes('厨房助手') && drawer.groupTitles.includes('家庭与设置'),
      `分组标题必须为厨房助手/家庭与设置（实际 ${drawer.groupTitles.join('|')}）`,
    ).toBe(true);
    expect(drawer.itemCount, '抽屉必须精确 6 个 .drawer-item').toBe(6);
    expect(
      drawer.footText.includes('陈饱饱饭桌 v3.0.2') && drawer.footText.includes('数据安全存于本机'),
      `抽屉底注文案（实际 ${drawer.footText}）`,
    ).toBe(true);
    expect(drawer.tagLight, '浅色 #drawerThemeTag').toBe('浅色');
    expect(
      drawer.itemColorsLight.every((c) => c === drawer.inkProbe),
      '浅色 drawer-item 文字颜色必须精确等于 --color-ink 探针',
    ).toBe(true);
    expect(
      drawer.itemColorsLight.every((c) => c !== drawer.inkSecondaryProbe),
      '浅色 drawer-item 文字颜色严禁为 --color-ink-secondary',
    ).toBe(true);
    expect(
      drawer.contrastLight,
      `浅色 drawer-item 对比度 ${drawer.contrastLight}`,
    ).toBeGreaterThanOrEqual(4.5);
    expect(drawer.dataTheme, 'toggleThemeFromDrawer 后必须 data-theme=dark').toBe('dark');
    expect(drawer.tagDark, '深色 #drawerThemeTag').toBe('深色');
    expect(
      drawer.itemColorsDark.every((c) => c === drawer.inkDarkProbe),
      '深色 drawer-item 文字颜色仍必须等于深色主题下的 --color-ink 探针',
    ).toBe(true);
    expect(
      drawer.itemColorsDark.every((c) => c !== drawer.inkSecondaryDarkProbe),
      '深色 drawer-item 文字颜色严禁为深色主题下的 --color-ink-secondary',
    ).toBe(true);
    expect(
      drawer.contrastDark,
      `深色 drawer-item 对比度 ${drawer.contrastDark}`,
    ).toBeGreaterThanOrEqual(4.5);

    // ---- D. 360×740 抽屉零滚动 + label 无截断 ----
    await setDeviceMetrics(360, 740, true, 2);
    const drawerSmall = await chrome!.ws.evaluate<T003DrawerSmall>(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        await wait(200);
        window.toggleDrawer(true);
        await wait(420);
        await wait(80);
        const drawer = document.getElementById('mobileDrawerRoot');
        const labels = Array.from(drawer.querySelectorAll('.drawer-item-label'));
        const out = {
          scrollH: drawer.scrollHeight,
          clientH: drawer.clientHeight,
          scrollW: drawer.scrollWidth,
          clientW: drawer.clientWidth,
          labelOverflows: labels.some((l) => l.scrollWidth > l.clientWidth + 1),
        };
        window.toggleDrawer(false);
        await wait(360);
        return out;
      })()`);
    console.info(`[chromium-safe-area] T-003 drawer-small 实际值 ${JSON.stringify(drawerSmall)}`);
    expect(
      drawerSmall.scrollH,
      `360×740 抽屉 scrollHeight=${drawerSmall.scrollH} 不得超过 clientHeight+1`,
    ).toBeLessThanOrEqual(drawerSmall.clientH + 1);
    expect(
      drawerSmall.scrollW,
      `360×740 抽屉 scrollWidth=${drawerSmall.scrollW}`,
    ).toBeLessThanOrEqual(drawerSmall.clientW + 1);
    expect(drawerSmall.labelOverflows, '360×740 所有 drawer-item-label 不得截断').toBe(false);

    // ---- E. 底栏 12px + 4 格均分 + 弹簧片 ----
    await setDeviceMetrics(360, 800, true, 2);
    const dock = await chrome!.ws.evaluate<T003Dock>(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        window.switchPage('home');
        await wait(140);
        const tabs = Array.from(document.querySelectorAll('.mobile-floating-dock .dock-tab'));
        const widths = tabs.map((t) => Math.round(t.getBoundingClientRect().width * 100) / 100);
        const labelList = tabs.map((t) => t.querySelector('.dock-tab-label'));
        const active = document.querySelector('.mobile-floating-dock .dock-tab.active');
        const pill = document.getElementById('dockActivePill');
        return {
          widths,
          fontSizes: tabs.map((t) => getComputedStyle(t).fontSize),
          lineHeights: tabs.map((t) => getComputedStyle(t).lineHeight),
          paddings: tabs.map((t) => getComputedStyle(t).padding),
          nowrap: labelList.every((l) => getComputedStyle(l).whiteSpace === 'nowrap'),
          labelOverflows: labelList.some((l) => l.scrollWidth > l.clientWidth + 1),
          labelHeights: labelList.map((l) => l.getBoundingClientRect().height),
          labelLineHeights: labelList.map((l) => Number.parseFloat(getComputedStyle(l).lineHeight) || 0),
          dockHeight: document.querySelector('.mobile-floating-dock').getBoundingClientRect().height,
          activeBg: active ? getComputedStyle(active).backgroundColor : '',
          activeBorder: active ? getComputedStyle(active).borderTopColor : '',
          activeShadow: active ? getComputedStyle(active).boxShadow : '',
          pillPointer: pill ? getComputedStyle(pill).pointerEvents : '',
          pillVisible: pill ? pill.classList.contains('is-visible') : false,
          pillWidth: pill ? pill.getBoundingClientRect().width : 0,
          tabWidth: active ? active.getBoundingClientRect().width : 0,
        };
      })()`);
    console.info(`[chromium-safe-area] T-003 dock 实际值 ${JSON.stringify(dock)}`);
    expect(dock.widths.length, '底栏必须 4 格').toBe(4);
    expect(
      Math.max(...dock.widths) - Math.min(...dock.widths),
      `4 格宽度差 ${Math.max(...dock.widths) - Math.min(...dock.widths)}`,
    ).toBeLessThanOrEqual(1);
    expect(
      dock.fontSizes.every((f) => f === '12px'),
      'dock-tab 字号必须 12px',
    ).toBe(true);
    expect(
      dock.lineHeights.every((v) => v === '14.4px'),
      'dock-tab line-height 必须 1.2（12px→14.4px）',
    ).toBe(true);
    expect(dock.nowrap, 'dock label 必须 nowrap').toBe(true);
    expect(dock.labelOverflows, 'dock label 不得横向溢出').toBe(false);
    expect(
      dock.labelHeights.every((h, i) => h <= dock.labelLineHeights[i] + 1.5),
      `dock label 高度不得超 lineHeight+1.5（${dock.labelHeights.join('/')} vs ${dock.labelLineHeights.join('/')}）`,
    ).toBe(true);
    expect(dock.dockHeight, `dock 高度 ${dock.dockHeight}`).toBeGreaterThanOrEqual(61);
    expect(dock.activeBg, 'active dock-tab 背景必须透明').toBe('rgba(0, 0, 0, 0)');
    expect(dock.activeBorder, 'active dock-tab 边框必须透明').toBe('rgba(0, 0, 0, 0)');
    expect(dock.activeShadow, 'active dock-tab 必须无阴影').toBe('none');
    expect(dock.pillPointer, '#dockActivePill 必须 pointer-events:none').toBe('none');
    expect(dock.pillVisible, '#dockActivePill 必须带 is-visible').toBe(true);
    expect(
      Math.abs(dock.pillWidth - dock.tabWidth),
      `弹簧片宽度差 ${Math.abs(dock.pillWidth - dock.tabWidth)}`,
    ).toBeLessThanOrEqual(3);

    // ---- F1. 去黑话动态（taste-stats stub → 归一化徽章/统计页文案） ----
    const copy = await chrome!.ws.evaluate<T003Copy>(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const rawFetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const url = typeof input === 'string' ? input : String(input?.url || '');
          if (url.includes('/api/v1/taste-stats')) {
            return new Response(JSON.stringify({
              success: true,
              data: {
                weekRange: { start: '2026-12-21', end: '2026-12-27' },
                homeCookCount: 2,
                eatOutCount: 1,
                totalMeals: 3,
                triedRecipeCount: 2,
                totalRecipeCount: 5,
                triedStoreCount: 1,
                totalStoreCount: 4,
                favoriteTotalCount: 4,
                photoRecordCount: 2,
                topRecipes: [{ id: 'r1', name: '番茄牛腩煲', count: 3, category: '暖胃炖菜' }],
                topStores: [{ id: 's1', name: '巷口烧腊档', count: 2, category: '粤式简餐' }],
                untriedRecipes: [{ id: 'r2', name: '清蒸鲈鱼', category: '鲜美水产' }],
                untriedStores: [{ id: 's2', name: '老城川菜馆', category: '川湘小厨' }],
                weekBars: [
                  { date: '2026-12-21', label: '周一', isToday: false, homeCount: 1, eatOutCount: 0, total: 1 },
                  { date: '2026-12-22', label: '周二', isToday: true, homeCount: 1, eatOutCount: 1, total: 2 },
                  { date: '2026-12-23', label: '周三', isToday: false, homeCount: 0, eatOutCount: 0, total: 0 },
                  { date: '2026-12-24', label: '周四', isToday: false, homeCount: 0, eatOutCount: 0, total: 0 },
                  { date: '2026-12-25', label: '周五', isToday: false, homeCount: 0, eatOutCount: 0, total: 0 },
                  { date: '2026-12-26', label: '周六', isToday: false, homeCount: 0, eatOutCount: 0, total: 0 },
                  { date: '2026-12-27', label: '周日', isToday: false, homeCount: 0, eatOutCount: 0, total: 0 },
                ],
                photoWall: [],
              },
            }), { status: 200, headers: { 'content-type': 'application/json' } });
          }
          return rawFetch(input, init);
        };
        window.switchPage('stats');
        await wait(320);
        const triedBadge = (document.getElementById('tasteStatsTriedBadge')?.textContent || '').trim();
        const statsText = document.getElementById('page-stats')?.textContent || '';
        window.fetch = rawFetch;
        window.switchPage('security');
        await wait(140);
        const settingsText = document.getElementById('page-settings')?.textContent || '';
        window.switchPage('diners');
        await wait(180);
        const dinersHelperText = document.getElementById('page-settings')?.textContent || '';
        window.BentoModal.open('dinerForm', 'd-1');
        await wait(180);
        const modalDinerText = document.getElementById('modalDinerForm')?.textContent || '';
        const deactBtnText = (document.getElementById('dinerFormDeactivateBtn')?.textContent || '').trim();
        const deactWrapHidden = document.getElementById('dinerFormDeactivateWrap')?.classList.contains('hidden');
        window.BentoModal.close(true);
        await wait(160);
        return { triedBadge, statsText, settingsText, dinersHelperText, modalDinerText, deactBtnText, deactWrapHidden };
      })()`);
    console.info(
      `[chromium-safe-area] T-003 copy 实际值 ${JSON.stringify({
        triedBadge: copy.triedBadge,
        statsHasUntried: copy.statsText.includes('收藏还没吃过'),
        statsHasPhoto: copy.statsText.includes('餐桌实拍照片'),
        statsBadWords: ['已拔草', '收藏未拔草', '实拍拍立得'].filter((w) =>
          copy.statsText.includes(w),
        ),
        settingsHasBackup: copy.settingsText.includes(
          '导出全部菜谱、记录与照片到本地备份，或从备份恢复',
        ),
        settingsHasOffline: copy.settingsText.includes('离线账本'),
        dinersHasTogether: copy.dinersHelperText.includes('一起吃饭'),
        dinersHasTongCan: copy.dinersHelperText.includes('同餐'),
        modalHasTogetherCook: copy.modalDinerText.includes('一起吃饭（开启后自动避开 TA 的忌口）'),
        modalHasTogetherOff: copy.modalDinerText.includes('移出一起吃饭（停用并清空忌口）'),
        modalHasTongCan: copy.modalDinerText.includes('同餐'),
        deactBtnText: copy.deactBtnText,
        deactWrapHidden: copy.deactWrapHidden,
      })}`,
    );
    expect(copy.triedBadge, `统计页徽章实际值「${copy.triedBadge}」`).toBe('已吃过 3 样美味');
    expect(copy.statsText.includes('收藏还没吃过'), '统计页必须含「收藏还没吃过」').toBe(true);
    expect(copy.statsText.includes('餐桌实拍照片'), '统计页必须含「餐桌实拍照片」').toBe(true);
    expect(
      ['已拔草', '收藏未拔草', '实拍拍立得'].filter((w) => copy.statsText.includes(w)),
      '统计页严禁残留旧词',
    ).toEqual([]);
    expect(
      copy.settingsText.includes('导出全部菜谱、记录与照片到本地备份，或从备份恢复'),
      '备份说明文案',
    ).toBe(true);
    expect(copy.settingsText.includes('离线账本'), '设置页严禁残留「离线账本」').toBe(false);
    expect(copy.dinersHelperText.includes('一起吃饭'), '饭友 helper 必须含「一起吃饭」').toBe(true);
    expect(copy.dinersHelperText.includes('同餐'), '饭友 helper 严禁残留「同餐」').toBe(false);
    expect(
      copy.modalDinerText.includes('一起吃饭（开启后自动避开 TA 的忌口）'),
      '编辑饭友弹窗必须含「一起吃饭（开启后自动避开 TA 的忌口）」',
    ).toBe(true);
    expect(
      copy.modalDinerText.includes('移出一起吃饭（停用并清空忌口）') ||
        copy.deactBtnText.includes('移出一起吃饭（停用并清空忌口）'),
      '停用按钮必须为「移出一起吃饭（停用并清空忌口）」',
    ).toBe(true);
    expect(copy.deactBtnText.includes('同餐'), '#dinerFormDeactivateBtn 严禁残留「同餐」').toBe(
      false,
    );

    // ---- F2. 还缺： / 本次预计扣减 ----
    const gaps = await chrome!.ws.evaluate<T003Gaps>(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const svc = window.BentoService;
        svc.recipes.data = [
          { id: 't3-r1', name: '番茄炒蛋', icon: '🍳', category: '快手家常', cookTimeMinutes: 15, favorite: true, ingredients: [{ ingredientId: 't3-p-none', name: '番茄', quantity: 200, unit: 'GRAM', amount: '200g' }], steps: [], tools: [] },
          { id: 't3-r2', name: '西蓝花小炒', icon: '🍳', category: '清爽时蔬', cookTimeMinutes: 10, favorite: false, ingredients: [{ ingredientId: 't3-p1', name: '西蓝花', quantity: 300, unit: 'GRAM', amount: '300g' }], steps: [], tools: [] },
        ];
        svc.pantry.data = [
          { id: 't3-p1', name: '西蓝花', category: '蔬菜', stock: 500, unit: 'g', unitKey: 'GRAM', expireDaysLeft: 6, version: 1 },
        ];
        svc.plans.data = [
          { id: 't3-free', date: '9999-12-31', slot: '自由', isFreePending: true, isCompleted: false, planItems: [
            { itemType: 'RECIPE', recipeId: 't3-r1', title: '番茄炒蛋' },
            { itemType: 'RECIPE', recipeId: 't3-r2', title: '西蓝花小炒' },
          ] },
        ];
        window.switchPage('home');
        window.renderPlans();
        await wait(200);
        const pendingSectionText = document.getElementById('pendingMealSection')?.textContent || '';
        window.BentoModal.open('mealFinish');
        await wait(420);
        const deductPreviewText = document.getElementById('mfDeductPreview')?.textContent || '';
        const deductVisible = !document.getElementById('mfDeductPreview')?.classList.contains('hidden');
        window.BentoModal.close(true);
        await wait(140);
        return { pendingSectionText, deductPreviewText, deductVisible };
      })()`);
    console.info(
      `[chromium-safe-area] T-003 gaps 实际值 ${JSON.stringify({
        pendingHasQue: gaps.pendingSectionText.includes('还缺：'),
        pendingHasJing: gaps.pendingSectionText.includes('净缺料：'),
        deductVisible: gaps.deductVisible,
        deductText: gaps.deductPreviewText.slice(0, 60),
        deductHasKou: gaps.deductPreviewText.includes('本次预计扣减'),
        deductHasKuai: gaps.deductPreviewText.includes('优先用快到期的'),
        deductHasFefo: gaps.deductPreviewText.includes('FEFO'),
      })}`,
    );
    expect(gaps.pendingSectionText.includes('还缺：'), '待吃餐单必须含「还缺：」').toBe(true);
    expect(gaps.pendingSectionText.includes('净缺料：'), '待吃餐单严禁残留「净缺料：」').toBe(
      false,
    );
    expect(gaps.deductVisible, '打卡弹窗扣减预览必须可见').toBe(true);
    expect(
      gaps.deductPreviewText.includes('本次预计扣减') &&
        gaps.deductPreviewText.includes('优先用快到期的'),
      `扣减预览必须为「本次预计扣减 N 项冰箱食材（优先用快到期的）」（实际 ${gaps.deductPreviewText.slice(0, 40)}）`,
    ).toBe(true);
    expect(gaps.deductPreviewText.includes('FEFO'), '扣减预览严禁残留「FEFO」').toBe(false);

    // ---- G. AI 配置弹窗 ----
    const aiCfg = await chrome!.ws.evaluate<T003Ai>(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        window.BentoModal.open('aiConfig');
        await wait(240);
        const ids = ['aiCfgBaseUrl', 'aiCfgKey', 'aiCfgKeyToggle', 'aiCfgModel', 'aiCfgFetchBtn', 'aiCfgModelList', 'aiCfgTestResult', 'aiCfgTestBtn', 'aiCfgClearBtn', 'aiCfgSaveBtn'];
        const idsPresent = ids.every((id) => !!document.getElementById(id));
        const modal = document.getElementById('modalAiConfig');
        const labels = Array.from(modal.querySelectorAll('.m4-field > label.m4-label')).map((l) =>
          (l.textContent || '').trim(),
        );
        const intro = (modal.querySelector('.ai-cfg-intro')?.textContent || '').trim();
        const footRow = modal.querySelector('.m4-foot-row');
        const testBtn = document.getElementById('aiCfgTestBtn');
        const saveBtn = document.getElementById('aiCfgSaveBtn');
        const clearBtn = document.getElementById('aiCfgClearBtn');
        const rowTopDiff =
          testBtn && saveBtn
            ? Math.abs(testBtn.getBoundingClientRect().top - saveBtn.getBoundingClientRect().top)
            : 999;
        const footOverflow = footRow ? footRow.scrollWidth - footRow.clientWidth : 0;
        const testHeight = testBtn ? testBtn.getBoundingClientRect().height : 0;
        const dialog = modal.querySelector('.modal-dialog');
        const clearTopDelta =
          testBtn && saveBtn && clearBtn
            ? clearBtn.getBoundingClientRect().top -
              Math.max(testBtn.getBoundingClientRect().bottom, saveBtn.getBoundingClientRect().bottom)
            : 999;
        const result = {
          idsPresent,
          labels,
          intro,
          rowTopDiff,
          footOverflow,
          testHeight,
          clearText: (clearBtn?.textContent || '').trim(),
          clearTopDelta,
          dialogOverflow: dialog ? dialog.scrollWidth - dialog.clientWidth : 0,
          docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        };
        window.BentoModal.close(true);
        await wait(160);
        return result;
      })()`);
    console.info(`[chromium-safe-area] T-003 ai-cfg 实际值 ${JSON.stringify(aiCfg)}`);
    expect(aiCfg.idsPresent, 'AI 弹窗所有原 ID 必须保留').toBe(true);
    expect(aiCfg.labels, `三 label 实际 ${aiCfg.labels.join(' | ')}`).toEqual([
      '接口地址（Base URL）',
      '访问密钥（API Key）',
      '模型名称（Model）',
    ]);
    expect(aiCfg.intro, 'AI 弹窗 intro 文案').toBe('配置一次即可对话和识别菜谱，密钥仅存在本机');
    expect(aiCfg.rowTopDiff, `测试连接/保存配置 top 差 ${aiCfg.rowTopDiff}`).toBeLessThanOrEqual(
      1.5,
    );
    expect(aiCfg.footOverflow, 'm4-foot-row 不得横向溢出').toBeLessThanOrEqual(1);
    expect(aiCfg.testHeight, `主按钮高度 ${aiCfg.testHeight}`).toBeGreaterThanOrEqual(44);
    expect(aiCfg.clearText, '#aiCfgClearBtn 文案').toBe('清空配置');
    expect(aiCfg.clearTopDelta, `清空配置 top 差 ${aiCfg.clearTopDelta}`).toBeGreaterThanOrEqual(1);
    expect(aiCfg.dialogOverflow, 'modal-dialog 内容不得横向溢出').toBeLessThanOrEqual(2);
    expect(aiCfg.docOverflow, 'AI 弹窗打开时无文档横向溢出').toBeLessThanOrEqual(1);

    // ---- H. 表单左对齐 + 分类初态 + 批量按钮 + 末行阴影 ----
    await chrome!.ws.evaluate<void>(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const svc = window.BentoService;
        svc.tools.data = [
          { id: 't3-t1', name: '铸铁锅', status: '良好' },
          { id: 't3-t2', name: '空气炸锅', status: '待补全' },
          { id: 't3-t3', name: '平底锅', status: '良好' },
          { id: 't3-t4', name: '蒸锅', status: '待补全' },
        ];
        svc.shopping.data = [
          { id: 't3-sh1', name: '青椒', amount: '2 个', isChecked: false },
          { id: 't3-sh2', name: '牛肉', amount: '300g', isChecked: true },
          { id: 't3-sh3', name: '生姜', amount: '1 块', isChecked: false },
        ];
        window.renderTools();
        window.renderShoppingList();
        await wait(100);
      })()`);
    const form = await chrome!.ws.evaluate<T003Form>(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const waitEntranceSettled = async (el, timeout = 1500) => {
          if (!el) return;
          const start = performance.now();
          let prevBottom = null;
          let stable = 0;
          while (performance.now() - start < timeout) {
            await new Promise((r) => requestAnimationFrame(r));
            const chain = [];
            for (let node = el; node; node = node.parentElement) chain.push(node);
            const animating = chain.some((node) =>
              node.getAnimations().some((a) => a.playState === 'running' || a.playState === 'pending')
            );
            const transformDone = chain.every((node) => getComputedStyle(node).transform === 'none');
            const bottom = el.getBoundingClientRect().bottom;
            const delta = prevBottom === null ? Infinity : Math.abs(bottom - prevBottom);
            prevBottom = bottom;
            stable = !animating && transformDone && delta <= 0.1 ? stable + 1 : 0;
            if (stable >= 2) return;
          }
        };
        window.switchPage('utensils');
        window.setUtensilsSegment('tools');
        await wait(160);
        const panel = document.getElementById('page-utensils');
        panel.scrollTop = panel.scrollHeight;
        await wait(60);
        // T-015：厨具墙末尾新增虚线「+ 添加厨房工具」卡，取最后一张实体工具卡（无则取网格末子节点）度量底部阴影
        const lastTile =
          Array.from(document.querySelectorAll('#toolsCardGrid .tool-tile')).pop() ||
          document.querySelector('#toolsCardGrid > :last-child');
        await waitEntranceSettled(lastTile);
        const panelPadBottom = Number.parseFloat(getComputedStyle(panel).paddingBottom) || 0;
        const toolsGap = lastTile ? panel.getBoundingClientRect().bottom - lastTile.getBoundingClientRect().bottom : -999;
        // T-015 补强：末尾虚线 .tool-add-tile 必须完整可见未裁切、中心点可命中且真实点击能打开工具表单
        const addTile = document.querySelector('#toolsCardGrid .tool-add-tile');
        await waitEntranceSettled(addTile);
        const addTileRectObj = addTile ? addTile.getBoundingClientRect() : null;
        const panelRectNow = panel.getBoundingClientRect();
        const addTileStyle = addTile ? getComputedStyle(addTile) : null;
        const addTileVisible = !!addTile && !!addTileRectObj && addTileRectObj.width > 0 && addTileRectObj.height > 0 &&
          !!addTileStyle && addTileStyle.display !== 'none' && addTileStyle.visibility !== 'hidden' && Number(addTileStyle.opacity) > 0.5;
        const addTileFullyInView = !!addTileRectObj &&
          addTileRectObj.top >= panelRectNow.top - 0.5 &&
          addTileRectObj.bottom <= panelRectNow.bottom + 0.5 &&
          addTileRectObj.left >= -0.5 &&
          addTileRectObj.right <= window.innerWidth + 0.5 &&
          addTileRectObj.top >= -0.5 &&
          addTileRectObj.bottom <= window.innerHeight + 0.5;
        const addTileNotClipped = !!addTile && addTile.scrollWidth <= addTile.clientWidth + 1 && addTile.scrollHeight <= addTile.clientHeight + 1;
        const addTileHit = addTileRectObj
          ? document.elementFromPoint(addTileRectObj.left + addTileRectObj.width / 2, addTileRectObj.top + addTileRectObj.height / 2)
          : null;
        const addTileHitSelf = !!addTile && !!addTileHit && (addTileHit === addTile || addTile.contains(addTileHit));
        let addTileOpensForm = false;
        if (addTile) {
          addTile.click();
          await wait(240);
          const toolModal = document.getElementById('modalToolForm');
          addTileOpensForm = !!toolModal && !toolModal.classList.contains('hidden');
          window.BentoModal.close(true);
          await wait(160);
        }
        const addTileRect = addTileRectObj
          ? {
              top: Math.round(addTileRectObj.top * 10) / 10,
              bottom: Math.round(addTileRectObj.bottom * 10) / 10,
              left: Math.round(addTileRectObj.left * 10) / 10,
              right: Math.round(addTileRectObj.right * 10) / 10,
              width: Math.round(addTileRectObj.width * 10) / 10,
              height: Math.round(addTileRectObj.height * 10) / 10,
            }
          : null;
        window.switchPage('shopping');
        await wait(160);
        const shopPanel = document.getElementById('page-shopping');
        shopPanel.scrollTop = shopPanel.scrollHeight;
        await wait(60);
        const lastCard = document.querySelector('#shoppingListContainer > *:last-child');
        await waitEntranceSettled(lastCard);
        const shoppingGap = lastCard ? shopPanel.getBoundingClientRect().bottom - lastCard.getBoundingClientRect().bottom : -999;
        const importBtn = document.getElementById('btnShoppingImport');
        const clearBtn = document.getElementById('btnShoppingClear');
        const importText = (importBtn?.textContent || '').trim();
        const clearText = (clearBtn?.textContent || '').trim();
        const bulkTopDiff =
          importBtn && clearBtn
            ? Math.abs(importBtn.getBoundingClientRect().top - clearBtn.getBoundingClientRect().top)
            : 999;
        const bulkNowrap = [importBtn, clearBtn].every((b) => getComputedStyle(b).whiteSpace === 'nowrap');
        const bulkOverflow = [importBtn, clearBtn].every((b) => b.scrollWidth <= b.clientWidth + 1) ? 0 : 1;
        const docOverflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
        window.BentoModal.open('storeForm');
        await wait(200);
        const phone = document.getElementById('formStorePhone');
        const hours = document.getElementById('formStoreHours');
        const phoneClassOk = !!phone && !phone.classList.contains('m4-number');
        const phoneAlign = phone ? getComputedStyle(phone).textAlign : '';
        const hoursClassOk = !!hours && !hours.classList.contains('m4-number');
        const hoursAlign = hours ? getComputedStyle(hours).textAlign : '';
        window.BentoModal.close(true);
        await wait(160);
        window.BentoModal.open('recipeForm');
        await wait(200);
        const category = document.getElementById('formRecipeCategory');
        const categoryValue = category ? category.value : '';
        const categoryLabel =
          category && category.selectedOptions[0] ? category.selectedOptions[0].textContent.trim() : '';
        const categoryOverflow = category ? category.scrollWidth - category.clientWidth : 0;
        if (category) {
          category.value = '暖胃炖菜';
          category.dispatchEvent(new Event('change', { bubbles: true }));
        }
        await wait(80);
        const categoryChanged = category ? category.value : '';
        window.BentoModal.close(true);
        await wait(160);
        return {
          phoneClassOk, phoneAlign, hoursClassOk, hoursAlign,
          categoryValue, categoryLabel, categoryOverflow, categoryChanged,
          panelPadBottom, toolsGap,
          addTileVisible, addTileFullyInView, addTileNotClipped, addTileHitSelf, addTileOpensForm, addTileRect,
          shoppingGap,
          importText, clearText, bulkTopDiff, bulkNowrap, bulkOverflow, docOverflow,
        };
      })()`);
    console.info(`[chromium-safe-area] T-003 form 实际值 ${JSON.stringify(form)}`);
    expect(
      form.phoneClassOk && form.hoursClassOk,
      '#formStorePhone/#formStoreHours 不得残留 m4-number',
    ).toBe(true);
    expect(
      form.phoneAlign !== 'right' && form.hoursAlign !== 'right',
      `电话/营业时间必须左对齐（${form.phoneAlign}/${form.hoursAlign}）`,
    ).toBe(true);
    expect(form.categoryValue, '#formRecipeCategory 初态 value 必须为空串').toBe('');
    expect(form.categoryLabel, '#formRecipeCategory 初态首 option 文案').toBe('请选择分类');
    expect(form.categoryOverflow, '#formRecipeCategory 不得横向溢出').toBeLessThanOrEqual(1);
    expect(form.categoryChanged, '#formRecipeCategory 赋值「暖胃炖菜」后 value 必须正常变化').toBe(
      '暖胃炖菜',
    );
    expect(
      form.panelPadBottom,
      `.view-panel paddingBottom ${form.panelPadBottom}`,
    ).toBeGreaterThanOrEqual(3);
    expect(
      form.toolsGap,
      `工具页末行阴影不被裁：panel.bottom - tile.bottom = ${form.toolsGap}（3px 阴影设计，允许 0.5px 亚像素舍入）`,
    ).toBeGreaterThanOrEqual(2.5);
    expect(form.addTileVisible, '末尾 .tool-add-tile 必须可见').toBe(true);
    expect(
      form.addTileFullyInView,
      `.tool-add-tile 必须完整可见未裁切（rect=${JSON.stringify(form.addTileRect)}）`,
    ).toBe(true);
    expect(form.addTileNotClipped, '.tool-add-tile 内容不得被裁切').toBe(true);
    expect(form.addTileHitSelf, '.tool-add-tile 中央点必须命中自身/子节点').toBe(true);
    expect(form.addTileOpensForm, '点击 .tool-add-tile 必须打开工具表单').toBe(true);
    expect(
      form.shoppingGap,
      `备料页末卡阴影不被裁：panel.bottom - card.bottom = ${form.shoppingGap}（3px 阴影设计，允许 0.5px 亚像素舍入）`,
    ).toBeGreaterThanOrEqual(2.5);
    expect(
      form.importText.includes('买完了，放进冰箱 (1)'),
      `#btnShoppingImport 实际文案「${form.importText}」`,
    ).toBe(true);
    expect(form.clearText, `#btnShoppingClear 实际文案「${form.clearText}」`).toBe('清理已购');
    expect(form.bulkTopDiff, `批量按钮 top 差 ${form.bulkTopDiff}`).toBeLessThanOrEqual(1.5);
    expect(form.bulkNowrap, '批量按钮必须 nowrap').toBe(true);
    expect(form.bulkOverflow, '批量按钮不得横向溢出').toBe(0);
    expect(form.docOverflow, '无文档横向溢出').toBeLessThanOrEqual(1);

    // ---- I. 120% 根字号 ----
    const rootScaled = await chrome!.ws.evaluate<T003Root>(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        document.documentElement.style.fontSize = '120%';
        await wait(280);
        window.switchPage('home');
        await wait(160);
        const docOverflowHome =
          document.documentElement.scrollWidth - document.documentElement.clientWidth;
        window.toggleDrawer(true);
        await wait(440);
        const drawer = document.getElementById('mobileDrawerRoot');
        const labels = Array.from(drawer.querySelectorAll('.drawer-item-label'));
        const drawerScrollH = drawer.scrollHeight;
        const drawerClientH = drawer.clientHeight;
        const drawerScrollW = drawer.scrollWidth;
        const drawerClientW = drawer.clientWidth;
        const labelOverflows = labels.some((l) => l.scrollWidth > l.clientWidth + 1);
        const clientW = document.documentElement.clientWidth;
        window.toggleDrawer(false);
        await wait(360);
        const pip = document.getElementById('eatPipNudge');
        const pipRect = pip ? pip.getBoundingClientRect() : null;
        window.switchPage('shopping');
        await wait(160);
        const docOverflowShopping =
          document.documentElement.scrollWidth - document.documentElement.clientWidth;
        const importBtn = document.getElementById('btnShoppingImport');
        const clearBtn = document.getElementById('btnShoppingClear');
        const bulkNowrap = [importBtn, clearBtn].every((b) => getComputedStyle(b).whiteSpace === 'nowrap');
        const bulkOverflow = [importBtn, clearBtn].every((b) => b.scrollWidth <= b.clientWidth + 1) ? 0 : 1;
        document.documentElement.style.fontSize = '';
        window.setAppTheme('light');
        window.switchPage('home');
        return {
          docOverflow: Math.max(docOverflowHome, docOverflowShopping),
          drawerScrollH,
          drawerClientH,
          drawerScrollW,
          drawerClientW,
          labelOverflows,
          pipInViewport: !!pipRect && pipRect.left >= -1 && pipRect.right <= clientW + 1,
          bulkNowrap,
          bulkOverflow,
        };
      })()`);
    console.info(`[chromium-safe-area] T-003 root-120% 实际值 ${JSON.stringify(rootScaled)}`);
    expect(rootScaled.docOverflow, '120% 根字号下文档不得横向溢出').toBeLessThanOrEqual(1);
    expect(
      rootScaled.drawerScrollH,
      `120% 抽屉 scrollHeight=${rootScaled.drawerScrollH}`,
    ).toBeLessThanOrEqual(rootScaled.drawerClientH + 1);
    expect(
      rootScaled.drawerScrollW,
      `120% 抽屉 scrollWidth=${rootScaled.drawerScrollW}`,
    ).toBeLessThanOrEqual(rootScaled.drawerClientW + 1);
    expect(rootScaled.labelOverflows, '120% 下 drawer-item-label 不得截断').toBe(false);
    expect(rootScaled.pipInViewport, '120% 下 #eatPipNudge 必须在视口内不溢出').toBe(true);
    expect(
      rootScaled.bulkNowrap && rootScaled.bulkOverflow === 0,
      '120% 下批量按钮不折行不溢出',
    ).toBe(true);
  }, 240000);

  // ==========================================================================
  // M6（VAN-294）360×800 与 375×812 明暗双态全页/侧栏/弹窗无障碍与控制台零报错巡检
  // ==========================================================================
  it('M6-V3-AC1 360×800 与 375×812 明暗双态：4 主页 + 6 子页 + 抽屉 + 关键弹窗零溢出/零立碑断字/零控制台报错', async () => {
    if (!requireRuntime()) return;

    interface M6ViewportReport {
      viewport: string;
      theme: 'light' | 'dark';
      pages: Array<{
        route: string;
        docOverflow: number;
        tombstoneButtons: string[];
      }>;
      drawer: {
        visibleWhenOpen: boolean;
        stageClipped: boolean;
        drawerOverflow: number;
        closedCleanly: boolean;
      };
      modals: Array<{
        name: string;
        visible: boolean;
        docOverflow: number;
        modalOverflow: number;
        tombstoneButtons: string[];
      }>;
      errors: string[];
    }

    const viewports: Array<{ w: number; h: number }> = [
      { w: 360, h: 800 },
      { w: 375, h: 812 },
    ];

    for (const vp of viewports) {
      await setDeviceMetrics(vp.w, vp.h, true, 2);
      await navigate(baseUrl);

      const reports = await chrome!.ws.evaluate<M6ViewportReport[]>(`(async () => {
          const wait = (ms) => new Promise((r) => setTimeout(r, ms));
          const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=';
          const errors = [];
          const origConsoleError = console.error;
          console.error = (...args) => {
            errors.push('console.error: ' + args.map((a) => (a && a.message) ? a.message : String(a)).join(' '));
            return origConsoleError.apply(console, args);
          };
          const onErr = (ev) => errors.push('error: ' + (ev.message || String(ev.error || 'unknown')));
          const onRej = (ev) => errors.push('unhandledrejection: ' + String(ev.reason || 'unknown'));
          window.addEventListener('error', onErr);
          window.addEventListener('unhandledrejection', onRej);

          // 拦截 /api/v1/taste-stats 与 /api/v1/diners 避免静态 dist 服务 404，同时驱动真实数据渲染
          const rawFetch = window.fetch.bind(window);
          window.fetch = async (input, init) => {
            const url = typeof input === 'string' ? input : String(input?.url || '');
            if (url.includes('/api/v1/taste-stats')) {
              return new Response(JSON.stringify({
                success: true,
                data: {
                  weekRange: { start: '2026-12-21', end: '2026-12-27' },
                  homeCookCount: 4,
                  eatOutCount: 2,
                  totalMeals: 6,
                  triedRecipeCount: 3,
                  totalRecipeCount: 5,
                  triedStoreCount: 2,
                  totalStoreCount: 4,
                  topRecipes: [{ id: 'r1', name: '番茄牛腩煲', count: 3, category: '暖胃炖菜' }],
                  topStores: [{ id: 's1', name: '巷口烧腊档', count: 2, category: '粤式简餐' }],
                  untriedRecipes: [{ id: 'r2', name: '清蒸鲈鱼', category: '鲜美水产' }],
                  untriedStores: [{ id: 's2', name: '老城川菜馆', category: '川湘小厨' }],
                  weekBars: [
                    { date: '2026-12-21', label: '周一', isToday: false, homeCount: 1, eatOutCount: 0, total: 1 },
                    { date: '2026-12-22', label: '周二', isToday: true, homeCount: 1, eatOutCount: 1, total: 2 },
                    { date: '2026-12-23', label: '周三', isToday: false, homeCount: 1, eatOutCount: 0, total: 1 },
                    { date: '2026-12-24', label: '周四', isToday: false, homeCount: 0, eatOutCount: 1, total: 1 },
                    { date: '2026-12-25', label: '周五', isToday: false, homeCount: 1, eatOutCount: 0, total: 1 },
                    { date: '2026-12-26', label: '周六', isToday: false, homeCount: 0, eatOutCount: 0, total: 0 },
                    { date: '2026-12-27', label: '周日', isToday: false, homeCount: 0, eatOutCount: 0, total: 0 },
                  ],
                  photoRecordCount: 1,
                  photoTotalCount: 2,
                  photoWall: [
                    { recordId: 'rec-p1', title: '番茄牛腩煲', recordDate: '2026-12-22', sourceType: 'HOMEMADE', coverPhoto: tinyPng, photos: [tinyPng, tinyPng], notes: '软烂入味' },
                  ],
                },
              }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            if (url.includes('/api/v1/diners')) {
              return new Response(JSON.stringify({
                success: true,
                data: {
                  items: [
                    { id: 'd-1', name: '阿泽', active: true, tabooText: '香菜', allergyText: '花生', dislikes: '肥肉', tastePreferences: '微辣', notes: '', version: 1 },
                    { id: 'd-2', name: '小满', active: false, tabooText: '', allergyText: '', dislikes: '', tastePreferences: '清淡', notes: '', version: 1 },
                  ],
                  total: 2, page: 1, pageSize: 100, totalPages: 1,
                },
              }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            return rawFetch(input, init);
          };

          const collectTombstoneButtons = (root) => {
            if (!root) return [];
            const bad = [];
            for (const btn of root.querySelectorAll('button, a.btn, [role="button"]')) {
              const cs = getComputedStyle(btn);
              if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') continue;
              const rect = btn.getBoundingClientRect();
              if (rect.width <= 0 || rect.height <= 0) continue;
              const label = (btn.innerText || '').replace(/\\s+/g, '').trim();
              if (label.length < 2 || label.length > 8) continue;
              const fs = Number.parseFloat(cs.fontSize) || 14;
              // 多字短按钮宽度塌成单字宽（< 1.85em）且高度被撑成竖排立碑（> 2.9em）
              if (rect.width < fs * 1.85 && rect.height > Math.max(fs * 2.9, 48)) {
                bad.push(label + '(' + Math.round(rect.width) + 'x' + Math.round(rect.height) + ')');
              }
            }
            return bad;
          };

          const routes = [
            { route: 'home', panelId: 'page-home' },
            { route: 'order', panelId: 'page-order' },
            { route: 'utensils', panelId: 'page-utensils' },
            { route: 'shopping', panelId: 'page-shopping' },
            { route: 'ai', panelId: 'page-ai' },
            { route: 'stats', panelId: 'page-stats' },
            { route: 'family', panelId: 'page-settings' },
            { route: 'diners', panelId: 'page-settings' },
            { route: 'security', panelId: 'page-settings' },
            { route: 'wheel', panelId: 'page-wheel' },
          ];
          const modalSpecs = [
            { name: 'recipeForm', id: 'modalRecipeForm' },
            { name: 'storeForm', id: 'modalStoreForm' },
            { name: 'recordForm', id: 'modalRecordForm' },
            { name: 'aiConfig', id: 'modalAiConfig' },
            { name: 'dinerForm', id: 'modalDinerForm' },
          ];

          const out = [];
          for (const theme of ['light', 'dark']) {
            const errStart = errors.length;
            window.setAppTheme(theme);
            await wait(180);

            const pages = [];
            for (const item of routes) {
              window.switchPage(item.route);
              await wait(90);
              const panel = document.getElementById(item.panelId);
              pages.push({
                route: item.route,
                docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
                tombstoneButtons: collectTombstoneButtons(panel),
              });
            }

            // 抽屉开合防半截白屏检查
            window.switchPage('home');
            await wait(60);
            window.toggleDrawer(true);
            await wait(320);
            const drawerRoot = document.getElementById('mobileDrawerRoot');
            const stage = document.getElementById('appStageShell');
            const stageRect = stage.getBoundingClientRect();
            const drawerVisibleWhenOpen = Boolean(window.DafanBackButtonHost?.getState?.()?.drawerVisible);
            const stageClipped = stageRect.height < window.innerHeight * 0.72 || stageRect.top < -2;
            const drawerOverflow = drawerRoot.scrollWidth - drawerRoot.clientWidth;
            window.toggleDrawer(false);
            await wait(340);
            const closedCleanly = !window.DafanBackButtonHost?.getState?.()?.drawerVisible;

            // 关键弹窗几何与立碑断字巡检
            const modals = [];
            for (const spec of modalSpecs) {
              window.BentoModal.open(spec.name);
              await wait(120);
              const el = document.getElementById(spec.id);
              const visible = Boolean(el && !el.classList.contains('hidden'));
              const content = el?.querySelector('.modal-content, .sheet-card, .bento-modal-card') || el;
              modals.push({
                name: spec.name,
                visible,
                docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
                modalOverflow: content ? content.scrollWidth - content.clientWidth : 0,
                tombstoneButtons: collectTombstoneButtons(el),
              });
              window.BentoModal.close(true);
              await wait(120);
            }

            out.push({
              viewport: window.innerWidth + 'x' + window.innerHeight,
              theme,
              pages,
              drawer: { visibleWhenOpen: drawerVisibleWhenOpen, stageClipped, drawerOverflow, closedCleanly },
              modals,
              errors: errors.slice(errStart),
            });
          }

          window.setAppTheme('light');
          window.switchPage('home');
          console.error = origConsoleError;
          window.removeEventListener('error', onErr);
          window.removeEventListener('unhandledrejection', onRej);
          return out;
        })()`);

      for (const report of reports) {
        const prefix = `M6-V3-AC1/${report.viewport}/${report.theme}`;
        expect(report.errors, `${prefix} 控制台/运行时必须零错误`).toEqual([]);
        for (const p of report.pages) {
          expect(
            p.docOverflow,
            `${prefix}/${p.route} 存在横向溢出 ${p.docOverflow}px`,
          ).toBeLessThanOrEqual(1);
          expect(p.tombstoneButtons, `${prefix}/${p.route} 出现按钮立碑断字`).toEqual([]);
        }
        expect(report.drawer.visibleWhenOpen, `${prefix} 抽屉应成功打开`).toBe(true);
        expect(report.drawer.stageClipped, `${prefix} 抽屉打开时舞台严禁半截裁切白屏`).toBe(false);
        expect(report.drawer.drawerOverflow, `${prefix} 抽屉内部严禁横向溢出`).toBeLessThanOrEqual(
          1,
        );
        expect(report.drawer.closedCleanly, `${prefix} 抽屉应干净关闭`).toBe(true);
        for (const m of report.modals) {
          expect(m.visible, `${prefix}/modal:${m.name} 应可见`).toBe(true);
          expect(m.docOverflow, `${prefix}/modal:${m.name} 文档横向溢出`).toBeLessThanOrEqual(1);
          expect(m.modalOverflow, `${prefix}/modal:${m.name} 弹窗内容横向溢出`).toBeLessThanOrEqual(
            2,
          );
          expect(m.tombstoneButtons, `${prefix}/modal:${m.name} 按钮立碑断字`).toEqual([]);
        }
      }
    }
  }, 240000);

  it('M6-V3-AC2 厨房小搭/美味统计/饭友子页 DOM 契约 + prefers-reduced-motion: reduce 平顺降级', async () => {
    if (!requireRuntime()) return;

    await setDeviceMetrics(360, 800, true, 2);
    await navigate(baseUrl);

    interface M6Ac2Result {
      aiDockHidden: boolean;
      aiKeyBtnExists: boolean;
      aiSuggestionCount: number;
      aiSuggestionsSingleLine: boolean;
      aiConfigModalOpened: boolean;
      recordPhotoSlotCount: number;
      securityAiRowVisible: boolean;
      reducedStageTransitionZero: boolean;
      reducedPhotoPopNone: boolean;
    }

    await chrome!.ws.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    try {
      const res = await chrome!.ws.evaluate<M6Ac2Result>(`(async () => {
          const wait = (ms) => new Promise((r) => setTimeout(r, ms));
          window.switchPage('ai');
          await wait(120);
          const dock = document.querySelector('.mobile-floating-dock');
          const aiDockHidden = !dock || getComputedStyle(dock).display === 'none';
          const aiKeyBtnExists = Boolean(document.getElementById('aiKeyBtn'));
          const pills = Array.from(document.querySelectorAll('#page-ai .ai-suggest-btn'));
          const aiSuggestionsSingleLine = pills.every((p) => {
            const rect = p.getBoundingClientRect();
            const lh = Number.parseFloat(getComputedStyle(p).lineHeight) || 20;
            return rect.height <= lh * 2.2;
          });
          window.BentoModal.open('aiConfig');
          await wait(80);
          const aiConfigModalOpened = !document.getElementById('modalAiConfig').classList.contains('hidden');
          window.BentoModal.close(true);
          await wait(80);

          window.BentoModal.open('recordForm');
          await wait(80);
          const recordPhotoSlotCount = document.querySelectorAll('#modalRecordForm .m4-photo-slot').length;
          window.BentoModal.close(true);
          await wait(80);

          window.switchPage('security');
          await wait(80);
          const aiRow = document.getElementById('settingsAiConfigRow');
          const securityAiRowVisible = Boolean(aiRow && !aiRow.classList.contains('hidden') && getComputedStyle(aiRow).display !== 'none');

          // prefers-reduced-motion: reduce 降级核验
          const stageDur = getComputedStyle(document.getElementById('appStageShell')).transitionDuration
            .split(',').map((s) => s.trim()).filter(Boolean)
            .map((s) => (s.endsWith('ms') ? Number.parseFloat(s) / 1000 : Number.parseFloat(s)));
          const reducedStageTransitionZero = stageDur.every((d) => d <= 0.001);
          const slot0 = document.querySelector('#modalRecordForm .m4-photo-slot');
          slot0?.classList.add('is-polaroid-pop');
          const animName = slot0 ? getComputedStyle(slot0).animationName : 'none';
          slot0?.classList.remove('is-polaroid-pop');
          const reducedPhotoPopNone = animName === 'none';

          window.switchPage('home');
          return {
            aiDockHidden,
            aiKeyBtnExists,
            aiSuggestionCount: pills.length,
            aiSuggestionsSingleLine,
            aiConfigModalOpened,
            recordPhotoSlotCount,
            securityAiRowVisible,
            reducedStageTransitionZero,
            reducedPhotoPopNone,
          };
        })()`);

      expect(res.aiDockHidden, '厨房小搭页必须隐藏底栏 Dock').toBe(true);
      expect(res.aiKeyBtnExists, '厨房小搭页顶栏必须有钥匙配置按钮').toBe(true);
      expect(res.aiSuggestionCount, '厨房小搭欢迎胶囊应为 3 枚').toBe(3);
      expect(res.aiSuggestionsSingleLine, '3 枚欢迎胶囊在 360px 必须单行不折行').toBe(true);
      expect(res.aiConfigModalOpened, 'AI 模型配置弹窗必须能正常打开').toBe(true);
      expect(res.recordPhotoSlotCount, '打卡表单必须具备 6 个照片相框').toBe(6);
      expect(res.securityAiRowVisible, '数据安全子页必须露出 AI 模型设置入口').toBe(true);
      expect(res.reducedStageTransitionZero, 'reduce 下主舞台过渡时长必须归零级').toBe(true);
      expect(res.reducedPhotoPopNone, 'reduce 下拍立得贴入动画必须关闭').toBe(true);
    } finally {
      await chrome!.ws.send('Emulation.setEmulatedMedia', { features: [] });
      await navigate(baseUrl);
    }
  }, 120000);

  it('T-006 AC1 320/360px 菜谱表单配料行几何：数量框可点、单位框不溢出、中心直击、无横溢', async () => {
    if (!requireRuntime()) return;
    interface IngRowGeometry {
      width: number;
      qtyWidth: number;
      qtyContentWidth: number;
      unitLeft: number;
      unitRight: number;
      modalLeft: number;
      modalRight: number;
      centerInViewport: boolean;
      centerHit: boolean;
      rowOverflow: boolean;
      bottomTierOverflow: boolean;
      docOverflow: boolean;
      unitValue: string;
    }
    const sizes: Array<[number, number]> = [
      [320, 740],
      [360, 800],
    ];
    const snapshots: IngRowGeometry[] = [];
    for (const [width, height] of sizes) {
      await setDeviceMetrics(width, height, true, 2);
      await navigate(baseUrl);
      await installM4RemoteStubs();
      const snapshot = await chrome!.ws.evaluate<IngRowGeometry>(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const nextFrame = () =>
          new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        window.setAppTheme('light');
        const recipe = {
          id: 't6-narrow-recipe',
          name: '窄屏几何测试菜',
          category: '快手家常',
          icon: '🍳',
          cookTimeMinutes: 20,
          difficulty: '简单',
          favorite: false,
          version: 2,
          ingredients: [
            { id: 'ri-1', name: '番茄', amount: '2个', quantity: 2, unit: 'PIECE', amountText: null, optional: false, isPrimary: false },
            { id: 'ri-2', name: '鸡蛋', amount: '3个', quantity: 3, unit: 'PIECE', amountText: null, optional: false, isPrimary: false }
          ],
          steps: [],
          tools: []
        };
        window.BentoService.pantry.data = [];
        window.BentoService.tools.data = [];
        window.BentoService.recipes.data = [recipe];
        await window.BentoModal.open('recipeForm', recipe.id);
        await wait(420);
        const rows = Array.from(document.querySelectorAll('#formRecipeIngList .recipe-ing-row'));
        const row = rows[0];
        const qty = row.querySelector('.recipe-ing-qty');
        const unit = row.querySelector('.recipe-ing-unit');
        unit.scrollIntoView({ block: 'center' });
        await nextFrame();
        const modal = document.querySelector('#modalRecipeForm .modal-dialog');
        const modalRect = modal.getBoundingClientRect();
        const rowRect = row.getBoundingClientRect();
        const qtyRect = qty.getBoundingClientRect();
        const unitRect = unit.getBoundingClientRect();
        const qtyStyle = getComputedStyle(qty);
        const qtyContentWidth =
          qtyRect.width -
          (parseFloat(qtyStyle.paddingLeft) || 0) -
          (parseFloat(qtyStyle.paddingRight) || 0) -
          (parseFloat(qtyStyle.borderLeftWidth) || 0) -
          (parseFloat(qtyStyle.borderRightWidth) || 0);
        const cx = (unitRect.left + unitRect.right) / 2;
        const cy = (unitRect.top + unitRect.bottom) / 2;
        const hit = document.elementFromPoint(cx, cy);
        const centerHit = hit === unit || Boolean(hit && unit.contains(hit));
        const bottomTier = row.children[1];
        return {
          width: window.innerWidth,
          qtyWidth: qtyRect.width,
          qtyContentWidth,
          unitLeft: unitRect.left,
          unitRight: unitRect.right,
          modalLeft: modalRect.left,
          modalRight: modalRect.right,
          centerInViewport:
            cx >= 0 && cx <= window.innerWidth && cy >= 0 && cy <= window.innerHeight,
          centerHit,
          rowOverflow: row.scrollWidth > row.clientWidth + 1,
          bottomTierOverflow: bottomTier
            ? bottomTier.scrollWidth > bottomTier.clientWidth + 1
            : true,
          docOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
          unitValue: String(unit.value || '')
        };
      })()`);
      snapshots.push({ ...snapshot, width });
      await chrome!.ws.evaluate<void>(`window.BentoModal.closeAll()`);
    }
    for (const snapshot of snapshots) {
      const label = `${snapshot.width}px`;
      expect(snapshot.qtyWidth, `${label} 数量框外宽必须可点击`).toBeGreaterThan(40);
      expect(snapshot.qtyContentWidth, `${label} 数量框可见内容宽 > 40px`).toBeGreaterThan(40);
      expect(
        snapshot.unitRight,
        `${label} 单位框右缘 ${snapshot.unitRight} 不得溢出弹窗 ${snapshot.modalRight}`,
      ).toBeLessThanOrEqual(snapshot.modalRight + 0.5);
      expect(snapshot.unitLeft).toBeGreaterThanOrEqual(snapshot.modalLeft - 0.5);
      expect(snapshot.centerInViewport, `${label} 单位框中心须在视口内`).toBe(true);
      expect(snapshot.centerHit, `${label} 单位框中心必须可被 elementFromPoint 直接命中`).toBe(
        true,
      );
      expect(snapshot.rowOverflow, `${label} 配料行横向溢出`).toBe(false);
      expect(snapshot.bottomTierOverflow, `${label} 下层横向溢出`).toBe(false);
      expect(snapshot.docOverflow, `${label} 文档横向溢出`).toBe(false);
      expect(snapshot.unitValue).toBe('PIECE');
    }
    expect(snapshots.map((entry) => entry.width)).toEqual([320, 360]);
  }, 120000);

  it('T-006 AC3 混合批次/全过期/同维多行：能做判定与详情徽章口径统一', async () => {
    if (!requireRuntime()) return;
    interface FrontendPolicyResult {
      mixReady: boolean;
      mixBadges: string[];
      expReady: boolean;
      expBadges: string[];
      multiReady: boolean;
      multiGaps: Array<{ quantity: number | null; unit: string | null }>;
      multiBadges: string[];
    }
    await setDeviceMetrics(360, 800, true, 2);
    await navigate(baseUrl);
    await installM4RemoteStubs();
    const result = await chrome!.ws.evaluate<FrontendPolicyResult>(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const dateKey = (offset) => {
        const d = new Date();
        d.setDate(d.getDate() + offset);
        return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
      };
      const yesterday = dateKey(-1);
      const tomorrow = dateKey(1);
      const inWeek = dateKey(7);
      window.setAppTheme('light');
      window.BentoService.tools.data = [];
      window.BentoService.pantry.data = [
        {
          id: 'p-mix', name: '菠菜', category: '蔬菜', stock: 210, unit: 'g', unitKey: 'GRAM',
          expireDaysLeft: -1, version: 2,
          batches: [
            { id: 'b-old', quantity: 10, unit: 'GRAM', expiryDate: yesterday, deletedAt: null },
            { id: 'b-fresh', quantity: 200, unit: 'GRAM', expiryDate: tomorrow, deletedAt: null }
          ]
        },
        {
          id: 'p-all-exp', name: '酸奶', category: '蛋奶豆制', stock: 200, unit: 'ml', unitKey: 'MILLILITER',
          expireDaysLeft: -2, version: 1,
          batches: [
            { id: 'b-exp', quantity: 200, unit: 'MILLILITER', expiryDate: yesterday, deletedAt: null }
          ]
        },
        {
          id: 'p-rice', name: '大米', category: '主食', stock: 150, unit: 'g', unitKey: 'GRAM',
          expireDaysLeft: 6, version: 1,
          batches: [
            { id: 'b-rice', quantity: 150, unit: 'GRAM', expiryDate: inWeek, deletedAt: null }
          ]
        }
      ];
      const recipes = [
        {
          id: 't6-r-mix', name: '菠菜汤', category: '清爽时蔬', icon: '🥬', steps: [], tools: [],
          ingredients: [{ ingredientId: 'p-mix', name: '菠菜', quantity: 100, unit: 'GRAM', amount: '100g' }]
        },
        {
          id: 't6-r-exp', name: '酸奶杯', category: '蛋奶豆制', icon: '🥛', steps: [], tools: [],
          ingredients: [{ ingredientId: 'p-all-exp', name: '酸奶', quantity: 50, unit: 'MILLILITER', amount: '50ml' }]
        },
        {
          id: 't6-r-multi', name: '双份米饭', category: '主食', icon: '🍚', steps: [], tools: [],
          ingredients: [
            { ingredientId: 'p-rice', name: '大米', quantity: 100, unit: 'GRAM', amount: '100g' },
            { ingredientId: 'p-rice', name: '大米', quantity: 120, unit: 'GRAM', amount: '120g' }
          ]
        }
      ];
      window.BentoService.recipes.data = recipes;
      const mixInsp = window.v3InspectRecipe(recipes[0]);
      const expInsp = window.v3InspectRecipe(recipes[1]);
      const multiInsp = window.v3InspectRecipe(recipes[2]);
      const readBadges = () =>
        Array.from(document.querySelectorAll('#recipeDetailIngredientsList .m4-chip')).map(
          (node) => String(node.textContent || '').trim()
        );
      window.BentoModal.closeAll();
      await window.BentoModal.open('recipeDetail', 't6-r-mix');
      await wait(320);
      const mixBadges = readBadges();
      window.BentoModal.closeAll();
      await wait(80);
      await window.BentoModal.open('recipeDetail', 't6-r-exp');
      await wait(320);
      const expBadges = readBadges();
      window.BentoModal.closeAll();
      await wait(80);
      await window.BentoModal.open('recipeDetail', 't6-r-multi');
      await wait(320);
      const multiBadges = readBadges();
      window.BentoModal.closeAll();
      return {
        mixReady: mixInsp.ready === true,
        mixBadges,
        expReady: expInsp.ready === true,
        expBadges,
        multiReady: multiInsp.ready === true,
        multiGaps: (multiInsp.gaps || []).map((gap) => ({ quantity: gap.quantity, unit: gap.unit })),
        multiBadges
      };
    })()`);

    expect(result.mixReady, '混合批次按 200g 活库存判足').toBe(true);
    expect(result.mixBadges.some((text) => text.includes('已过期'))).toBe(false);
    expect(result.mixBadges.some((text) => text.includes('充足(200g)'))).toBe(true);

    expect(result.expReady, '全过期必须不可做').toBe(false);
    expect(result.expBadges.some((text) => text.includes('已过期，请检查处理'))).toBe(true);

    expect(result.multiReady, '同食材同维度多行须合并总需求后判不足').toBe(false);
    expect(result.multiGaps).toEqual([{ quantity: 70, unit: 'GRAM' }]);
    expect(
      result.multiBadges,
      `双行详情不得误标充足(150g)：${JSON.stringify(result.multiBadges)}`,
    ).not.toContain('充足(150g)');
    expect(result.multiBadges.some((text) => text.includes('差 70g'))).toBe(true);
  }, 120000);

  it('T-006 AC5 抽屉与弹窗焦点隔离：背景 inert + Tab 循环 + 关闭归还焦点', async () => {
    if (!requireRuntime()) return;
    const pressTab = async (shift = false): Promise<void> => {
      const modifiers = shift ? 8 : 0;
      await chrome!.ws.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        key: 'Tab',
        code: 'Tab',
        windowsVirtualKeyCode: 9,
        nativeVirtualKeyCode: 9,
        modifiers,
      });
      await chrome!.ws.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'Tab',
        code: 'Tab',
        windowsVirtualKeyCode: 9,
        nativeVirtualKeyCode: 9,
        modifiers,
      });
      await new Promise((resolve) => setTimeout(resolve, 40));
    };

    await setDeviceMetrics(360, 800, true, 2);
    await navigate(baseUrl);
    await installM4RemoteStubs();

    const opened = await chrome!.ws.evaluate<{
      hasToggle: boolean;
      stageInert: boolean;
      stageAria: string | null;
      dockInert: boolean;
      dockAria: string | null;
      drawerInert: boolean;
      drawerAria: string | null;
      focusInsideDrawer: boolean;
      activeTag: string;
    }>(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const toggle = Array.from(document.querySelectorAll('.mobile-drawer-toggle-btn')).find(
        (btn) => btn.getBoundingClientRect().width > 0
      );
      window.__t6FocusToggle = toggle || null;
      if (toggle) {
        toggle.focus();
        toggle.click();
      }
      await wait(80);
      const stage = document.getElementById('appStageShell');
      const dock = document.getElementById('mobileBottomDock');
      const drawer = document.getElementById('mobileDrawerRoot');
      const active = document.activeElement;
      return {
        hasToggle: Boolean(toggle),
        stageInert: stage.inert === true,
        stageAria: stage.getAttribute('aria-hidden'),
        dockInert: dock.inert === true,
        dockAria: dock.getAttribute('aria-hidden'),
        drawerInert: drawer.inert,
        drawerAria: drawer.getAttribute('aria-hidden'),
        focusInsideDrawer: Boolean(drawer && drawer.contains(active)),
        activeTag: active ? active.tagName : ''
      };
    })()`);
    expect(opened.hasToggle, '必须找到可见抽屉触发按钮').toBe(true);
    expect(opened.stageInert, '抽屉打开时舞台必须 inert').toBe(true);
    expect(opened.stageAria).toBe('true');
    expect(opened.dockInert, '抽屉打开时底栏必须 inert').toBe(true);
    expect(opened.dockAria).toBe('true');
    expect(opened.drawerInert).toBe(false);
    expect(opened.drawerAria).toBe('false');
    expect(opened.focusInsideDrawer, '打开抽屉焦点必须移入抽屉').toBe(true);
    expect(opened.activeTag).toBe('BUTTON');

    for (let index = 0; index < 8; index += 1) {
      await pressTab(false);
      const inside = await chrome!.ws.evaluate<boolean>(`(() => {
        const drawer = document.getElementById('mobileDrawerRoot');
        return Boolean(drawer && drawer.contains(document.activeElement));
      })()`);
      expect(inside, `第 ${index + 1} 次 Tab 后焦点必须留在抽屉内`).toBe(true);
    }

    const drawerLast = await chrome!.ws.evaluate<{ lastText: string }>(`(() => {
      const drawer = document.getElementById('mobileDrawerRoot');
      const items = Array.from(drawer.querySelectorAll('button:not([disabled])'));
      items[0].focus();
      return { lastText: String(items[items.length - 1].textContent || '').trim() };
    })()`);
    await pressTab(true);
    const afterShiftTab = await chrome!.ws.evaluate<{ inside: boolean; text: string }>(`(() => {
      const drawer = document.getElementById('mobileDrawerRoot');
      const active = document.activeElement;
      return {
        inside: Boolean(drawer && drawer.contains(active)),
        text: active ? String(active.textContent || '').trim() : ''
      };
    })()`);
    expect(afterShiftTab.inside).toBe(true);
    expect(afterShiftTab.text).toBe(drawerLast.lastText);

    const closed = await chrome!.ws.evaluate<{
      stageInert: boolean;
      stageAria: string | null;
      dockInert: boolean;
      dockAria: string | null;
      drawerInert: boolean;
      drawerAria: string | null;
      focusReturned: boolean;
    }>(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      window.toggleDrawer(false);
      await wait(80);
      const stage = document.getElementById('appStageShell');
      const dock = document.getElementById('mobileBottomDock');
      const drawer = document.getElementById('mobileDrawerRoot');
      return {
        stageInert: stage.inert === true,
        stageAria: stage.getAttribute('aria-hidden'),
        dockInert: dock.inert === true,
        dockAria: dock.getAttribute('aria-hidden'),
        drawerInert: drawer.inert === true,
        drawerAria: drawer.getAttribute('aria-hidden'),
        focusReturned: document.activeElement === window.__t6FocusToggle
      };
    })()`);
    expect(closed.stageInert).toBe(false);
    expect(closed.stageAria).toBe('false');
    expect(closed.dockInert).toBe(false);
    expect(closed.dockAria).toBe('false');
    expect(closed.drawerInert).toBe(true);
    expect(closed.drawerAria).toBe('true');
    expect(closed.focusReturned, '关闭抽屉必须把焦点还给触发按钮').toBe(true);

    const modalOpened = await chrome!.ws.evaluate<{
      open: boolean;
      initialFocusInside: boolean;
      firstLabel: string;
      focusableCount: number;
    }>(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const opener = Array.from(document.querySelectorAll('.mobile-drawer-toggle-btn')).find(
        (btn) => btn.getBoundingClientRect().width > 0
      );
      window.BentoService.recipes.data = [
        {
          id: 't6-focus-recipe',
          name: '焦点菜谱',
          category: '快手家常',
          icon: '🍳',
          cookTimeMinutes: 10,
          difficulty: '简单',
          favorite: false,
          version: 1,
          ingredients: [
            { id: 'ri-1', name: '番茄', amount: '2个', quantity: 2, unit: 'PIECE', amountText: null }
          ],
          steps: [],
          tools: []
        }
      ];
      opener.focus();
      await window.BentoModal.open('recipeForm', 't6-focus-recipe', opener);
      await wait(180);
      const modal = document.getElementById('modalRecipeForm');
      const focusables = window.BentoModal.focusableElementsIn(modal);
      const initialFocusInside = Boolean(modal && modal.contains(document.activeElement));
      if (focusables[0]) focusables[0].focus();
      const first = focusables[0];
      return {
        open: Boolean(modal && !modal.classList.contains('hidden')),
        initialFocusInside,
        firstLabel: first ? first.id || String(first.textContent || '').trim() : '',
        focusableCount: focusables.length
      };
    })()`);
    expect(modalOpened.open, '菜谱弹窗必须打开').toBe(true);
    expect(modalOpened.focusableCount, '菜谱弹窗必须存在可聚焦控件').toBeGreaterThan(0);
    expect(modalOpened.initialFocusInside, '弹窗打开后焦点必须在弹窗内').toBe(true);

    await pressTab(true);
    const modalShiftResult = await chrome!.ws.evaluate<{
      inside: boolean;
      atLast: boolean;
    }>(`(() => {
      const modal = document.getElementById('modalRecipeForm');
      const focusables = window.BentoModal.focusableElementsIn(modal);
      const active = document.activeElement;
      return {
        inside: Boolean(modal && modal.contains(active)),
        atLast: focusables.length > 0 && active === focusables[focusables.length - 1]
      };
    })()`);
    expect(modalShiftResult.inside, '首个控件 Shift+Tab 焦点必须留在弹窗内').toBe(true);
    expect(modalShiftResult.atLast, '首个控件 Shift+Tab 应循环到弹窗末个控件').toBe(true);

    await pressTab(false);
    const modalWrapResult = await chrome!.ws.evaluate<{
      inside: boolean;
      atFirst: boolean;
    }>(`(() => {
      const modal = document.getElementById('modalRecipeForm');
      const focusables = window.BentoModal.focusableElementsIn(modal);
      const active = document.activeElement;
      return {
        inside: Boolean(modal && modal.contains(active)),
        atFirst: focusables.length > 0 && active === focusables[0]
      };
    })()`);
    expect(modalWrapResult.inside).toBe(true);
    expect(modalWrapResult.atFirst, '末个控件 Tab 应循环回弹窗首控件').toBe(true);

    const modalClosed = await chrome!.ws.evaluate<{ hidden: boolean; focusReturned: boolean }>(
      `(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        window.BentoModal.close(true);
        await wait(120);
        return {
          hidden: document.getElementById('modalRecipeForm').classList.contains('hidden'),
          focusReturned: document.activeElement === window.__t6FocusToggle
        };
      })()`,
    );
    expect(modalClosed.hidden).toBe(true);
    expect(modalClosed.focusReturned, '关闭弹窗必须把焦点归还触发按钮').toBe(true);
  }, 120000);

  it('T-006 AC2a 菜谱保存保留/新建匹配 ingredientId，冰箱食材改名后能做仍为 true', async () => {
    if (!requireRuntime()) return;
    await setDeviceMetrics(360, 800, true, 2);
    await navigate(baseUrl);
    await installM4RemoteStubs();
    interface Ac2aResult {
      editTime: number | null;
      editIngredients: Array<Record<string, unknown>>;
      newRowIngredientId: string;
      newIngredients: Array<Record<string, unknown>>;
      renamedInspectReady: boolean;
      modalHidden: boolean;
    }
    const res = await chrome!.ws.evaluate<Ac2aResult>(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const captured = [];
      const baseRecipe = {
        id: 'r-t6-id',
        name: '关联测试菜',
        category: '快手家常',
        icon: '🍳',
        cookTimeMinutes: 20,
        difficulty: '简单',
        favorite: false,
        version: 2,
        ingredients: [
          { id: 'ri-egg', ingredientId: 'p-egg', name: '鸡蛋', amount: '2个', quantity: 2, unit: 'PIECE', amountText: null, optional: false, isPrimary: false }
        ],
        steps: [],
        tools: []
      };
      window.BentoService.tools.data = [];
      window.BentoService.pantry.data = [
        { id: 'p-egg', name: '鸡蛋', category: '蛋奶豆制', stock: 10, unit: '个', unitKey: 'PIECE', expireDaysLeft: 5, version: 1 }
      ];
      window.BentoService.recipes.data = [baseRecipe];
      const originalFetch = window.fetch;
      const makeDto = (id, body, version) => ({
        id,
        name: body.name,
        category: body.category ?? null,
        imagePath: null,
        ingredientsText: null,
        cookingTimeMinutes: body.cookingTimeMinutes ?? null,
        difficulty: body.difficulty ?? null,
        spicyLevel: null,
        servings: null,
        calories: body.calories ?? null,
        sourceNote: null,
        notes: null,
        favorite: false,
        enabledForRecommendation: true,
        version,
        deletedAt: null,
        ingredients: (body.ingredients || []).map((ing, idx) => ({
          id: id === 'r-t6-id' && ing.name === '鸡蛋' ? 'ri-egg' : 'ri-' + id + '-' + idx,
          ingredientId: ing.ingredientId ?? null,
          ingredientNameSnapshot: ing.name,
          quantity: ing.quantity ?? null,
          unit: ing.unit ?? null,
          amountText: ing.amountText ?? null,
          optional: !!ing.optional,
          isPrimary: !!ing.isPrimary,
          sortOrder: idx
        })),
        steps: (body.steps || []).map((step, idx) => ({
          id: 'st-' + id + '-' + idx,
          stepNo: idx + 1,
          content: step.content,
          title: step.title ?? null,
          timerMinutes: step.timerMinutes ?? null,
          imagePath: null
        })),
        tags: [],
        mealTypes: [],
        mealRoles: [],
        tools: []
      });
      window.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : String((input && input.url) || '');
        const method = String((init && init.method) || 'GET').toUpperCase();
        if (method === 'PUT' && url.includes('/recipes/r-t6-id')) {
          const body = JSON.parse(String((init && init.body) || '{}'));
          captured.push({ method, body });
          return new Response(JSON.stringify({ success: true, data: makeDto('r-t6-id', body, 3), error: null }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
        if (method === 'POST' && /\\/recipes(\\?|$)/.test(url)) {
          const body = JSON.parse(String((init && init.body) || '{}'));
          captured.push({ method, body });
          return new Response(JSON.stringify({ success: true, data: makeDto('r-t6-new', body, 1), error: null }), {
            status: 201,
            headers: { 'content-type': 'application/json' }
          });
        }
        return originalFetch(input, init);
      };
      const waitForCapture = async (count) => {
        for (let i = 0; i < 40 && captured.length < count; i += 1) await wait(50);
      };

      // 1) 编辑已有菜谱仅改耗时：保留原 ingredientId。
      await window.BentoModal.open('recipeForm', 'r-t6-id');
      await wait(220);
      document.getElementById('formRecipeTime').value = '25';
      document.querySelector('#modalRecipeForm form').dispatchEvent(
        new Event('submit', { cancelable: true, bubbles: true })
      );
      await waitForCapture(1);
      const editBody = captured[0] ? captured[0].body : null;
      const editIngredients = editBody ? editBody.ingredients : [];

      // 2) 新建菜谱键入精确命中冰箱食材的名称：自动绑定 ingredientId。
      await window.BentoModal.open('recipeForm', null);
      await wait(220);
      document.getElementById('formRecipeName').value = '新建炒蛋';
      document.getElementById('formRecipeTime').value = '15';
      document.querySelector('#formRecipeCategory').value = '快手家常';
      window.addRecipeIngRow('', '', null);
      const newRows = Array.from(document.querySelectorAll('#formRecipeIngList .recipe-ing-row'));
      const newRow = newRows[newRows.length - 1];
      const newNameInput = newRow.querySelector('.recipe-ing-name');
      newNameInput.value = '鸡蛋';
      newNameInput.dispatchEvent(new Event('input', { bubbles: true }));
      const newRowIngredientId = newRow.dataset.ingredientId || '';
      const newQty = newRow.querySelector('.recipe-ing-qty');
      newQty.value = '2';
      newQty.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#modalRecipeForm form').dispatchEvent(
        new Event('submit', { cancelable: true, bubbles: true })
      );
      await waitForCapture(2);
      const newBody = captured[1] ? captured[1].body : null;
      const modalHidden = document.getElementById('modalRecipeForm').classList.contains('hidden');

      // 3) 冰箱食材改名后，已保留的 ingredientId 仍让能做判定为 true。
      window.BentoService.pantry.data = [
        { id: 'p-egg', name: '土鸡蛋', category: '蛋奶豆制', stock: 10, unit: '个', unitKey: 'PIECE', expireDaysLeft: 5, version: 2 }
      ];
      window.BentoService.recipes.data = [
        {
          id: 'r-t6-inspect',
          name: '改名后炒蛋',
          category: '快手家常',
          icon: '🍳',
          ingredients: [{ ingredientId: 'p-egg', name: '鸡蛋', quantity: 2, unit: 'PIECE', amount: '2个' }],
          steps: [],
          tools: []
        }
      ];
      const renamedInspectReady =
        window.v3InspectRecipe(window.BentoService.recipes.getById('r-t6-inspect')).ready === true;
      window.fetch = originalFetch;
      return {
        editTime: editIngredients ? Number(editBody.cookingTimeMinutes) : null,
        editIngredients,
        newRowIngredientId,
        newIngredients: newBody ? newBody.ingredients : [],
        renamedInspectReady,
        modalHidden
      };
    })()`);

    expect(res.editTime).toBe(25);
    expect(res.editIngredients[0]).toMatchObject({
      ingredientId: 'p-egg',
      name: '鸡蛋',
      quantity: 2,
      unit: 'PIECE',
    });
    expect(res.newRowIngredientId).toBe('p-egg');
    expect(res.newIngredients[0]).toMatchObject({
      ingredientId: 'p-egg',
      name: '鸡蛋',
      quantity: 2,
      unit: 'PIECE',
    });
    expect(res.renamedInspectReady, '冰箱食材改名后按 ingredientId 仍判能做').toBe(true);
    expect(res.modalHidden).toBe(true);
  }, 120000);

  it('T-007 AC1 320/360/390：真实点击退让遮罩关闭抽屉 + Escape 原地关闭归还焦点 + Tab 锁定', async () => {
    if (!requireRuntime()) return;
    const pressKey = async (
      key: string,
      code: string,
      vk: number,
      modifiers = 0,
    ): Promise<void> => {
      await chrome!.ws.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        key,
        code,
        windowsVirtualKeyCode: vk,
        nativeVirtualKeyCode: vk,
        modifiers,
      });
      await chrome!.ws.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key,
        code,
        windowsVirtualKeyCode: vk,
        nativeVirtualKeyCode: vk,
        modifiers,
      });
      await new Promise((resolve) => setTimeout(resolve, 45));
    };

    for (const width of [320, 360, 390]) {
      await setDeviceMetrics(width, 740, true, 2);
      await navigate(baseUrl);
      await installM4RemoteStubs();

      const opened = await chrome!.ws.evaluate<{
        hasToggle: boolean;
        x: number;
        y: number;
        scrimHit: boolean;
        hitId: string;
        scrimInert: boolean;
        scrimAria: string | null;
        stageInert: boolean;
        dockInert: boolean;
        drawerAria: string | null;
        focusInsideDrawer: boolean;
      }>(`(async () => {
        const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const toggle = Array.from(document.querySelectorAll('.mobile-drawer-toggle-btn')).find(
          (btn) => btn.getBoundingClientRect().width > 0
        );
        window.__t7Toggle = toggle || null;
        if (toggle) {
          toggle.focus();
          toggle.click();
        }
        const stage = document.getElementById('appStageShell');
        for (let i = 0; i < 80; i += 1) {
          const matrix = new DOMMatrix(getComputedStyle(stage).transform);
          if (Math.abs(matrix.a - 0.925) <= 0.002 && matrix.e >= 230) break;
          await wait(25);
        }
        await wait(40);
        const scrim = document.getElementById('stageRetreatScrim');
        const dock = document.getElementById('mobileBottomDock');
        const drawer = document.getElementById('mobileDrawerRoot');
        const x = Math.round(window.innerWidth - 24);
        const y = Math.round(window.innerHeight * 0.4);
        const hit = document.elementFromPoint(x, y);
        return {
          hasToggle: Boolean(toggle),
          x,
          y,
          scrimHit: Boolean(scrim) && hit === scrim,
          hitId: hit ? hit.id || hit.tagName : '',
          scrimInert: scrim ? scrim.inert === true : true,
          scrimAria: scrim ? scrim.getAttribute('aria-hidden') : null,
          stageInert: stage.inert === true,
          dockInert: dock.inert === true,
          drawerAria: drawer.getAttribute('aria-hidden'),
          focusInsideDrawer: Boolean(drawer && drawer.contains(document.activeElement)),
        };
      })()`);

      expect(opened.hasToggle, `${width}px 缺少可见抽屉触发按钮`).toBe(true);
      expect(opened.scrimHit, `${width}px 退让遮罩未处于可命中顶层：hit=${opened.hitId}`).toBe(
        true,
      );
      expect(opened.scrimInert, `${width}px 退让遮罩不得被 inert 阻断`).toBe(false);
      expect(opened.scrimAria, `${width}px 抽屉打开时遮罩 aria-hidden 必须为 false`).toBe('false');
      expect(opened.stageInert, `${width}px 抽屉打开时舞台仍须 inert`).toBe(true);
      expect(opened.dockInert, `${width}px 抽屉打开时底栏仍须 inert`).toBe(true);
      expect(opened.drawerAria).toBe('false');
      expect(opened.focusInsideDrawer).toBe(true);

      // 真实指针点击右侧退让遮罩：必须原地收起抽屉并归还焦点
      await chrome!.ws.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: opened.x,
        y: opened.y,
        button: 'left',
        buttons: 1,
        clickCount: 1,
      });
      await chrome!.ws.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: opened.x,
        y: opened.y,
        button: 'left',
        buttons: 0,
        clickCount: 1,
      });
      await new Promise((resolve) => setTimeout(resolve, 120));
      const afterScrimClick = await chrome!.ws.evaluate<{
        closed: boolean;
        drawerAria: string | null;
        drawerInert: boolean;
        scrimAria: string | null;
        stageInert: boolean;
        dockInert: boolean;
        focusReturned: boolean;
      }>(`(() => {
        const viewport = document.getElementById('appViewport');
        const drawer = document.getElementById('mobileDrawerRoot');
        const stage = document.getElementById('appStageShell');
        const dock = document.getElementById('mobileBottomDock');
        const scrim = document.getElementById('stageRetreatScrim');
        return {
          closed: !viewport.classList.contains('drawer-open'),
          drawerAria: drawer.getAttribute('aria-hidden'),
          drawerInert: drawer.inert === true,
          scrimAria: scrim ? scrim.getAttribute('aria-hidden') : null,
          stageInert: stage.inert === true,
          dockInert: dock.inert === true,
          focusReturned: document.activeElement === window.__t7Toggle,
        };
      })()`);
      expect(afterScrimClick.closed, `${width}px 点击退让遮罩必须关闭抽屉`).toBe(true);
      expect(afterScrimClick.drawerAria).toBe('true');
      expect(afterScrimClick.drawerInert).toBe(true);
      expect(afterScrimClick.scrimAria, `${width}px 抽屉关闭后遮罩 aria-hidden 复位`).toBe('true');
      expect(afterScrimClick.stageInert).toBe(false);
      expect(afterScrimClick.dockInert).toBe(false);
      expect(afterScrimClick.focusReturned, `${width}px 点击遮罩关闭后焦点归还触发按钮`).toBe(true);

      // 再次打开：Tab 仍锁定在抽屉内；Escape 原地关闭并归还焦点
      await chrome!.ws.evaluate<void>(`(async () => {
        const toggle = window.__t7Toggle;
        if (toggle) {
          toggle.focus();
          toggle.click();
        }
        await new Promise((resolve) => setTimeout(resolve, 90));
      })()`);
      for (let index = 0; index < 3; index += 1) {
        await pressKey('Tab', 'Tab', 9);
        const inside = await chrome!.ws.evaluate<boolean>(`(() => {
          const drawer = document.getElementById('mobileDrawerRoot');
          return Boolean(drawer && drawer.contains(document.activeElement));
        })()`);
        expect(inside, `${width}px 第 ${index + 1} 次 Tab 后焦点必须仍在抽屉内`).toBe(true);
      }
      await pressKey('Escape', 'Escape', 27);
      await new Promise((resolve) => setTimeout(resolve, 120));
      const afterEscape = await chrome!.ws.evaluate<{
        closed: boolean;
        drawerAria: string | null;
        stageInert: boolean;
        dockInert: boolean;
        focusReturned: boolean;
      }>(`(() => {
        const viewport = document.getElementById('appViewport');
        const drawer = document.getElementById('mobileDrawerRoot');
        const stage = document.getElementById('appStageShell');
        const dock = document.getElementById('mobileBottomDock');
        return {
          closed: !viewport.classList.contains('drawer-open'),
          drawerAria: drawer.getAttribute('aria-hidden'),
          stageInert: stage.inert === true,
          dockInert: dock.inert === true,
          focusReturned: document.activeElement === window.__t7Toggle,
        };
      })()`);
      expect(afterEscape.closed, `${width}px Escape 必须原地关闭抽屉`).toBe(true);
      expect(afterEscape.drawerAria).toBe('true');
      expect(afterEscape.stageInert).toBe(false);
      expect(afterEscape.dockInert).toBe(false);
      expect(afterEscape.focusReturned, `${width}px Escape 关闭后焦点归还触发按钮`).toBe(true);
    }
  }, 240000);

  it('T-007 AC2 店铺详情「记吃过」：外卖/堂食/双渠道预填标题渠道并提交 STORE 关联记录', async () => {
    if (!requireRuntime()) return;
    await setDeviceMetrics(360, 800, true, 2);
    await navigate(baseUrl);
    await installM4RemoteStubs();

    interface Ac2RecordRequest {
      sourceType: string;
      title: string;
      items: Array<{ itemType: string; storeId?: string | null; customName?: string | null }>;
    }
    interface Ac2Result {
      takeoutPrefill: { title: string; type: string };
      dineInPrefill: { title: string; type: string };
      dualTakeoutPrefill: { title: string; type: string };
      dualDineInPrefill: { title: string; type: string };
      requests: Ac2RecordRequest[];
      persisted: Array<{
        sourceType: string;
        items: Array<{ itemType: string; storeId?: string | null }>;
      }>;
      modalClosedAfterGeneric: boolean;
    }

    const result = await chrome!.ws.evaluate<Ac2Result>(`(async () => {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const waitUntil = async (check, timeout = 2500) => {
        const start = performance.now();
        while (performance.now() - start < timeout) {
          if (check()) return true;
          await wait(30);
        }
        return false;
      };
      window.BentoService.tools.data = [];
      window.BentoService.pantry.data = [];
      window.BentoService.plans.data = [];
      window.BentoService.records.data = [];
      window.BentoService.stores.data = [
        {
          id: 't7-st-takeout',
          name: '仅外卖烧烤铺',
          category: '烧烤',
          price: 35,
          supportsTakeout: true,
          supportsDineIn: false,
          address: '',
          menuItems: [],
          favorite: false,
          version: 1,
        },
        {
          id: 't7-st-dinein',
          name: '仅堂食面馆',
          category: '面食',
          price: 28,
          supportsTakeout: false,
          supportsDineIn: true,
          address: '老街1号',
          menuItems: [],
          favorite: false,
          version: 1,
        },
        {
          id: 't7-st-dual',
          name: '双渠道食堂',
          category: '家常',
          price: 45,
          supportsTakeout: true,
          supportsDineIn: true,
          address: '新街2号',
          menuItems: [],
          favorite: false,
          version: 1,
        },
      ];
      const requests = [];
      const originalFetch = window.fetch;
      window.fetch = async (input, init) => {
        const raw = typeof input === 'string' ? input : String((input && input.url) || '');
        const method = String((init && init.method) || 'GET').toUpperCase();
        if (method === 'POST' && raw.includes('/api/v1/records')) {
          const body = JSON.parse(String((init && init.body) || '{}'));
          requests.push(body);
          const dto = {
            id: 'rec-t7-' + requests.length,
            recordDate: body.recordDate || '2026-12-24',
            mealType: body.mealType || 'LUNCH',
            sourceType: body.sourceType,
            status: 'CONFIRMED',
            title: body.title || '',
            rating: body.rating == null ? null : body.rating,
            notes: body.notes || null,
            photos: body.photos || [],
            items: (body.items || []).map((item, idx) => ({
              ...item,
              id: 'item-t7-' + requests.length + '-' + idx,
              customName: item.customName || null,
            })),
            version: 1,
          };
          return new Response(JSON.stringify({ success: true, data: dto, error: null }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return originalFetch(input, init);
      };
      const openStoreCheckin = async (storeId, expectedName) => {
        await window.BentoModal.open('storeDetail', storeId);
        await wait(180);
        const button = document.querySelector(
          '#modalStoreDetail button[onclick="openStoreCheckinFromDetail()"]',
        );
        if (button) button.click();
        await waitUntil(() => {
          const modal = document.getElementById('modalRecordForm');
          return (
            modal &&
            !modal.classList.contains('hidden') &&
            document.getElementById('formRecordTitle').value === expectedName
          );
        });
        await wait(80);
        return {
          title: document.getElementById('formRecordTitle').value,
          type: document.getElementById('formRecordType').value,
        };
      };
      const submitCurrentRecord = async () => {
        const form = document.querySelector('#modalRecordForm form');
        form.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
        await waitUntil(
          () => document.getElementById('modalRecordForm').classList.contains('hidden'),
        );
        await wait(80);
      };
      const closeStoreDetail = async () => {
        window.BentoModal.close(true);
        await wait(100);
      };

      window.setOrderSegment('takeout');
      const takeoutPrefill = await openStoreCheckin('t7-st-takeout', '仅外卖烧烤铺');
      await submitCurrentRecord();
      await closeStoreDetail();

      window.setOrderSegment('dinein');
      const dineInPrefill = await openStoreCheckin('t7-st-dinein', '仅堂食面馆');
      await submitCurrentRecord();
      await closeStoreDetail();

      window.setOrderSegment('takeout');
      const dualTakeoutPrefill = await openStoreCheckin('t7-st-dual', '双渠道食堂');
      await submitCurrentRecord();
      await closeStoreDetail();

      window.setOrderSegment('dinein');
      const dualDineInPrefill = await openStoreCheckin('t7-st-dual', '双渠道食堂');
      // 双渠道店按当前上下文预填堂食；用户主动改选外卖后提交，sourceType 必须跟随用户选择。
      document.getElementById('formRecordType').value = '外卖';
      await submitCurrentRecord();
      await closeStoreDetail();

      // 关闭店铺打卡后重开普通记录表单：上下文必须清理，不得串写成 STORE 关联记录。
      window.setOrderSegment('takeout');
      await openStoreCheckin('t7-st-dual', '双渠道食堂');
      window.BentoModal.close(true);
      await wait(120);
      await window.BentoModal.open('recordForm');
      await wait(120);
      document.getElementById('formRecordTitle').value = '普通自烹记录';
      document.getElementById('formRecordType').value = '自烹';
      await submitCurrentRecord();
      const modalClosedAfterGeneric = document
        .getElementById('modalRecordForm')
        .classList.contains('hidden');
      window.BentoModal.close(true);
      const persisted = window.BentoService.records.data.map((record) => ({
        sourceType: record.sourceType,
        items: (record.items || []).map((item) => ({
          itemType: item.itemType,
          storeId: item.storeId ?? null,
        })),
      }));

      window.fetch = originalFetch;
      return {
        takeoutPrefill,
        dineInPrefill,
        dualTakeoutPrefill,
        dualDineInPrefill,
        requests,
        persisted,
        modalClosedAfterGeneric,
      };
    })()`);

    expect(result.takeoutPrefill, '仅外卖店必须预填店名与外卖渠道').toEqual({
      title: '仅外卖烧烤铺',
      type: '外卖',
    });
    expect(result.dineInPrefill, '仅堂食店必须预填店名与堂食渠道').toEqual({
      title: '仅堂食面馆',
      type: '堂食',
    });
    expect(result.dualTakeoutPrefill, '双渠道店外卖上下文预填外卖').toEqual({
      title: '双渠道食堂',
      type: '外卖',
    });
    expect(result.dualDineInPrefill, '双渠道店堂食上下文预填堂食').toEqual({
      title: '双渠道食堂',
      type: '堂食',
    });
    expect(result.requests).toHaveLength(5);
    expect(result.requests[0], '仅外卖店提交').toMatchObject({
      sourceType: 'TAKEOUT',
      title: '仅外卖烧烤铺',
      items: [{ itemType: 'STORE', storeId: 't7-st-takeout' }],
    });
    expect(result.requests[1], '仅堂食店提交').toMatchObject({
      sourceType: 'DINE_IN',
      title: '仅堂食面馆',
      items: [{ itemType: 'STORE', storeId: 't7-st-dinein' }],
    });
    expect(result.requests[2], '双渠道店外卖上下文提交').toMatchObject({
      sourceType: 'TAKEOUT',
      title: '双渠道食堂',
      items: [{ itemType: 'STORE', storeId: 't7-st-dual' }],
    });
    expect(result.requests[3], '双渠道店用户改选外卖提交').toMatchObject({
      sourceType: 'TAKEOUT',
      title: '双渠道食堂',
      items: [{ itemType: 'STORE', storeId: 't7-st-dual' }],
    });
    expect(result.requests[4], '关闭后普通记录不得串写店铺上下文').toMatchObject({
      sourceType: 'HOMEMADE',
      title: '普通自烹记录',
      items: [{ itemType: 'CUSTOM' }],
    });
    expect(result.requests[4]!.items[0]!.storeId ?? null).toBeNull();
    expect(result.modalClosedAfterGeneric).toBe(true);
    // 服务端 DTO 映射后写回本地缓存：4 条店铺打卡真实保持 STORE 关联，普通记录为 CUSTOM
    expect(result.persisted).toHaveLength(5);
    expect(result.persisted[0]).toEqual({
      sourceType: 'HOMEMADE',
      items: [{ itemType: 'CUSTOM', storeId: null }],
    });
    expect(
      result.persisted.slice(1).map((record) => ({
        sourceType: record.sourceType,
        itemType: record.items[0]?.itemType,
        storeId: record.items[0]?.storeId,
      })),
    ).toEqual([
      { sourceType: 'TAKEOUT', itemType: 'STORE', storeId: 't7-st-dual' },
      { sourceType: 'TAKEOUT', itemType: 'STORE', storeId: 't7-st-dual' },
      { sourceType: 'DINE_IN', itemType: 'STORE', storeId: 't7-st-dinein' },
      { sourceType: 'TAKEOUT', itemType: 'STORE', storeId: 't7-st-takeout' },
    ]);
  }, 180000);

  it('T-006 AC2b 自由规格原文保护：仅改耗时保留「半片（上桌前捞出）」，主动改 10g/少许 正常更新', async () => {
    if (!requireRuntime()) return;
    await setDeviceMetrics(360, 800, true, 2);
    await navigate(baseUrl);
    await installM4RemoteStubs();
    interface Ac2bResult {
      initialCustom: {
        dataset: string;
        unitValue: string;
        selectedText: string;
        qtyDisabled: boolean;
      };
      afterTimeOnly: Record<string, unknown>;
      afterChangeToGram: Record<string, unknown>;
      customClearedOnChange: boolean;
      afterChangeToDashao: Record<string, unknown>;
    }
    const res = await chrome!.ws.evaluate<Ac2bResult>(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const captured = [];
      const baseRecipe = {
        id: 'r-t6-custom',
        name: '自由规格测试菜',
        category: '快手家常',
        icon: '🍳',
        cookTimeMinutes: 20,
        difficulty: '简单',
        favorite: false,
        version: 2,
        ingredients: [
          { id: 'ri-1', ingredientId: 'p-egg', name: '鸡蛋', amount: '2个', quantity: 2, unit: 'PIECE', amountText: null, optional: false, isPrimary: false },
          { id: 'ri-2', ingredientId: null, name: '柠檬', amount: '半片（上桌前捞出）', quantity: null, unit: null, amountText: '半片（上桌前捞出）', optional: false, isPrimary: false }
        ],
        steps: [],
        tools: []
      };
      window.BentoService.tools.data = [];
      window.BentoService.pantry.data = [
        { id: 'p-egg', name: '鸡蛋', category: '蛋奶豆制', stock: 10, unit: '个', unitKey: 'PIECE', expireDaysLeft: 5, version: 1 }
      ];
      window.BentoService.recipes.data = [baseRecipe];
      const originalFetch = window.fetch;
      const makeDto = (body, version) => ({
        id: 'r-t6-custom',
        name: body.name,
        category: body.category ?? null,
        imagePath: null,
        ingredientsText: null,
        cookingTimeMinutes: body.cookingTimeMinutes ?? null,
        difficulty: body.difficulty ?? null,
        spicyLevel: null,
        servings: null,
        calories: body.calories ?? null,
        sourceNote: null,
        notes: null,
        favorite: false,
        enabledForRecommendation: true,
        version,
        deletedAt: null,
        ingredients: (body.ingredients || []).map((ing, idx) => ({
          id: ing.name === '鸡蛋' ? 'ri-1' : 'ri-2',
          ingredientId: ing.ingredientId ?? null,
          ingredientNameSnapshot: ing.name,
          quantity: ing.quantity ?? null,
          unit: ing.unit ?? null,
          amountText: ing.amountText ?? null,
          optional: !!ing.optional,
          isPrimary: !!ing.isPrimary,
          sortOrder: idx
        })),
        steps: [],
        tags: [],
        mealTypes: [],
        mealRoles: [],
        tools: []
      });
      window.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : String((input && input.url) || '');
        const method = String((init && init.method) || 'GET').toUpperCase();
        if (method === 'PUT' && url.includes('/recipes/r-t6-custom')) {
          const body = JSON.parse(String((init && init.body) || '{}'));
          captured.push(body);
          return new Response(
            JSON.stringify({ success: true, data: makeDto(body, captured.length + 2), error: null }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        return originalFetch(input, init);
      };
      const waitForCapture = async (count) => {
        for (let i = 0; i < 40 && captured.length < count; i += 1) await wait(50);
      };
      const openAndGetLemonRow = async () => {
        await window.BentoModal.open('recipeForm', 'r-t6-custom');
        await wait(220);
        const rows = Array.from(document.querySelectorAll('#formRecipeIngList .recipe-ing-row'));
        return rows[1];
      };
      const submitForm = async () => {
        document.querySelector('#modalRecipeForm form').dispatchEvent(
          new Event('submit', { cancelable: true, bubbles: true })
        );
      };

      // 1) 初始化：自定义自由规格展示占位选项，数量框禁用。
      const row1 = await openAndGetLemonRow();
      const unit1 = row1.querySelector('.recipe-ing-unit');
      const qty1 = row1.querySelector('.recipe-ing-qty');
      const initialCustom = {
        dataset: row1.dataset.customAmountText || '',
        unitValue: unit1.value,
        selectedText: unit1.selectedOptions && unit1.selectedOptions[0]
          ? String(unit1.selectedOptions[0].textContent || '').trim()
          : '',
        qtyDisabled: qty1.disabled === true
      };
      // 仅改耗时保存：原文必须原样写回。
      document.getElementById('formRecipeTime').value = '26';
      await submitForm();
      await waitForCapture(1);
      const afterTimeOnly = captured[0].ingredients[1];

      // 2) 主动改成 10g：清除 customAmountText 并结构化保存。
      const row2 = await openAndGetLemonRow();
      const unit2 = row2.querySelector('.recipe-ing-unit');
      const qty2 = row2.querySelector('.recipe-ing-qty');
      unit2.value = 'GRAM';
      unit2.dispatchEvent(new Event('change', { bubbles: true }));
      const customClearedOnChange = !row2.dataset.customAmountText;
      qty2.value = '10';
      qty2.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('formRecipeTime').value = '27';
      await submitForm();
      await waitForCapture(2);
      const afterChangeToGram = captured[1].ingredients[1];

      // 3) 主动改成「少许」：自由单位正常保存。
      const row3 = await openAndGetLemonRow();
      const unit3 = row3.querySelector('.recipe-ing-unit');
      unit3.value = '少许';
      unit3.dispatchEvent(new Event('change', { bubbles: true }));
      document.getElementById('formRecipeTime').value = '28';
      await submitForm();
      await waitForCapture(3);
      const afterChangeToDashao = captured[2].ingredients[1];

      window.fetch = originalFetch;
      return {
        initialCustom,
        afterTimeOnly,
        afterChangeToGram,
        customClearedOnChange,
        afterChangeToDashao
      };
    })()`);

    expect(res.initialCustom.dataset).toBe('半片（上桌前捞出）');
    expect(res.initialCustom.unitValue).toBe('__custom__');
    expect(res.initialCustom.selectedText).toBe('半片（上桌前捞出）');
    expect(res.initialCustom.qtyDisabled).toBe(true);
    expect(res.afterTimeOnly).toMatchObject({
      ingredientId: null,
      name: '柠檬',
      quantity: null,
      unit: null,
      amountText: '半片（上桌前捞出）',
    });
    expect(res.customClearedOnChange).toBe(true);
    expect(res.afterChangeToGram).toMatchObject({
      ingredientId: null,
      name: '柠檬',
      quantity: 10,
      unit: 'GRAM',
      amountText: null,
    });
    expect(res.afterChangeToDashao).toMatchObject({
      ingredientId: null,
      name: '柠檬',
      quantity: null,
      unit: null,
      amountText: '少许',
    });
  }, 120000);

  it('T-007 AC3 菜谱草稿保留配料行身份与 optional/isPrimary（同名两行互不污染）', async () => {
    if (!requireRuntime()) return;
    await setDeviceMetrics(360, 800, true, 2);
    await navigate(baseUrl);
    await installM4RemoteStubs();
    interface Ac3Result {
      draftIngredients: Array<{
        id: string;
        name: string;
        qty: string;
        unit: string;
        optional: boolean;
        isPrimary: boolean;
      }>;
      restoredRows: Array<{
        rowId: string;
        name: string;
        qty: string;
        unit: string;
        optional: string;
        isPrimary: string;
      }>;
      savedIngredients: Array<{
        name: string;
        quantity: number | null;
        unit: string | null;
        optional: boolean;
        isPrimary: boolean;
      }>;
    }
    const res = await chrome!.ws.evaluate<Ac3Result>(`(async () => {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const waitUntil = async (check, timeout = 2500) => {
        const start = performance.now();
        while (performance.now() - start < timeout) {
          if (check()) return true;
          await wait(30);
        }
        return false;
      };
      const baseRecipe = {
        id: 'r-t7-dupe',
        name: '双豆腐测试菜',
        category: '快手家常',
        icon: '🍳',
        cookTimeMinutes: 20,
        difficulty: '简单',
        favorite: false,
        version: 2,
        ingredients: [
          {
            id: 'ri-dupe-primary',
            ingredientId: null,
            name: '豆腐',
            amount: '30g',
            quantity: 30,
            unit: 'GRAM',
            amountText: null,
            optional: false,
            isPrimary: true,
          },
          {
            id: 'ri-dupe-optional',
            ingredientId: null,
            name: '豆腐',
            amount: '45g',
            quantity: 45,
            unit: 'GRAM',
            amountText: null,
            optional: true,
            isPrimary: false,
          },
        ],
        steps: [],
        tools: [],
      };
      window.BentoService.tools.data = [];
      window.BentoService.pantry.data = [];
      window.BentoService.recipes.data = [baseRecipe];
      window.DafanFormDrafts?.clear?.('edit_RECIPE_r-t7-dupe');
      window.DafanFormDrafts?.clear?.('recipeForm');
      const originalFetch = window.fetch;
      const captured = [];
      const makeDto = (body, version) => ({
        id: 'r-t7-dupe',
        name: body.name,
        category: body.category ?? null,
        imagePath: null,
        ingredientsText: null,
        cookingTimeMinutes: body.cookingTimeMinutes ?? null,
        difficulty: body.difficulty ?? null,
        spicyLevel: null,
        servings: null,
        calories: body.calories ?? null,
        sourceNote: null,
        notes: null,
        favorite: false,
        enabledForRecommendation: true,
        version,
        ingredients: (body.ingredients || []).map((ing, idx) => ({
          id: idx === 0 ? 'ri-dupe-primary' : 'ri-dupe-optional',
          ingredientId: ing.ingredientId ?? null,
          ingredientNameSnapshot: ing.name,
          quantity: ing.quantity ?? null,
          unit: ing.unit ?? null,
          amountText: ing.amountText ?? null,
          optional: !!ing.optional,
          isPrimary: !!ing.isPrimary,
          sortOrder: idx,
        })),
        steps: [],
        tags: [],
        mealTypes: [],
        mealRoles: [],
        tools: [],
      });
      window.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : String((input && input.url) || '');
        const method = String((init && init.method) || 'GET').toUpperCase();
        if (method === 'PUT' && url.includes('/recipes/r-t7-dupe')) {
          const body = JSON.parse(String((init && init.body) || '{}'));
          captured.push(body);
          return new Response(
            JSON.stringify({ success: true, data: makeDto(body, captured.length + 2), error: null }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        return originalFetch(input, init);
      };

      // 1) 打开已有菜谱并改耗时，等待本机结构化草稿落盘
      await window.BentoModal.open('recipeForm', 'r-t7-dupe');
      await wait(180);
      const timeInput = document.getElementById('formRecipeTime');
      timeInput.value = '35';
      timeInput.dispatchEvent(new Event('input', { bubbles: true }));
      await waitUntil(() => {
        const draft = window.DafanFormDrafts?.get?.('edit_RECIPE_r-t7-dupe');
        return Boolean(
          draft &&
            Array.isArray(draft.ingredients) &&
            draft.ingredients.length === 2 &&
            draft.time === '35'
        );
      });
      const draft = window.DafanFormDrafts.get('edit_RECIPE_r-t7-dupe');
      const draftIngredients = (draft.ingredients || []).map((i) => ({
        id: i.id,
        name: i.name,
        qty: i.qty,
        unit: i.unit,
        optional: i.optional,
        isPrimary: i.isPrimary,
      }));

      // 2) 关闭表单保留草稿，重开后恢复草稿
      window.BentoModal.close();
      await wait(120);
      await window.BentoModal.open('recipeForm', 'r-t7-dupe');
      await wait(220);
      const restoredRows = Array.from(
        document.querySelectorAll('#formRecipeIngList .recipe-ing-row')
      ).map((row) => ({
        rowId: row.dataset.ingredientRowId || '',
        name: row.querySelector('.recipe-ing-name')?.value || '',
        qty: row.querySelector('.recipe-ing-qty')?.value || '',
        unit: row.querySelector('.recipe-ing-unit')?.value || '',
        optional: row.dataset.optional,
        isPrimary: row.dataset.isPrimary,
      }));

      // 3) 提交保存：同名两行必须各自保留行身份与 optional/isPrimary
      document
        .querySelector('#modalRecipeForm form')
        .dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
      await waitUntil(() => captured.length >= 1, 3000);
      await wait(80);
      const savedIngredients = (captured[0]?.ingredients || []).map((i) => ({
        name: i.name,
        quantity: i.quantity,
        unit: i.unit,
        optional: i.optional,
        isPrimary: i.isPrimary,
      }));
      window.DafanFormDrafts?.clear?.('edit_RECIPE_r-t7-dupe');
      window.DafanFormDrafts?.clear?.('recipeForm');
      window.fetch = originalFetch;
      return { draftIngredients, restoredRows, savedIngredients };
    })()`);

    expect(res.draftIngredients).toEqual([
      {
        id: 'ri-dupe-primary',
        name: '豆腐',
        qty: '30',
        unit: 'GRAM',
        optional: false,
        isPrimary: true,
      },
      {
        id: 'ri-dupe-optional',
        name: '豆腐',
        qty: '45',
        unit: 'GRAM',
        optional: true,
        isPrimary: false,
      },
    ]);
    expect(res.restoredRows).toEqual([
      {
        rowId: 'ri-dupe-primary',
        name: '豆腐',
        qty: '30',
        unit: 'GRAM',
        optional: 'false',
        isPrimary: 'true',
      },
      {
        rowId: 'ri-dupe-optional',
        name: '豆腐',
        qty: '45',
        unit: 'GRAM',
        optional: 'true',
        isPrimary: 'false',
      },
    ]);
    expect(res.savedIngredients).toEqual([
      { name: '豆腐', quantity: 30, unit: 'GRAM', optional: false, isPrimary: true },
      { name: '豆腐', quantity: 45, unit: 'GRAM', optional: true, isPrimary: false },
    ]);
  }, 120000);

  it('T-007 AC4 配料单位/数量控件无障碍名称随食材名同步并区分多行', async () => {
    if (!requireRuntime()) return;
    await setDeviceMetrics(360, 800, true, 2);
    await navigate(baseUrl);
    interface Ac4Result {
      initialUnit: string[];
      initialQty: string[];
      renamedUnit: string[];
      clearedUnit: string[];
      clearedQty: string;
    }
    const res = await chrome!.ws.evaluate<Ac4Result>(`(async () => {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      await window.BentoModal.open('recipeForm');
      await wait(150);
      const host = document.getElementById('formRecipeIngList');
      host.replaceChildren();
      window.addRecipeIngRow('豆腐', '30g', { quantity: 30, unit: 'GRAM' });
      window.addRecipeIngRow('青椒', '2个', { quantity: 2, unit: 'PIECE' });
      const rows = Array.from(host.querySelectorAll('.recipe-ing-row'));
      const initialUnit = rows.map(
        (row) => row.querySelector('.recipe-ing-unit')?.getAttribute('aria-label') || ''
      );
      const initialQty = rows.map(
        (row) => row.querySelector('.recipe-ing-qty')?.getAttribute('aria-label') || ''
      );
      const firstInput = rows[0].querySelector('.recipe-ing-name');
      firstInput.value = '鸡蛋';
      firstInput.dispatchEvent(new Event('input', { bubbles: true }));
      const renamedUnit = Array.from(host.querySelectorAll('.recipe-ing-row')).map(
        (row) => row.querySelector('.recipe-ing-unit')?.getAttribute('aria-label') || ''
      );
      const firstInputAgain = host.querySelector('.recipe-ing-row .recipe-ing-name');
      firstInputAgain.value = '';
      firstInputAgain.dispatchEvent(new Event('input', { bubbles: true }));
      const clearedUnit = Array.from(host.querySelectorAll('.recipe-ing-row')).map(
        (row) => row.querySelector('.recipe-ing-unit')?.getAttribute('aria-label') || ''
      );
      const clearedQty =
        host.querySelector('.recipe-ing-row .recipe-ing-qty')?.getAttribute('aria-label') || '';
      window.BentoModal.close(true);
      return { initialUnit, initialQty, renamedUnit, clearedUnit, clearedQty };
    })()`);

    expect(res.initialUnit).toEqual(['豆腐的用量单位', '青椒的用量单位']);
    expect(res.initialQty).toEqual(['豆腐的用量数值', '青椒的用量数值']);
    expect(res.renamedUnit).toEqual(['鸡蛋的用量单位', '青椒的用量单位']);
    expect(res.clearedUnit).toEqual(['食材用量单位', '青椒的用量单位']);
    expect(res.clearedQty).toBe('食材用量数值');
  }, 120000);

  it('T-009 AC1 店铺打卡/普通打卡/菜谱记做过/编辑记录 #formRecordType 仅含允许渠道且提交类型正确', async () => {
    if (!requireRuntime()) return;
    await setDeviceMetrics(360, 800, true, 2);
    await navigate(baseUrl);
    await installM4RemoteStubs();

    interface T9TypeSelect {
      title: string;
      options: string[];
      texts: string[];
      selected: string;
    }
    interface T9RecordBody {
      sourceType: string;
      title: string;
      items: Array<{ itemType: string; storeId?: string | null; customName?: string | null }>;
    }
    interface T9Ac1Result {
      takeout: T9TypeSelect;
      dinein: T9TypeSelect;
      dualTakeout: T9TypeSelect;
      dualDineIn: T9TypeSelect;
      generic: T9TypeSelect;
      cook: T9TypeSelect;
      edit: T9TypeSelect;
      requests: T9RecordBody[];
      cookRequests: T9RecordBody[];
      cookModalClosed: boolean;
    }

    const res = await chrome!.ws.evaluate<T9Ac1Result>(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const waitUntil = async (check, timeout = 3000) => {
        const start = performance.now();
        while (performance.now() - start < timeout) {
          if (check()) return true;
          await wait(30);
        }
        return false;
      };
      window.BentoService.tools.data = [];
      window.BentoService.pantry.data = [];
      window.BentoService.plans.data = [];
      window.BentoService.records.data = [
        {
          id: 't9-rec-edit',
          date: '2026-12-20',
          recordDate: '2026-12-20',
          slot: '晚餐',
          mealType: 'DINNER',
          type: '外卖',
          sourceType: 'TAKEOUT',
          title: '旧外卖记录',
          rating: 4,
          notes: '',
          photos: [],
          items: [],
          status: 'CONFIRMED',
          version: 1
        }
      ];
      window.BentoService.recipes.data = [
        {
          id: 't9-recipe',
          name: 'T9 测试菜谱',
          category: '快手家常',
          icon: '🍳',
          cookTimeMinutes: 15,
          difficulty: '简单',
          favorite: false,
          version: 1,
          ingredients: [],
          steps: [],
          tools: []
        }
      ];
      window.BentoService.stores.data = [
        {
          id: 't9-st-takeout',
          name: '仅外卖 T9 铺',
          category: '烧烤',
          price: 35,
          supportsTakeout: true,
          supportsDineIn: false,
          address: '',
          menuItems: [],
          favorite: false,
          version: 1
        },
        {
          id: 't9-st-dinein',
          name: '仅堂食 T9 馆',
          category: '面食',
          price: 28,
          supportsTakeout: false,
          supportsDineIn: true,
          address: '老街 9 号',
          menuItems: [],
          favorite: false,
          version: 1
        },
        {
          id: 't9-st-dual',
          name: '双渠道 T9 食堂',
          category: '家常',
          price: 45,
          supportsTakeout: true,
          supportsDineIn: true,
          address: '新街 9 号',
          menuItems: [],
          favorite: false,
          version: 1
        }
      ];
      const requests = [];
      const cookRequests = [];
      const originalFetch = window.fetch;
      window.fetch = async (input, init) => {
        const raw = typeof input === 'string' ? input : String((input && input.url) || '');
        const method = String((init && init.method) || 'GET').toUpperCase();
        if (method === 'POST' && raw.includes('/api/v1/records')) {
          const body = JSON.parse(String((init && init.body) || '{}'));
          requests.push(body);
          const dto = {
            id: 'rec-t9-' + requests.length,
            recordDate: body.recordDate || '2026-12-24',
            mealType: body.mealType || 'LUNCH',
            sourceType: body.sourceType,
            status: 'CONFIRMED',
            title: body.title || '',
            rating: body.rating == null ? null : body.rating,
            notes: body.notes || null,
            photos: body.photos || [],
            items: (body.items || []).map((item, idx) => ({
              ...item,
              id: 'item-t9-' + requests.length + '-' + idx,
              customName: item.customName || null
            })),
            version: 1
          };
          return new Response(JSON.stringify({ success: true, data: dto, error: null }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
        if (method === 'POST' && raw.includes('/api/v1/recipes/t9-recipe/cook-checkin')) {
          const body = JSON.parse(String((init && init.body) || '{}'));
          cookRequests.push(body);
          const record = {
            id: 'rec-t9-cook',
            recordDate: body.recordDate || '2026-12-24',
            mealType: body.mealType || 'LUNCH',
            sourceType: body.sourceType,
            status: 'CONFIRMED',
            title: body.title || '',
            rating: body.rating == null ? null : body.rating,
            notes: body.notes || null,
            photos: body.photos || [],
            items: [],
            version: 1
          };
          return new Response(JSON.stringify({ success: true, data: { record }, error: null }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
        return originalFetch(input, init);
      };
      const readTypeSelect = () => {
        const select = document.getElementById('formRecordType');
        return {
          title: document.getElementById('formRecordTitle').value,
          options: Array.from(select.options).map((o) => o.value),
          texts: Array.from(select.options).map((o) => (o.textContent || '').trim()),
          selected: select.value
        };
      };
      const openStoreCheckin = async (storeId, expectedName) => {
        await window.BentoModal.open('storeDetail', storeId);
        await wait(180);
        const button = document.querySelector(
          '#modalStoreDetail button[onclick="openStoreCheckinFromDetail()"]'
        );
        if (button) button.click();
        await waitUntil(() => {
          const modal = document.getElementById('modalRecordForm');
          return (
            modal &&
            !modal.classList.contains('hidden') &&
            document.getElementById('formRecordTitle').value === expectedName
          );
        });
        await wait(80);
        return readTypeSelect();
      };
      const submitCurrentRecord = async () => {
        const form = document.querySelector('#modalRecordForm form');
        form.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
        await waitUntil(() =>
          document.getElementById('modalRecordForm').classList.contains('hidden')
        );
        await wait(80);
      };
      const closeTop = async () => {
        window.BentoModal.close(true);
        await wait(120);
      };

      // 1) 纯外卖店：原生 select 只能有「外卖」，提交 TAKEOUT + STORE 关联
      window.setOrderSegment('takeout');
      const takeout = await openStoreCheckin('t9-st-takeout', '仅外卖 T9 铺');
      await submitCurrentRecord();
      await closeTop();

      // 2) 纯堂食店：原生 select 只能有「堂食」，提交 DINE_IN + STORE 关联
      window.setOrderSegment('dinein');
      const dinein = await openStoreCheckin('t9-st-dinein', '仅堂食 T9 馆');
      await submitCurrentRecord();
      await closeTop();

      // 3) 双渠道店外卖上下文：只有外卖/堂食两项，改选堂食后按选择落库
      window.setOrderSegment('takeout');
      const dualTakeout = await openStoreCheckin('t9-st-dual', '双渠道 T9 食堂');
      document.getElementById('formRecordType').value = '堂食';
      await submitCurrentRecord();
      await closeTop();

      // 4) 双渠道店堂食上下文：改选外卖后按选择落库
      window.setOrderSegment('dinein');
      const dualDineIn = await openStoreCheckin('t9-st-dual', '双渠道 T9 食堂');
      document.getElementById('formRecordType').value = '外卖';
      await submitCurrentRecord();
      await closeTop();

      // 5) 关闭店铺打卡后普通自由打卡：必须恢复完整三项并默认自烹
      window.setOrderSegment('takeout');
      await openStoreCheckin('t9-st-dual', '双渠道 T9 食堂');
      window.BentoModal.close(true);
      await wait(120);
      window.BentoModal.close(true);
      await wait(120);
      await window.BentoModal.open('recordForm');
      await wait(150);
      const generic = readTypeSelect();
      document.getElementById('formRecordTitle').value = '普通自烹记录';
      await submitCurrentRecord();
      await closeTop();

      // 6) 菜谱「记做过」：完整三项并默认自烹，提交走 cook-checkin
      await window.BentoService.recipes.cookCheckin('t9-recipe');
      await waitUntil(() => {
        const modal = document.getElementById('modalRecordForm');
        return (
          modal &&
          !modal.classList.contains('hidden') &&
          document.getElementById('formRecordTitle').value === 'T9 测试菜谱'
        );
      });
      await wait(100);
      const cook = readTypeSelect();
      await submitCurrentRecord();
      await waitUntil(() => cookRequests.length >= 1, 3000);
      const cookModalClosed = document
        .getElementById('modalRecordForm')
        .classList.contains('hidden');
      await closeTop();

      // 7) 编辑已有打卡记录：完整三项并按原类型回显
      await window.BentoModal.open('recordForm', 't9-rec-edit');
      await wait(150);
      const edit = readTypeSelect();
      await closeTop();

      window.fetch = originalFetch;
      return {
        takeout,
        dinein,
        dualTakeout,
        dualDineIn,
        generic,
        cook,
        edit,
        requests,
        cookRequests,
        cookModalClosed
      };
    })()`);

    expect(res.takeout.title, '纯外卖店必须预填店名').toBe('仅外卖 T9 铺');
    expect(res.takeout.options, '纯外卖店原生 select 只能有「外卖」一项').toEqual(['外卖']);
    expect(res.takeout.texts, '纯外卖店 option 文本只能有「外卖」').toEqual(['外卖']);
    expect(res.takeout.selected, '纯外卖店选中项必须为外卖').toBe('外卖');

    expect(res.dinein.title, '纯堂食店必须预填店名').toBe('仅堂食 T9 馆');
    expect(res.dinein.options, '纯堂食店原生 select 只能有「堂食」一项').toEqual(['堂食']);
    expect(res.dinein.texts, '纯堂食店 option 文本只能有「堂食」').toEqual(['堂食']);
    expect(res.dinein.selected, '纯堂食店选中项必须为堂食').toBe('堂食');

    expect(res.dualTakeout.options, '双渠道店外卖上下文只能有外卖/堂食').toEqual(['外卖', '堂食']);
    expect(res.dualTakeout.texts, '双渠道店 option 文本绝不含自烹').toEqual(['外卖', '堂食']);
    expect(res.dualTakeout.selected, '双渠道店外卖上下文默认选中外卖').toBe('外卖');

    expect(res.dualDineIn.options, '双渠道店堂食上下文只能有外卖/堂食').toEqual(['外卖', '堂食']);
    expect(res.dualDineIn.texts).toEqual(['外卖', '堂食']);
    expect(res.dualDineIn.selected, '双渠道店堂食上下文默认选中堂食').toBe('堂食');

    expect(res.generic.options, '普通自由打卡必须完整恢复三项').toEqual(['自烹', '外卖', '堂食']);
    expect(res.generic.texts).toEqual(['自烹', '外卖', '堂食']);
    expect(res.generic.selected, '普通自由打卡默认自烹').toBe('自烹');

    expect(res.cook.options, '菜谱记做过必须完整恢复三项').toEqual(['自烹', '外卖', '堂食']);
    expect(res.cook.texts).toEqual(['自烹', '外卖', '堂食']);
    expect(res.cook.selected, '菜谱记做过默认自烹').toBe('自烹');

    expect(res.edit.options, '编辑已有记录必须完整恢复三项').toEqual(['自烹', '外卖', '堂食']);
    expect(res.edit.texts).toEqual(['自烹', '外卖', '堂食']);
    expect(res.edit.selected, '编辑已有记录按原类型回显外卖').toBe('外卖');

    expect(res.requests, '四次店铺提交 + 一次普通提交').toHaveLength(5);
    expect(res.requests[0], '纯外卖店提交').toMatchObject({
      sourceType: 'TAKEOUT',
      title: '仅外卖 T9 铺',
      items: [{ itemType: 'STORE', storeId: 't9-st-takeout' }],
    });
    expect(res.requests[1], '纯堂食店提交').toMatchObject({
      sourceType: 'DINE_IN',
      title: '仅堂食 T9 馆',
      items: [{ itemType: 'STORE', storeId: 't9-st-dinein' }],
    });
    expect(res.requests[2], '双渠道店外卖上下文改选堂食后提交').toMatchObject({
      sourceType: 'DINE_IN',
      title: '双渠道 T9 食堂',
      items: [{ itemType: 'STORE', storeId: 't9-st-dual' }],
    });
    expect(res.requests[3], '双渠道店堂食上下文改选外卖后提交').toMatchObject({
      sourceType: 'TAKEOUT',
      title: '双渠道 T9 食堂',
      items: [{ itemType: 'STORE', storeId: 't9-st-dual' }],
    });
    expect(res.requests[4], '普通自由打卡提交 HOMEMADE 且不串写店铺上下文').toMatchObject({
      sourceType: 'HOMEMADE',
      title: '普通自烹记录',
      items: [{ itemType: 'CUSTOM' }],
    });
    expect(res.requests[4]!.items[0]!.storeId ?? null, '普通自由打卡不得携带门店 ID').toBeNull();

    expect(res.cookRequests, '菜谱记做过必须请求 cook-checkin').toHaveLength(1);
    expect(res.cookRequests[0]!.sourceType, '菜谱记做过提交 HOMEMADE').toBe('HOMEMADE');
    expect(res.cookModalClosed, '菜谱记做过提交后必须关闭弹窗').toBe(true);
  }, 180000);

  it('T-009 AC2 菜谱新增行 identity 标记与草稿恢复不污染旧行 optional/isPrimary', async () => {
    if (!requireRuntime()) return;
    await setDeviceMetrics(360, 800, true, 2);
    await navigate(baseUrl);
    await installM4RemoteStubs();

    interface T9SavedIng {
      name: string;
      quantity: number | null;
      unit: string | null;
      amountText: string | null;
      optional: boolean;
      isPrimary: boolean;
    }
    interface T9DraftIng {
      id: string;
      name: string;
      qty: string;
      unit: string;
      isNew: boolean;
      originalName: string;
      optional: boolean;
      isPrimary: boolean;
    }
    interface T9RestoredRow {
      rowId: string;
      isNewRow: string;
      originalName: string;
      name: string;
      qty: string;
      unit: string;
      optional: string;
      isPrimary: string;
    }
    interface T9Ac2Result {
      controlIngredients: T9SavedIng[];
      draftIngredients: T9DraftIng[];
      restoredRows: T9RestoredRow[];
      restoredIngredients: T9SavedIng[];
    }

    const res = await chrome!.ws.evaluate<T9Ac2Result>(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const waitUntil = async (check, timeout = 3000) => {
        const start = performance.now();
        while (performance.now() - start < timeout) {
          if (check()) return true;
          await wait(30);
        }
        return false;
      };
      const makeBaseRecipe = () => ({
        id: 'r-t9-dupe',
        name: '双豆腐草稿反例',
        category: '快手家常',
        icon: '🍳',
        cookTimeMinutes: 20,
        difficulty: '简单',
        favorite: false,
        version: 2,
        ingredients: [
          {
            id: 'ri-t9-primary',
            ingredientId: null,
            name: '豆腐',
            amount: '30g',
            quantity: 30,
            unit: 'GRAM',
            amountText: null,
            optional: false,
            isPrimary: true
          },
          {
            id: 'ri-t9-optional',
            ingredientId: null,
            name: '豆腐',
            amount: '45g',
            quantity: 45,
            unit: 'GRAM',
            amountText: null,
            optional: true,
            isPrimary: false
          }
        ],
        steps: [],
        tools: []
      });
      window.BentoService.tools.data = [];
      window.BentoService.pantry.data = [];
      window.BentoService.recipes.data = [makeBaseRecipe()];
      window.DafanFormDrafts?.clear?.('edit_RECIPE_r-t9-dupe');
      window.DafanFormDrafts?.clear?.('recipeForm');
      const captured = [];
      const originalFetch = window.fetch;
      const makeDto = (body, version) => ({
        id: 'r-t9-dupe',
        name: body.name,
        category: body.category ?? null,
        imagePath: null,
        ingredientsText: null,
        cookingTimeMinutes: body.cookingTimeMinutes ?? null,
        difficulty: body.difficulty ?? null,
        spicyLevel: null,
        servings: null,
        calories: body.calories ?? null,
        sourceNote: null,
        notes: null,
        favorite: false,
        enabledForRecommendation: true,
        version,
        ingredients: (body.ingredients || []).map((ing, idx) => ({
          id: 'ri-t9-saved-' + captured.length + '-' + idx,
          ingredientId: ing.ingredientId ?? null,
          ingredientNameSnapshot: ing.name,
          quantity: ing.quantity ?? null,
          unit: ing.unit ?? null,
          amountText: ing.amountText ?? null,
          optional: !!ing.optional,
          isPrimary: !!ing.isPrimary,
          sortOrder: idx
        })),
        steps: [],
        tags: [],
        mealTypes: [],
        mealRoles: [],
        tools: []
      });
      window.fetch = async (input, init) => {
        const raw = typeof input === 'string' ? input : String((input && input.url) || '');
        const method = String((init && init.method) || 'GET').toUpperCase();
        if (method === 'PUT' && raw.includes('/recipes/r-t9-dupe')) {
          const body = JSON.parse(String((init && init.body) || '{}'));
          captured.push(body);
          return new Response(
            JSON.stringify({ success: true, data: makeDto(body, captured.length + 2), error: null }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        return originalFetch(input, init);
      };
      const openRecipe = async () => {
        await window.BentoModal.open('recipeForm', 'r-t9-dupe');
        await wait(220);
      };
      const removeSecondRow = () => {
        const rows = Array.from(document.querySelectorAll('#formRecipeIngList .recipe-ing-row'));
        if (rows[1]) rows[1].remove();
        document.getElementById('modalRecipeForm').dispatchEvent(
          new Event('input', { bubbles: true })
        );
      };
      const addTofu80g = () => {
        window.addRecipeIngRow();
        const rows = Array.from(document.querySelectorAll('#formRecipeIngList .recipe-ing-row'));
        const row = rows[rows.length - 1];
        const nameInput = row.querySelector('.recipe-ing-name');
        nameInput.value = '豆腐';
        nameInput.dispatchEvent(new Event('input', { bubbles: true }));
        nameInput.dispatchEvent(new Event('change', { bubbles: true }));
        const qtyInput = row.querySelector('.recipe-ing-qty');
        qtyInput.value = '80';
        qtyInput.dispatchEvent(new Event('input', { bubbles: true }));
        const unitSelect = row.querySelector('.recipe-ing-unit');
        unitSelect.value = 'GRAM';
        unitSelect.dispatchEvent(new Event('change', { bubbles: true }));
      };
      const submitRecipe = async (target) => {
        document
          .querySelector('#modalRecipeForm form')
          .dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
        await waitUntil(
          () =>
            captured.length >= target &&
            document.getElementById('modalRecipeForm').classList.contains('hidden'),
          4000
        );
        await wait(80);
      };
      const readSaved = (body) =>
        (body.ingredients || []).map((i) => ({
          name: i.name,
          quantity: i.quantity,
          unit: i.unit,
          amountText: i.amountText ?? null,
          optional: i.optional,
          isPrimary: i.isPrimary
        }));

      // 1) 对照组：删掉同名可选行，新增豆腐 80g 后直接保存
      await openRecipe();
      removeSecondRow();
      addTofu80g();
      await submitRecipe(1);
      const controlIngredients = readSaved(captured[0]);
      await wait(350);
      window.DafanFormDrafts?.clear?.('edit_RECIPE_r-t9-dupe');
      window.DafanFormDrafts?.clear?.('recipeForm');
      window.BentoService.recipes.data = [makeBaseRecipe()];

      // 2) 草稿恢复反例：同样编辑后等草稿落盘，关闭保留草稿再重开恢复
      await openRecipe();
      removeSecondRow();
      addTofu80g();
      await waitUntil(() => {
        const d = window.DafanFormDrafts?.get?.('edit_RECIPE_r-t9-dupe');
        return Boolean(
          d &&
            Array.isArray(d.ingredients) &&
            d.ingredients.length === 2 &&
            d.ingredients[1].name === '豆腐' &&
            d.ingredients[1].isNew === true
        );
      }, 3000);
      const draft = window.DafanFormDrafts?.get?.('edit_RECIPE_r-t9-dupe') || {};
      const draftIngredients = (draft.ingredients || []).map((i) => ({
        id: i.id,
        name: i.name,
        qty: i.qty,
        unit: i.unit,
        isNew: i.isNew,
        originalName: i.originalName,
        optional: i.optional,
        isPrimary: i.isPrimary
      }));
      window.BentoModal.close();
      await wait(150);
      await openRecipe();
      const restoredRows = Array.from(
        document.querySelectorAll('#formRecipeIngList .recipe-ing-row')
      ).map((row) => ({
        rowId: row.dataset.ingredientRowId || '',
        isNewRow: row.dataset.isNewRow || '',
        originalName: row.dataset.originalName || '',
        name: row.querySelector('.recipe-ing-name')?.value || '',
        qty: row.querySelector('.recipe-ing-qty')?.value || '',
        unit: row.querySelector('.recipe-ing-unit')?.value || '',
        optional: row.dataset.optional || '',
        isPrimary: row.dataset.isPrimary || ''
      }));
      await submitRecipe(2);
      const restoredIngredients = readSaved(captured[1]);
      window.DafanFormDrafts?.clear?.('edit_RECIPE_r-t9-dupe');
      window.DafanFormDrafts?.clear?.('recipeForm');
      window.fetch = originalFetch;
      return { controlIngredients, draftIngredients, restoredRows, restoredIngredients };
    })()`);

    const expectedSaved: T9SavedIng[] = [
      {
        name: '豆腐',
        quantity: 30,
        unit: 'GRAM',
        amountText: null,
        optional: false,
        isPrimary: true,
      },
      {
        name: '豆腐',
        quantity: 80,
        unit: 'GRAM',
        amountText: null,
        optional: false,
        isPrimary: false,
      },
    ];
    expect(
      res.controlIngredients,
      '对照组直接保存：新增 80g 行不得继承首行 optional/isPrimary',
    ).toEqual(expectedSaved);
    expect(res.draftIngredients, '草稿配料项必须携带 isNew 与 originalName').toEqual([
      {
        id: 'ri-t9-primary',
        name: '豆腐',
        qty: '30',
        unit: 'GRAM',
        isNew: false,
        originalName: '豆腐',
        optional: false,
        isPrimary: true,
      },
      {
        id: '',
        name: '豆腐',
        qty: '80',
        unit: 'GRAM',
        isNew: true,
        originalName: '',
        optional: false,
        isPrimary: false,
      },
    ]);
    expect(res.restoredRows, '草稿恢复后旧行保留行身份、新增行必须标记 isNew').toEqual([
      {
        rowId: 'ri-t9-primary',
        isNewRow: 'false',
        originalName: '豆腐',
        name: '豆腐',
        qty: '30',
        unit: 'GRAM',
        optional: 'false',
        isPrimary: 'true',
      },
      {
        rowId: '',
        isNewRow: 'true',
        originalName: '',
        name: '豆腐',
        qty: '80',
        unit: 'GRAM',
        optional: 'false',
        isPrimary: 'false',
      },
    ]);
    expect(
      res.restoredIngredients,
      '草稿恢复后保存结果必须与对照组一致且不被首行 optional/isPrimary 污染',
    ).toEqual(expectedSaved);
  }, 120000);

  // T-010 批次 5b-1：AC1/AC2/AC3 关键视觉与布局回归（见下方两个 it）

  /** 解析 rgba()/rgb() 字符串，容错空格与缺省 alpha。 */
  const parseRgbSafe = (value: string): { r: number; g: number; b: number; a: number } | null => {
    const match = /rgba?\(([^)]+)\)/i.exec(value);
    if (!match) return null;
    const parts = match[1].split(',').map((part) => Number.parseFloat(part.trim()));
    if (parts.length < 3 || parts.some((part) => Number.isNaN(part))) return null;
    return { r: parts[0]!, g: parts[1]!, b: parts[2]!, a: parts.length > 3 ? parts[3]! : 1 };
  };

  it('T-010 AC1-AC2 视觉降噪与首页门面精修', async () => {
    if (!requireRuntime()) return;
    await setDeviceMetrics(360, 800, true, 2);
    await navigate(baseUrl);
    await installM4RemoteStubs();

    interface T010Badge {
      height: number;
      borderTopWidth: string;
      bg: string;
      rowBg: string;
    }
    interface T010RowInfo {
      text: string;
      toneClass: string;
      selected: boolean;
      rowBg: string;
      rowShadow: string;
      tileBg: string;
      tileShadow: string;
      sub: { text: string; whiteSpace: string; textOverflow: string };
      badge: T010Badge | null;
    }
    interface T010Ac12Result {
      inkTertiary: string;
      lightBackdrop: string;
      contrast: number;
      coldCardTitle: string;
      coldCardDesc: string;
      coldBtnText: string;
      coldBtnHeight: number;
      coldBtnWidth: number;
      pipText: string;
      pipStrongTexts: string[];
      pipStrongColor: string;
      pipNoParens: boolean;
      heroExists: boolean;
      heroPaddingTop: string;
      heroArtTopDelta: number;
      heroStageNoteCount: number;
      heroBadgeText: string;
      heroBadgeHasApricot: boolean;
      rows: T010RowInfo[];
      rowSubClean: boolean;
      pendingTimeText: string;
      pendingItemRows: number;
      darkBackdrop: string;
      apricotTileBg: string;
      pendingCardSum: number;
      pendingRowSum: number;
      orderAddBg: string;
      orderFilterBg: string;
      orderAddColor: string;
      orderFilterColor: string;
    }

    const res = await chrome!.ws.evaluate<T010Ac12Result>(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const svc = window.BentoService;
        const parseRgb = (str) => {
          const m = String(str).match(/rgba?\\(([^)]+)\\)/);
          if (!m) return null;
          const parts = m[1].split(',').map((s) => Number(s.trim()));
          return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
        };
        const luminance = ({ r, g, b }) => {
          const lin = (c) => {
            const v = c / 255;
            return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
          };
          return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
        };
        const contrastVsWhite = (c) => {
          if (!c) return 0;
          const l1 = luminance(c);
          const l2 = luminance({ r: 255, g: 255, b: 255 });
          return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        };

        // ---- 1. 冷启动空态（清空数据 + 远端请求拒绝/空单） ----
        svc.recipes.data = [];
        svc.stores.data = [];
        svc.plans.data = [];
        svc.pantry.data = [];
        const originalFetch = window.fetch;
        window.fetch = (input, init) => {
          const url = typeof input === 'string' ? input : String(input?.url || '');
          if (url.includes('/recommendations/shortlist')) {
            return Promise.reject(new Error('t010 local'));
          }
          if (url.includes('/api/v1/diners')) {
            return Promise.resolve(
              new Response(JSON.stringify({ success: true, data: { items: [], total: 0, page: 1, pageSize: 100, totalPages: 1 } }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              }),
            );
          }
          return originalFetch.call(window, input, init);
        };
        await window.DafanDinerAdapter?.loadActiveDiners?.().catch(() => undefined);
        window.switchPage('home');
        window.renderEatPipNudge();
        window.renderEatShortlist(true);
        window.renderPlans();
        await wait(160);
        const coldCard = document.querySelector('#eatShortlistContainer .home-cold-start-card');
        const coldBtn = coldCard?.querySelector('.m5-empty-actions > button.lip-button') || null;
        const coldBtnRect = coldBtn ? coldBtn.getBoundingClientRect() : null;
        const coldInfo = {
          coldCardTitle: (coldCard?.querySelector('.m5-empty-title')?.textContent || '').trim(),
          coldCardDesc: (coldCard?.querySelector('.m5-empty-desc')?.textContent || '').trim(),
          coldBtnText: (coldBtn?.textContent || '').trim(),
          coldBtnHeight: coldBtnRect ? coldBtnRect.height : 0,
          coldBtnWidth: coldBtnRect ? coldBtnRect.width : 0,
        };
        window.fetch = originalFetch;

        // ---- 2. 种子数据（固定可预测顺序） ----
        svc.pantry.data = [
          { id: 't10-p1', name: '鲜褐菇', category: '蔬菜', stock: 2, unit: '个', unitKey: 'PIECE', expireDaysLeft: 1, version: 1 },
          { id: 't10-p2', name: '谷饲牛腩', category: '肉禽', stock: 200, unit: 'g', unitKey: 'GRAM', expireDaysLeft: 2, version: 1 },
          { id: 't10-p3', name: '土豆', category: '蔬菜', stock: 3, unit: '个', unitKey: 'PIECE', expireDaysLeft: 6, version: 1 },
          { id: 't10-p4', name: '鸡胸肉', category: '肉禽', stock: 200, unit: 'g', unitKey: 'GRAM', expireDaysLeft: 6, version: 1 },
        ];
        svc.recipes.data = [
          { id: 't10-r1', name: '鲜菇牛腩饭', icon: '🍲', category: '快手家常', cookTimeMinutes: 18, favorite: false, ingredients: [{ ingredientId: 't10-p2', name: '谷饲牛腩', quantity: 300, unit: 'GRAM', amount: '300g' }], steps: [], tools: [] },
          { id: 't10-r2', name: '番茄炒蛋', icon: '🍳', category: '快手家常', cookTimeMinutes: 12, favorite: false, ingredients: [], steps: [], tools: [] },
          { id: 't10-r-detail', name: '香煎鸡胸', icon: '🍗', category: '快手家常', difficulty: '中等', cookTimeMinutes: 12, favorite: false, ingredients: [{ ingredientId: null, name: '神秘香料', amount: '适量' }, { ingredientId: 't10-p3', name: '土豆', quantity: 1, unit: 'PIECE', amount: '1个' }, { ingredientId: 't10-p4', name: '鸡胸肉', quantity: 100, unit: 'GRAM', amount: '100g' }], steps: [{ title: '切配', desc: '切块备用', timerMinutes: 12 }], tools: [] },
        ];
        svc.stores.data = [
          { id: 't10-s1', name: '巷口外卖铺', category: '特色正餐', price: 46, rating: 4.8, hours: '09:00-22:00', supportsTakeout: true, supportsDineIn: false, notes: '汤底每日现熬', menuItems: [{ name: '烧鹅饭', price: 32, isSignature: true }], favorite: false, version: 1 },
          { id: 't10-s2', name: '陈记深井烧腊铺', category: '粤式烧腊', price: 58, supportsTakeout: false, supportsDineIn: true, address: '深井老街88号', menuItems: [{ name: '烧鹅', price: 58, isSignature: true }], favorite: false, version: 1 },
        ];
        svc.plans.data = [
          { id: 't10-plan', date: '9999-12-31', slot: '自由', isFreePending: true, isCompleted: false, planItems: [
            { itemType: 'RECIPE', recipeId: 't10-r1', title: '鲜菇牛腩饭' },
            { itemType: 'STORE', storeId: 't10-s1', channel: 'TAKEOUT', title: '巷口外卖铺' },
          ] },
        ];

        // ---- 3. AC1 浅色 tokens + AC2 首页门面 ----
        window.setAppTheme('light');
        await wait(80);
        window.switchPage('home');
        window.renderEatPipNudge();
        window.renderEatShortlist(true);
        window.renderPlans();
        await wait(180);

        const inkTertiary = getComputedStyle(document.documentElement)
          .getPropertyValue('--color-ink-tertiary')
          .trim()
          .toLowerCase();
        const inkHex = inkTertiary.replace('#', '');
        const inkRgb =
          inkHex.length === 6
            ? {
                r: Number.parseInt(inkHex.slice(0, 2), 16),
                g: Number.parseInt(inkHex.slice(2, 4), 16),
                b: Number.parseInt(inkHex.slice(4, 6), 16),
              }
            : null;
        const backdropLight = getComputedStyle(
          document.querySelector('#modalStoreDetail .modal-backdrop'),
        ).backgroundColor;
        const contrast = contrastVsWhite(inkRgb);

        const pipText = (document.getElementById('eatPipBubbleText')?.textContent || '').trim();
        const pipStrongs = Array.from(document.querySelectorAll('#eatPipBubbleText strong'));
        const pipStrongTexts = pipStrongs.map((s) => (s.textContent || '').trim());
        const pipStrongColor = pipStrongs.length ? getComputedStyle(pipStrongs[0]).color : '';

        const hero = document.querySelector('#eatShortlistContainer .hero-pick-card');
        const heroStyle = hero ? getComputedStyle(hero) : null;
        const heroPaddingTopValue = heroStyle ? heroStyle.paddingTop : '';
        const heroArtStage = hero ? hero.querySelector('.hero-art-stage') : null;
        const heroRect = hero ? hero.getBoundingClientRect() : null;
        const heroArtRect = heroArtStage ? heroArtStage.getBoundingClientRect() : null;
        const heroBadge = hero ? hero.querySelector('.hero-stage-copy .badge-tag') : null;

        const rowEls = Array.from(document.querySelectorAll('#eatShortlistContainer .ms-dish-row'));
        const rows = rowEls.map((rowEl) => {
          const tile = rowEl.querySelector('.ms-plate-tile');
          const sub = rowEl.querySelector('.ms-row-sub');
          const badge = rowEl.querySelector('.ms-row-line2 .badge-tag');
          const rowStyle = getComputedStyle(rowEl);
          return {
            text: (rowEl.textContent || '').replace(/\\s+/g, '').slice(0, 60),
            toneClass: tile ? String(tile.className || '') : '',
            selected: rowEl.classList.contains('is-selected'),
            rowBg: rowStyle.backgroundColor,
            rowShadow: rowStyle.boxShadow,
            tileBg: tile ? getComputedStyle(tile).backgroundColor : '',
            tileShadow: tile ? getComputedStyle(tile).boxShadow : '',
            sub: {
              text: (sub?.textContent || '').trim(),
              whiteSpace: sub ? getComputedStyle(sub).whiteSpace : '',
              textOverflow: sub ? getComputedStyle(sub).textOverflow : '',
            },
            badge: badge
              ? {
                  text: (badge.textContent || '').trim(),
                  height: badge.getBoundingClientRect().height,
                  borderTopWidth: getComputedStyle(badge).borderTopWidth,
                  bg: getComputedStyle(badge).backgroundColor,
                  rowBg: rowStyle.backgroundColor,
                }
              : null,
          };
        });
        const rowSubClean = rows.every(
          (r) =>
            r.sub.whiteSpace === 'normal' &&
            r.sub.textOverflow === 'clip' &&
            !['外卖好店', '堂食餐厅', '省心外卖', '出门堂食', '消'].some((w) => r.sub.text.startsWith(w)),
        );

        const pendingTimeText = (
          document.querySelector('.pending-meal-card #btnPendingMealTime')?.textContent || ''
        ).trim();
        const pendingItemRows = document.querySelectorAll('#pendingMealSection .pm-item-row').length;

        // ---- 4. AC2 深色态 ----
        window.setAppTheme('dark');
        await wait(460);
        const backdropDark = getComputedStyle(
          document.querySelector('#modalStoreDetail .modal-backdrop'),
        ).backgroundColor;
        const apricotTile = document.querySelector('.ms-plate-tile.tone-apricot');
        const apricotTileBg = apricotTile ? getComputedStyle(apricotTile).backgroundColor : '';
        const pendingCardEl = document.querySelector('#pendingMealSection');
        const pendingRowEl = document.querySelector('#pendingMealSection .pm-item-row');
        const sumRgb = (str) => {
          const c = parseRgb(str);
          return c ? c.r + c.g + c.b : -999;
        };
        const pendingCardSum = sumRgb(pendingCardEl ? getComputedStyle(pendingCardEl).backgroundColor : '');
        const pendingRowSum = sumRgb(pendingRowEl ? getComputedStyle(pendingRowEl).backgroundColor : '');

        window.switchPage('order');
        await wait(160);
        const orderAdd = document.getElementById('orderAddBtn');
        const orderFilter = document.getElementById('orderFilter-all');
        const orderAddBg = orderAdd ? getComputedStyle(orderAdd).backgroundColor : '';
        const orderFilterBg = orderFilter ? getComputedStyle(orderFilter).backgroundColor : '';
        const orderAddColor = orderAdd ? getComputedStyle(orderAdd).color : '';
        const orderFilterColor = orderFilter ? getComputedStyle(orderFilter).color : '';

        window.setAppTheme('light');
        window.switchPage('home');

        return {
          inkTertiary,
          lightBackdrop: backdropLight,
          contrast,
          ...coldInfo,
          pipText,
          pipStrongTexts,
          pipStrongColor,
          pipNoParens: !pipText.includes('(') && !pipText.includes(')'),
          heroExists: !!hero,
          heroPaddingTop: heroPaddingTopValue,
          heroArtTopDelta: heroRect && heroArtRect ? heroArtRect.top - heroRect.top : -999,
          heroStageNoteCount: hero ? hero.querySelectorAll('.hero-stage-note').length : -1,
          heroBadgeText: heroBadge ? (heroBadge.textContent || '').trim() : '',
          heroBadgeHasApricot: heroBadge ? heroBadge.classList.contains('badge-apricot') : false,
          rows,
          rowSubClean,
          pendingTimeText,
          pendingItemRows,
          darkBackdrop: backdropDark,
          apricotTileBg,
          pendingCardSum,
          pendingRowSum,
          orderAddBg,
          orderFilterBg,
          orderAddColor,
          orderFilterColor,
        };
      })()`);

    console.info(`[chromium-safe-area] T-010 AC1-AC2 实际值 ${JSON.stringify(res)}`);

    // ---- AC1 视觉降噪 ----
    expect(
      res.inkTertiary,
      `浅色 --color-ink-tertiary 必须 #827868（实际 ${res.inkTertiary}）`,
    ).toBe('#827868');
    const lightBd = parseRgbSafe(res.lightBackdrop);
    expect(lightBd, `浅色遮罩解析失败：${res.lightBackdrop}`).not.toBeNull();
    expect(lightBd!.r, `浅色遮罩 R 通道（实际 ${res.lightBackdrop}）`).toBe(46);
    expect(lightBd!.g, `浅色遮罩 G 通道（实际 ${res.lightBackdrop}）`).toBe(36);
    expect(lightBd!.b, `浅色遮罩 B 通道（实际 ${res.lightBackdrop}）`).toBe(24);
    expect(lightBd!.a, `浅色遮罩 alpha（实际 ${res.lightBackdrop}）`).toBeCloseTo(0.38, 1);
    expect(
      res.contrast,
      `--color-ink-tertiary vs white 对比度 ${res.contrast.toFixed(2)} 必须 ≥ 4.2`,
    ).toBeGreaterThanOrEqual(4.2);

    // ---- 冷启动卡 ----
    expect(res.coldCardTitle, `冷启动标题（实际 ${res.coldCardTitle}）`).toBe('欢迎来陈饱饱饭桌');
    expect(res.coldCardDesc, `冷启动说明文案（实际 ${res.coldCardDesc}）`).toBe(
      '两步就能开饭：先去「点菜」记几道常做的菜或爱吃的店，回来就能一键凑一顿。',
    );
    expect(res.coldBtnText, `冷启动 CTA（实际 ${res.coldBtnText}）`).toBe('去点菜逛逛');
    expect(
      res.coldBtnHeight,
      `冷启动 CTA 高度 ${res.coldBtnHeight}px 须约 44（42~46）`,
    ).toBeGreaterThanOrEqual(42);
    expect(
      res.coldBtnHeight,
      `冷启动 CTA 高度 ${res.coldBtnHeight}px 不得超过 46`,
    ).toBeLessThanOrEqual(46);
    expect(
      res.coldBtnWidth,
      `冷启动 CTA 宽度 ${res.coldBtnWidth}px 须 ≥ 220`,
    ).toBeGreaterThanOrEqual(220);

    // ---- AC2 pip 气泡 ----
    expect(
      res.pipText.includes('冰箱里') &&
        res.pipText.includes('快到期了') &&
        res.pipText.includes('先吃掉它们吧'),
      `pip 文案（实际 ${res.pipText}）`,
    ).toBe(true);
    expect(res.pipNoParens, `pip 文案严禁半角括号（实际 ${res.pipText}）`).toBe(true);
    expect(
      res.pipStrongTexts.length,
      `pip strong 数量 ${res.pipStrongTexts.length}`,
    ).toBeGreaterThanOrEqual(2);
    expect(
      res.pipStrongTexts.join('|'),
      `pip strong 文本（实际 ${res.pipStrongTexts.join('|')}）`,
    ).toContain('鲜褐菇');
    expect(res.pipStrongTexts.join('|'), 'pip strong 文本须含「谷饲牛腩」').toContain('谷饲牛腩');
    expect(res.pipStrongColor, `pip strong 颜色（实际 ${res.pipStrongColor}）`).toBe(
      'rgb(154, 90, 18)',
    );

    // ---- AC2 Hero ----
    expect(res.heroExists, '首页短名单必须渲染 hero-pick-card').toBe(true);
    expect(res.heroPaddingTop, `hero paddingTop（实际 ${res.heroPaddingTop}）`).toBe('0px');
    expect(
      res.heroArtTopDelta,
      `hero-art-stage 与卡片顶差 ${res.heroArtTopDelta}px 必须 ≤ 3（贴合顶边）`,
    ).toBeLessThanOrEqual(3);
    expect(res.heroStageNoteCount, '.hero-stage-note 必须为 0').toBe(0);
    expect(res.heroBadgeText, `hero badge 文案（实际 ${res.heroBadgeText}）`).toBe('剩 2 天');
    expect(res.heroBadgeHasApricot, 'hero badge 必须带 badge-apricot 类').toBe(true);

    // ---- AC2 次卡 3 行 ----
    expect(res.rows, `次卡必须恰好 3 行（实际 ${res.rows.length}）`).toHaveLength(3);
    expect(
      res.rows[0]!.toneClass,
      `第 1 行必须 tone-sage（实际 ${res.rows[0]!.toneClass}）`,
    ).toContain('tone-sage');
    expect(res.rows[0]!.sub.text, `第 1 行副标题（实际 ${res.rows[0]!.sub.text}）`).toBe(
      '★4.8 · 人均 ¥46',
    );
    expect(res.rows[0]!.text, '第 1 行胶囊文案必须为「点外卖」').toContain('点外卖');
    expect(res.rows[0]!.selected, 'plan 含 t10-s1，第 1 行必须 is-selected').toBe(true);
    expect(res.rows[1]!.sub.text, `第 2 行副标题（实际 ${res.rows[1]!.sub.text}）`).toBe(
      '人均 ¥58',
    );
    expect(res.rows[1]!.text, '第 2 行胶囊文案必须为「去餐厅」').toContain('去餐厅');
    expect(res.rows[2]!.sub.text, `第 3 行副标题（实际 ${res.rows[2]!.sub.text}）`).toBe(
      '12 分钟 · 快手家常',
    );
    expect(res.rows[2]!.text, '第 3 行胶囊文案必须为「在家做」').toContain('在家做');
    expect(res.rowSubClean, '所有 .ms-row-sub 必须 normal/clip 且无旧前缀文案').toBe(true);
    for (const row of res.rows) {
      expect(row.badge, '每行必须有 .ms-row-line2 .badge-tag').not.toBeNull();
      expect(
        row.badge!.height,
        `badge 高度 ${row.badge!.height}px 须约 22（21~23）`,
      ).toBeGreaterThanOrEqual(21);
      expect(
        row.badge!.height,
        `badge 高度 ${row.badge!.height}px 不得超过 23`,
      ).toBeLessThanOrEqual(23);
      expect(
        row.badge!.borderTopWidth,
        `badge 描边宽度（实际 ${row.badge!.borderTopWidth}）`,
      ).not.toBe('0px');
      expect(
        row.badge!.bg,
        `badge 背景 ${row.badge!.bg} 不得与所在行背景 ${row.badge!.rowBg} 相同`,
      ).not.toBe(row.badge!.rowBg);
    }
    const selectedRows = res.rows.filter((r) => r.selected);
    expect(selectedRows.length, '至少 1 行 is-selected').toBeGreaterThanOrEqual(1);
    for (const row of selectedRows) {
      expect(
        row.rowBg,
        `选中行背景 ${row.rowBg} ≠ 其餐盘 tile 背景 ${row.tileBg}（描边隔离）`,
      ).not.toBe(row.tileBg);
      expect(row.tileShadow, '选中行 tile boxShadow 不得为 none（1.5px 描边隔离）').not.toBe(
        'none',
      );
      expect(row.rowShadow, '选中行 boxShadow 非 none 且含 2px 下唇').not.toBe('none');
      expect(row.rowShadow, `选中行 boxShadow 须含 2px（实际 ${row.rowShadow}）`).toContain('2px');
    }

    // ---- AC2 待吃餐单 ----
    expect(res.pendingTimeText, `#btnPendingMealTime 文案（实际 ${res.pendingTimeText}）`).toBe(
      '选时间',
    );
    expect(res.pendingItemRows, '待吃餐单必须渲染 .pm-item-row').toBeGreaterThanOrEqual(1);

    // ---- AC2 深色态 ----
    const darkBd = parseRgbSafe(res.darkBackdrop);
    expect(darkBd, `深色遮罩解析失败：${res.darkBackdrop}`).not.toBeNull();
    expect(darkBd!.r, `深色遮罩 R 通道（实际 ${res.darkBackdrop}）`).toBe(8);
    expect(darkBd!.g, `深色遮罩 G 通道（实际 ${res.darkBackdrop}）`).toBe(12);
    expect(darkBd!.b, `深色遮罩 B 通道（实际 ${res.darkBackdrop}）`).toBe(10);
    expect(darkBd!.a, `深色遮罩 alpha（实际 ${res.darkBackdrop}）`).toBeCloseTo(0.58, 1);
    expect(
      res.apricotTileBg,
      `深色 tone-apricot 餐盘背景（实际 ${res.apricotTileBg}）必须 rgb(42, 50, 45)`,
    ).toBe('rgb(42, 50, 45)');
    expect(
      res.pendingRowSum,
      `深色 pm-item-row 亮度(${res.pendingRowSum}) 必须亮于 pending-meal-card(${res.pendingCardSum})`,
    ).toBeGreaterThan(res.pendingCardSum);
    const alphaOf = (str: string) => parseRgbSafe(str)?.a ?? -1;
    expect(
      alphaOf(res.orderAddBg),
      `#orderAddBtn 背景 alpha（实际 ${res.orderAddBg}）`,
    ).toBeCloseTo(0.16, 1);
    expect(
      alphaOf(res.orderFilterBg),
      `#orderFilter-all 背景 alpha（实际 ${res.orderFilterBg}）`,
    ).toBeCloseTo(0.16, 1);
    expect(
      res.orderAddBg,
      `#orderAddBtn 背景必须半透明薄荷非实心（实际 ${res.orderAddBg}）`,
    ).not.toBe('rgb(143, 205, 182)');
    expect(res.orderAddColor, `#orderAddBtn 文字色（实际 ${res.orderAddColor}）`).toBe(
      'rgb(143, 205, 182)',
    );
    expect(res.orderFilterColor, `#orderFilter-all 文字色（实际 ${res.orderFilterColor}）`).toBe(
      'rgb(143, 205, 182)',
    );
  }, 180000);

  it('T-010 AC3 详情两层头部、表单底栏与打卡收口', async () => {
    if (!requireRuntime()) return;
    await setDeviceMetrics(360, 800, true, 2);
    await navigate(baseUrl);
    await installM4RemoteStubs();

    interface T010HeadInfo {
      headExists: boolean;
      lipBtnCount: number;
      hasDeleteBtn: boolean;
      hasFav: boolean;
      hasEdit: boolean;
      nameWidthRatio: number;
      metaBelowTitle: boolean;
      chipTopSpread: number;
      chipCount: number;
    }
    interface T010Ac3StoreDetail {
      head: T010HeadInfo;
      pendingPressed: boolean;
      pendingText: string;
      pendingBg: string;
      pendingColor: string;
      menuHasSignatureWord: boolean;
      menuNamePriceCenterDiff: number;
      menuSameRow: boolean;
      menuFirstCardName: string;
      favIconAfter: string;
      favColorAfter: string;
      footBeforeContent: string;
      footBeforeHeight: number;
      footBeforePointer: string;
      bodyPaddingBottom: number;
    }
    interface T010Ac3RecipeDetail {
      head: T010HeadInfo;
      ingTexts: string[];
      timerBtnText: string;
      formVisible: boolean;
      deleteVisible: boolean;
      deleteInBody: boolean;
      deleteInFootRow: boolean;
      footVisibleButtons: number;
      footTopSpread: number;
      footNowrap: boolean;
      footOverflow: boolean;
      timeAlign: string;
      deleteBorderColor: string;
    }
    interface T010Ac3StoreForm {
      deleteInBody: boolean;
      deleteInFootRow: boolean;
      footVisibleButtons: number;
      footTopSpread: number;
      priceAlign: string;
    }
    interface T010Ac3MealFinish {
      addPhotoText: string;
      countHintText: string;
      checkWrapText: string;
      previewHidden: boolean;
      previewText: string;
    }
    interface T010Ac3Result {
      storeDetail: T010Ac3StoreDetail;
      recipeDetail: T010Ac3RecipeDetail;
      storeForm: T010Ac3StoreForm;
      mealFinish: T010Ac3MealFinish;
    }

    const res = await chrome!.ws.evaluate<T010Ac3Result>(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const svc = window.BentoService;
        const visible = (el) =>
          !!el &&
          getComputedStyle(el).display !== 'none' &&
          getComputedStyle(el).visibility !== 'hidden' &&
          el.getBoundingClientRect().width > 0 &&
          el.getBoundingClientRect().height > 0;

        // ---- 种子数据（与 AC1-AC2 同一数据集） ----
        svc.tools.data = [];
        svc.pantry.data = [
          { id: 't10-p1', name: '鲜褐菇', category: '蔬菜', stock: 2, unit: '个', unitKey: 'PIECE', expireDaysLeft: 1, version: 1 },
          { id: 't10-p2', name: '谷饲牛腩', category: '肉禽', stock: 200, unit: 'g', unitKey: 'GRAM', expireDaysLeft: 2, version: 1 },
          { id: 't10-p3', name: '土豆', category: '蔬菜', stock: 3, unit: '个', unitKey: 'PIECE', expireDaysLeft: 6, version: 1 },
          { id: 't10-p4', name: '鸡胸肉', category: '肉禽', stock: 200, unit: 'g', unitKey: 'GRAM', expireDaysLeft: 6, version: 1 },
        ];
        svc.recipes.data = [
          { id: 't10-r1', name: '鲜菇牛腩饭', icon: '🍲', category: '快手家常', cookTimeMinutes: 18, favorite: false, ingredients: [{ ingredientId: 't10-p2', name: '谷饲牛腩', quantity: 300, unit: 'GRAM', amount: '300g' }], steps: [], tools: [] },
          { id: 't10-r-detail', name: '香煎鸡胸', icon: '🍗', category: '快手家常', difficulty: '中等', cookTimeMinutes: 12, favorite: false, ingredients: [{ ingredientId: null, name: '神秘香料', amount: '适量' }, { ingredientId: 't10-p3', name: '土豆', quantity: 1, unit: 'PIECE', amount: '1个' }, { ingredientId: 't10-p4', name: '鸡胸肉', quantity: 100, unit: 'GRAM', amount: '100g' }], steps: [{ title: '切配', desc: '切块备用', timerMinutes: 12 }], tools: [] },
        ];
        svc.stores.data = [
          { id: 't10-s1', name: '巷口外卖铺', category: '特色正餐', price: 46, rating: 4.8, hours: '09:00-22:00', supportsTakeout: true, supportsDineIn: false, notes: '汤底每日现熬', menuItems: [{ name: '烧鹅饭', price: 32, isSignature: true }], favorite: true, version: 1 },
          { id: 't10-s2', name: '陈记深井烧腊铺', category: '粤式烧腊', price: 58, supportsTakeout: false, supportsDineIn: true, address: '深井老街88号', menuItems: [{ name: '烧鹅', price: 58, isSignature: true }], favorite: false, version: 1 },
        ];
        svc.plans.data = [
          { id: 't10-plan', date: '9999-12-31', slot: '自由', isFreePending: true, isCompleted: false, planItems: [
            { itemType: 'RECIPE', recipeId: 't10-r1', title: '鲜菇牛腩饭' },
            { itemType: 'STORE', storeId: 't10-s1', channel: 'TAKEOUT', title: '巷口外卖铺' },
          ] },
        ];
        window.setAppTheme('light');
        window.switchPage('home');
        await wait(120);

        // ---- A. 店铺详情：两层头部、待吃按钮、招牌菜单、收藏、底部渐隐 ----
        window.BentoModal.open('storeDetail', 't10-s1');
        await wait(480);
        const readHeadInfo = (modalSel, nameId, metaRowSel, chipSel, favId, editId) => {
          const modal = document.querySelector(modalSel);
          const head = modal ? modal.querySelector('.m4-detail-head') : null;
          const dialog = modal ? modal.querySelector('.modal-dialog') : null;
          const nameEl = document.getElementById(nameId);
          const metaRow = modal ? modal.querySelector(metaRowSel) : null;
          const chips = metaRow ? Array.from(metaRow.querySelectorAll(chipSel)).filter(visible) : [];
          const chipTops = chips.map((c) => c.getBoundingClientRect().top);
          const nameRect = nameEl ? nameEl.getBoundingClientRect() : null;
          const metaRect = metaRow ? metaRow.getBoundingClientRect() : null;
          return {
            headExists: !!head,
            lipBtnCount: head ? head.querySelectorAll('.m4-head-actions .lip-icon-btn').length : -1,
            hasDeleteBtn: !!modal && !!modal.querySelector('[aria-label="删除店铺"], [aria-label="删除菜谱"]'),
            hasFav: !!document.getElementById(favId),
            hasEdit: !!document.getElementById(editId),
            nameWidthRatio: nameRect && dialog && dialog.getBoundingClientRect().width > 0
              ? nameRect.width / dialog.getBoundingClientRect().width
              : -1,
            metaBelowTitle: !!(nameRect && metaRect) && metaRect.top >= nameRect.bottom - 1,
            chipTopSpread: chipTops.length >= 2 ? Math.max(...chipTops) - Math.min(...chipTops) : 999,
            chipCount: chips.length,
          };
        };
        const head = readHeadInfo(
          '#modalStoreDetail',
          'storeDetailName',
          '#storeDetailMetaRow',
          '.m4-chip',
          'btnStoreDetailFav',
          'btnEditStoreDetail',
        );

        const pendingBtn = document.getElementById('btnStoreDetailPending');
        const pendingStyle = pendingBtn ? getComputedStyle(pendingBtn) : null;
        const pendingInfo = {
          pendingPressed: pendingBtn ? pendingBtn.getAttribute('aria-pressed') === 'true' : false,
          pendingText: (pendingBtn?.textContent || '').trim(),
          pendingBg: pendingStyle ? pendingStyle.backgroundColor : '',
          pendingColor: pendingStyle ? pendingStyle.color : '',
        };

        const menuList = document.getElementById('storeDetailMenuList');
        const menuCards = menuList ? Array.from(menuList.querySelectorAll('.m4-card, .m4-row')) : [];
        const menuText = menuList ? (menuList.textContent || '') : '';
        let menuNamePriceCenterDiff = 999;
        let menuSameRow = false;
        let menuFirstCardName = '';
        const firstMenuCard = menuCards.find((card) => card.querySelector('.m4-row')) || menuCards[0] || null;
        if (firstMenuCard) {
          const rowEl = firstMenuCard.classList.contains('m4-row') ? firstMenuCard : firstMenuCard.querySelector('.m4-row');
          if (rowEl) {
            const nameNode = Array.from(rowEl.querySelectorAll('*')).find((n) => (n.textContent || '').trim() === '烧鹅饭' && n.children.length === 0);
            const priceNode = Array.from(rowEl.querySelectorAll('*')).find((n) => (n.textContent || '').trim() === '¥32' && n.children.length === 0);
            menuFirstCardName = nameNode ? (nameNode.textContent || '').trim() : '';
            if (nameNode && priceNode) {
              const nr = nameNode.getBoundingClientRect();
              const pr = priceNode.getBoundingClientRect();
              menuNamePriceCenterDiff = Math.abs((nr.top + nr.bottom) / 2 - (pr.top + pr.bottom) / 2);
              menuSameRow = true;
            }
          }
        }
        const menuInfo = {
          menuHasSignatureWord: menuText.includes('招牌'),
          menuNamePriceCenterDiff,
          menuSameRow,
          menuFirstCardName,
        };

        const favIconEl = document.getElementById('storeDetailFavIcon');
        const favInfo = {
          favIconAfter: favIconEl ? favIconEl.getAttribute('data-dafan-icon') || '' : '',
          favColorAfter: favIconEl ? getComputedStyle(favIconEl).color : '',
        };

        const footEl = document.querySelector('#modalStoreDetail .m4-foot');
        const footBefore = footEl ? getComputedStyle(footEl, '::before') : null;
        const bodyEl = document.querySelector('#modalStoreDetail .m4-body');
        const footInfo = {
          footBeforeContent: footBefore ? footBefore.content : '',
          footBeforeHeight: footBefore ? Number.parseFloat(footBefore.height) || 0 : 0,
          footBeforePointer: footBefore ? footBefore.pointerEvents : '',
          bodyPaddingBottom: bodyEl ? Number.parseFloat(getComputedStyle(bodyEl).paddingBottom) || 0 : 0,
        };
        window.BentoModal.closeAll();
        await wait(280);

        const storeDetail = { head, ...pendingInfo, ...menuInfo, ...favInfo, ...footInfo };

        // ---- B. 菜谱详情：两层头部、配料徽章、步骤计时、编辑表单底栏 ----
        window.BentoModal.open('recipeDetail', 't10-r-detail');
        await wait(480);
        const rHead = readHeadInfo(
          '#modalRecipeDetail',
          'recipeDetailName',
          '#recipeDetailMetaRow',
          '.m4-chip',
          'btnRecipeDetailFav',
          'btnEditRecipeDetail',
        );
        const ingTexts = Array.from(document.querySelectorAll('#recipeDetailIngredientsList .m4-chip')).map((c) =>
          String(c.textContent || '').trim(),
        );
        const timerBtn0 = document.getElementById('stepTimerBtn-0');
        const timerBtnText = timerBtn0 ? (timerBtn0.textContent || '').trim() : '';

        document.getElementById('btnEditRecipeDetail')?.click();
        await wait(500);
        const rFormModal = document.getElementById('modalRecipeForm');
        const rDeleteBtn = document.getElementById('recipeFormDeleteBtn');
        const rFootRow = document.querySelector('#modalRecipeForm .m4-foot-row');
        const rFootVisibleBtns = rFootRow
          ? Array.from(rFootRow.querySelectorAll('button')).filter(visible)
          : [];
        const rFootTops = rFootVisibleBtns.map((b) => b.getBoundingClientRect().top);
        const recipeForm = {
          formVisible: !!rFormModal && !rFormModal.classList.contains('hidden'),
          deleteVisible: !!rDeleteBtn && !rDeleteBtn.classList.contains('hidden') && visible(rDeleteBtn),
          deleteInBody: !!(rDeleteBtn && rDeleteBtn.closest('.m4-body')),
          deleteInFootRow: !!(rDeleteBtn && rDeleteBtn.closest('.m4-foot-row')),
          footVisibleButtons: rFootVisibleBtns.length,
          footTopSpread: rFootTops.length >= 2 ? Math.max(...rFootTops) - Math.min(...rFootTops) : 999,
          footNowrap: rFootVisibleBtns.every((b) => getComputedStyle(b).whiteSpace === 'nowrap'),
          footOverflow: rFootVisibleBtns.some((b) => b.scrollWidth > b.clientWidth + 1),
          timeAlign: getComputedStyle(document.getElementById('formRecipeTime')).textAlign,
          deleteBorderColor: rDeleteBtn ? getComputedStyle(rDeleteBtn).borderTopColor : '',
        };
        window.BentoModal.closeAll();
        await wait(260);

        // ---- C. 店铺表单底栏（简略） ----
        window.BentoModal.open('storeDetail', 't10-s2');
        await wait(480);
        document.getElementById('btnEditStoreDetail')?.click();
        await wait(450);
        const sDeleteBtn = document.getElementById('storeFormDeleteBtn');
        const sFootRow = document.querySelector('#modalStoreForm .m4-foot-row');
        const sFootVisibleBtns = sFootRow ? Array.from(sFootRow.querySelectorAll('button')).filter(visible) : [];
        const sFootTops = sFootVisibleBtns.map((b) => b.getBoundingClientRect().top);
        const storeForm = {
          deleteInBody: !!(sDeleteBtn && sDeleteBtn.closest('.m4-body')),
          deleteInFootRow: !!(sDeleteBtn && sDeleteBtn.closest('.m4-foot-row')),
          footVisibleButtons: sFootVisibleBtns.length,
          footTopSpread: sFootTops.length >= 2 ? Math.max(...sFootTops) - Math.min(...sFootTops) : 999,
          priceAlign: getComputedStyle(document.getElementById('formStorePrice')).textAlign,
        };
        window.BentoModal.closeAll();
        await wait(260);

        // ---- D. 干饭打卡收口 ----
        window.switchPage('home');
        await wait(80);
        window.BentoModal.open('mealFinish');
        await wait(460);
        const mfAddPhoto = document.getElementById('mfAddPhotoBtn');
        const mfHint = document.getElementById('mfPhotoCountHint');
        const mfCheckWrap = document.getElementById('mfDeductCheckWrap');
        const mfPreview = document.getElementById('mfDeductPreview');
        const mealFinish = {
          addPhotoText: mfAddPhoto ? (mfAddPhoto.textContent || '').trim() : '',
          countHintText: mfHint ? (mfHint.textContent || '').trim() : '',
          checkWrapText: mfCheckWrap ? (mfCheckWrap.textContent || '') : '',
          previewHidden: mfPreview ? mfPreview.classList.contains('hidden') : true,
          previewText: mfPreview ? (mfPreview.textContent || '') : '',
        };
        window.BentoModal.closeAll();
        await wait(200);

        return { storeDetail, recipeDetail: { head: rHead, ingTexts, timerBtnText, ...recipeForm }, storeForm, mealFinish };
      })()`);

    console.info(`[chromium-safe-area] T-010 AC3 实际值 ${JSON.stringify(res)}`);

    // ---- A. 店铺详情 ----
    const sd = res.storeDetail;
    expect(sd.head.headExists, '店铺详情必须渲染 .m4-detail-head').toBe(true);
    expect(sd.head.lipBtnCount, `头部 .lip-icon-btn 恰好 3 个（实际 ${sd.head.lipBtnCount}）`).toBe(
      3,
    );
    expect(sd.head.hasDeleteBtn, '店铺详情严禁残留「删除店铺」按钮').toBe(false);
    expect(sd.head.hasFav, '#btnStoreDetailFav 必须存在').toBe(true);
    expect(sd.head.hasEdit, '#btnEditStoreDetail 必须存在').toBe(true);
    expect(
      sd.head.nameWidthRatio,
      `#storeDetailName 宽度比例 ${sd.head.nameWidthRatio.toFixed(2)} 必须 ≥ 0.65`,
    ).toBeGreaterThanOrEqual(0.65);
    expect(sd.head.metaBelowTitle, '#storeDetailMetaRow 必须在标题下方').toBe(true);
    expect(
      sd.head.chipTopSpread,
      `metaRow chip 顶差 ${sd.head.chipTopSpread}px 必须 ≤ 1（同行横排）`,
    ).toBeLessThanOrEqual(1);
    expect(
      sd.head.chipCount,
      `metaRow 必须 ≥ 2 枚可见 chip（实际 ${sd.head.chipCount}）`,
    ).toBeGreaterThanOrEqual(2);
    expect(sd.pendingPressed, '#btnStoreDetailPending 必须 aria-pressed=true').toBe(true);
    expect(sd.pendingText, `待吃按钮文案（实际 ${sd.pendingText}）`).toContain('已在待吃');
    expect(sd.pendingBg, `待吃按钮背景（实际 ${sd.pendingBg}）`).toBe('rgb(233, 239, 227)');
    expect(sd.pendingColor, `待吃按钮文字色（实际 ${sd.pendingColor}）`).toBe('rgb(31, 77, 64)');
    expect(sd.menuHasSignatureWord, '招牌菜单严禁再渲染「招牌」前缀字样').toBe(false);
    expect(sd.menuSameRow, '菜单第一卡必须可定位 .m4-row（菜名与价格同属一行）').toBe(true);
    expect(
      sd.menuNamePriceCenterDiff,
      `菜名/价格垂直中心差 ${sd.menuNamePriceCenterDiff}px 必须 ≤ 5`,
    ).toBeLessThanOrEqual(5);
    expect(sd.favIconAfter, `收藏激活图标（实际 ${sd.favIconAfter}）`).toBe('heart-filled');
    expect(sd.favColorAfter, `收藏激活色（实际 ${sd.favColorAfter}）必须墨绿非 danger 红`).toBe(
      'rgb(31, 77, 64)',
    );
    expect(sd.favColorAfter, '收藏激活色严禁 danger 红 rgb(180, 83, 60)').not.toBe(
      'rgb(180, 83, 60)',
    );
    expect(
      sd.footBeforeContent,
      `.m4-foot::before content 非 none（实际 ${sd.footBeforeContent}）`,
    ).not.toBe('none');
    expect(
      sd.footBeforeHeight,
      `.m4-foot::before height ${sd.footBeforeHeight}px 必须 ≥ 12`,
    ).toBeGreaterThanOrEqual(12);
    expect(
      sd.footBeforePointer,
      `.m4-foot::before pointer-events（实际 ${sd.footBeforePointer}）`,
    ).toBe('none');
    expect(
      sd.bodyPaddingBottom,
      `.m4-body paddingBottom ${sd.bodyPaddingBottom}px 必须 ≥ 26`,
    ).toBeGreaterThanOrEqual(26);

    // ---- B. 菜谱详情 ----
    const rd = res.recipeDetail;
    expect(rd.head.headExists, '菜谱详情必须渲染 .m4-detail-head').toBe(true);
    expect(
      rd.head.lipBtnCount,
      `菜谱头部 .lip-icon-btn 恰好 3 个（实际 ${rd.head.lipBtnCount}）`,
    ).toBe(3);
    expect(rd.head.hasDeleteBtn, '菜谱详情严禁残留「删除菜谱」按钮').toBe(false);
    expect(rd.head.hasFav, '#btnRecipeDetailFav 必须存在').toBe(true);
    expect(rd.head.hasEdit, '#btnEditRecipeDetail 必须存在').toBe(true);
    expect(
      rd.head.nameWidthRatio,
      `#recipeDetailName 宽度比例 ${rd.head.nameWidthRatio.toFixed(2)} 必须 ≥ 0.65`,
    ).toBeGreaterThanOrEqual(0.65);
    expect(
      rd.head.chipCount,
      `metaRow chip ≥ 3（实际 ${rd.head.chipCount}）`,
    ).toBeGreaterThanOrEqual(3);
    expect(
      rd.head.chipTopSpread,
      `菜谱 metaRow chip 顶差 ${rd.head.chipTopSpread}px 必须 ≤ 1`,
    ).toBeLessThanOrEqual(1);
    expect(rd.ingTexts.join('|'), `配料徽章（实际 ${rd.ingTexts.join('|')}）`).toContain(
      '冰箱没记',
    );
    expect(rd.ingTexts.join('|'), '配料徽章必须含「够用」').toContain('够用');
    expect(rd.ingTexts.join('|'), '配料徽章必须含「充足(200g)」').toContain('充足(200g)');
    expect(rd.ingTexts.join('|'), '配料徽章严禁「未关联库存」').not.toContain('未关联库存');
    expect(rd.ingTexts.join('|'), '配料徽章严禁「充足(2个)」').not.toContain('充足(2个)');
    expect(rd.timerBtnText, `#stepTimerBtn-0 文案（实际 ${rd.timerBtnText}）`).toContain('12 分钟');
    expect(rd.timerBtnText, '步骤计时严禁残留 12:00 格式').not.toContain('12:00');
    expect(rd.formVisible, '点击编辑后 #modalRecipeForm 必须可见').toBe(true);
    expect(rd.deleteVisible, '#recipeFormDeleteBtn 必须最终可见').toBe(true);
    expect(rd.deleteInBody, '#recipeFormDeleteBtn 必须在 .m4-body 内').toBe(true);
    expect(rd.deleteInFootRow, '#recipeFormDeleteBtn 严禁放入 .m4-foot-row').toBe(false);
    expect(rd.footVisibleButtons, `foot 可见按钮恰好 2 个（实际 ${rd.footVisibleButtons}）`).toBe(
      2,
    );
    expect(
      rd.footTopSpread,
      `foot 按钮 top 差 ${rd.footTopSpread}px 必须 ≤ 1.5`,
    ).toBeLessThanOrEqual(1.5);
    expect(rd.footNowrap, 'foot 按钮必须 nowrap').toBe(true);
    expect(rd.footOverflow, 'foot 按钮不得横向溢出').toBe(false);
    expect(rd.timeAlign, `#formRecipeTime textAlign（实际 ${rd.timeAlign}）`).toBe('left');
    expect(rd.deleteBorderColor, `删除按钮边框（实际 ${rd.deleteBorderColor}）必须 danger 红`).toBe(
      'rgb(180, 83, 60)',
    );

    // ---- C. 店铺表单 ----
    const sf = res.storeForm;
    expect(sf.deleteInBody, '#storeFormDeleteBtn 必须在 .m4-body 内').toBe(true);
    expect(sf.deleteInFootRow, '#storeFormDeleteBtn 严禁放入 .m4-foot-row').toBe(false);
    expect(
      sf.footVisibleButtons,
      `店铺 foot 可见按钮恰好 2 个（实际 ${sf.footVisibleButtons}）`,
    ).toBe(2);
    expect(
      sf.footTopSpread,
      `店铺 foot 按钮 top 差 ${sf.footTopSpread}px 必须 ≤ 1.5`,
    ).toBeLessThanOrEqual(1.5);
    expect(sf.priceAlign, `#formStorePrice textAlign（实际 ${sf.priceAlign}）`).toBe('left');

    // ---- D. 干饭打卡 ----
    const mf = res.mealFinish;
    expect(mf.addPhotoText, `#mfAddPhotoBtn 文案（实际 ${mf.addPhotoText}）`).toBe('+ 加照片');
    expect(mf.countHintText, `#mfPhotoCountHint 文案（实际 ${mf.countHintText}）`).toBe('0/6');
    expect(mf.checkWrapText, '扣减勾选区必须含「顺手扣掉冰箱里用掉的食材」').toContain(
      '顺手扣掉冰箱里用掉的食材',
    );
    expect(mf.checkWrapText, '扣减勾选区严禁残留「按合并实扣预览」').not.toContain(
      '按合并实扣预览',
    );
    expect(mf.previewHidden, '#mfDeductPreview 必须非 hidden').toBe(false);
    expect(mf.previewText, '扣减预览必须含「本次预计扣减」').toContain('本次预计扣减');
    expect(mf.previewText, '扣减预览必须含「优先用快到期的」').toContain('优先用快到期的');
    expect(mf.previewText, '扣减预览必须含「用 」').toContain('用 ');
    expect(mf.previewText, '扣减预览必须含「还剩 」').toContain('还剩 ');
    expect(mf.previewText, '扣减预览严禁「→」').not.toContain('→');
    expect(mf.previewText, '扣减预览严禁「FEFO」').not.toContain('FEFO');
  }, 180000);

  it('T-010 AC4 抽屉/转盘/点菜/器物/备料/子页收口', async () => {
    if (!requireRuntime()) return;
    await setDeviceMetrics(360, 800, true, 2);
    await navigate(baseUrl);
    await installM4RemoteStubs();

    interface T010Ac4Result {
      drawer: {
        justifyContent: string;
        itemHeight: number;
        itemBg: string;
        itemColor: string;
        groups: number;
        items: number;
      };
      wheel: {
        goAbsent: boolean;
        stageHeight: number;
        beforeContent: string;
        afterContent: string;
        beforeHeight: number;
        afterHeight: number;
        spinVisible: boolean;
        spinText: string;
        spinBottom: number;
        dockTop: number;
        badges: string[];
        headerText: string;
        modeStatusSrOnly: boolean;
        quickHeight: number;
      };
      order: {
        rowGap: string;
        colGap: string;
        cardMarginBottom: string;
        toolChipText: string;
        toolChipClass: string;
        toolChipBg: string;
        expChipText: string;
        seamSelectedBg: string;
        seamSelectedColor: string;
        seamUnselectedBg: string;
      };
      stores: {
        metaContainsHours: boolean;
        stHoursDisplay: string;
        hoursText: string;
        avoidText: string;
        avoidBorder: string;
        avoidBg: string;
        avoidMarginTop: string;
        takeoutHasNav: boolean;
        dineNavText: string;
        dineNavBg: string;
        dineNavBorder: string;
      };
      fridge: {
        statLabels: string[];
        expNumColor: string;
        depNumColor: string;
        activeExpNumColor: string;
        bannerText: string;
        bannerWhiteSpace: string;
        bannerClamp: string;
        actionText: string;
        actionBg: string;
        zeroClassCount: number;
        maskImage: string;
        nameChipGap: number;
      };
      tools: {
        ownedBorder: string;
        ownedBg: string;
        ownedChipText: string;
        ownedChipBorder: string;
        missingChipText: string;
      };
      shopping: {
        importText: string;
        importPrimary: boolean;
        importBg: string;
        clearText: string;
        clearBg: string;
        listHasManual: boolean;
        dailyQtyText: string;
        dailySourceText: string;
        editBtnCount: number;
        delBtnCount: number;
        formOpened: boolean;
      };
      settings: {
        appearanceVisible: boolean;
        addDinerHidden: boolean;
        pinDesc: string;
        pinBorder: string;
        pinShadow: string;
        pinBg: string;
        pinHeight: number;
        aiHintText: string;
        inlineIconWidth: number;
      };
      diners: {
        appearanceHidden: boolean;
        addDinerVisible: boolean;
        addDinerInHdr: boolean;
        helperText: string;
      };
      ai: {
        welcomeExists: boolean;
        welcomePaddingTop: number;
        welcomeMarginTop: string;
        emptyOpacity: number;
        typedOpacity: number;
        clearedOpacity: number;
      };
      stats: {
        rankCount: number;
        fill0Bg: string;
        fill0Opacity: string;
        fill1Bg: string;
        fill1Opacity: string;
        fill2Bg: string;
        fill0Width: string;
        fill1Width: string;
        trackBg: string;
        weekBeforeContent: string;
        weekBeforeHeight: number;
        hasUntriedTitle: boolean;
      };
    }

    const res = await chrome!.ws.evaluate<T010Ac4Result>(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const svc = window.BentoService;
        window.setAppTheme('light');
        const originalFetch = window.fetch;
        window.fetch = (input, init) => {
          const url = typeof input === 'string' ? input : String(input?.url || '');
          if (url.includes('/api/v1/diners')) {
            return Promise.resolve(
              new Response(JSON.stringify({ success: true, data: { items: [], total: 0, page: 1, pageSize: 100, totalPages: 1 } }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              }),
            );
          }
          return originalFetch.call(window, input, init);
        };
        await window.DafanDinerAdapter?.loadActiveDiners?.().catch(() => undefined);
        window.fetch = originalFetch;

        // ---- 1. 抽屉 ----
        const drawerSections = document.querySelector('.drawer-sections');
        const drawerItem = document.querySelector('.drawer-item');
        const drawer = {
          justifyContent: drawerSections ? getComputedStyle(drawerSections).justifyContent : '',
          itemHeight: drawerItem ? drawerItem.getBoundingClientRect().height : 0,
          itemBg: drawerItem ? getComputedStyle(drawerItem).backgroundColor : '',
          itemColor: drawerItem ? getComputedStyle(drawerItem).color : '',
          groups: document.querySelectorAll('.drawer-group').length,
          items: document.querySelectorAll('.drawer-item').length,
        };

        // ---- 种子数据 ----
        svc.pantry.data = [
          { id: 't10-p1', name: '鲜褐菇', category: '蔬菜', stock: 2, unit: '个', unitKey: 'PIECE', expireDaysLeft: 1, version: 1 },
          { id: 't10-p2', name: '谷饲牛腩', category: '肉禽', stock: 200, unit: 'g', unitKey: 'GRAM', expireDaysLeft: 2, version: 1 },
        ];
        svc.tools.data = [
          { id: 't10-tool-owned', name: '铸铁锅', icon: '🍲', status: 'OWNED' },
          { id: 't10-tool-missing', name: '空气炸锅', icon: '♨', status: 'MISSING' },
        ];
        svc.recipes.data = [
          { id: 't10-r-tool', name: '空气炸鸡翅', icon: '🍗', category: '快手家常', cookTimeMinutes: 20, favorite: false, ingredients: [], steps: [], tools: [{ name: '空气炸锅' }] },
          { id: 't10-r-exp', name: '鲜菇炒肉', icon: '🥘', category: '快手家常', cookTimeMinutes: 15, favorite: false, ingredients: [{ ingredientId: 't10-p1', name: '鲜褐菇', quantity: 1, unit: 'PIECE', amount: '1个' }], steps: [], tools: [] },
        ];
        svc.stores.data = [
          { id: 't10-s-tk', name: '巷口外卖铺', category: '特色正餐', price: 46, rating: 4.8, hours: '09:00-22:00', supportsTakeout: true, supportsDineIn: false, notes: '汤底每日现熬', menuItems: [{ name: '烧鹅饭', price: 32, isSignature: true }], favorite: false },
          { id: 't10-s-di', name: '陈记深井烧腊铺', category: '粤式烧腊', price: 58, supportsTakeout: false, supportsDineIn: true, address: '深井老街88号', menuItems: [{ name: '烧鹅', price: 58, isSignature: true }], favorite: false },
        ];
        svc.plans.data = [
          { id: 't10-plan', date: '9999-12-31', slot: '自由', isFreePending: true, isCompleted: false, planItems: [
            { itemType: 'RECIPE', recipeId: 't10-r-tool', title: '空气炸鸡翅' },
            { itemType: 'STORE', storeId: 't10-s-tk', channel: 'TAKEOUT', title: '巷口外卖铺' },
          ] },
        ];
        svc.shopping.data = [
          { id: 'sh-gap', name: '安格斯牛腩', amount: '500g', category: '肉禽', isChecked: true, sourceType: 'PLAN', source: '待吃餐单缺料', userOverride: true },
          { id: 'sh-daily', name: '厨房纸', amount: '2包', category: '其他', isChecked: false, sourceType: 'MANUAL', source: '手动备忘', userOverride: false },
        ];

        // ---- 2. 随机转盘 ----
        window.switchPage('wheel');
        await wait(420);
        document.getElementById('btnWheelMode-cook')?.click();
        await wait(420);
        const wheelStage = document.getElementById('wheelStage');
        const stageBefore = wheelStage ? getComputedStyle(wheelStage, '::before') : null;
        const stageAfter = wheelStage ? getComputedStyle(wheelStage, '::after') : null;
        const spinBtn = document.getElementById('btnSpinBottom');
        const dock = document.querySelector('.mobile-floating-dock');
        const wheelQuick = document.getElementById('btnWheelFavOnly');
        const wheel = {
          goAbsent: !document.getElementById('wheelGoBtn'),
          stageHeight: wheelStage ? wheelStage.getBoundingClientRect().height : 0,
          beforeContent: stageBefore ? stageBefore.content : '',
          afterContent: stageAfter ? stageAfter.content : '',
          beforeHeight: stageBefore ? Number.parseFloat(stageBefore.height) || 0 : 0,
          afterHeight: stageAfter ? Number.parseFloat(stageAfter.height) || 0 : 0,
          spinVisible: !!spinBtn && spinBtn.getBoundingClientRect().height > 0,
          spinText: (spinBtn?.textContent || '').trim(),
          spinBottom: spinBtn ? spinBtn.getBoundingClientRect().bottom : 9999,
          dockTop: dock ? dock.getBoundingClientRect().top : -1,
          badges: Array.from(document.querySelectorAll('#wheelRotor .wl-card-badge')).map((b) => (b.textContent || '').trim()),
          headerText: (document.querySelector('#page-wheel .m5-page-sub')?.textContent || '').replace(/\\s+/g, ' ').trim(),
          modeStatusSrOnly: document.getElementById('wheelModeStatus')?.classList.contains('sr-only') || false,
          quickHeight: wheelQuick ? wheelQuick.getBoundingClientRect().height : 0,
        };

        // ---- 3. 点菜页 ----
        window.switchPage('order');
        await wait(420);
        const grid = document.getElementById('recipesCardGrid');
        const gridStyle = grid ? getComputedStyle(grid) : null;
        const cards = Array.from(document.querySelectorAll('#recipesCardGrid .album-card'));
        const toolCard = cards.find((c) => (c.textContent || '').includes('空气炸鸡翅'));
        const expCard = cards.find((c) => (c.textContent || '').includes('鲜菇炒肉'));
        const toolChip = toolCard ? toolCard.querySelector('.album-status-chip') : null;
        const expChip = expCard ? expCard.querySelector('.album-status-chip') : null;
        const seamSelected = document.querySelector('#recipesCardGrid .album-seam-add.in-meal');
        const seamUnselected = document.querySelector('#recipesCardGrid .album-seam-add:not(.in-meal)');
        const order = {
          rowGap: gridStyle ? gridStyle.rowGap : '',
          colGap: gridStyle ? gridStyle.columnGap : '',
          cardMarginBottom: cards[0] ? getComputedStyle(cards[0]).marginBottom : '',
          toolChipText: toolChip ? (toolChip.textContent || '').trim() : '',
          toolChipClass: toolChip ? String(toolChip.className || '') : '',
          toolChipBg: toolChip ? getComputedStyle(toolChip).backgroundColor : '',
          expChipText: expChip ? (expChip.textContent || '').trim() : '',
          seamSelectedBg: seamSelected ? getComputedStyle(seamSelected).backgroundColor : '',
          seamSelectedColor: seamSelected ? getComputedStyle(seamSelected).color : '',
          seamUnselectedBg: seamUnselected ? getComputedStyle(seamUnselected).backgroundColor : '',
        };

        window.setOrderSegment('takeout');
        await wait(320);
        const takeoutCard = document.querySelector('#storeCardGrid .store-ticket');
        const stMeta = takeoutCard ? takeoutCard.querySelector('.st-meta') : null;
        const stHours = takeoutCard ? takeoutCard.querySelector('.st-hours') : null;
        const stHoursText = takeoutCard ? takeoutCard.querySelector('.st-hours-text') : null;
        const avoid = takeoutCard ? takeoutCard.querySelector('.avoid-line') : null;
        const takeoutInfo = {
          metaContainsHours: !!(stMeta && stHours && stMeta.contains(stHours)),
          stHoursDisplay: stHours ? getComputedStyle(stHours).display : '',
          hoursText: stHoursText ? (stHoursText.textContent || '').trim() : '',
          avoidText: avoid ? (avoid.textContent || '').trim() : '',
          avoidBorder: avoid ? getComputedStyle(avoid).borderTopStyle : '',
          avoidBg: avoid ? getComputedStyle(avoid).backgroundColor : '',
          avoidMarginTop: avoid ? getComputedStyle(avoid).marginTop : '',
          takeoutHasNav: !!(takeoutCard && takeoutCard.querySelector('.st-nav-btn')),
        };
        window.setOrderSegment('dinein');
        await wait(320);
        const dineCard = document.querySelector('#storeCardGrid .store-ticket');
        const dineNav = dineCard ? dineCard.querySelector('.st-nav-btn') : null;
        const stores = {
          ...takeoutInfo,
          dineNavText: dineNav ? (dineNav.textContent || '').trim() : '',
          dineNavBg: dineNav ? getComputedStyle(dineNav).backgroundColor : '',
          dineNavBorder: dineNav ? getComputedStyle(dineNav).borderTopWidth : '',
        };

        // ---- 4. 冰箱 ----
        window.switchPage('utensils');
        window.setUtensilsSegment('fridge');
        await wait(380);
        const statLabels = Array.from(document.querySelectorAll('#fridgeStatGrid .fsc-lbl')).map((el) => (el.textContent || '').trim());
        const expNum = document.querySelector('#fridgeStat-expiring .fsc-num');
        const depNum = document.querySelector('#fridgeStat-depleted .fsc-num');
        const expNumColor = expNum ? getComputedStyle(expNum).color : '';
        const depNumColor = depNum ? getComputedStyle(depNum).color : '';
        document.getElementById('fridgeStat-expiring')?.click();
        await wait(180);
        const activeExpNum = document.querySelector('#fridgeStat-expiring .fsc-num');
        const activeExpNumColor = activeExpNum ? getComputedStyle(activeExpNum).color : '';
        document.getElementById('fridgeStat-expiring')?.click();
        await wait(140);
        const bannerTextEl = document.getElementById('fridgeExpiringBannerText');
        const fridgeAction = document.getElementById('fridgeExpiringActionBtn');
        const filterTrack = document.getElementById('inventoryFilterGroup');
        const expPantryCard = document.querySelector('#inventoryCardGrid [data-pantry-id="t10-p1"]');
        const expTitle = expPantryCard ? expPantryCard.querySelector('.m5-row-title') : null;
        const expChipEl = expPantryCard ? expPantryCard.querySelector('.m5-state-chip') : null;
        const fridge = {
          statLabels,
          expNumColor,
          depNumColor,
          activeExpNumColor,
          bannerText: bannerTextEl ? (bannerTextEl.textContent || '').replace(/\\s+/g, ' ').trim() : '',
          bannerWhiteSpace: bannerTextEl ? getComputedStyle(bannerTextEl).whiteSpace : '',
          bannerClamp: bannerTextEl ? getComputedStyle(bannerTextEl).webkitLineClamp : '',
          actionText: fridgeAction ? (fridgeAction.textContent || '').trim() : '',
          actionBg: fridgeAction ? getComputedStyle(fridgeAction).backgroundColor : '',
          zeroClassCount: document.querySelectorAll('#inventoryFilterGroup .m5-chip.is-zero').length,
          maskImage: filterTrack
            ? getComputedStyle(filterTrack).maskImage || getComputedStyle(filterTrack).webkitMaskImage
            : '',
          nameChipGap: expTitle && expChipEl
            ? Math.round((expChipEl.getBoundingClientRect().left - expTitle.getBoundingClientRect().right) * 10) / 10
            : -999,
        };

        // ---- 5. 厨具墙 ----
        window.setUtensilsSegment('tools');
        await wait(320);
        const ownedTile = document.querySelector('#toolsCardGrid .tool-tile.owned');
        const missingTile = document.querySelector('#toolsCardGrid .tool-tile.unowned');
        const ownedChip = ownedTile ? ownedTile.querySelector('.m5-state-chip') : null;
        const missingChip = missingTile ? missingTile.querySelector('.m5-state-chip') : null;
        const tools = {
          ownedBorder: ownedTile ? getComputedStyle(ownedTile).borderTopColor : '',
          ownedBg: ownedTile ? getComputedStyle(ownedTile).backgroundColor : '',
          ownedChipText: ownedChip ? (ownedChip.textContent || '').trim() : '',
          ownedChipBorder: ownedChip ? getComputedStyle(ownedChip).borderTopColor : '',
          missingChipText: missingChip ? (missingChip.textContent || '').trim() : '',
        };

        // ---- 6. 备料清单 ----
        window.switchPage('shopping');
        await wait(380);
        const importBtn = document.getElementById('btnShoppingImport');
        const clearBtn = document.getElementById('btnShoppingClear');
        const shopCards = Array.from(document.querySelectorAll('#shoppingListContainer .m5-shop-card'));
        const dailyCard = shopCards.find((c) => (c.textContent || '').includes('厨房纸')) || null;
        const dailyQty = dailyCard ? dailyCard.querySelector('.m5-shop-qty') : null;
        const dailySource = dailyCard ? dailyCard.querySelector('.m5-shop-source') : null;
        const shopping = {
          importText: (importBtn?.textContent || '').trim(),
          importPrimary: importBtn?.classList.contains('is-primary') || false,
          importBg: importBtn ? getComputedStyle(importBtn).backgroundColor : '',
          clearText: (clearBtn?.textContent || '').trim(),
          clearBg: clearBtn ? getComputedStyle(clearBtn).backgroundColor : '',
          listHasManual: (document.getElementById('shoppingListContainer')?.textContent || '').includes('手动备忘'),
          dailyQtyText: dailyQty ? (dailyQty.textContent || '').replace(/\\s+/g, ' ').trim() : '',
          dailySourceText: dailySource ? (dailySource.textContent || '').trim() : '',
          editBtnCount: document.querySelectorAll('#shoppingListContainer button[aria-label="编辑该采购项"]').length,
          delBtnCount: document.querySelectorAll('#shoppingListContainer button[aria-label="删除该采购项"]').length,
          formOpened: false,
        };
        dailyCard?.querySelector('.m5-row-title')?.click();
        await wait(320);
        shopping.formOpened = !document.getElementById('modalShoppingForm')?.classList.contains('hidden');
        window.BentoModal.closeAll();
        await wait(200);

        // ---- 7. 设置 / 饭友 ----
        window.switchPage('settings');
        await wait(380);
        const appearance = document.getElementById('settingsAppearanceCard');
        const addDinerBtn = document.getElementById('btnAddDiner');
        const pinDescEl = document.getElementById('google2PinDescription');
        const pinStatusEl = document.getElementById('google2PinStatus');
        const pinStyle = pinStatusEl ? getComputedStyle(pinStatusEl) : null;
        const aiHint = document.querySelector('.settings-ai-hint');
        const inlineIcon = document.querySelector('#page-settings .settings-inline-icon');
        const settings = {
          appearanceVisible: !!appearance && !appearance.classList.contains('settings-subpage-hidden') && appearance.getBoundingClientRect().height > 0,
          addDinerHidden: !!addDinerBtn && addDinerBtn.classList.contains('hidden'),
          pinDesc: pinDescEl ? (pinDescEl.textContent || '').trim() : '',
          pinBorder: pinStyle ? pinStyle.borderTopStyle : '',
          pinShadow: pinStyle ? pinStyle.boxShadow : '',
          pinBg: pinStyle ? pinStyle.backgroundColor : '',
          pinHeight: pinStatusEl ? pinStatusEl.getBoundingClientRect().height : 0,
          aiHintText: aiHint ? (aiHint.textContent || '').trim() : '',
          inlineIconWidth: inlineIcon ? inlineIcon.getBoundingClientRect().width : 0,
        };
        window.switchPage('diners');
        await wait(380);
        const appearanceDiners = document.getElementById('settingsAppearanceCard');
        const addDinerDiners = document.getElementById('btnAddDiner');
        const diners = {
          appearanceHidden: !!appearanceDiners && appearanceDiners.classList.contains('settings-subpage-hidden'),
          addDinerVisible: !!addDinerDiners && !addDinerDiners.classList.contains('hidden') && addDinerDiners.getBoundingClientRect().width > 0,
          addDinerInHdr: !!addDinerDiners && !!addDinerDiners.closest('.page-hdr'),
          helperText: (document.querySelector('.diners-board-head')?.textContent || '').trim(),
        };

        // ---- 8. 厨房小搭 ----
        window.switchPage('ai');
        await wait(400);
        for (let i = 0; i < 15 && !document.querySelector('#aiMessages .ai-welcome'); i += 1) {
          await wait(100);
        }
        const welcome = document.querySelector('#aiMessages .ai-welcome');
        const welcomeStyle = welcome ? getComputedStyle(welcome) : null;
        const aiInput = document.getElementById('aiInput');
        const aiSend = document.getElementById('aiSendBtn');
        const readSendOpacity = () => (aiSend ? Number.parseFloat(getComputedStyle(aiSend).opacity) || 0 : -1);
        const emptyOpacity = readSendOpacity();
        if (aiInput) {
          aiInput.value = '今晚吃什么';
          aiInput.dispatchEvent(new Event('input', { bubbles: true }));
        }
        await wait(260);
        const typedOpacity = readSendOpacity();
        if (aiInput) {
          aiInput.value = '';
          aiInput.dispatchEvent(new Event('input', { bubbles: true }));
        }
        await wait(260);
        const clearedOpacity = readSendOpacity();
        const ai = {
          welcomeExists: !!welcome,
          welcomePaddingTop: welcomeStyle ? Number.parseFloat(welcomeStyle.paddingTop) || 0 : 0,
          welcomeMarginTop: welcomeStyle ? welcomeStyle.marginTop : '',
          emptyOpacity,
          typedOpacity,
          clearedOpacity,
        };

        // ---- 9. 美味统计并列第一 ----
        window.switchPage('stats');
        await wait(320);
        if (window.DafanStatsAdapter && typeof window.DafanStatsAdapter.applyDto === 'function') {
          window.DafanStatsAdapter.applyDto({
            homeCookCount: 3,
            eatOutCount: 2,
            totalMeals: 5,
            triedRecipeCount: 1,
            triedStoreCount: 1,
            weekBars: [
              { label: '周一', total: 2, isToday: false },
              { label: '周二', total: 1, isToday: false },
              { label: '周三', total: 0, isToday: false },
              { label: '周四', total: 0, isToday: false },
              { label: '周五', total: 0, isToday: false },
              { label: '周六', total: 0, isToday: false },
              { label: '周日', total: 0, isToday: true },
            ],
            topRecipes: [
              { name: '番茄炒蛋', count: 3 },
              { name: '红烧肉', count: 3 },
              { name: '清蒸鱼', count: 1 },
            ],
            topStores: [],
            untriedRecipes: [],
            untriedStores: [],
            favoriteRecipeCount: 1,
            favoriteStoreCount: 1,
            favoriteTotalCount: 2,
            photoRecordCount: 0,
          });
          await wait(160);
        }
        const rankFills = Array.from(document.querySelectorAll('#tasteStatsRankList .stats-rank-fill'));
        const rankTracks = Array.from(document.querySelectorAll('#tasteStatsRankList .stats-rank-track'));
        const weekCol = document.querySelector('#tasteStatsWeekBars .stats-week-col');
        const weekBefore = weekCol ? getComputedStyle(weekCol, '::before') : null;
        const readFill = (el) => ({
          bg: el ? getComputedStyle(el).backgroundColor : '',
          opacity: el ? getComputedStyle(el).opacity : '',
          width: el ? el.style.width : '',
        });
        const f0 = readFill(rankFills[0]);
        const f1 = readFill(rankFills[1]);
        const f2 = readFill(rankFills[2]);
        const stats = {
          rankCount: rankFills.length,
          fill0Bg: f0.bg,
          fill0Opacity: f0.opacity,
          fill1Bg: f1.bg,
          fill1Opacity: f1.opacity,
          fill2Bg: f2.bg,
          fill0Width: f0.width,
          fill1Width: f1.width,
          trackBg: rankTracks[0] ? getComputedStyle(rankTracks[0]).backgroundColor : '',
          weekBeforeContent: weekBefore ? weekBefore.content : '',
          weekBeforeHeight: weekBefore ? Number.parseFloat(weekBefore.height) || 0 : 0,
          hasUntriedTitle: (document.getElementById('page-stats')?.textContent || '').includes('收藏还没吃过'),
        };

        return { drawer, wheel, order, stores, fridge, tools, shopping, settings, diners, ai, stats };
      })()`);

    console.info(`[chromium-safe-area] T-010 AC4 实际值 ${JSON.stringify(res)}`);

    // ---- 抽屉 ----
    expect(
      res.drawer.justifyContent,
      `抽屉不得再用 space-evenly（实际 ${res.drawer.justifyContent}）`,
    ).not.toBe('space-evenly');
    expect(
      ['flex-start', 'flow-start', 'start', 'normal'].includes(res.drawer.justifyContent),
      `抽屉应自然靠上堆叠（实际 ${res.drawer.justifyContent}）`,
    ).toBe(true);
    expect(
      res.drawer.itemHeight,
      `抽屉项高度 ${res.drawer.itemHeight}px 须约 46`,
    ).toBeGreaterThanOrEqual(45);
    expect(
      res.drawer.itemHeight,
      `抽屉项高度 ${res.drawer.itemHeight}px 不得超过 47`,
    ).toBeLessThanOrEqual(47);
    expect(res.drawer.itemBg, `抽屉项卡片白底（实际 ${res.drawer.itemBg}）`).toBe(
      'rgb(255, 255, 255)',
    );
    expect(res.drawer.itemColor, `抽屉项墨色文字（实际 ${res.drawer.itemColor}）`).toBe(
      'rgb(46, 36, 24)',
    );
    expect(res.drawer.groups, '抽屉恰好 2 个分组').toBe(2);
    expect(res.drawer.items, '抽屉恰好 6 个入口').toBe(6);

    // ---- 转盘 ----
    expect(res.wheel.goAbsent, '#wheelGoBtn 必须已从页面移除').toBe(true);
    expect(
      res.wheel.stageHeight,
      `转盘舞台高度 ${res.wheel.stageHeight}px 须 ≥ 340（已放大）`,
    ).toBeGreaterThanOrEqual(340);
    expect(res.wheel.beforeContent, '舞台顶部渐隐遮罩必须存在').not.toBe('none');
    expect(res.wheel.afterContent, '舞台底部渐隐遮罩必须存在').not.toBe('none');
    expect(
      res.wheel.beforeHeight,
      `顶部遮罩高度 ${res.wheel.beforeHeight}px`,
    ).toBeGreaterThanOrEqual(24);
    expect(res.wheel.afterHeight, `底部遮罩高度 ${res.wheel.afterHeight}px`).toBeGreaterThanOrEqual(
      24,
    );
    expect(res.wheel.spinVisible, '#btnSpinBottom 必须可见').toBe(true);
    expect(res.wheel.spinText, '#btnSpinBottom 文案').toBe('开始推荐');
    expect(
      res.wheel.spinBottom,
      `底键 bottom=${res.wheel.spinBottom} 不得压住底栏 top=${res.wheel.dockTop}`,
    ).toBeLessThanOrEqual(res.wheel.dockTop + 0.5);
    expect(res.wheel.badges.length, '转盘应渲染候选卡片').toBeGreaterThanOrEqual(1);
    expect(
      res.wheel.badges.join('|'),
      `转盘渠道标（实际 ${res.wheel.badges.join('|')}）`,
    ).toContain('在家做');
    expect(res.wheel.badges.join('|'), '转盘渠道标严禁残留「自烹」').not.toContain('自烹');
    expect(res.wheel.modeStatusSrOnly, '#wheelModeStatus 调试文案须 sr-only 隐藏').toBe(true);
    expect(res.wheel.headerText, `页头副标题（实际 ${res.wheel.headerText}）`).toContain('道可选');
    expect(res.wheel.headerText, '页头副标题严禁残留「全部混抽」可见文案').not.toContain(
      '全部混抽',
    );
    expect(
      res.wheel.quickHeight,
      `快捷筛选按钮高度 ${res.wheel.quickHeight}px 应压缩到 26px 左右`,
    ).toBeLessThanOrEqual(27);

    // ---- 点菜 ----
    expect(res.order.rowGap, `菜谱网格行距（实际 ${res.order.rowGap}）`).toBe('12px');
    expect(res.order.colGap, `菜谱网格列距（实际 ${res.order.colGap}）`).toBe('12px');
    expect(
      res.order.cardMarginBottom,
      `菜谱卡 margin-bottom（实际 ${res.order.cardMarginBottom}）`,
    ).toBe('0px');
    expect(res.order.toolChipText, `缺厨具徽标（实际 ${res.order.toolChipText}）`).toContain(
      '缺空气炸锅',
    );
    expect(res.order.toolChipClass, '缺厨具徽标禁止使用 m4-chip-danger').not.toContain(
      'm4-chip-danger',
    );
    expect(res.order.toolChipClass, '缺厨具徽标使用温和米色标签类').toContain(
      'album-status-chip-tool',
    );
    expect(res.order.expChipText, `临期徽标（实际 ${res.order.expChipText}）`).toBe('用掉鲜褐菇');
    expect(
      res.order.seamSelectedBg,
      `已选态加菜钮应为实心森林绿（实际 ${res.order.seamSelectedBg}）`,
    ).toBe('rgb(31, 77, 64)');
    expect(
      res.order.seamSelectedColor,
      `已选态加菜钮图标色（实际 ${res.order.seamSelectedColor}）`,
    ).toBe('rgb(255, 255, 255)');
    expect(
      res.order.seamUnselectedBg,
      `未选态加菜钮应为白底次级（实际 ${res.order.seamUnselectedBg}）`,
    ).toBe('rgb(255, 255, 255)');
    expect(res.stores.metaContainsHours, '营业时间必须并入 .st-meta 第一行').toBe(true);
    expect(res.stores.stHoursDisplay, '.st-hours 需 inline-flex 与首行同排').toBe('inline-flex');
    expect(res.stores.hoursText, '营业时间文本').toBe('09:00-22:00');
    expect(res.stores.avoidText, `备注条（实际 ${res.stores.avoidText}）`).toBe(
      '备注：汤底每日现熬',
    );
    expect(res.stores.avoidBorder, '备注条应去掉边框').toBe('none');
    expect(res.stores.avoidBg, '备注条应去掉按钮感底色').toBe('rgba(0, 0, 0, 0)');
    expect(res.stores.avoidMarginTop, '菜品胶囊与备注条间距 8px').toBe('8px');
    expect(res.stores.takeoutHasNav, '外卖卡不得出现导航按钮').toBe(false);
    expect(res.stores.dineNavText, '堂食导航按钮文案').toBe('导航');
    expect(res.stores.dineNavBg, `堂食导航按钮应为白底（实际 ${res.stores.dineNavBg}）`).toBe(
      'rgb(255, 255, 255)',
    );
    expect(
      Number.parseFloat(res.stores.dineNavBorder) || 0,
      `堂食导航按钮描边（实际 ${res.stores.dineNavBorder}）`,
    ).toBeGreaterThanOrEqual(1);

    // ---- 冰箱 ----
    expect(
      res.fridge.statLabels,
      `冰箱统计标签（实际 ${res.fridge.statLabels.join('/')}）`,
    ).toContain('快到期');
    expect(res.fridge.statLabels.join('|'), '冰箱统计第三卡应为「已用完」').toContain('已用完');
    expect(res.fridge.expNumColor, '临期统计数字色应为琥珀').toBe('rgb(154, 90, 18)');
    expect(res.fridge.depNumColor, '已用完统计数字色应为灰').toBe('rgb(130, 120, 104)');
    expect(res.fridge.activeExpNumColor, '选中临期统计时数字保持森林绿').toBe('rgb(31, 77, 64)');
    expect(res.fridge.bannerText, `临期横幅（实际 ${res.fridge.bannerText}）`).toContain('鲜褐菇');
    expect(res.fridge.bannerText, '临期横幅不得截掉第二样食材').toContain('谷饲牛腩');
    expect(res.fridge.bannerText, '临期横幅去半角括号').not.toContain('(');
    expect(res.fridge.bannerWhiteSpace, '临期横幅允许换行').toBe('normal');
    expect(res.fridge.bannerClamp, '临期横幅最多两行').toBe('2');
    expect(res.fridge.actionText, '临期横幅按钮文案').toBe('去吃掉 →');
    expect(res.fridge.actionBg, `临期横幅按钮实心墨绿（实际 ${res.fridge.actionBg}）`).toBe(
      'rgb(31, 77, 64)',
    );
    expect(res.fridge.zeroClassCount, '数量为 0 的分类应标记 is-zero').toBeGreaterThanOrEqual(4);
    expect(res.fridge.maskImage, `分类条右侧渐隐 mask（实际 ${res.fridge.maskImage}）`).toContain(
      'linear-gradient',
    );
    expect(
      res.fridge.nameChipGap,
      `「剩 X 天」应紧跟食材名（实际间距 ${res.fridge.nameChipGap}px）`,
    ).toBeLessThanOrEqual(12);
    expect(res.fridge.nameChipGap, '「剩 X 天」间距不得为负').toBeGreaterThanOrEqual(0);

    // ---- 厨具墙 ----
    expect(
      res.tools.ownedBorder,
      `厨房已有卡描边应为柔和 border（实际 ${res.tools.ownedBorder}）`,
    ).not.toBe('rgb(31, 77, 64)');
    expect(res.tools.ownedBg, `厨房已有卡柔底（实际 ${res.tools.ownedBg}）`).toBe(
      'rgb(233, 239, 227)',
    );
    expect(res.tools.ownedChipText, '厨房已有文案保留').toContain('厨房已有');
    expect(res.tools.ownedChipBorder, '工具状态胶囊应为无边框柔底').toBe('rgba(0, 0, 0, 0)');
    expect(res.tools.missingChipText, '待添置文案保留').toContain('待添置');

    // ---- 备料 ----
    expect(res.shopping.importText, '批量导入按钮文案').toBe('买完了，放进冰箱 (1)');
    expect(res.shopping.importPrimary, '勾选后导入钮为浅绿主操作').toBe(true);
    expect(res.shopping.importBg, `导入钮浅绿底（实际 ${res.shopping.importBg}）`).toBe(
      'rgb(233, 239, 227)',
    );
    expect(res.shopping.clearText, '清理按钮文案').toBe('清理已购');
    expect(res.shopping.clearBg, `清理按钮降级为透明轻量按钮（实际 ${res.shopping.clearBg}）`).toBe(
      'rgba(0, 0, 0, 0)',
    );
    expect(res.shopping.listHasManual, '备料副标题必须隐藏「手动备忘」').toBe(false);
    expect(
      res.shopping.dailyQtyText,
      `需补数量靠右展示（实际 ${res.shopping.dailyQtyText}）`,
    ).toContain('需补 2包');
    expect(res.shopping.dailySourceText, '手动备忘项左侧不应再显示来源').toBe('');
    expect(res.shopping.editBtnCount, '备料行内不得再残留铅笔编辑圆钮').toBe(0);
    expect(res.shopping.delBtnCount, '行尾删除钮保留').toBeGreaterThanOrEqual(1);
    expect(res.shopping.formOpened, '点击整行仍应打开采购编辑表单').toBe(true);

    // ---- 设置 / 饭友 ----
    expect(res.settings.appearanceVisible, '总设置视图仍显示外观与口味卡').toBe(true);
    expect(res.settings.addDinerHidden, '总设置视图隐藏新增饭友按钮').toBe(true);
    expect(res.settings.pinDesc, 'PIN 描述文案').toBe('启用后每次打开本应用需验证本地 PIN');
    expect(res.settings.pinBorder, 'PIN 状态去除边框').toBe('none');
    expect(res.settings.pinShadow, 'PIN 状态去除台阶阴影').toBe('none');
    expect(res.settings.pinBg, 'PIN 状态透明背景').toBe('rgba(0, 0, 0, 0)');
    expect(
      res.settings.pinHeight,
      `PIN 状态高度 ${res.settings.pinHeight}px 须 >20`,
    ).toBeGreaterThan(20);
    expect(res.settings.aiHintText, 'AI 密钥副文案应口语化展示').not.toBe('');
    expect(
      res.settings.inlineIconWidth,
      `设置子项图标盒宽度 ${res.settings.inlineIconWidth}px 应统一约 22px`,
    ).toBeGreaterThanOrEqual(21);
    expect(res.settings.inlineIconWidth, '设置子项图标盒宽度不得超过 23px').toBeLessThanOrEqual(23);
    expect(res.diners.appearanceHidden, '饭友与忌口视图不得误露出外观卡').toBe(true);
    expect(res.diners.addDinerVisible, '饭友视图应显示新增饭友').toBe(true);
    expect(res.diners.addDinerInHdr, '新增饭友应位于顶栏右侧').toBe(true);
    expect(res.diners.helperText, '饭友 helper 使用「」引号').toContain('「一起吃饭」');
    expect(res.diners.helperText, '饭友 helper 不得残留弯引号').not.toContain('“');
    expect(res.diners.helperText, '饭友 helper 仍须含一起吃饭').toContain('一起吃饭');

    // ---- 厨房小搭 ----
    expect(res.ai.welcomeExists, '空态欢迎区应存在').toBe(true);
    expect(
      res.ai.welcomePaddingTop,
      `空态上移 1/3 的顶部留白 ${res.ai.welcomePaddingTop}px`,
    ).toBeGreaterThanOrEqual(40);
    expect(res.ai.welcomeMarginTop, '空态不得再使用 auto 垂直居中').not.toBe('auto');
    expect(res.ai.emptyOpacity, `空输入发送键半透明（实际 ${res.ai.emptyOpacity}）`).toBeCloseTo(
      0.42,
      1,
    );
    expect(
      res.ai.typedOpacity,
      `有输入发送键恢复不透明（实际 ${res.ai.typedOpacity}）`,
    ).toBeCloseTo(1, 1);
    expect(
      res.ai.clearedOpacity,
      `清空后发送键回半透明（实际 ${res.ai.clearedOpacity}）`,
    ).toBeCloseTo(0.42, 1);

    // ---- 美味统计并列第一 ----
    expect(res.stats.rankCount, '排行条应有 3 根').toBe(3);
    expect(res.stats.fill0Bg, `第一名色（实际 ${res.stats.fill0Bg}）`).toBe('rgb(31, 77, 64)');
    expect(res.stats.fill1Bg, `并列第一应同色（实际 ${res.stats.fill1Bg}）`).toBe(
      res.stats.fill0Bg,
    );
    expect(res.stats.fill0Opacity, '第一名 opacity').toBe('1');
    expect(res.stats.fill1Opacity, '并列第一 opacity').toBe('1');
    expect(
      res.stats.fill0Width,
      `并列第一等宽（${res.stats.fill0Width} vs ${res.stats.fill1Width}）`,
    ).toBe(res.stats.fill1Width);
    expect(res.stats.fill2Bg, '第三名仍使用次级 leaf 色').not.toBe(res.stats.fill0Bg);
    expect(res.stats.trackBg, `排行底轨应为 track 浅灰（实际 ${res.stats.trackBg}）`).toBe(
      'rgb(234, 228, 212)',
    );
    expect(res.stats.weekBeforeContent, '7 日柱应补浅灰底轨').not.toBe('none');
    expect(
      res.stats.weekBeforeHeight,
      `7 日柱底轨高度 ${res.stats.weekBeforeHeight}px`,
    ).toBeGreaterThanOrEqual(8);
    expect(res.stats.hasUntriedTitle, '统计页保留「收藏还没吃过」文案').toBe(true);

    await chrome!.ws.evaluate<void>(`window.setAppTheme('light'); window.switchPage('home'); null`);
  }, 180000);

  // T-011 批次：AC1-AC4 门面、备料与转盘空态回归（390x844 + 360x800，额外校验 256px 轮盘空态）
  it('T-011 AC1-AC4 窄屏门面、备料与转盘空态回归', async () => {
    if (!requireRuntime()) return;

    interface T011Rect {
      top: number;
      left: number;
      right: number;
      bottom: number;
      width: number;
      height: number;
      centerY: number;
    }
    interface T011Fit {
      exists: boolean;
      scrollWidth: number;
      clientWidth: number;
      rect: T011Rect | null;
    }
    interface T011ColdStart {
      exists: boolean;
      state: string;
      descText: string;
      cardFit: T011Fit;
      descFit: T011Fit;
    }
    interface T011Pip {
      visible: boolean;
      mode: string;
      text: string;
      strongTexts: string[];
      strongColors: string[];
      nowrapTexts: string[];
      longNameInNowrap: boolean;
      bubbleFit: T011Fit;
    }
    interface T011Fridge {
      bannerVisible: boolean;
      bannerText: string;
      fontSize: string;
      nowrapTexts: string[];
      moreSpanText: string;
      longNameInNowrap: boolean;
      longNameDirectText: boolean;
      bannerFit: T011Fit;
      textFit: T011Fit;
      actionFit: T011Fit;
    }
    interface T011InventoryIsolation {
      titleRowCount: number;
      cardExists: boolean;
      titleRowExists: boolean;
      titleRowInShopMain: boolean;
      titleRowInShopCopy: boolean;
      copyIsShopCopy: boolean;
      copyFlexDirection: string;
      titleFlexGrow: string;
      cardFit: T011Fit;
    }
    interface T011StoreMeta {
      cardExists: boolean;
      metaText: string;
      leadText: string;
      lastChildClass: string;
      metaChildren: string[];
      metaContainsHours: boolean;
      hoursDisplay: string;
      hoursText: string;
      cardFit: T011Fit;
      metaFit: T011Fit;
    }
    interface T011ShoppingCentered {
      cardExists: boolean;
      titleText: string;
      metaRowHidden: boolean;
      metaRowDisplay: string;
      checkExists: boolean;
      deleteExists: boolean;
      titleCenterY: number;
      checkBoxCenterY: number;
      checkHotCenterY: number;
      deleteCenterY: number;
      titleCheckDiff: number;
      titleCheckHotDiff: number;
      titleDeleteDiff: number;
      cardFit: T011Fit;
    }
    interface T011ShoppingOverride {
      cardExists: boolean;
      metaRowExists: boolean;
      metaRowDisplay: string;
      chipInMetaRow: boolean;
      chipText: string;
      titleText: string;
      titleWidth: number;
      titleWidthRatio: number;
      titleFit: T011Fit;
      metaRowFit: T011Fit;
      cardFit: T011Fit;
    }
    interface T011Wheel {
      stageHeight: number;
      beforeHeight: number;
      afterHeight: number;
      emptyDisplay: string;
      emptyZIndex: number;
      emptyHiddenClass: boolean;
      emptyRect: T011Rect | null;
      stageRect: T011Rect | null;
      emptyVisibleArea: number;
      emptyFullyVisible: boolean;
      emptyCenterHit: boolean;
      emptyText: string;
    }
    interface T011Copy {
      photoStripText: string;
      photoNewCount: number;
      optionCaptionCount: number;
      recipeFormHasCaption: boolean;
      storeFormHasCaption: boolean;
      oldPhotoTextCount: number;
      oldOptionTextCount: number;
    }
    interface T011ViewportResult {
      innerWidth: number;
      innerHeight: number;
      coldStart: T011ColdStart;
      pip: T011Pip;
      fridge: T011Fridge;
      inventoryIsolation: T011InventoryIsolation;
      storeMeta: T011StoreMeta;
      shoppingCentered: T011ShoppingCentered;
      shoppingOverride: T011ShoppingOverride;
      wheel: T011Wheel;
      copy: T011Copy;
    }
    interface T011SmallResult {
      innerWidth: number;
      innerHeight: number;
      stageHeight: number;
      stageRect: T011Rect | null;
      emptyDisplay: string;
      emptyZIndex: number;
      emptyHiddenClass: boolean;
      emptyRect: T011Rect | null;
      emptyVisibleArea: number;
      emptyFullyVisible: boolean;
      centerHitInEmpty: boolean;
      emptyText: string;
    }

    const expectRectWithinViewport = (
      label: string,
      rect: T011Rect | null,
      viewportWidth: number,
    ): void => {
      expect(rect, `${label} 缺少 rect`).not.toBeNull();
      expect(rect!.left, `${label} left=${rect!.left}`).toBeGreaterThanOrEqual(-0.5);
      expect(
        rect!.right,
        `${label} right=${rect!.right} 不得超出视口 ${viewportWidth}`,
      ).toBeLessThanOrEqual(viewportWidth + 0.5);
    };

    const viewports = [
      { label: '390x844', width: 390, height: 844 },
      { label: '360x800', width: 360, height: 800 },
    ] as const;

    for (const vp of viewports) {
      await setDeviceMetrics(vp.width, vp.height, true, 2);
      await navigate(baseUrl);
      await installM4RemoteStubs();

      const res = await chrome!.ws.evaluate<T011ViewportResult>(`(async () => {
          const wait = (ms) => new Promise((r) => setTimeout(r, ms));
          const waitUntil = async (check, timeout = 3000) => {
            const start = performance.now();
            while (performance.now() - start < timeout) {
              if (check()) return true;
              await wait(30);
            }
            return false;
          };
          const rectOf = (el) => {
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { top: r.top, left: r.left, right: r.right, bottom: r.bottom, width: r.width, height: r.height, centerY: r.top + r.height / 2 };
          };
          const fit = (el) => el
            ? { exists: true, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, rect: rectOf(el) }
            : { exists: false, scrollWidth: 0, clientWidth: 0, rect: null };
          const domTextWithoutScripts = () => {
            const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
            const parts = [];
            let node = walker.nextNode();
            while (node) {
              const parent = node.parentElement;
              if (parent && !parent.closest('script, style, noscript, template')) {
                parts.push(node.nodeValue || '');
              }
              node = walker.nextNode();
            }
            return parts.join('');
          };
          const readCenterY = (el) => {
            if (!el) return 0;
            const r = el.getBoundingClientRect();
            return r.top + r.height / 2;
          };
          const round2 = (value) => Math.round(value * 100) / 100;

          const svc = window.BentoService;
          window.setAppTheme('light');

          // ---- AC1：冷启动空态卡 ----
          svc.tools.data = [];
          svc.recipes.data = [];
          svc.stores.data = [];
          svc.plans.data = [];
          svc.pantry.data = [];
          svc.records.data = [];
          svc.shopping.data = [];
          const originalFetch = window.fetch;
          window.fetch = (input, init) => {
            const url = typeof input === 'string' ? input : String(input && input.url ? input.url : '');
            if (url.includes('/recommendations/shortlist')) {
              return Promise.reject(new Error('t011 cold-start shortlist disabled'));
            }
            if (url.includes('/api/v1/diners')) {
              return Promise.resolve(new Response(JSON.stringify({ success: true, data: { items: [], total: 0, page: 1, pageSize: 100, totalPages: 1 } }), { status: 200, headers: { 'content-type': 'application/json' } }));
            }
            return originalFetch.call(window, input, init);
          };
          await window.DafanDinerAdapter?.loadActiveDiners?.().catch(() => undefined);
          window.switchPage('home');
          window.renderEatPipNudge();
          window.renderEatShortlist(true);
          window.renderPlans();
          await waitUntil(() => !!document.querySelector('#eatShortlistContainer .home-cold-start-card'), 3000);
          await wait(100);
          const coldCard = document.querySelector('#eatShortlistContainer .home-cold-start-card');
          const coldDesc = coldCard ? coldCard.querySelector('.m5-empty-desc') : null;
          const coldStart = {
            exists: !!coldCard,
            state: coldCard && coldCard.dataset ? coldCard.dataset.state || '' : '',
            descText: coldDesc ? coldDesc.textContent || '' : '',
            cardFit: fit(coldCard),
            descFit: fit(coldDesc),
          };
          window.fetch = originalFetch;
          await wait(120);

          // ---- 固定 fixture：3 样临期食材（短名 + 超长名）、店铺 + 点过记录、备料 2 样 ----
          svc.pantry.data = [
            { id: 't11-p1', name: '鸡蛋', category: '蛋奶豆制', stock: 6, unit: '个', unitKey: 'PIECE', expireDaysLeft: 1, version: 1 },
            { id: 't11-p2', name: '超长名字冷冻西兰花', category: '蔬菜', stock: 500, unit: 'g', unitKey: 'GRAM', expireDaysLeft: 2, version: 1 },
            { id: 't11-p3', name: '鲜牛奶', category: '蛋奶豆制', stock: 1, unit: '盒', unitKey: 'BOX', expireDaysLeft: 3, version: 1 },
          ];
          svc.tools.data = [];
          svc.recipes.data = [
            { id: 't11-r1', name: '番茄炒蛋', icon: '🍳', category: '快手家常', cookTimeMinutes: 12, favorite: false, ingredients: [], steps: [], tools: [], version: 1 },
          ];
          svc.stores.data = [
            { id: 't11-s1', name: '巷口外卖铺', category: '特色正餐', price: 46, rating: 4.8, hours: '09:00-22:00', supportsTakeout: true, supportsDineIn: false, notes: '汤底每日现熬', menuItems: [{ name: '烧鹅饭', price: 32, isSignature: true }], history: [{ id: 't11-h1' }, { id: 't11-h2' }], favorite: false, version: 1 },
          ];
          svc.plans.data = [];
          svc.records.data = [
            { id: 't11-rec-1', storeId: 't11-s1', title: '巷口外卖铺', recordDate: '2026-12-20', mealType: 'DINNER', sourceType: 'TAKEOUT', items: [], photos: [], rating: 4, notes: '', status: 'CONFIRMED', version: 1 },
            { id: 't11-rec-2', storeId: 't11-s1', title: '巷口外卖铺', recordDate: '2026-12-21', mealType: 'LUNCH', sourceType: 'TAKEOUT', items: [], photos: [], rating: 4, notes: '', status: 'CONFIRMED', version: 1 },
          ];
          svc.shopping.data = [
            { id: 't11-sh-gap', name: '安格斯牛腩', amount: '500g', category: '肉禽', isChecked: false, sourceType: 'PLAN', source: '待吃餐单缺料', userOverride: true },
            { id: 't11-sh-daily', name: '厨房纸', amount: '2包', category: '其他', isChecked: false, sourceType: 'MANUAL', source: '手动备忘', userOverride: false },
          ];
          window.setAppTheme('light');

          // ---- AC1：首页吉祥物气泡（临期态：短名 nowrap、长名不包） ----
          window.switchPage('home');
          window.renderEatPipNudge();
          await wait(180);
          const pipWrap = document.getElementById('eatPipNudge');
          const pipBubble = document.getElementById('eatPipBubbleText');
          const pipStrongs = Array.from(document.querySelectorAll('#eatPipBubbleText strong'));
          const pipNowrapEls = Array.from(document.querySelectorAll('#eatPipBubbleText .nowrap-phrase'));
          const pipRect = rectOf(pipWrap);
          const pip = {
            visible: !!pipWrap && !pipWrap.classList.contains('hidden') && !!pipRect && pipRect.width > 0 && pipRect.height > 0,
            mode: pipWrap && pipWrap.dataset ? pipWrap.dataset.mode || '' : '',
            text: pipBubble ? (pipBubble.textContent || '').trim() : '',
            strongTexts: pipStrongs.map((el) => (el.textContent || '').trim()),
            strongColors: pipStrongs.map((el) => getComputedStyle(el).color),
            nowrapTexts: pipNowrapEls.map((el) => (el.textContent || '').trim()),
            longNameInNowrap: pipStrongs.some((el) => (el.textContent || '').trim() === '超长名字冷冻西兰花' && !!el.closest('.nowrap-phrase')),
            bubbleFit: fit(pipBubble),
          };

          // ---- AC1 冰箱临期横幅 + AC3 库存卡作用域隔离 ----
          window.switchPage('utensils');
          window.setUtensilsSegment('fridge');
          await wait(400);
          const expBanner = document.getElementById('fridgeExpiringBanner');
          const expText = document.getElementById('fridgeExpiringBannerText');
          const expAction = document.getElementById('fridgeExpiringActionBtn');
          const expNowrapEls = expText ? Array.from(expText.querySelectorAll('.nowrap-phrase')) : [];
          const expNowrapTexts = expNowrapEls.map((el) => el.textContent || '');
          const expMoreSpan = expNowrapEls.find((el) => (el.textContent || '').indexOf('等') >= 0) || null;
          let longNameDirectText = false;
          if (expText) {
            const walker = document.createTreeWalker(expText, NodeFilter.SHOW_TEXT);
            let node = walker.nextNode();
            while (node) {
              if ((node.nodeValue || '').indexOf('超长名字冷冻西兰花') >= 0) {
                const parent = node.parentElement;
                if (parent && !parent.closest('.nowrap-phrase')) longNameDirectText = true;
              }
              node = walker.nextNode();
            }
          }
          const fridge = {
            bannerVisible: !!expBanner && !expBanner.classList.contains('hidden') && getComputedStyle(expBanner).display !== 'none',
            bannerText: expText ? expText.textContent || '' : '',
            fontSize: expText ? getComputedStyle(expText).fontSize : '',
            nowrapTexts: expNowrapTexts,
            moreSpanText: expMoreSpan ? expMoreSpan.textContent || '' : '',
            longNameInNowrap: expNowrapTexts.some((text) => text.indexOf('超长名字冷冻西兰花') >= 0),
            longNameDirectText,
            bannerFit: fit(expBanner),
            textFit: fit(expText),
            actionFit: fit(expAction),
          };

          const invTitleRow = document.querySelector('#inventoryCardGrid .m5-shop-title-row');
          const invCopy = invTitleRow ? invTitleRow.closest('.m5-row-copy') : null;
          const invCard = invTitleRow ? invTitleRow.closest('.m5-list-card') : null;
          const invTitle = invTitleRow ? invTitleRow.querySelector('.m5-row-title') : null;
          const inventoryIsolation = {
            titleRowCount: document.querySelectorAll('#inventoryCardGrid .m5-shop-title-row').length,
            cardExists: !!invCard,
            titleRowExists: !!invTitleRow,
            titleRowInShopMain: !!(invTitleRow && invTitleRow.closest('.m5-shop-main')),
            titleRowInShopCopy: !!(invTitleRow && invTitleRow.closest('.m5-shop-copy')),
            copyIsShopCopy: !!(invCopy && invCopy.classList.contains('m5-shop-copy')),
            copyFlexDirection: invCopy ? getComputedStyle(invCopy).flexDirection : '',
            titleFlexGrow: invTitle ? getComputedStyle(invTitle).flexGrow : '',
            cardFit: fit(invCard),
          };

          // ---- AC2：店铺卡 meta 与营业时间 ----
          window.switchPage('order');
          window.setOrderSegment('takeout');
          await wait(420);
          const storeCard = document.querySelector('#storeCardGrid .store-ticket');
          const stMeta = storeCard ? storeCard.querySelector('.st-meta') : null;
          const stLead = storeCard ? storeCard.querySelector('.st-meta-lead') : null;
          const stHours = storeCard ? storeCard.querySelector('.st-hours') : null;
          const stHoursText = storeCard ? storeCard.querySelector('.st-hours-text') : null;
          const storeMeta = {
            cardExists: !!storeCard,
            metaText: stMeta ? (stMeta.textContent || '').trim() : '',
            leadText: stLead ? (stLead.textContent || '').trim() : '',
            lastChildClass: stMeta && stMeta.lastElementChild ? String(stMeta.lastElementChild.className || '') : '',
            metaChildren: stMeta ? Array.from(stMeta.children).map((el) => String(el.className || '')) : [],
            metaContainsHours: !!(stMeta && stHours && stMeta.contains(stHours)),
            hoursDisplay: stHours ? getComputedStyle(stHours).display : '',
            hoursText: stHoursText ? (stHoursText.textContent || '').trim() : '',
            cardFit: fit(storeCard),
            metaFit: fit(stMeta),
          };

          // ---- AC3：备料清单垂直居中与手改项 ----
          window.switchPage('shopping');
          await wait(420);
          const shopCards = Array.from(document.querySelectorAll('#shoppingListContainer .m5-shop-card'));
          const centeredCard = shopCards.find((card) => (card.textContent || '').indexOf('厨房纸') >= 0) || null;
          const overrideCard = shopCards.find((card) => (card.textContent || '').indexOf('安格斯牛腩') >= 0) || null;
          const centeredTitle = centeredCard ? centeredCard.querySelector('.m5-row-title') : null;
          const centeredMeta = centeredCard ? centeredCard.querySelector('.m5-shop-meta-row') : null;
          const centeredCheck = centeredCard ? centeredCard.querySelector('.m5-check-box') : null;
          const centeredHot = centeredCard ? centeredCard.querySelector('.m5-check') : null;
          const centeredDel = centeredCard ? centeredCard.querySelector('.m5-row-actions button') : null;
          const centeredTitleY = readCenterY(centeredTitle);
          const centeredCheckY = readCenterY(centeredCheck);
          const centeredHotY = readCenterY(centeredHot);
          const centeredDelY = readCenterY(centeredDel);
          const shoppingCentered = {
            cardExists: !!centeredCard,
            titleText: centeredTitle ? (centeredTitle.textContent || '').trim() : '',
            metaRowHidden: !!(centeredMeta && centeredMeta.classList.contains('hidden')),
            metaRowDisplay: centeredMeta ? getComputedStyle(centeredMeta).display : '',
            checkExists: !!(centeredCheck && centeredHot),
            deleteExists: !!centeredDel,
            titleCenterY: round2(centeredTitleY),
            checkBoxCenterY: round2(centeredCheckY),
            checkHotCenterY: round2(centeredHotY),
            deleteCenterY: round2(centeredDelY),
            titleCheckDiff: round2(Math.abs(centeredTitleY - centeredCheckY)),
            titleCheckHotDiff: round2(Math.abs(centeredTitleY - centeredHotY)),
            titleDeleteDiff: round2(Math.abs(centeredTitleY - centeredDelY)),
            cardFit: fit(centeredCard),
          };

          const overrideTitle = overrideCard ? overrideCard.querySelector('.m5-row-title') : null;
          const overrideMeta = overrideCard ? overrideCard.querySelector('.m5-shop-meta-row') : null;
          const overrideChip = overrideMeta
            ? Array.from(overrideMeta.querySelectorAll('.m5-state-chip')).find((el) => (el.textContent || '').trim() === '手改') || null
            : null;
          const overrideTitleFit = fit(overrideTitle);
          const overrideCardFit = fit(overrideCard);
          const shoppingOverride = {
            cardExists: !!overrideCard,
            metaRowExists: !!overrideMeta,
            metaRowDisplay: overrideMeta ? getComputedStyle(overrideMeta).display : '',
            chipInMetaRow: !!(overrideMeta && overrideChip && overrideMeta.contains(overrideChip)),
            chipText: overrideChip ? (overrideChip.textContent || '').trim() : '',
            titleText: overrideTitle ? (overrideTitle.textContent || '').trim() : '',
            titleWidth: overrideTitleFit.rect ? overrideTitleFit.rect.width : 0,
            titleWidthRatio: overrideTitleFit.rect && overrideCardFit.rect && overrideCardFit.rect.width > 0
              ? Math.round((overrideTitleFit.rect.width / overrideCardFit.rect.width) * 1000) / 1000
              : 0,
            titleFit: overrideTitleFit,
            metaRowFit: fit(overrideMeta),
            cardFit: overrideCardFit,
          };

          // ---- AC4：转盘空态（先清空候选） ----
          svc.recipes.data = [];
          svc.stores.data = [];
          window.switchPage('wheel');
          window.setWheelCandidateMode('all');
          await wait(420);
          const wheelStage = document.getElementById('wheelStage');
          const wheelEmpty = document.getElementById('wheelEmptyState');
          const stageRect = rectOf(wheelStage);
          const emptyRect = rectOf(wheelEmpty);
          const beforeStyle = wheelStage ? getComputedStyle(wheelStage, '::before') : null;
          const afterStyle = wheelStage ? getComputedStyle(wheelStage, '::after') : null;
          const emptyStyle = wheelEmpty ? getComputedStyle(wheelEmpty) : null;
          const viewportClip = { top: 0, left: 0, right: window.innerWidth, bottom: window.innerHeight };
          const fitInside = (inner, outer) => {
            if (!inner || !outer) return false;
            return inner.left >= outer.left - 1 && inner.right <= outer.right + 1 && inner.top >= outer.top - 1 && inner.bottom <= outer.bottom + 1;
          };
          const visibleArea = (() => {
            if (!emptyRect || !stageRect) return 0;
            const left = Math.max(emptyRect.left, stageRect.left, viewportClip.left);
            const right = Math.min(emptyRect.right, stageRect.right, viewportClip.right);
            const top = Math.max(emptyRect.top, stageRect.top, viewportClip.top);
            const bottom = Math.min(emptyRect.bottom, stageRect.bottom, viewportClip.bottom);
            return Math.max(0, Math.round((right - left) * (bottom - top)));
          })();
          const centerHit = (() => {
            if (!wheelEmpty || !emptyRect) return false;
            const hit = document.elementFromPoint(emptyRect.left + emptyRect.width / 2, emptyRect.top + emptyRect.height / 2);
            return !!(hit && wheelEmpty.contains(hit));
          })();
          const wheel = {
            stageHeight: stageRect ? stageRect.height : 0,
            beforeHeight: beforeStyle ? Number.parseFloat(beforeStyle.height) || 0 : 0,
            afterHeight: afterStyle ? Number.parseFloat(afterStyle.height) || 0 : 0,
            emptyDisplay: emptyStyle ? emptyStyle.display : 'none',
            emptyZIndex: emptyStyle ? Number.parseInt(emptyStyle.zIndex, 10) || 0 : 0,
            emptyHiddenClass: wheelEmpty ? wheelEmpty.classList.contains('hidden') : true,
            emptyRect,
            stageRect,
            emptyVisibleArea: visibleArea,
            emptyFullyVisible: fitInside(emptyRect, stageRect) && fitInside(emptyRect, viewportClip),
            emptyCenterHit: centerHit,
            emptyText: wheelEmpty ? (wheelEmpty.textContent || '').trim() : '',
          };

          // ---- AC4：P2 文案（两处表单说明 + 打卡照片空态） ----
          window.BentoModal.open('mealFinish');
          await wait(260);
          const photoStrip = document.getElementById('mfPhotoStrip');
          const domText = domTextWithoutScripts();
          const copy = {
            photoStripText: photoStrip ? (photoStrip.textContent || '').trim() : '',
            photoNewCount: domText.split('支持多选实拍，第一张自动设为封面').length - 1,
            optionCaptionCount: domText.split('可选 · 手机常见照片就行（单张 ≤ 8MB）').length - 1,
            recipeFormHasCaption: (document.getElementById('modalRecipeForm')?.textContent || '').includes('可选 · 手机常见照片就行（单张 ≤ 8MB）'),
            storeFormHasCaption: (document.getElementById('modalStoreForm')?.textContent || '').includes('可选 · 手机常见照片就行（单张 ≤ 8MB）'),
            oldPhotoTextCount: domText.split('可多选 1~6 张实拍').length - 1,
            oldOptionTextCount: domText.split('JPG / PNG / WEBP · ≤ 8MB').length - 1,
          };
          window.BentoModal.closeAll();
          await wait(180);

          return {
            innerWidth: window.innerWidth,
            innerHeight: window.innerHeight,
            coldStart,
            pip,
            fridge,
            inventoryIsolation,
            storeMeta,
            shoppingCentered,
            shoppingOverride,
            wheel,
            copy,
          };
        })()`);

      console.info(`[chromium-safe-area] T-011 ${vp.label} 实际值 ${JSON.stringify(res)}`);
      const failureHint = `（${vp.label}）`;

      expect(res.innerWidth, `视口宽度${failureHint}`).toBe(vp.width);
      expect(res.innerHeight, `视口高度${failureHint}`).toBe(vp.height);

      // ---- AC1：冷启动卡 ----
      expect(res.coldStart.exists, `冷启动卡必须存在${failureHint}`).toBe(true);
      expect(res.coldStart.state, `冷启动卡 data-state${failureHint}`).toBe('cold-start');
      expect(res.coldStart.descText, `冷启动说明文案${failureHint}`).toBe(
        '两步就能开饭：先去「点菜」记几道常做的菜或爱吃的店，回来就能一键凑一顿。',
      );
      expect(res.coldStart.cardFit.exists, `冷启动卡节点${failureHint}`).toBe(true);
      expect(
        res.coldStart.cardFit.scrollWidth,
        `冷启动卡横向溢出${failureHint}`,
      ).toBeLessThanOrEqual(res.coldStart.cardFit.clientWidth + 1);
      expect(res.coldStart.descFit.exists, `冷启动说明节点${failureHint}`).toBe(true);
      expect(
        res.coldStart.descFit.scrollWidth,
        `冷启动说明横向溢出${failureHint}`,
      ).toBeLessThanOrEqual(res.coldStart.descFit.clientWidth + 1);
      expectRectWithinViewport(
        `冷启动卡${failureHint}`,
        res.coldStart.cardFit.rect,
        res.innerWidth,
      );

      // ---- AC1：首页吉祥物气泡 ----
      expect(res.pip.visible, `临期态吉祥物气泡须可见${failureHint}`).toBe(true);
      expect(res.pip.mode, `气泡 data-mode${failureHint}`).toBe('expiring');
      expect(res.pip.text, `气泡须含快到期文案${failureHint}`).toContain('快到期了');
      expect(res.pip.text, `气泡须含「等 3 样」${failureHint}`).toContain('等 3 样');
      expect(res.pip.text, `气泡须含短名鸡蛋${failureHint}`).toContain('鸡蛋');
      expect(res.pip.text, `气泡须含长名食材${failureHint}`).toContain('超长名字冷冻西兰花');
      expect(res.pip.strongTexts, `气泡 strong 须含鸡蛋${failureHint}`).toContain('鸡蛋');
      expect(res.pip.strongTexts, `气泡 strong 须含长名食材${failureHint}`).toContain(
        '超长名字冷冻西兰花',
      );
      expect(res.pip.strongColors.length, `气泡 strong 数量${failureHint}`).toBeGreaterThanOrEqual(
        2,
      );
      for (const color of res.pip.strongColors) {
        expect(color, `气泡 strong 须保持琥珀色${failureHint}`).toBe('rgb(154, 90, 18)');
      }
      for (const phrase of ['鸡蛋', '等 3 样', '快到期了', '先吃掉它们吧 →']) {
        expect(
          res.pip.nowrapTexts,
          `气泡短语「${phrase}」须位于 .nowrap-phrase${failureHint}`,
        ).toContain(phrase);
      }
      expect(res.pip.longNameInNowrap, `超长食材名不得被 .nowrap-phrase 包裹${failureHint}`).toBe(
        false,
      );
      expect(
        res.pip.nowrapTexts,
        `.nowrap-phrase 文本列表不得含超长食材名${failureHint}`,
      ).not.toContain('超长名字冷冻西兰花');

      // ---- AC1：冰箱临期横幅 ----
      expect(res.fridge.bannerVisible, `临期横幅须可见${failureHint}`).toBe(true);
      expect(res.fridge.fontSize, `临期横幅字号${failureHint}`).toBe('13px');
      expect(res.fridge.bannerText, `横幅须含短名鸡蛋${failureHint}`).toContain('鸡蛋');
      expect(res.fridge.bannerText, `横幅须含长名食材${failureHint}`).toContain(
        '超长名字冷冻西兰花',
      );
      expect(res.fridge.bannerText, `横幅须含等 3 样${failureHint}`).toContain('等 3 样');
      expect(res.fridge.nowrapTexts, `短名鸡蛋须 nowrap${failureHint}`).toContain('鸡蛋');
      expect(res.fridge.nowrapTexts, `状态词「剩 1 天」须 nowrap${failureHint}`).toContain(
        '剩 1 天',
      );
      expect(
        res.fridge.moreSpanText,
        `「等 3 样」须带空格并位于 .nowrap-phrase${failureHint}`,
      ).toBe('等 3 样');
      expect(res.fridge.moreSpanText, `「等 3 样」必须含空格${failureHint}`).toContain(' ');
      expect(
        res.fridge.longNameInNowrap,
        `横幅超长食材名不得被 .nowrap-phrase 包裹${failureHint}`,
      ).toBe(false);
      expect(res.fridge.longNameDirectText, `横幅超长食材名须为直接文本节点${failureHint}`).toBe(
        true,
      );
      expect(res.fridge.bannerFit.exists, `临期横幅节点${failureHint}`).toBe(true);
      expect(
        res.fridge.bannerFit.scrollWidth,
        `临期横幅横向溢出${failureHint}`,
      ).toBeLessThanOrEqual(res.fridge.bannerFit.clientWidth + 1);
      expect(
        res.fridge.textFit.scrollWidth,
        `临期横幅文本横向溢出${failureHint}`,
      ).toBeLessThanOrEqual(res.fridge.textFit.clientWidth + 1);
      expectRectWithinViewport(`临期横幅${failureHint}`, res.fridge.bannerFit.rect, res.innerWidth);
      expect(res.fridge.actionFit.exists, `临期横幅按钮${failureHint}`).toBe(true);
      expect(res.fridge.actionFit.rect, `临期横幅按钮 rect${failureHint}`).not.toBeNull();
      expect(
        res.fridge.actionFit.rect!.right,
        `临期横幅按钮不得越出横幅${failureHint}`,
      ).toBeLessThanOrEqual(res.fridge.bannerFit.rect!.right + 0.5);

      // ---- AC3：库存卡作用域隔离 ----
      expect(
        res.inventoryIsolation.titleRowCount,
        `库存卡应保留 .m5-shop-title-row 结构${failureHint}`,
      ).toBeGreaterThanOrEqual(1);
      expect(res.inventoryIsolation.cardExists, `库存卡节点${failureHint}`).toBe(true);
      expect(res.inventoryIsolation.titleRowExists, `库存卡标题行${failureHint}`).toBe(true);
      expect(
        res.inventoryIsolation.titleRowInShopMain,
        `库存卡不得落入 .m5-shop-main${failureHint}`,
      ).toBe(false);
      expect(
        res.inventoryIsolation.titleRowInShopCopy,
        `库存卡不得落入 .m5-shop-copy${failureHint}`,
      ).toBe(false);
      expect(
        res.inventoryIsolation.copyIsShopCopy,
        `库存卡 .m5-row-copy 不得带 .m5-shop-copy${failureHint}`,
      ).toBe(false);
      expect(
        res.inventoryIsolation.copyFlexDirection,
        `库存卡 .m5-row-copy 应保持 column${failureHint}`,
      ).toBe('column');
      expect(
        res.inventoryIsolation.titleFlexGrow,
        `库存卡标题应保持 flex-grow:0${failureHint}`,
      ).toBe('0');

      // ---- AC2：店铺卡 meta ----
      expect(res.storeMeta.cardExists, `外卖店铺卡须存在${failureHint}`).toBe(true);
      expect(res.storeMeta.metaText, `店铺 meta 须含点过 2 次${failureHint}`).toContain(
        '点过 2 次',
      );
      expect(res.storeMeta.metaText, `店铺 meta 须含营业时间${failureHint}`).toContain(
        '09:00-22:00',
      );
      expect(
        res.storeMeta.leadText.endsWith('点过 2 次'),
        `meta lead 应止于点过计数${failureHint}：${res.storeMeta.leadText}`,
      ).toBe(true);
      expect(res.storeMeta.leadText.endsWith('·'), `meta lead 不得悬挂·${failureHint}`).toBe(false);
      expect(res.storeMeta.metaText.endsWith('·'), `st-meta 末尾不得悬挂·${failureHint}`).toBe(
        false,
      );
      expect(res.storeMeta.metaText.startsWith('·'), `st-meta 开头不得误挂·${failureHint}`).toBe(
        false,
      );
      expect(
        res.storeMeta.metaText,
        `st-meta 不得用 ' · ' 拼接点过计数${failureHint}`,
      ).not.toContain('点过 2 次 ·');
      expect(
        res.storeMeta.metaText,
        `st-meta 不得用旧形式 ' · ' 拼接营业时间${failureHint}`,
      ).not.toContain(' · 09:00-22:00');
      expect(res.storeMeta.metaContainsHours, `.st-hours 必须并入 .st-meta${failureHint}`).toBe(
        true,
      );
      expect(res.storeMeta.hoursDisplay, `.st-hours inline-flex${failureHint}`).toBe('inline-flex');
      expect(res.storeMeta.hoursText, `营业时间文本${failureHint}`).toBe('09:00-22:00');
      expect(res.storeMeta.lastChildClass, `.st-meta 末子应为 .st-hours${failureHint}`).toContain(
        'st-hours',
      );
      expect(res.storeMeta.cardFit.exists, `店铺卡节点${failureHint}`).toBe(true);
      expect(res.storeMeta.cardFit.scrollWidth, `店铺卡横向溢出${failureHint}`).toBeLessThanOrEqual(
        res.storeMeta.cardFit.clientWidth + 1,
      );
      expectRectWithinViewport(`店铺卡${failureHint}`, res.storeMeta.cardFit.rect, res.innerWidth);
      expect(res.storeMeta.metaFit.exists, `.st-meta 节点${failureHint}`).toBe(true);
      expect(
        res.storeMeta.metaFit.scrollWidth,
        `.st-meta 横向溢出${failureHint}`,
      ).toBeLessThanOrEqual(res.storeMeta.metaFit.clientWidth + 1);
      expect(
        res.storeMeta.metaFit.rect!.right,
        `.st-meta 不得越出店铺卡${failureHint}`,
      ).toBeLessThanOrEqual(res.storeMeta.cardFit.rect!.right + 0.5);

      // ---- AC3：备料清单无副标题项垂直居中 ----
      expect(res.shoppingCentered.cardExists, `无副标题备料项须存在${failureHint}`).toBe(true);
      expect(res.shoppingCentered.titleText, `无副标题备料项标题${failureHint}`).toBe('厨房纸');
      expect(
        res.shoppingCentered.metaRowHidden,
        `无副标题项 .m5-shop-meta-row 应隐藏${failureHint}`,
      ).toBe(true);
      expect(
        res.shoppingCentered.metaRowDisplay,
        `无副标题项 .m5-shop-meta-row display${failureHint}`,
      ).toBe('none');
      expect(res.shoppingCentered.checkExists, `勾选控件须存在${failureHint}`).toBe(true);
      expect(res.shoppingCentered.deleteExists, `删除钮须存在${failureHint}`).toBe(true);
      expect(
        res.shoppingCentered.titleCheckDiff,
        `标题与勾选框中心 y 偏差${failureHint}：${res.shoppingCentered.titleCheckDiff}px`,
      ).toBeLessThanOrEqual(2);
      expect(
        res.shoppingCentered.titleCheckHotDiff,
        `标题与勾选热区中心 y 偏差${failureHint}：${res.shoppingCentered.titleCheckHotDiff}px`,
      ).toBeLessThanOrEqual(2);
      expect(
        res.shoppingCentered.titleDeleteDiff,
        `标题与删除钮中心 y 偏差${failureHint}：${res.shoppingCentered.titleDeleteDiff}px`,
      ).toBeLessThanOrEqual(2);
      expect(
        res.shoppingCentered.cardFit.scrollWidth,
        `备料行横向溢出${failureHint}`,
      ).toBeLessThanOrEqual(res.shoppingCentered.cardFit.clientWidth + 1);

      // ---- AC3：备料清单手改项作用域与标题宽度 ----
      expect(res.shoppingOverride.cardExists, `手改备料项须存在${failureHint}`).toBe(true);
      expect(res.shoppingOverride.metaRowExists, `手改项 meta 行须存在${failureHint}`).toBe(true);
      expect(res.shoppingOverride.metaRowDisplay, `手改项 meta 行须可见${failureHint}`).not.toBe(
        'none',
      );
      expect(
        res.shoppingOverride.chipInMetaRow,
        `手改标记须位于 .m5-shop-meta-row 内${failureHint}`,
      ).toBe(true);
      expect(res.shoppingOverride.chipText, `手改标记文案${failureHint}`).toBe('手改');
      expect(res.shoppingOverride.titleText, `手改项标题${failureHint}`).toBe('安格斯牛腩');
      expect(
        res.shoppingOverride.titleWidth,
        `手改项标题宽度 ${res.shoppingOverride.titleWidth}px 须充裕${failureHint}`,
      ).toBeGreaterThanOrEqual(Math.round(vp.width * 0.35));
      expect(
        res.shoppingOverride.titleWidthRatio,
        `手改项标题占卡宽比 ${res.shoppingOverride.titleWidthRatio} 须保持可读${failureHint}`,
      ).toBeGreaterThanOrEqual(0.4);
      expect(
        res.shoppingOverride.titleFit.scrollWidth,
        `手改项标题横向溢出${failureHint}`,
      ).toBeLessThanOrEqual(res.shoppingOverride.titleFit.clientWidth + 1);
      expect(
        res.shoppingOverride.metaRowFit.scrollWidth,
        `手改项 meta 行横向溢出${failureHint}`,
      ).toBeLessThanOrEqual(res.shoppingOverride.metaRowFit.clientWidth + 1);
      expect(
        res.shoppingOverride.cardFit.scrollWidth,
        `手改项卡片横向溢出${failureHint}`,
      ).toBeLessThanOrEqual(res.shoppingOverride.cardFit.clientWidth + 1);

      // ---- AC4：转盘空态遮罩、层级与可见性 ----
      expect(res.wheel.stageHeight, `转盘舞台高度${failureHint}`).toBeGreaterThan(0);
      expect(
        res.wheel.beforeHeight,
        `顶部渐隐遮罩高度 ${res.wheel.beforeHeight}px${failureHint}`,
      ).toBeGreaterThanOrEqual(36);
      expect(res.wheel.beforeHeight, `顶部遮罩高度上限${failureHint}`).toBeLessThanOrEqual(56);
      expect(
        res.wheel.afterHeight,
        `底部渐隐遮罩高度 ${res.wheel.afterHeight}px${failureHint}`,
      ).toBeGreaterThanOrEqual(36);
      expect(res.wheel.afterHeight, `底部遮罩高度上限${failureHint}`).toBeLessThanOrEqual(56);
      expect(res.wheel.emptyHiddenClass, `转盘空态须移除 hidden${failureHint}`).toBe(false);
      expect(res.wheel.emptyDisplay, `转盘空态 display${failureHint}`).not.toBe('none');
      expect(res.wheel.emptyZIndex, `转盘空态 z-index ${failureHint}`).toBeGreaterThanOrEqual(48);
      expect(res.wheel.emptyRect, `转盘空态 rect${failureHint}`).not.toBeNull();
      expect(res.wheel.emptyRect!.width, `转盘空态宽度${failureHint}`).toBeGreaterThan(0);
      expect(res.wheel.emptyRect!.height, `转盘空态高度${failureHint}`).toBeGreaterThan(0);
      expect(res.wheel.emptyFullyVisible, `转盘空态不得被裁切${failureHint}`).toBe(true);
      expect(res.wheel.emptyVisibleArea, `转盘空态可见面积${failureHint}`).toBeGreaterThan(0);
      expect(res.wheel.emptyCenterHit, `转盘空态中心可命中${failureHint}`).toBe(true);
      expect(res.wheel.emptyText.length, `转盘空态文案非空${failureHint}`).toBeGreaterThan(0);

      // ---- AC4：P2 文案 ----
      expect(res.copy.photoStripText, `打卡照片空态文案${failureHint}`).toBe(
        '支持多选实拍，第一张自动设为封面',
      );
      expect(res.copy.photoNewCount, `打卡照片新文案出现次数${failureHint}`).toBeGreaterThanOrEqual(
        1,
      );
      expect(res.copy.optionCaptionCount, `表单单图说明新文案出现次数${failureHint}`).toBe(2);
      expect(res.copy.recipeFormHasCaption, `菜谱表单说明文案${failureHint}`).toBe(true);
      expect(res.copy.storeFormHasCaption, `店铺表单说明文案${failureHint}`).toBe(true);
      expect(res.copy.oldPhotoTextCount, `旧打卡照片文案须消失${failureHint}`).toBe(0);
      expect(res.copy.oldOptionTextCount, `旧单图格式文案须消失${failureHint}`).toBe(0);
    }

    // 小屏 / 矮屏下舞台高度为 256px 时，转盘空态仍须位于舞台内且可见
    await setDeviceMetrics(360, 694, true, 2);
    await navigate(baseUrl);
    await installM4RemoteStubs();
    const small = await chrome!.ws.evaluate<T011SmallResult>(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const toRect = (el) => {
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { top: r.top, left: r.left, right: r.right, bottom: r.bottom, width: r.width, height: r.height, centerY: r.top + r.height / 2 };
        };
        const svc = window.BentoService;
        window.setAppTheme('light');
        svc.recipes.data = [];
        svc.stores.data = [];
        svc.plans.data = [];
        svc.tools.data = [];
        window.switchPage('wheel');
        window.setWheelCandidateMode('all');
        await wait(420);
        const stage = document.getElementById('wheelStage');
        const empty = document.getElementById('wheelEmptyState');
        const stageRect = toRect(stage);
        const emptyRect = toRect(empty);
        const style = empty ? getComputedStyle(empty) : null;
        const viewportRect = { top: 0, left: 0, right: window.innerWidth, bottom: window.innerHeight };
        const inside = (inner, outer) =>
          !!inner && !!outer && inner.left >= outer.left - 1 && inner.right <= outer.right + 1 && inner.top >= outer.top - 1 && inner.bottom <= outer.bottom + 1;
        const visible = (() => {
          if (!emptyRect || !stageRect) return 0;
          const left = Math.max(emptyRect.left, stageRect.left, viewportRect.left);
          const right = Math.min(emptyRect.right, stageRect.right, viewportRect.right);
          const top = Math.max(emptyRect.top, stageRect.top, viewportRect.top);
          const bottom = Math.min(emptyRect.bottom, stageRect.bottom, viewportRect.bottom);
          return Math.max(0, Math.round((right - left) * (bottom - top)));
        })();
        const hit = emptyRect
          ? document.elementFromPoint(emptyRect.left + emptyRect.width / 2, emptyRect.top + emptyRect.height / 2)
          : null;
        return {
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          stageHeight: stageRect ? stageRect.height : 0,
          stageRect,
          emptyDisplay: style ? style.display : 'none',
          emptyZIndex: style ? Number.parseInt(style.zIndex, 10) || 0 : 0,
          emptyHiddenClass: empty ? empty.classList.contains('hidden') : true,
          emptyRect,
          emptyVisibleArea: visible,
          emptyFullyVisible: inside(emptyRect, stageRect) && inside(emptyRect, viewportRect),
          centerHitInEmpty: !!(hit && empty && empty.contains(hit)),
          emptyText: empty ? (empty.textContent || '').trim() : '',
        };
      })()`);
    console.info(`[chromium-safe-area] T-011 360x694(256px 舞台) 实际值 ${JSON.stringify(small)}`);
    expect(small.innerWidth, '256px 场景视口宽度').toBe(360);
    expect(small.innerHeight, '256px 场景视口高度').toBe(694);
    expect(
      Math.abs(small.stageHeight - 256),
      `舞台高度=${small.stageHeight}px 须约 256`,
    ).toBeLessThanOrEqual(1);
    expect(small.emptyHiddenClass, '256px 舞台空态须移除 hidden').toBe(false);
    expect(small.emptyDisplay, '256px 舞台空态 display').not.toBe('none');
    expect(small.emptyZIndex, '256px 舞台空态 z-index').toBeGreaterThanOrEqual(48);
    expect(small.emptyRect, '256px 舞台空态 rect').not.toBeNull();
    expect(small.emptyRect!.width, '256px 舞台空态宽度').toBeGreaterThan(0);
    expect(small.emptyRect!.height, '256px 舞台空态高度不得被裁成细条').toBeGreaterThanOrEqual(240);
    expect(small.emptyFullyVisible, '256px 舞台空态须完整位于舞台与视口内').toBe(true);
    expect(small.emptyVisibleArea, '256px 舞台空态可见面积须 >0').toBeGreaterThan(0);
    expect(small.centerHitInEmpty, '256px 舞台空态中心须可命中').toBe(true);
    expect(small.emptyText.length, '256px 舞台空态文案非空').toBeGreaterThan(0);
  }, 180000);

  it('T-013：软键盘顶起、13 个输入弹窗防误触、AI 配置单压栈与 closeAll 清理', async () => {
    await setDeviceMetrics(390, 844, true, 3);
    await navigate(baseUrl);
    await installM4RemoteStubs();

    // 1) 软键盘顶起与恢复（模拟 Android 15 Edge-to-Edge：原生回调 + 视口收缩）
    const kbOpenCheck = await chrome!.ws.evaluate<{
      aiKbOpen: boolean;
      dockHidden: boolean;
      dockVisibility: string;
      aiInputDockBottom: number;
      aiInputDockFits: boolean;
      innerHeight: number;
      settingsInputVisible: boolean;
      modalVisible: boolean;
      modalBodyScrollable: boolean;
      modalFits: boolean;
      restoredKbOpen: boolean;
      restoredDockVisible: boolean;
    }>(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      window.switchPage('ai');
      await wait(150);
      const aiInput = document.getElementById('aiInput');
      aiInput?.focus();
      window.__dafanNativeImeChanged?.(320);
      await wait(260);
      const dock = document.querySelector('.mobile-floating-dock');
      const dockStyle = dock ? getComputedStyle(dock) : null;
      const aiDock = document.getElementById('aiInputDock');
      const aiDockRect = aiDock ? aiDock.getBoundingClientRect() : null;
      const aiKbOpen = document.documentElement.classList.contains('kb-open');
      const aiInputDockBottom = aiDockRect ? aiDockRect.bottom : 9999;
      const aiInputDockFits = Boolean(aiDockRect && aiDockRect.bottom <= window.innerHeight + 1);

      window.switchPage('settings');
      await wait(180);
      const syncInput = document.querySelector('#page-settings input[type="url"], #page-settings input[type="text"], #page-settings input');
      syncInput?.focus();
      await wait(320);
      const syncRect = syncInput ? syncInput.getBoundingClientRect() : null;
      const settingsInputVisible = Boolean(
        syncRect && syncRect.top >= -2 && syncRect.bottom <= window.innerHeight + 2,
      );

      return {
        aiKbOpen,
        dockHidden: dockStyle ? Number.parseFloat(dockStyle.opacity) === 0 : true,
        dockVisibility: dockStyle ? dockStyle.visibility : 'hidden',
        aiInputDockBottom,
        aiInputDockFits,
        innerHeight: window.innerHeight,
        settingsInputVisible,
        modalVisible: false,
        modalBodyScrollable: false,
        modalFits: false,
        restoredKbOpen: false,
        restoredDockVisible: false,
      };
    })()`);

    expect(kbOpenCheck.aiKbOpen, '键盘展开应添加 html.kb-open').toBe(true);
    expect(kbOpenCheck.dockHidden, '键盘展开应隐藏悬浮底栏').toBe(true);
    expect(kbOpenCheck.dockVisibility).toBe('hidden');
    expect(
      kbOpenCheck.aiInputDockFits,
      `#aiInputDock bottom=${kbOpenCheck.aiInputDockBottom} 须 ≤ innerHeight=${kbOpenCheck.innerHeight}`,
    ).toBe(true);
    expect(kbOpenCheck.settingsInputVisible, '#page-settings 输入框须滚进可视区').toBe(true);

    // 模拟 Android 15 键盘弹出收缩视口（390×480）+ #aiMessages 超屏多条消息场景
    await setDeviceMetrics(390, 480, true, 3);
    const aiShrunkCheck = await chrome!.ws.evaluate<{
      kbOpen: boolean;
      innerHeight: number;
      dockRect: { top: number; bottom: number };
      inputRect: { top: number; bottom: number };
      scrollHeight: number;
      clientHeight: number;
      scrollTop: number;
    }>(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      window.switchPage('ai');
      await wait(120);
      const msgs = document.getElementById('aiMessages');
      const injected = [];
      if (msgs) {
        for (let i = 0; i < 18; i += 1) {
          const row = document.createElement('div');
          row.className = 'ai-msg-row';
          row.textContent = '模拟超屏消息 ' + (i + 1) + '：今天晚餐想吃暖胃的番茄牛腩炖土豆。';
          row.style.padding = '12px 14px';
          row.style.borderRadius = '14px';
          row.style.background = 'var(--color-card)';
          msgs.appendChild(row);
          injected.push(row);
        }
        msgs.scrollTop = 0;
      }
      const aiInput = document.getElementById('aiInput');
      aiInput?.focus();
      window.__dafanNativeImeChanged?.(320);
      await wait(320);
      const aiDock = document.getElementById('aiInputDock');
      const dockR = aiDock ? aiDock.getBoundingClientRect() : { top: -1, bottom: 9999 };
      const inputR = aiInput ? aiInput.getBoundingClientRect() : { top: -1, bottom: 9999 };
      const res = {
        kbOpen: document.documentElement.classList.contains('kb-open'),
        innerHeight: window.innerHeight,
        dockRect: { top: dockR.top, bottom: dockR.bottom },
        inputRect: { top: inputR.top, bottom: inputR.bottom },
        scrollHeight: msgs ? msgs.scrollHeight : 0,
        clientHeight: msgs ? msgs.clientHeight : 0,
        scrollTop: msgs ? msgs.scrollTop : 0,
      };
      for (const el of injected) el.remove();
      return res;
    })()`);
    expect(aiShrunkCheck.kbOpen, '390×480 AI 页键盘展开须挂 html.kb-open').toBe(true);
    expect(aiShrunkCheck.innerHeight).toBe(480);
    expect(aiShrunkCheck.dockRect.top, '#aiInputDock top 须 ≥ 0').toBeGreaterThanOrEqual(0);
    expect(
      aiShrunkCheck.dockRect.bottom,
      `#aiInputDock bottom=${aiShrunkCheck.dockRect.bottom} 须 ≤ 481`,
    ).toBeLessThanOrEqual(aiShrunkCheck.innerHeight + 1);
    expect(aiShrunkCheck.inputRect.top, '#aiInput top 须 ≥ 0').toBeGreaterThanOrEqual(0);
    expect(
      aiShrunkCheck.inputRect.bottom,
      `#aiInput bottom=${aiShrunkCheck.inputRect.bottom} 须 ≤ 481`,
    ).toBeLessThanOrEqual(aiShrunkCheck.innerHeight + 1);
    expect(aiShrunkCheck.scrollHeight, '#aiMessages 须形成超屏滚动').toBeGreaterThan(
      aiShrunkCheck.clientHeight,
    );
    expect(
      aiShrunkCheck.scrollTop + aiShrunkCheck.clientHeight,
      `#aiMessages 须滚到底部 (${aiShrunkCheck.scrollTop}+${aiShrunkCheck.clientHeight} vs ${aiShrunkCheck.scrollHeight})`,
    ).toBeGreaterThanOrEqual(aiShrunkCheck.scrollHeight - 2);

    // 矮视口下验证 #modalAiConfig 完整可见且 .m4-body 真实可滚
    await setDeviceMetrics(390, 320, true, 3);
    const shortModal = await chrome!.ws.evaluate<{
      modalVisible: boolean;
      modalFits: boolean;
      bodyOverflowY: string;
      bodyScrollHeight: number;
      bodyClientHeight: number;
      bodyScrollTopAfter: number;
      bodyScrollable: boolean;
      restoredKbOpen: boolean;
      restoredDockVisible: boolean;
    }>(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      window.DafanAiChat?.openConfigModal?.();
      window.__dafanNativeImeChanged?.(320);
      await wait(220);
      const modal = document.getElementById('modalAiConfig');
      const panel = modal ? modal.querySelector('.modal-dialog.m4-panel') : null;
      const body = modal ? modal.querySelector('.m4-body') : null;
      const panelRect = panel ? panel.getBoundingClientRect() : null;
      const bodyStyle = body ? getComputedStyle(body) : null;
      const modalVisible = Boolean(modal && !modal.classList.contains('hidden'));
      const modalFits = Boolean(panelRect && panelRect.height <= window.innerHeight - 10);
      const bodyOverflowY = bodyStyle ? bodyStyle.overflowY : '';
      const bodyScrollHeight = body ? body.scrollHeight : 0;
      const bodyClientHeight = body ? body.clientHeight : 0;
      let bodyScrollTopAfter = 0;
      if (body) {
        body.scrollTop = 40;
        bodyScrollTopAfter = body.scrollTop;
      }
      const bodyScrollable = Boolean(
        body &&
          (bodyOverflowY === 'auto' || bodyOverflowY === 'scroll') &&
          bodyScrollHeight > bodyClientHeight &&
          bodyScrollTopAfter > 0,
      );
      window.BentoModal.closeAll();
      document.activeElement?.blur?.();
      window.__dafanNativeImeChanged?.(0);
      await wait(240);
      const dock = document.querySelector('.mobile-floating-dock');
      const dockStyle = dock ? getComputedStyle(dock) : null;
      return {
        modalVisible,
        modalFits,
        bodyOverflowY,
        bodyScrollHeight,
        bodyClientHeight,
        bodyScrollTopAfter,
        bodyScrollable,
        restoredKbOpen: document.documentElement.classList.contains('kb-open'),
        restoredDockVisible: dockStyle ? Number.parseFloat(dockStyle.opacity) > 0 && dockStyle.visibility !== 'hidden' : false,
      };
    })()`);
    expect(shortModal.modalVisible).toBe(true);
    expect(shortModal.modalFits, '矮视口下 #modalAiConfig 须完整落在可视区内').toBe(true);
    expect(
      shortModal.bodyScrollHeight,
      `#modalAiConfig .m4-body scrollHeight=${shortModal.bodyScrollHeight} 须 > clientHeight=${shortModal.bodyClientHeight}`,
    ).toBeGreaterThan(shortModal.bodyClientHeight);
    expect(shortModal.bodyScrollTopAfter, '#modalAiConfig .m4-body 真实滚至 > 0').toBeGreaterThan(
      0,
    );
    expect(shortModal.bodyScrollable, '#modalAiConfig .m4-body 须允许且真实发生滚动').toBe(true);
    expect(shortModal.restoredKbOpen, '键盘收起后应移除 html.kb-open').toBe(false);
    expect(shortModal.restoredDockVisible, '键盘收起后悬浮底栏应恢复显示').toBe(true);

    // 视口缩矮（390×844 → 390×500，未聚焦、无键盘）后再聚焦输入框不得误锁 kb-open
    await setDeviceMetrics(390, 844, true, 3);
    await chrome!.ws.evaluate<void>(`(() => {
      document.activeElement?.blur?.();
      window.__dafanNativeImeChanged?.(0);
      window.dispatchEvent(new Event('resize'));
    })()`);
    await setDeviceMetrics(390, 500, true, 3);
    const resizeBaselineCheck = await chrome!.ws.evaluate<{
      kbOpenAfterFocus: boolean;
    }>(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      window.dispatchEvent(new Event('resize'));
      await wait(80);
      window.switchPage('settings');
      await wait(120);
      const input = document.querySelector('#page-settings input[type="url"], #page-settings input[type="text"], #page-settings input');
      input?.focus();
      await wait(160);
      const kbOpenAfterFocus = document.documentElement.classList.contains('kb-open');
      document.activeElement?.blur?.();
      window.__dafanNativeImeChanged?.(0);
      await wait(180);
      return { kbOpenAfterFocus };
    })()`);
    expect(
      resizeBaselineCheck.kbOpenAfterFocus,
      '视口先缩矮（无键盘）再聚焦输入框不得误锁 kb-open',
    ).toBe(false);

    // 2) 全部 13 个含输入弹窗点击遮罩不退出 + 只读弹窗可退出 + PlanPicker 下拉仅收菜单
    await setDeviceMetrics(390, 844, true, 3);
    const backdropResults = await chrome!.ws.evaluate<{
      lockedChecks: { id: string; stayedOpenAfterBackdrop: boolean; closedByCloseBtn: boolean }[];
      storeDetailClosedByBackdrop: boolean;
      planPickerDropdownOnly: {
        dropdownClosed: boolean;
        modalStayedOpen: boolean;
      };
    }>(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const clickAtBackdrop = (modal) => {
        const bd = modal?.querySelector('.modal-backdrop') || modal;
        if (!bd) return;
        const evOpts = { bubbles: true, cancelable: true, clientX: 8, clientY: 8 };
        bd.dispatchEvent(new PointerEvent('pointerdown', evOpts));
        bd.dispatchEvent(new MouseEvent('mousedown', evOpts));
        bd.dispatchEvent(new MouseEvent('click', evOpts));
      };
      const clickClose = (modal) => {
        const btn =
          modal?.querySelector('#shoppingCheckinPromptCloseBtn, #google2TabooClose, button[aria-label="关闭"]') ||
          Array.from(modal?.querySelectorAll('button') || []).find((b) => (b.textContent || '').trim() === '取消');
        btn?.click();
      };

      const lockedSpecs = [
        { id: 'modalAiConfig', open: () => window.DafanAiChat?.openConfigModal?.() },
        { id: 'modalDinerForm', open: () => window.BentoModal.open('dinerForm', null) },
        { id: 'modalMealFinish', open: () => window.BentoModal.open('mealFinish', null) },
        { id: 'modalTimePicker', open: () => window.BentoModal.open('timePicker', null) },
        { id: 'modalRecipeForm', open: () => window.BentoModal.open('recipeForm') },
        { id: 'modalStoreForm', open: () => window.BentoModal.open('storeForm') },
        { id: 'modalIngredientForm', open: () => window.BentoModal.open('ingredientForm') },
        { id: 'modalRecordForm', open: () => window.BentoModal.open('recordForm') },
        { id: 'modalShoppingForm', open: () => window.BentoModal.open('shoppingForm') },
        { id: 'modalToolForm', open: () => window.BentoModal.open('toolForm') },
        { id: 'modalPlanPicker', open: () => window.BentoModal.open('planPicker') },
        {
          id: 'modalShoppingCheckinPrompt',
          open: () => {
            window.openShoppingCheckinPrompt?.({ items: [] });
          },
        },
        {
          id: 'modalTabooSettings',
          open: async () => {
            if (window.DafanDinerAdapter?.openTabooSettings) {
              await window.DafanDinerAdapter.openTabooSettings();
            } else {
              document.getElementById('google2TabooEdit')?.click();
            }
            const deadline = Date.now() + 1500;
            while (Date.now() < deadline) {
              const closeBtn = document.getElementById('google2TabooClose');
              if (closeBtn && !closeBtn.disabled) break;
              await wait(40);
            }
          },
        },
      ];

      const lockedChecks = [];
      for (const spec of lockedSpecs) {
        window.BentoModal.closeAll();
        const el = document.getElementById(spec.id);
        await spec.open();
        await wait(60);
        clickAtBackdrop(el);
        await wait(60);
        const stayedOpenAfterBackdrop = Boolean(el && !el.classList.contains('hidden'));
        clickClose(el);
        await wait(80);
        const closedByCloseBtn = Boolean(el && el.classList.contains('hidden'));
        lockedChecks.push({ id: spec.id, stayedOpenAfterBackdrop, closedByCloseBtn });
      }

      // 纯展示详情弹窗点击遮罩仍可正常关闭
      window.BentoModal.closeAll();
      const storeId = window.BentoService?.stores?.data?.[0]?.id;
      window.BentoModal.open('storeDetail', storeId || 's1');
      await wait(80);
      const sd = document.getElementById('modalStoreDetail');
      clickAtBackdrop(sd);
      await wait(80);
      const storeDetailClosedByBackdrop = Boolean(sd && sd.classList.contains('hidden'));

      // PlanPicker 下拉展开时点遮罩仅收下拉不关弹窗
      window.BentoModal.closeAll();
      window.BentoModal.open('planPicker');
      await wait(60);
      const pp = document.getElementById('modalPlanPicker');
      const dd = document.getElementById('comboboxDropdown');
      dd?.classList.remove('hidden');
      clickAtBackdrop(pp);
      await wait(60);
      const planPickerDropdownOnly = {
        dropdownClosed: Boolean(dd && dd.classList.contains('hidden')),
        modalStayedOpen: Boolean(pp && !pp.classList.contains('hidden')),
      };
      window.BentoModal.closeAll();

      return { lockedChecks, storeDetailClosedByBackdrop, planPickerDropdownOnly };
    })()`);

    expect(backdropResults.lockedChecks.length).toBe(13);
    for (const check of backdropResults.lockedChecks) {
      expect(check.stayedOpenAfterBackdrop, `${check.id} 点击遮罩不得关闭`).toBe(true);
      expect(check.closedByCloseBtn, `${check.id} 点击关闭/取消按钮须正常关闭`).toBe(true);
    }
    expect(
      backdropResults.storeDetailClosedByBackdrop,
      '#modalStoreDetail 点击遮罩须正常关闭',
    ).toBe(true);
    expect(backdropResults.planPickerDropdownOnly.dropdownClosed, 'PlanPicker 下拉须被收起').toBe(
      true,
    );
    expect(
      backdropResults.planPickerDropdownOnly.modalStayedOpen,
      'PlanPicker 下拉展开时点遮罩不得关闭弹窗',
    ).toBe(true);

    // 3) #settingsAiConfigBtn 进入厨房小搭后回设置页只压栈 1 次 + closeAll 清理 modalAiConfig & modalDinerForm
    const stackCheck = await chrome!.ws.evaluate<{
      stackLenAfterOpen: number;
      aiConfigVisibleAfterOneClose: boolean;
      stackLenAfterOneClose: number;
      bothClosedByCloseAll: boolean;
      stackLenAfterCloseAll: number;
    }>(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      window.BentoModal.closeAll();
      window.switchPage('ai');
      await wait(120);
      window.switchPage('settings');
      await wait(120);
      document.getElementById('settingsAiConfigBtn')?.click();
      await wait(100);
      const stackLenAfterOpen = window.BentoModal.modalStack.length;
      document.querySelector('#modalAiConfig button[aria-label="关闭"]')?.click();
      await wait(80);
      const aiConfigVisibleAfterOneClose = !document
        .getElementById('modalAiConfig')
        ?.classList.contains('hidden');
      const stackLenAfterOneClose = window.BentoModal.modalStack.length;

      window.DafanAiChat?.openConfigModal?.();
      window.BentoModal.open('dinerForm', null);
      await wait(80);
      window.BentoModal.closeAll();
      await wait(60);
      const bothClosedByCloseAll =
        Boolean(document.getElementById('modalAiConfig')?.classList.contains('hidden')) &&
        Boolean(document.getElementById('modalDinerForm')?.classList.contains('hidden'));
      return {
        stackLenAfterOpen,
        aiConfigVisibleAfterOneClose,
        stackLenAfterOneClose,
        bothClosedByCloseAll,
        stackLenAfterCloseAll: window.BentoModal.modalStack.length,
      };
    })()`);

    expect(stackCheck.stackLenAfterOpen, '#settingsAiConfigBtn 应仅压栈 1 次').toBe(1);
    expect(stackCheck.aiConfigVisibleAfterOneClose, '点 1 次 × 即应关闭 #modalAiConfig').toBe(
      false,
    );
    expect(stackCheck.stackLenAfterOneClose).toBe(0);
    expect(stackCheck.bothClosedByCloseAll, 'closeAll 须关闭 modalAiConfig 与 modalDinerForm').toBe(
      true,
    );
    expect(stackCheck.stackLenAfterCloseAll).toBe(0);

    // 同顶栈 BentoModal.open 传入不同 payload 时刷新 DOM 且 modalStack.length 仍为 1
    const payloadRefresh = await chrome!.ws.evaluate<{
      firstName: string;
      secondName: string;
      secondId: string;
      stackLen: number;
    }>(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      window.BentoModal.closeAll();
      window.BentoModal.open('toolForm', { id: 't1', name: '甲锅', category: '慢炖', status: 'normal' });
      await wait(60);
      const firstName = document.getElementById('formToolName')?.value || '';
      window.BentoModal.open('toolForm', { id: 't2', name: '乙锅', category: '慢炖', status: 'normal' });
      await wait(60);
      const secondName = document.getElementById('formToolName')?.value || '';
      const secondId = document.getElementById('formToolId')?.value || '';
      const stackLen = window.BentoModal.modalStack.length;
      window.BentoModal.closeAll();
      return { firstName, secondName, secondId, stackLen };
    })()`);
    expect(payloadRefresh.firstName).toBe('甲锅');
    expect(payloadRefresh.secondName).toBe('乙锅');
    expect(payloadRefresh.secondId).toBe('t2');
    expect(payloadRefresh.stackLen, '同顶栈切换 payload 不得重复压栈').toBe(1);
  }, 180000);

  it('T-014：软键盘多帧展开/同焦点二次唤起补滚 & 全局 Escape 顶层浮层防穿透', async () => {
    await setDeviceMetrics(390, 844, true, 3);
    await navigate(baseUrl);
    await installM4RemoteStubs();

    const imeScrollCheck = await chrome!.ws.evaluate<{
      multiFrameScrollCalls: number;
      reopenScrollCalls: number;
      focusedIsNotAi: boolean;
      actuallyFocused: boolean;
    }>(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      window.BentoModal.closeAll();
      window.BentoModal.open('toolForm', null);
      await wait(120);
      const input = document.getElementById('formToolNotes');
      const focusedIsNotAi = Boolean(input && input.id !== 'aiInput');
      if (!input) return { multiFrameScrollCalls: 0, reopenScrollCalls: 0, focusedIsNotAi: false, actuallyFocused: false };

      let scrollCalls = 0;
      const origScrollIntoView = Element.prototype.scrollIntoView;
      Element.prototype.scrollIntoView = function (...args) {
        if (this === input) scrollCalls += 1;
        return origScrollIntoView.apply(this, args);
      };
      try {
        // 先聚焦并完成初次展开基线
        input.focus();
        const actuallyFocused = document.activeElement === input;
        await wait(280);
        scrollCalls = 0;

        // 模拟多帧递增软键盘展开 + 候选词栏增高（20 -> 120 -> 260 -> 320 -> 360）
        for (const h of [20, 120, 260, 320, 360]) {
          window.__dafanNativeImeChanged?.(h);
          await wait(20);
        }
        await wait(160);
        const multiFrameScrollCalls = scrollCalls;

        // 模拟系统返回键收起键盘（未 blur），然后同焦点再次唤起（320 -> 0 -> 320）
        scrollCalls = 0;
        window.__dafanNativeImeChanged?.(0);
        await wait(60);
        window.__dafanNativeImeChanged?.(320);
        await wait(200);
        const reopenScrollCalls = scrollCalls;

        input.blur();
        window.__dafanNativeImeChanged?.(0);
        window.BentoModal.closeAll();
        await wait(100);
        return { multiFrameScrollCalls, reopenScrollCalls, focusedIsNotAi, actuallyFocused };
      } finally {
        Element.prototype.scrollIntoView = origScrollIntoView;
      }
    })()`);

    expect(imeScrollCheck.focusedIsNotAi, '应针对非 #aiInput 控件验证').toBe(true);
    expect(imeScrollCheck.actuallyFocused, '非 #aiInput 输入框须真正获得焦点').toBe(true);
    expect(
      imeScrollCheck.multiFrameScrollCalls,
      '多帧递增 __dafanNativeImeChanged 防抖后应至少补滚 1 次',
    ).toBeGreaterThanOrEqual(1);
    expect(
      imeScrollCheck.reopenScrollCalls,
      '同焦点关闭再开（320 -> 0 -> 320 未触发 blur/focusin）应自动补滚',
    ).toBeGreaterThanOrEqual(1);

    const escapeGuardCheck = await chrome!.ws.evaluate<{
      afterDestructive: {
        resolved: boolean;
        overlayHidden: boolean;
        stackLen: number;
        modalVisible: boolean;
      };
      afterPinUnlock: { stackLen: number; modalVisible: boolean };
      afterSecurityModal: { stackLen: number; modalVisible: boolean };
      afterLightbox: { lightboxHidden: boolean; stackLen: number; modalVisible: boolean };
      afterNormalEsc: { stackLen: number; modalVisible: boolean };
      drawerAfterPinEsc: boolean;
      drawerAfterSecurityEsc: boolean;
      drawerAfterNormalEsc: boolean;
    }>(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const pressEsc = () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      };
      window.BentoModal.closeAll();
      window.BentoModal.open('toolForm', null);
      await wait(60);
      const modal = document.getElementById('modalToolForm');

      // 1) 调用真实 openMobileConfirmOverlay：Escape 应取消并返回 false，且不穿透关闭底层 BentoModal
      const destructive = document.getElementById('mobileDestructiveConfirmOverlay');
      let destructiveResolved = true;
      const confirmPromise = window
        .openMobileConfirmOverlay({
          title: '测试删除',
          message: '确认删除吗？',
          onConfirm: async () => {},
        })
        .then((res) => {
          destructiveResolved = res;
        });
      await wait(40);
      pressEsc();
      await confirmPromise;
      await wait(40);
      const afterDestructive = {
        resolved: destructiveResolved,
        overlayHidden: Boolean(destructive && destructive.classList.contains('hidden')),
        stackLen: window.BentoModal.modalStack.length,
        modalVisible: Boolean(modal && !modal.classList.contains('hidden')),
      };

      // 2) PIN 解锁框可见时，Escape 不得穿透关闭底层 BentoModal
      const pinUnlock = document.getElementById('modalPinUnlock');
      pinUnlock?.classList.remove('hidden');
      pressEsc();
      await wait(40);
      const afterPinUnlock = {
        stackLen: window.BentoModal.modalStack.length,
        modalVisible: Boolean(modal && !modal.classList.contains('hidden')),
      };
      pinUnlock?.classList.add('hidden');

      // 3) 安全弹窗可见时，Escape 不得穿透关闭底层 BentoModal
      const taboo = document.getElementById('modalTabooSettings');
      taboo?.classList.remove('hidden');
      pressEsc();
      await wait(40);
      const afterSecurityModal = {
        stackLen: window.BentoModal.modalStack.length,
        modalVisible: Boolean(modal && !modal.classList.contains('hidden')),
      };
      taboo?.classList.add('hidden');

      // 4) 图片灯箱可见时，Escape 仅关闭灯箱，不穿透关闭底层 BentoModal
      const lightbox = document.getElementById('modalImageLightbox');
      lightbox?.classList.remove('hidden');
      pressEsc();
      await wait(40);
      const afterLightbox = {
        lightboxHidden: Boolean(lightbox && lightbox.classList.contains('hidden')),
        stackLen: window.BentoModal.modalStack.length,
        modalVisible: Boolean(modal && !modal.classList.contains('hidden')),
      };

      // 5) 顶层无浮层后，Escape 正常关闭底层 BentoModal
      pressEsc();
      await wait(40);
      const afterNormalEsc = {
        stackLen: window.BentoModal.modalStack.length,
        modalVisible: Boolean(modal && !modal.classList.contains('hidden')),
      };

      // 6) P2-2：抽屉打开时，PIN 解锁框 / 安全弹窗可见按 Escape 不得穿透关闭抽屉
      const viewport = document.getElementById('appViewport');
      const pressDocEsc = () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      };
      window.toggleDrawer(true);
      await wait(120);
      pinUnlock?.classList.remove('hidden');
      pressDocEsc();
      await wait(40);
      const drawerAfterPinEsc = Boolean(viewport?.classList.contains('drawer-open'));
      pinUnlock?.classList.add('hidden');

      taboo?.classList.remove('hidden');
      pressDocEsc();
      await wait(40);
      const drawerAfterSecurityEsc = Boolean(viewport?.classList.contains('drawer-open'));
      taboo?.classList.add('hidden');

      pressDocEsc();
      await wait(120);
      const drawerAfterNormalEsc = Boolean(viewport?.classList.contains('drawer-open'));

      return {
        afterDestructive,
        afterPinUnlock,
        afterSecurityModal,
        afterLightbox,
        afterNormalEsc,
        drawerAfterPinEsc,
        drawerAfterSecurityEsc,
        drawerAfterNormalEsc,
      };
    })()`);

    expect(escapeGuardCheck.afterDestructive).toEqual({
      resolved: false,
      overlayHidden: true,
      stackLen: 1,
      modalVisible: true,
    });
    expect(escapeGuardCheck.afterPinUnlock).toEqual({ stackLen: 1, modalVisible: true });
    expect(escapeGuardCheck.afterSecurityModal).toEqual({ stackLen: 1, modalVisible: true });
    expect(escapeGuardCheck.afterLightbox).toEqual({
      lightboxHidden: true,
      stackLen: 1,
      modalVisible: true,
    });
    expect(escapeGuardCheck.afterNormalEsc).toEqual({ stackLen: 0, modalVisible: false });
    expect(escapeGuardCheck.drawerAfterPinEsc, '抽屉 + PIN 解锁框按 Esc 不得关抽屉').toBe(true);
    expect(escapeGuardCheck.drawerAfterSecurityEsc, '抽屉 + 安全弹窗按 Esc 不得关抽屉').toBe(true);
    expect(escapeGuardCheck.drawerAfterNormalEsc, '顶层无浮层后按 Esc 正常关抽屉').toBe(false);
  }, 180000);

  it('T-013：CDP 6× CPU 节流下切主题无 Tailwind 运行时样式重写且帧耗时/RecalcStyle 受控', async () => {
    await setDeviceMetrics(390, 844, true, 3);
    await navigate(baseUrl);
    await installM4RemoteStubs();
    // 屏蔽应用启动背景请求失败经 adapter 产生的 toast（与本测试无关），避免其 opacity/transform 过渡污染 CSSTransition 采样
    await chrome!.ws.evaluate<void>(`(() => {
      window.showToast = () => {};
      const t = document.getElementById('toastNotification');
      if (t) {
        t.classList.remove('is-shown');
        t.classList.add('hidden');
      }
    })()`);
    await chrome!.ws.evaluate<void>(`new Promise((r) => setTimeout(r, 600))`);
    await chrome!.ws.send('Performance.enable');
    await chrome!.ws.send('Emulation.setCPUThrottlingRate', { rate: 6 });

    try {
      const readMetrics = async () => {
        const result = (await chrome!.ws.send('Performance.getMetrics')) as {
          metrics: { name: string; value: number }[];
        };
        const map: Record<string, number> = {};
        for (const m of result.metrics) map[m.name] = m.value;
        return map;
      };

      const switchAndMeasure = async (theme: 'dark' | 'light', opts?: { disableVt?: boolean }) => {
        // 采样前等待上一轮转场伪树清理/动画帧落定，避免把上一轮残余重算计入本轮
        await chrome!.ws.evaluate<void>(`new Promise((r) => setTimeout(r, 260))`);
        const before = await readMetrics();
        const disableVt = Boolean(opts?.disableVt);
        const detail = await chrome!.ws.evaluate<{
          firstFrameMs: number;
          styleMutCount: number;
          transitionCount: number;
          transitionTargets: string[];
          hasFlipClass: boolean;
          hasStaticStyle: boolean;
          theme: string;
          vtCalls: number;
          updateDoneTransitions: number;
          finishedTransitions: number;
        }>(`new Promise((resolve) => {
          const disableVt = ${disableVt ? 'true' : 'false'};
          let styleMutCount = 0;
          const mo = new MutationObserver((muts) => {
            for (const m of muts) {
              if (m.target && (m.target.tagName === 'STYLE' || m.target.parentElement?.tagName === 'STYLE')) {
                styleMutCount += 1;
              }
              if (m.type === 'childList') {
                for (const n of m.addedNodes) {
                  if (n.tagName === 'STYLE') styleMutCount += 1;
                }
              }
            }
          });
          mo.observe(document.head, { childList: true, subtree: true, characterData: true });
          const countCssTransitions = () =>
            document
              .getAnimations({ subtree: true })
              .filter((anim) => anim.constructor?.name === 'CSSTransition').length;
          let vtCalls = 0;
          let updateDoneTransitions = 0;
          let finishedTransitions = 0;
          const origVt = document.startViewTransition;
          const hadOwnVt = Object.prototype.hasOwnProperty.call(document, 'startViewTransition');
          if (disableVt) {
            Object.defineProperty(document, 'startViewTransition', {
              value: undefined,
              configurable: true,
              writable: true,
            });
          } else if (typeof origVt === 'function') {
            document.startViewTransition = (cb) => {
              vtCalls += 1;
              const vt = origVt.call(document, cb);
              // 异步更新生效阶段（update callback 已应用新主题 DOM、转场动画开始）采样逐元素 CSSTransition 数量
              vt.updateCallbackDone
                ?.then?.(() => {
                  updateDoneTransitions = Math.max(updateDoneTransitions, countCssTransitions());
                })
                ?.catch?.(() => {});
              // 转场完成后再次采样，确认无残留逐元素颜色/阴影过渡
              vt.finished
                ?.then?.(() => {
                  finishedTransitions = countCssTransitions();
                })
                ?.catch?.(() => {});
              return vt;
            };
          }
          const t0 = performance.now();
          window.setAppTheme('${theme}');
          const hasFlipClass = document.documentElement.classList.contains('m1-theme-flip');
          const transitions = document
            .getAnimations({ subtree: true })
            .filter((anim) => anim.constructor?.name === 'CSSTransition');
          const transitionCount = transitions.length;
          const transitionTargets = transitions.map(
            (anim) =>
              (anim.transitionProperty || anim.id) +
              '@' +
              (anim.effect?.target?.tagName || '') +
              '#' +
              (anim.effect?.target?.id || '') +
              '.' +
              String(anim.effect?.target?.className || '').slice(0, 30),
          );
          let firstFrameMs = 0;
          requestAnimationFrame(() => {
            firstFrameMs = Math.round((performance.now() - t0) * 10) / 10;
          });
          // 使用定长静默窗口而非高频 rAF 泵，避免无关的既有 CSS keyframe 动画被强制逐帧计入 RecalcStyle
          setTimeout(() => {
            mo.disconnect();
            if (hadOwnVt) document.startViewTransition = origVt;
            else delete document.startViewTransition;
            resolve({
              firstFrameMs,
              styleMutCount,
              transitionCount,
              transitionTargets,
              hasFlipClass,
              hasStaticStyle: Boolean(document.getElementById('dafan-tailwind-static')),
              theme: document.documentElement.getAttribute('data-theme') || 'light',
              vtCalls,
              updateDoneTransitions,
              finishedTransitions,
            });
          }, 360);
        })`);
        const after = await readMetrics();
        return {
          ...detail,
          recalcStyleCount:
            Math.round((after.RecalcStyleCount - before.RecalcStyleCount) * 10) / 10,
          recalcStyleDurationMs:
            Math.round((after.RecalcStyleDuration - before.RecalcStyleDuration) * 10000) / 10,
          taskDurationMs: Math.round((after.TaskDuration - before.TaskDuration) * 10000) / 10,
        };
      };

      const first = await switchAndMeasure('dark');
      const second = await switchAndMeasure('light');
      const third = await switchAndMeasure('dark');
      const fourth = await switchAndMeasure('light');
      // 同条件对照：关闭 View Transition 时 RecalcStyleCount 必须 ≤ 4，与正常根快照掀页（≤ 16）区分
      const baselineDark = await switchAndMeasure('dark', { disableVt: true });
      const baselineLight = await switchAndMeasure('light', { disableVt: true });
      console.info(
        `[chromium-safe-area] T-013 6x CPU 切主题实测: ${JSON.stringify({
          first,
          second,
          third,
          fourth,
          baselineDark,
          baselineLight,
        })}`,
      );

      for (const sample of [first, second, third, fourth]) {
        expect(sample.hasStaticStyle, '须挂载静态 Tailwind 样式节点').toBe(true);
        expect(sample.styleMutCount, '切主题不得重写任何 <style> 节点').toBe(0);
        expect(
          sample.transitionCount,
          `切主题不得触发任何 CSSTransition 过渡风暴: ${JSON.stringify(sample.transitionTargets)}`,
        ).toBe(0);
        expect(sample.vtCalls, '正常掀页必须触发 startViewTransition').toBeGreaterThanOrEqual(1);
        expect(
          sample.updateDoneTransitions,
          'View Transition 异步更新生效阶段不得出现逐元素 CSSTransition',
        ).toBe(0);
        expect(
          sample.finishedTransitions,
          'View Transition 完成后不得残留逐元素 CSSTransition',
        ).toBe(0);
        expect(sample.hasFlipClass, '不得再挂 m1-theme-flip 掀页类').toBe(false);
        expect(
          sample.recalcStyleCount,
          // T-015 恢复 260ms 纯根快照 View Transition：需容纳过渡伪树建立/回收与 clip-path 关键帧的有限次样式重算，
          // 同时仍严格约束无逐元素颜色过渡、零 <style> 重写（阈值放宽至 ≤ 16，避免帧数波动误报）。
          `6× CPU 节流下切主题 RecalcStyle 次数=${sample.recalcStyleCount} 须 ≤ 16（含根快照转场周期）`,
        ).toBeLessThanOrEqual(16);
      }
      for (const baseline of [baselineDark, baselineLight]) {
        expect(baseline.vtCalls, '关闭 View Transition 对照不得调用 startViewTransition').toBe(0);
        expect(baseline.transitionCount, '关闭 View Transition 对照不得有 CSSTransition').toBe(0);
        expect(baseline.updateDoneTransitions).toBe(0);
        expect(baseline.finishedTransitions).toBe(0);
        expect(
          baseline.recalcStyleCount,
          `关闭 View Transition 同条件对照 RecalcStyle 次数=${baseline.recalcStyleCount} 须 ≤ 4`,
        ).toBeLessThanOrEqual(4);
      }
      expect(first.theme).toBe('dark');
      expect(second.theme).toBe('light');
      expect(baselineDark.theme).toBe('dark');
      expect(baselineLight.theme).toBe('light');
    } finally {
      await chrome!.ws.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    }
  }, 180000);

  /** T-015 冰箱/分类专用 fetch 夹具：真实走 adapter 请求链路，只替换本地 API 数据源。 */
  const T015_PANTRY_MOCK = `(() => {
    const nativeFetch = window.fetch.bind(window);
    const iso = () => new Date().toISOString();
    const state = {
      requests: [],
      seq: 0,
      ingredients: {
        't15-milk': {
          id: 't15-milk', name: '牛奶', category: '蛋奶豆制', imagePath: '/uploads/milk-cover.webp',
          quantity: 500, unit: 'MILLILITER', purchaseDate: '2026-12-28', expiryDate: '2027-01-05',
          location: '冷藏室', minStock: 100, maxStock: 2000, opened: true, notes: '低温鲜奶', version: 1,
          batches: [
            { id: 'b-m1', quantity: 200, unit: 'MILLILITER', purchaseDate: '2026-12-28', expiryDate: '2027-01-05', location: '冷藏室', opened: true, consumePriority: true },
            { id: 'b-m2', quantity: 300, unit: 'MILLILITER', purchaseDate: '2026-12-29', expiryDate: '2027-01-08', location: '冷藏室', opened: false, consumePriority: false }
          ]
        },
        't15-potato': {
          id: 't15-potato', name: '土豆', category: '蔬菜', imagePath: null,
          quantity: 500, unit: 'GRAM', purchaseDate: null, expiryDate: '2027-01-06',
          location: '果蔬保鲜', minStock: null, maxStock: null, opened: false, notes: null, version: 1,
          batches: [
            { id: 'b-p1', quantity: 200, unit: 'GRAM', purchaseDate: null, expiryDate: '2027-01-02', location: '果蔬保鲜', opened: false, consumePriority: false },
            { id: 'b-p2', quantity: 300, unit: 'GRAM', purchaseDate: null, expiryDate: '2027-01-04', location: '果蔬保鲜', opened: false, consumePriority: false }
          ]
        },
        't15-scallion': {
          id: 't15-scallion', name: '小葱', category: '蔬菜', imagePath: null,
          quantity: 50, unit: 'GRAM', purchaseDate: null, expiryDate: '2027-01-03',
          location: '果蔬保鲜', minStock: null, maxStock: null, opened: false, notes: null, version: 1,
          batches: [{ id: 'b-s1', quantity: 50, unit: 'GRAM', purchaseDate: null, expiryDate: '2027-01-03', location: '果蔬保鲜', opened: false, consumePriority: false }]
        }
      },
      lists: [{ id: 't15-list', name: '补货清单', version: 1, items: [] }]
    };
    const ingredientDto = (item) => ({
      id: item.id, name: item.name, category: item.category, imagePath: item.imagePath,
      quantity: item.quantity, unit: item.unit, purchaseDate: item.purchaseDate, expiryDate: item.expiryDate,
      location: item.location, minStock: item.minStock, maxStock: item.maxStock, opened: !!item.opened,
      notes: item.notes == null ? null : item.notes, version: item.version,
      batches: (item.batches || []).map((b) => ({
        id: b.id, ingredientId: item.id, quantity: b.quantity, unit: b.unit,
        purchaseDate: b.purchaseDate || null, expiryDate: b.expiryDate || null,
        location: b.location || null, opened: !!b.opened, consumePriority: !!b.consumePriority,
        notes: null, version: 1, deletedAt: null, createdAt: iso(), updatedAt: iso()
      })),
      createdAt: iso(), updatedAt: iso()
    });
    const json = (data, status) => new Response(JSON.stringify({ success: true, data, error: null }), { status: status || 200, headers: { 'Content-Type': 'application/json' } });
    const fail = (status, code, message) => new Response(JSON.stringify({ success: false, data: null, error: { code, message } }), { status, headers: { 'Content-Type': 'application/json' } });
    const readBody = (init) => { try { return init && init.body ? JSON.parse(String(init.body)) : {}; } catch (e) { return {}; } };
    const route = async (method, parts, body) => {
      const root = parts[0], id = parts[1], action = parts[2];
      if (root === 'ingredients') {
        if (method === 'GET' && !id) {
          const items = Object.keys(state.ingredients).map((key) => ingredientDto(state.ingredients[key]));
          return json({ items, total: items.length, page: 1, pageSize: 100, totalPages: 1 });
        }
        if (method === 'GET' && id && !action) {
          const item = state.ingredients[id];
          return item ? json(ingredientDto(item)) : fail(404, 'INGREDIENT_NOT_FOUND', '食材不存在');
        }
        if (method === 'PUT' && id && !action) {
          const item = state.ingredients[id];
          if (!item) return fail(404, 'INGREDIENT_NOT_FOUND', '食材不存在');
          if (Number(body.version) !== Number(item.version)) return fail(409, 'VERSION_CONFLICT', '食材版本冲突，请刷新后重试');
          ['name', 'category', 'unit', 'imagePath', 'minStock', 'maxStock', 'notes', 'purchaseDate', 'expiryDate', 'location', 'opened'].forEach((key) => {
            if (body[key] !== undefined) item[key] = body[key];
          });
          if (body.quantity !== undefined) {
            const delta = Number(body.quantity) - Number(item.quantity);
            item.quantity = Number(body.quantity);
            if (delta > 0) {
              item.batches.push({ id: 'b-new-' + (++state.seq), quantity: delta, unit: item.unit, purchaseDate: item.purchaseDate, expiryDate: item.expiryDate, location: item.location, opened: !!item.opened, consumePriority: false });
            }
          }
          if (Array.isArray(body.batches)) {
            item.batches = body.batches.map((b) => ({ id: b.id || 'b-rep-' + (++state.seq), quantity: Number(b.quantity) || 0, unit: b.unit || item.unit, purchaseDate: b.purchaseDate || null, expiryDate: b.expiryDate || null, location: b.location || null, opened: !!b.opened, consumePriority: !!b.consumePriority }));
          }
          item.version = Number(item.version) + 1;
          return json(ingredientDto(item));
        }
        if (method === 'POST' && id && action === 'consume') {
          const item = state.ingredients[id];
          if (!item) return fail(404, 'INGREDIENT_NOT_FOUND', '食材不存在');
          if (Number(body.ingredientVersion) !== Number(item.version)) return fail(409, 'VERSION_CONFLICT', '食材版本冲突，请刷新后重试');
          if (body.mode === 'ALL') item.quantity = 0;
          else item.quantity = Math.max(0, Number(item.quantity) - Number(body.quantity));
          item.version = Number(item.version) + 1;
          return json({ ingredient: ingredientDto(item), consumedQuantity: body.quantity == null ? null : body.quantity, consumedUnit: body.unit || item.unit, mode: body.mode });
        }
        if (method === 'POST' && !id) {
          const newId = 't15-ing-' + (++state.seq);
          const batches = Array.isArray(body.batches) && body.batches.length ? body.batches : [{ quantity: Number(body.quantity) || 0, unit: body.unit }];
          const quantity = batches.reduce((sum, b) => sum + Number(b.quantity || 0), 0);
          state.ingredients[newId] = {
            id: newId, name: body.name, category: body.category || '其他', imagePath: body.imagePath || null,
            quantity, unit: body.unit, purchaseDate: null, expiryDate: null, location: null,
            minStock: body.minStock == null ? null : body.minStock, maxStock: body.maxStock == null ? null : body.maxStock,
            opened: false, notes: body.notes == null ? null : body.notes, version: 1,
            batches: batches.map((b, i) => ({ id: 'b-c-' + state.seq + '-' + i, quantity: Number(b.quantity) || 0, unit: b.unit || body.unit, purchaseDate: b.purchaseDate || null, expiryDate: b.expiryDate || null, location: b.location || null, opened: !!b.opened, consumePriority: !!b.consumePriority }))
          };
          return json(ingredientDto(state.ingredients[newId]), 201);
        }
      }
      if (root === 'shopping-lists') {
        if (method === 'GET' && !id) return json(state.lists.map((l) => ({ id: l.id, name: l.name, status: 'ACTIVE', version: l.version, items: l.items, createdAt: iso(), updatedAt: iso() })));
        if (method === 'GET' && id) {
          const l = state.lists.find((x) => x.id === id);
          return l ? json({ id: l.id, name: l.name, status: 'ACTIVE', version: l.version, items: l.items, createdAt: iso(), updatedAt: iso() }) : fail(404, 'NOT_FOUND', '清单不存在');
        }
        return json({});
      }
      if (root === 'diners') return json({ items: [], total: 0, page: 1, pageSize: 100 });
      if (root === 'settings') return json({});
      if (root === 'dashboard') return json({});
      if (method === 'GET') return json([]);
      return json({});
    };
    window.fetch = async function (input, init) {
      const raw = typeof input === 'string' ? input : (input && input.url) || '';
      let url = null;
      try { url = new URL(raw, location.origin); } catch (e) { url = null; }
      if (!url || url.origin !== location.origin || url.pathname.indexOf('/api/v1/') !== 0) return nativeFetch(input, init);
      const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
      const parts = url.pathname.slice('/api/v1/'.length).split('/').filter(Boolean);
      const body = readBody(init);
      const response = await route(method, parts, body);
      state.requests.push({ method, path: url.pathname, body, status: response.status });
      return response;
    };
    window.__t15 = { state };
    return true;
  })()`;

  it('T-015 AC1 冰箱步进器：+ 增量批次载荷、连点队列、- 不弹详情与减至 0 补料', async () => {
    await setDeviceMetrics(390, 844, true, 3);
    await navigate(baseUrl);
    await installM4RemoteStubs();
    const installed = await chrome!.ws.evaluate<boolean>(T015_PANTRY_MOCK);
    expect(installed).toBe(true);
    await chrome!.ws.evaluate<void>(`window.BentoService.pantry.reload()`);
    await chrome!.ws.evaluate<void>(
      `window.switchPage('utensils'); new Promise((r) => setTimeout(r, 220))`,
    );

    const plusResult = await chrome!.ws.evaluate<{
      beforeText: string;
      putBody: Record<string, unknown> | null;
      stockText: string;
      detailHidden: boolean;
      category: string;
      mappedIcon: string;
      mappedImagePath: string;
      fridgeCats: Array<{ name: string; category: string }>;
    }>(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      window.BentoModal.closeAll();
      window.switchPage('utensils');
      await wait(120);
      const milk = window.BentoService.pantry.getById('t15-milk');
      const card = document.querySelector('[data-pantry-id="t15-milk"]');
      const beforeText = card.querySelector('.stepper-val').textContent;
      window.__t15.state.requests.length = 0;
      card.querySelector('.stepper-btn:last-child').click();
      await wait(260);
      const cardAfter = document.querySelector('[data-pantry-id="t15-milk"]');
      const putReq = window.__t15.state.requests.find((r) => r.method === 'PUT' && r.path.indexOf('/ingredients/') >= 0);
      const fridge = window.DafanAI && window.DafanAI.normalizeCard
        ? window.DafanAI.normalizeCard({ kind: 'FRIDGE_BATCH', title: 't', items: [{ name: '牛奶', qty: 1, unit: '盒' }, { name: '土豆', qty: 1, unit: '个' }] })
        : null;
      const fridgeCats = fridge && fridge.items ? fridge.items.map((it) => ({ name: it.name, category: it.category })) : [];
      return {
        beforeText,
        putBody: putReq ? putReq.body : null,
        stockText: cardAfter.querySelector('.stepper-val').textContent,
        detailHidden: document.getElementById('modalIngredientDetail').classList.contains('hidden'),
        category: milk ? milk.category : '',
        mappedIcon: milk ? milk.icon : '',
        mappedImagePath: milk ? milk.imagePath : '',
        fridgeCats
      };
    })()`);
    expect(plusResult.beforeText).toBe('500ml');
    expect(plusResult.stockText).toBe('550ml');
    expect(plusResult.detailHidden).toBe(true);
    expect(plusResult.putBody).toMatchObject({
      name: '牛奶',
      category: '蛋奶豆制',
      unit: 'MILLILITER',
      imagePath: '/uploads/milk-cover.webp',
      minStock: 100,
      maxStock: 2000,
      notes: '低温鲜奶',
      version: 1,
      quantity: 550,
    });
    for (const omitted of ['batches', 'purchaseDate', 'expiryDate', 'location', 'opened']) {
      expect(omitted in plusResult.putBody!, `PUT 严禁携带 ${omitted}`).toBe(false);
    }
    expect(plusResult.putBody!.imagePath).not.toBe('🥛');
    expect(plusResult.category).toBe('蛋奶豆制');
    expect(plusResult.mappedIcon).toBe('🥛');
    expect(plusResult.mappedImagePath).toBe('/uploads/milk-cover.webp');
    expect(plusResult.fridgeCats.find((c) => c.name === '牛奶')?.category).toBe('蛋奶豆制');
    expect(plusResult.fridgeCats.find((c) => c.name === '土豆')?.category).toBe('蔬菜');

    const rapid = await chrome!.ws.evaluate<{
      potatoPuts: Array<Record<string, unknown>>;
      afterPlus: string;
      potatoConsumes: Array<Record<string, unknown>>;
      afterMinus: string;
      finalVal: string;
      scallionDepleted: boolean;
      scallionRestock: boolean;
      detailHidden: boolean;
    }>(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const cardOf = (id) => document.querySelector('[data-pantry-id="' + id + '"]');
      window.__t15.state.requests.length = 0;
      const plus = cardOf('t15-potato').querySelector('.stepper-btn:last-child');
      plus.click();
      plus.click();
      await wait(460);
      const potatoPuts = window.__t15.state.requests
        .filter((r) => r.method === 'PUT' && r.path.indexOf('/ingredients/t15-potato') >= 0)
        .map((r) => ({ version: r.body.version, quantity: r.body.quantity, hasBatches: 'batches' in r.body, hasPurchaseDate: 'purchaseDate' in r.body, hasLocation: 'location' in r.body }));
      const afterPlus = cardOf('t15-potato').querySelector('.stepper-val').textContent;
      window.__t15.state.requests.length = 0;
      const minus = cardOf('t15-potato').querySelector('.stepper-btn:first-child');
      minus.click();
      minus.click();
      await wait(460);
      const potatoConsumes = window.__t15.state.requests
        .filter((r) => r.method === 'POST' && r.path.indexOf('/consume') >= 0)
        .map((r) => ({ mode: r.body.mode, quantity: r.body.quantity, version: r.body.ingredientVersion }));
      const afterMinus = cardOf('t15-potato').querySelector('.stepper-val').textContent;
      cardOf('t15-potato').querySelector('.stepper-btn:last-child').click();
      await wait(240);
      cardOf('t15-potato').querySelector('.stepper-btn:first-child').click();
      await wait(240);
      cardOf('t15-potato').querySelector('.stepper-btn:last-child').click();
      await wait(260);
      const finalVal = cardOf('t15-potato').querySelector('.stepper-val').textContent;
      cardOf('t15-scallion').querySelector('.stepper-btn:first-child').click();
      await wait(280);
      const scallionAfter = cardOf('t15-scallion');
      return {
        potatoPuts,
        afterPlus,
        potatoConsumes,
        afterMinus,
        finalVal,
        scallionDepleted: !!scallionAfter && scallionAfter.classList.contains('is-depleted') && scallionAfter.textContent.indexOf('已用尽') >= 0,
        scallionRestock: !!scallionAfter && scallionAfter.textContent.indexOf('补料') >= 0 && !scallionAfter.querySelector('.stepper-btn'),
        detailHidden: document.getElementById('modalIngredientDetail').classList.contains('hidden')
      };
    })()`);
    expect(rapid.potatoPuts).toHaveLength(2);
    expect(rapid.potatoPuts[0]).toMatchObject({
      version: 1,
      quantity: 550,
      hasBatches: false,
      hasPurchaseDate: false,
      hasLocation: false,
    });
    expect(rapid.potatoPuts[1]).toMatchObject({ version: 2, quantity: 600, hasBatches: false });
    expect(rapid.afterPlus).toBe('600g');
    expect(rapid.potatoConsumes.length).toBeGreaterThanOrEqual(2);
    expect(rapid.potatoConsumes[0]).toMatchObject({ mode: 'QUANTITY', quantity: 50 });
    expect(rapid.afterMinus).toBe('500g');
    expect(rapid.finalVal).toBe('550g');
    expect(rapid.scallionDepleted).toBe(true);
    expect(rapid.scallionRestock).toBe(true);
    expect(rapid.detailHidden).toBe(true);
  }, 180000);

  it('T-015 AC1b 详情原地刷新与编辑食材元数据保护（不清封面/备注/maxStock，不改不提交批次元数据）', async () => {
    await setDeviceMetrics(390, 844, true, 3);
    await navigate(baseUrl);
    await installM4RemoteStubs();
    await chrome!.ws.evaluate<boolean>(T015_PANTRY_MOCK);
    await chrome!.ws.evaluate<void>(`window.BentoService.pantry.reload()`);
    await chrome!.ws.evaluate<void>(`new Promise((r) => setTimeout(r, 160))`);

    const result = await chrome!.ws.evaluate<{
      detailVisibleAfter: boolean;
      stockBefore: string;
      stockAfter: string;
      firstEditBody: Record<string, unknown> | null;
      secondEditBody: Record<string, unknown> | null;
      coverAfter: string | null;
      notesAfter: string | null;
    }>(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      window.BentoModal.closeAll();
      await wait(120);
      window.BentoModal.open('ingredientDetail', 't15-milk');
      await wait(280);
      const stockBefore = (document.getElementById('ingredientDetailStock').textContent || '').trim();
      document.getElementById('ingredientDetailConsume-100').click();
      await wait(420);
      const detailVisibleAfter = !document.getElementById('modalIngredientDetail').classList.contains('hidden');
      const stockAfter = (document.getElementById('ingredientDetailStock').textContent || '').trim();
      window.BentoModal.closeAll();
      await wait(180);

      window.__t15.state.requests.length = 0;
      window.BentoModal.open('ingredientForm', 't15-milk');
      await wait(240);
      const loc = document.getElementById('formIngLocation');
      loc.value = '冷冻室';
      loc.dispatchEvent(new Event('change', { bubbles: true }));
      document.querySelector('#modalIngredientForm form').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
      await wait(460);
      const firstPut = window.__t15.state.requests.filter((r) => r.method === 'PUT' && r.path.indexOf('/ingredients/t15-milk') >= 0).pop();
      const firstEditBody = firstPut ? firstPut.body : null;

      window.BentoModal.open('ingredientForm', 't15-milk');
      await wait(240);
      document.querySelector('#modalIngredientForm form').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
      await wait(460);
      const secondPut = window.__t15.state.requests.filter((r) => r.method === 'PUT' && r.path.indexOf('/ingredients/t15-milk') >= 0).pop();
      const secondEditBody = secondPut ? secondPut.body : null;
      const latest = window.BentoService.pantry.getById('t15-milk');
      window.BentoModal.closeAll();
      return {
        detailVisibleAfter,
        stockBefore,
        stockAfter,
        firstEditBody,
        secondEditBody,
        coverAfter: latest ? latest.imagePath : null,
        notesAfter: latest ? latest.notes : null
      };
    })()`);
    expect(result.detailVisibleAfter, '详情打开时消耗应原地刷新且不关闭').toBe(true);
    expect(result.stockBefore).toContain('500');
    expect(result.stockAfter).toContain('400');
    expect(result.firstEditBody).toMatchObject({
      maxStock: 2000,
      notes: '低温鲜奶',
      imagePath: '/uploads/milk-cover.webp',
      location: '冷冻室',
    });
    for (const omitted of ['purchaseDate', 'expiryDate', 'batches']) {
      expect(omitted in result.firstEditBody!, `编辑仅改位置时不得提交 ${omitted}`).toBe(false);
    }
    expect(result.secondEditBody).toMatchObject({
      maxStock: 2000,
      notes: '低温鲜奶',
      imagePath: '/uploads/milk-cover.webp',
    });
    for (const omitted of ['location', 'purchaseDate', 'expiryDate', 'batches']) {
      expect(omitted in result.secondEditBody!, `未修改时不得提交 ${omitted}`).toBe(false);
    }
    expect(result.coverAfter).toBe('/uploads/milk-cover.webp');
    expect(result.notesAfter).toBe('低温鲜奶');
  }, 180000);

  it('T-015 AC2 深浅色斜角掀页 View Transition：触发 startViewTransition、260ms 规则、连点中止无未捕获异常且零逐元素颜色过渡', async () => {
    await setDeviceMetrics(390, 844, true, 3);
    await navigate(baseUrl);
    await installM4RemoteStubs();
    await chrome!.ws.evaluate<void>(
      `window.setAppTheme('light'); new Promise((r) => setTimeout(r, 120))`,
    );

    const result = await chrome!.ws.evaluate<{
      vtCalls: number;
      darkAttr: string | null;
      finalAttr: string | null;
      stored: string | null;
      hasPeelRule: boolean;
      peelDurationOk: boolean;
      errors: string[];
      badTransitions: string[];
      hasStaticStyle: boolean;
    }>(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const errors = [];
      const onErr = (e) => errors.push('error:' + String((e && (e.message || e.reason)) || e));
      window.addEventListener('error', onErr);
      window.addEventListener('unhandledrejection', onErr);
      const orig = typeof document.startViewTransition === 'function' ? document.startViewTransition.bind(document) : null;
      let vtCalls = 0;
      if (orig) {
        document.startViewTransition = (cb) => {
          vtCalls += 1;
          return orig(cb);
        };
      }
      let hasPeelRule = false;
      let peelDurationOk = false;
      try {
        for (const sheet of Array.from(document.styleSheets)) {
          let rules = [];
          try { rules = Array.from(sheet.cssRules || []); } catch (e) {}
          for (const rule of rules) {
            const text = rule.cssText || '';
            if (text.indexOf('pagePeelReveal') >= 0) {
              hasPeelRule = true;
              if (text.indexOf('260ms') >= 0) peelDurationOk = true;
            }
          }
        }
      } catch (e) {}
      window.setAppTheme('dark');
      await wait(380);
      const darkAttr = document.documentElement.getAttribute('data-theme');
      // 快速连点 + 中止旧转场：不得产生未捕获异常，最终主题与最新选择一致
      window.setAppTheme('light');
      window.setAppTheme('dark');
      window.setAppTheme('light');
      await wait(460);
      const finalAttr = document.documentElement.getAttribute('data-theme');
      const stored = localStorage.getItem('mochi_theme');
      const badTransitions = [];
      const card = document.querySelector('.lip-card');
      for (const el of [document.documentElement, document.body, card].filter(Boolean)) {
        const cs = getComputedStyle(el);
        const tp = cs.transitionProperty || '';
        if (tp.indexOf('background-color') >= 0 || tp.indexOf('box-shadow') >= 0) {
          badTransitions.push(el.tagName + ':' + tp);
        }
      }
      window.removeEventListener('error', onErr);
      window.removeEventListener('unhandledrejection', onErr);
      return {
        vtCalls,
        darkAttr,
        finalAttr,
        stored,
        hasPeelRule,
        peelDurationOk,
        errors,
        badTransitions,
        hasStaticStyle: !!document.getElementById('dafan-tailwind-static')
      };
    })()`);
    expect(result.hasStaticStyle).toBe(true);
    expect(result.hasPeelRule, '必须存在 pagePeelReveal 斜角掀页规则').toBe(true);
    expect(result.peelDurationOk, 'pagePeelReveal 时长必须为 260ms').toBe(true);
    expect(
      result.vtCalls,
      '深浅色切换必须触发 document.startViewTransition',
    ).toBeGreaterThanOrEqual(1);
    expect(result.darkAttr, '深色切换生效').toBe('dark');
    expect(result.finalAttr, '连点后最终主题与最新选择一致').toBeNull();
    expect(result.stored).toBe('light');
    expect(result.errors, `不得有未捕获异常：${result.errors.join(' | ')}`).toEqual([]);
    expect(
      result.badTransitions,
      `不得存在逐元素颜色/阴影过渡：${result.badTransitions.join(' | ')}`,
    ).toEqual([]);

    // prefers-reduced-motion: reduce 时直接同步瞬切，不启动 View Transition
    await chrome!.ws.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    try {
      const reduced = await chrome!.ws.evaluate<{ vtCalls: number; attr: string | null }>(
        `(async () => {
          let vtCalls = 0;
          const orig = document.startViewTransition;
          document.startViewTransition = (...args) => {
            vtCalls += 1;
            return orig.apply(document, args);
          };
          window.setAppTheme('dark');
          const attr = document.documentElement.getAttribute('data-theme');
          await new Promise((r) => setTimeout(r, 80));
          document.startViewTransition = orig;
          return { vtCalls, attr };
        })()`,
      );
      expect(reduced.vtCalls, 'reduce 模式不得启动 View Transition').toBe(0);
      expect(reduced.attr).toBe('dark');
    } finally {
      await chrome!.ws.send('Emulation.setEmulatedMedia', { features: [] });
    }

    // IME 展开跳过斜角掀页：nativeImeHeightDp > 0 / body.ime-open 两种状态均 0 次 startViewTransition 且主题即时生效；收起后恢复掀页
    const ime = await chrome!.ws.evaluate<{
      nativeImeVtCalls: number;
      nativeImmediateAttr: string | null;
      nativeSettledAttr: string | null;
      restoredVtCalls: number;
      restoredAttrAfterWait: string | null;
      imeOpenVtCalls: number;
      imeOpenImmediateAttr: string | null;
      imeOpenSettledAttr: string | null;
    }>(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const orig = document.startViewTransition;
      let vtCalls = 0;
      document.startViewTransition = (...args) => {
        vtCalls += 1;
        return orig.apply(document, args);
      };
      try {
        window.setAppTheme('light');
        await wait(120);
        // 1) nativeImeHeightDp > 0：同步瞬切不启动 View Transition
        window.__dafanNativeImeChanged(320);
        vtCalls = 0;
        window.setAppTheme('dark');
        const nativeImmediateAttr = document.documentElement.getAttribute('data-theme');
        await wait(120);
        const nativeSettledAttr = document.documentElement.getAttribute('data-theme');
        const nativeImeVtCalls = vtCalls;
        // 2) 收起软键盘后恢复斜角掀页
        window.__dafanNativeImeChanged(0);
        vtCalls = 0;
        window.setAppTheme('light');
        await wait(420);
        const restoredVtCalls = vtCalls;
        const restoredAttrAfterWait = document.documentElement.getAttribute('data-theme');
        // 3) body.ime-open 同样同步瞬切不启动 View Transition
        document.body.classList.add('ime-open');
        vtCalls = 0;
        window.setAppTheme('dark');
        const imeOpenImmediateAttr = document.documentElement.getAttribute('data-theme');
        await wait(120);
        const imeOpenSettledAttr = document.documentElement.getAttribute('data-theme');
        const imeOpenVtCalls = vtCalls;
        document.body.classList.remove('ime-open');
        await wait(80);
        return {
          nativeImeVtCalls,
          nativeImmediateAttr,
          nativeSettledAttr,
          restoredVtCalls,
          restoredAttrAfterWait,
          imeOpenVtCalls,
          imeOpenImmediateAttr,
          imeOpenSettledAttr
        };
      } finally {
        document.startViewTransition = orig;
      }
    })()`);
    expect(ime.nativeImeVtCalls, 'nativeImeHeightDp > 0 不得启动 View Transition').toBe(0);
    expect(ime.nativeImmediateAttr, 'nativeImeHeightDp > 0 切主题必须即时生效（深色）').toBe(
      'dark',
    );
    expect(ime.nativeSettledAttr).toBe('dark');
    expect(ime.restoredVtCalls, '收起键盘后恢复斜角掀页 View Transition').toBeGreaterThanOrEqual(1);
    expect(ime.restoredAttrAfterWait, '收起后切回浅色生效').toBeNull();
    expect(ime.imeOpenVtCalls, 'body.ime-open 不得启动 View Transition').toBe(0);
    expect(ime.imeOpenImmediateAttr, 'body.ime-open 切主题必须即时生效（深色）').toBe('dark');
    expect(ime.imeOpenSettledAttr).toBe('dark');
  }, 180000);

  it('T-015 AC3a AI 未配置发送前拦截：保留草稿/不写历史/不生成，引导卡可直达配置并自动收起', async () => {
    await setDeviceMetrics(390, 844, true, 3);
    await navigate(baseUrl);
    await installM4RemoteStubs();
    const res = await chrome!.ws.evaluate<{
      guideVisible: boolean;
      guideText: string;
      guideBtnText: string;
      draftKept: string;
      convsBlocked: number;
      generatingBlocked: boolean;
      rowsBlocked: number;
      configVisible: boolean;
      guideHiddenAfterSave: boolean;
      configured: boolean;
      capsuleCount: number;
      guideVisibleAfterCapsule: boolean;
      convsAfterCapsule: number;
      inputAfterCapsule: string;
    }>(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      for (let i = 0; i < 40 && !(window.DafanAI && window.DafanAiChat); i += 1) await wait(80);
      await window.DafanAiChat.whenReady();
      window.BentoModal.closeAll();
      window.DafanAI.clearConfig();
      window.DafanAiChat.refreshKeyIndicators();
      window.DafanAiChat.clearAll();
      await wait(180);
      window.switchPage('ai');
      await wait(260);
      const guide = document.getElementById('aiConfigGuide');
      const input = document.getElementById('aiInput');
      const userCfg = window.DafanAI.saveConfig;
      input.value = '草稿不能丢';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('aiSendBtn').click();
      await wait(140);
      const stateAfterBlock = window.DafanAiChat._getState();
      const guideBtn = document.getElementById('aiConfigGuideBtn');
      const out = {
        guideVisible: !!guide && !guide.classList.contains('hidden'),
        guideText: guide ? guide.textContent : '',
        guideBtnText: guideBtn ? guideBtn.textContent : '',
        draftKept: input.value,
        convsBlocked: stateAfterBlock.conversations.length,
        generatingBlocked: stateAfterBlock.generating,
        rowsBlocked: document.querySelectorAll('#aiMessages .ai-msg-row').length
      };
      guideBtn.click();
      await wait(200);
      const configVisible = !document.getElementById('modalAiConfig').classList.contains('hidden');
      document.getElementById('aiCfgBaseUrl').value = 'https://ai.t15.test/v1';
      document.getElementById('aiCfgKey').value = 'sk-t15-test';
      document.getElementById('aiCfgModel').value = 't15-model';
      document.getElementById('aiCfgSaveBtn').click();
      await wait(220);
      const configured = window.DafanAI.isConfigured(window.DafanAI.getConfig());
      const guideHiddenAfterSave = guide.classList.contains('hidden');
      // 再清空配置：欢迎胶囊点击同样被发送前拦截
      window.DafanAI.clearConfig();
      window.DafanAiChat.refreshKeyIndicators();
      window.DafanAiChat.clearAll();
      await wait(200);
      const capsuleCount = document.querySelectorAll('#aiMessages .ai-suggest-btn').length;
      const capsule = document.querySelector('#aiMessages .ai-suggest-btn');
      if (capsule) capsule.click();
      await wait(140);
      return {
        ...out,
        configVisible,
        guideHiddenAfterSave,
        configured,
        capsuleCount,
        guideVisibleAfterCapsule: !guide.classList.contains('hidden'),
        convsAfterCapsule: window.DafanAiChat._getState().conversations.length,
        inputAfterCapsule: input.value,
        savedConfigFn: typeof userCfg
      };
    })()`);
    expect(res.guideVisible, '未配置点发送必须展示引导卡').toBe(true);
    expect(res.guideText).toContain('还没配置 AI 接口');
    expect(res.guideBtnText).toContain('去配置 AI 接口');
    expect(res.draftKept, '未配置拦截不得清空草稿').toBe('草稿不能丢');
    expect(res.convsBlocked, '不得写入聊天历史').toBe(0);
    expect(res.generatingBlocked).toBe(false);
    expect(res.rowsBlocked).toBe(0);
    expect(res.configVisible, '点击引导按钮直接打开 AI 配置弹窗').toBe(true);
    expect(res.configured).toBe(true);
    expect(res.guideHiddenAfterSave, '配置保存后引导提示自动收起').toBe(true);
    expect(res.capsuleCount).toBe(3);
    expect(res.guideVisibleAfterCapsule, '欢迎胶囊未配置点击同样被拦截').toBe(true);
    expect(res.convsAfterCapsule).toBe(0);
    expect(res.inputAfterCapsule).toBe('');
  }, 180000);

  it('T-015 AC3b AI 流式：推理分流折叠、Markdown 渲染、小熊头像节点复用、动作卡预览与原始 HTML 纯文本', async () => {
    await setDeviceMetrics(390, 844, true, 3);
    await navigate(baseUrl);
    await installM4RemoteStubs();
    const res = await chrome!.ws.evaluate<{
      reasoningShown: boolean;
      reasoningText: string;
      mdTextAfterReasoning: string;
      sameAvatarAfterMarkdown: boolean;
      strongText: string;
      liCount: number;
      visibleMd: string;
      sameAvatarAfterCard: boolean;
      cardTitle: string;
      cardLeaksReasoning: boolean;
      xssTriggered: boolean;
      mdImgCount: number;
      finalHasStrong: boolean;
      finalLiCount: number;
      finalCards: number;
      finalText: string;
      persistedText: string;
      persistedCards: number;
    }>(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      for (let i = 0; i < 40 && !(window.DafanAI && window.DafanAiChat); i += 1) await wait(80);
      await window.DafanAiChat.whenReady();
      window.BentoModal.closeAll();
      window.DafanAI.saveConfig({ baseUrl: 'https://ai.t15.test/v1', apiKey: 'sk-t15-test', model: 't15-model', fetchedModels: [] });
      window.DafanAiChat.refreshKeyIndicators();
      window.DafanAiChat.clearAll();
      await wait(180);
      window.switchPage('ai');
      await wait(260);
      window.__t15Xss = 0;
      window.__t15Ai = {};
      window.DafanAiStream.streamChat = (options) => new Promise((resolve) => {
        window.__t15Ai.chunk = options.onChunk;
        window.__t15Ai.finish = (aborted) => resolve({ status: 200, contentType: 'text/event-stream', aborted: !!aborted });
      });
      const input = document.getElementById('aiInput');
      input.value = '今晚吃什么';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('aiSendBtn').click();
      for (let i = 0; i < 30 && !document.querySelector('#aiMessages [data-ai-live="1"]'); i += 1) await wait(30);
      const liveRow = document.querySelector('#aiMessages [data-ai-live="1"]');
      window.__t15Avatar = liveRow ? liveRow.querySelector('.ai-msg-avatar img') : null;
      // chunk 1: 推理流（绝不进入正文）
      window.__t15Ai.chunk('data: ' + JSON.stringify({ choices: [{ delta: { reasoning_content: '先算库存再配菜' } }] }) + '\\n\\n');
      await wait(90);
      const reasoningWrap = liveRow.querySelector('.ai-reasoning');
      const reasoningBody = liveRow.querySelector('.ai-reasoning-body');
      const reasoningShown = !!reasoningWrap && !reasoningWrap.classList.contains('hidden');
      const reasoningText = reasoningBody ? reasoningBody.textContent : '';
      const mdEl = liveRow.querySelector('.ai-markdown');
      const mdTextAfterReasoning = mdEl ? mdEl.textContent : '';
      // chunk 2: Markdown + 原始 HTML
      window.__t15Ai.chunk('data: ' + JSON.stringify({ choices: [{ delta: { content: '- **加粗推荐** 番茄炒蛋\\n- 原始 <img src=x onerror=window.__t15Xss=1>\\n\\n' } }] }) + '\\n\\n');
      await wait(90);
      const sameAvatarAfterMarkdown = liveRow.querySelector('.ai-msg-avatar img') === window.__t15Avatar;
      const strongEl = liveRow.querySelector('.ai-markdown strong');
      const visibleMd = liveRow.querySelector('.ai-markdown').textContent;
      // chunk 3: 动作卡
      const cardJson = JSON.stringify({ kind: 'RECIPE', name: '番茄炒蛋', minutes: 10, ingredients: [{ name: '番茄', qty: 200, unit: 'g' }], steps: [{ text: '炒熟', timerMinutes: 3 }] });
      window.__t15Ai.chunk('data: ' + JSON.stringify({ choices: [{ delta: { content: '\\n<<<ACTION_CARD>>>' + cardJson + '<<<END_CARD>>>' } }] }) + '\\n\\n');
      await wait(110);
      const sameAvatarAfterCard = liveRow.querySelector('.ai-msg-avatar img') === window.__t15Avatar;
      const previewCard = liveRow.querySelector('.ai-card');
      const cardTitle = previewCard ? previewCard.querySelector('.ai-card-title').textContent : '';
      const cardLeaksReasoning = previewCard ? previewCard.textContent.indexOf('先算库存') >= 0 : true;
      const xssTriggered = window.__t15Xss === 1;
      const mdImgCount = liveRow.querySelectorAll('.ai-markdown img').length;
      // 结束流
      window.__t15Ai.chunk('data: [DONE]\\n\\n');
      window.__t15Ai.finish(false);
      for (let i = 0; i < 40 && document.querySelector('#aiMessages [data-ai-live="1"]'); i += 1) await wait(40);
      const bubbles = Array.from(document.querySelectorAll('#aiMessages .ai-msg-row.assistant'));
      const finalBubble = bubbles[bubbles.length - 1];
      const state = window.DafanAiChat._getState();
      const conv = state.conversations[state.conversations.length - 1];
      const lastMsg = conv ? conv.messages[conv.messages.length - 1] : null;
      return {
        reasoningShown,
        reasoningText,
        mdTextAfterReasoning,
        sameAvatarAfterMarkdown,
        strongText: strongEl ? strongEl.textContent : '',
        liCount: liveRow.querySelectorAll('.ai-markdown li').length,
        visibleMd,
        sameAvatarAfterCard,
        cardTitle,
        cardLeaksReasoning,
        xssTriggered,
        mdImgCount,
        finalHasStrong: !!finalBubble && !!finalBubble.querySelector('.ai-markdown strong'),
        finalLiCount: finalBubble ? finalBubble.querySelectorAll('.ai-markdown li').length : 0,
        finalCards: finalBubble ? finalBubble.querySelectorAll('.ai-card').length : 0,
        finalText: finalBubble ? finalBubble.textContent : '',
        persistedText: lastMsg ? lastMsg.text : '',
        persistedCards: lastMsg && lastMsg.cards ? lastMsg.cards.length : 0
      };
    })()`);
    expect(res.reasoningShown, '有推理内容时展示思考折叠区').toBe(true);
    expect(res.reasoningText).toContain('先算库存再配菜');
    expect(res.mdTextAfterReasoning, '推理文本绝不进入正文').not.toContain('先算库存');
    expect(res.sameAvatarAfterMarkdown, '流式期间小熊头像 <img> 节点引用不得重建').toBe(true);
    expect(res.strongText).toBe('加粗推荐');
    expect(res.liCount).toBeGreaterThanOrEqual(2);
    expect(res.visibleMd).not.toContain('**');
    expect(res.visibleMd).toContain('原始 <img src=x onerror=window.__t15Xss=1>');
    expect(res.sameAvatarAfterCard, '收到动作卡后头像节点仍保持复用').toBe(true);
    expect(res.cardTitle).toBe('番茄炒蛋');
    expect(res.cardLeaksReasoning, '动作卡预览不得混入推理文本').toBe(false);
    expect(res.xssTriggered).toBe(false);
    expect(res.mdImgCount, '原始 <img> 不得被解析为 DOM').toBe(0);
    expect(res.finalHasStrong).toBe(true);
    expect(res.finalLiCount).toBeGreaterThanOrEqual(2);
    expect(res.finalCards).toBeGreaterThanOrEqual(1);
    expect(res.finalText).not.toContain('先算库存');
    expect(res.persistedText).not.toContain('先算库存');
    expect(res.persistedText).not.toContain('<<<ACTION_CARD>>>');
    expect(res.persistedCards).toBe(1);
  }, 180000);

  it('T-015 AC3c AI 顶栏历史入口：320/360/390 四按钮单行不溢出，历史面板支持切回/删除且空会话不堆积', async () => {
    await setDeviceMetrics(390, 844, true, 3);
    await navigate(baseUrl);
    await installM4RemoteStubs();
    const prepared = await chrome!.ws.evaluate<{ ready: boolean }>(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      for (let i = 0; i < 40 && !(window.DafanAI && window.DafanAiChat); i += 1) await wait(80);
      await window.DafanAiChat.whenReady();
      window.BentoModal.closeAll();
      window.DafanAI.saveConfig({ baseUrl: 'https://ai.t15.test/v1', apiKey: 'sk-t15-test', model: 't15-model', fetchedModels: [] });
      window.DafanAiChat.refreshKeyIndicators();
      window.DafanAiChat.clearAll();
      await wait(180);
      window.switchPage('ai');
      await wait(260);
      window.DafanAiStream.streamChat = async (options) => {
        options.onChunk('data: ' + JSON.stringify({ choices: [{ delta: { content: '回答内容' } }] }) + '\\n\\n');
        options.onChunk('data: [DONE]\\n\\n');
        return { status: 200, contentType: 'text/event-stream', aborted: false };
      };
      return { ready: true };
    })()`);
    expect(prepared.ready).toBe(true);

    for (const width of [320, 360, 390]) {
      await setDeviceMetrics(width, 760, true, 2);
      await chrome!.ws.evaluate<void>(`new Promise((r) => setTimeout(r, 180))`);
      const geo = await chrome!.ws.evaluate<{
        buttonCount: number;
        historyBeforeKey: boolean;
        sameRow: boolean;
        within: boolean;
        noOverlap: boolean;
        historyHasSvg: boolean;
        historyWidth: number;
        newChatVisible: boolean;
        titleVisible: boolean;
        actionsRight: number;
        innerWidth: number;
      }>(`(() => {
        const actions = document.querySelector('.ai-topbar-actions');
        const buttons = actions ? Array.from(actions.querySelectorAll('button')) : [];
        const rects = buttons.map((b) => {
          const r = b.getBoundingClientRect();
          return { id: b.id || 'menu', left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width };
        });
        const history = document.getElementById('aiHistoryBtn');
        const newChat = document.getElementById('aiNewChatBtn');
        const title = document.querySelector('.ai-title');
        return {
          buttonCount: buttons.length,
          historyBeforeKey: buttons.findIndex((b) => b.id === 'aiHistoryBtn') !== -1 && buttons.findIndex((b) => b.id === 'aiHistoryBtn') < buttons.findIndex((b) => b.id === 'aiKeyBtn'),
          sameRow: rects.length > 0 && rects.every((r) => Math.abs((r.top + r.bottom) / 2 - (rects[0].top + rects[0].bottom) / 2) < 1),
          within: rects.every((r) => r.left >= -0.5 && r.right <= window.innerWidth + 0.5),
          noOverlap: rects.every((r, i) => i === 0 || r.left >= rects[i - 1].right - 0.5),
          historyHasSvg: !!document.querySelector('#aiHistoryBtn svg'),
          historyWidth: history ? history.getBoundingClientRect().width : 0,
          newChatVisible: !!newChat && newChat.getBoundingClientRect().width > 0,
          titleVisible: !!title && title.getBoundingClientRect().width > 0,
          actionsRight: rects.length ? rects[rects.length - 1].right : 9999,
          innerWidth: window.innerWidth
        };
      })()`);
      expect(geo.buttonCount, `${width}px 顶栏应有 4 个按钮`).toBe(4);
      expect(geo.historyBeforeKey, `${width}px #aiHistoryBtn 必须在 #aiKeyBtn 左侧`).toBe(true);
      expect(geo.sameRow, `${width}px 四个按钮必须单行`).toBe(true);
      expect(geo.within, `${width}px 顶栏按钮不得溢出视口（right=${geo.actionsRight}）`).toBe(true);
      expect(geo.noOverlap, `${width}px 顶栏按钮不得重叠`).toBe(true);
      expect(geo.historyHasSvg).toBe(true);
      expect(geo.historyWidth).toBeGreaterThanOrEqual(30);
      expect(geo.newChatVisible).toBe(true);
      expect(geo.titleVisible).toBe(true);
    }
    await setDeviceMetrics(390, 844, true, 3);

    const historyRes = await chrome!.ws.evaluate<{
      createdConvs: number;
      reusedEmpty: number;
      panelOpen: boolean;
      listCount: number;
      activeHighlighted: boolean;
      switchedActiveTitle: string;
      switchedHasReply: boolean;
      switchedUserText: string;
      afterDeleteCount: number;
      afterDeleteActiveChanged: boolean;
      afterDeleteAllCount: number;
      afterDeleteAllFreshActive: boolean;
      noticeText: string;
    }>(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      await window.DafanAiChat.sendMessage('第一个会话', null);
      await wait(120);
      window.DafanAiChat.newChat();
      await wait(80);
      await window.DafanAiChat.sendMessage('第二个会话', null);
      await wait(120);
      window.DafanAiChat.newChat();
      window.DafanAiChat.newChat();
      const st1 = window.DafanAiChat._getState();
      const createdConvs = st1.conversations.length;
      document.getElementById('aiHistoryBtn').click();
      await wait(140);
      const panel = document.getElementById('aiHistoryPanel');
      const items = Array.from(document.querySelectorAll('#aiHistoryList .ai-history-item'));
      const titleOf = (item) => {
        const t = item.querySelector('.ai-history-item-title');
        return t ? t.textContent : '';
      };
      const activeItem = items.find((item) => item.classList.contains('is-active')) || null;
      const notice = document.getElementById('aiHistoryNotice');
      // 切回第一个会话
      const firstItem = items.find((item) => titleOf(item).indexOf('第一个会话') >= 0);
      let switchedActiveTitle = '';
      let switchedHasReply = false;
      let switchedUserText = '';
      if (firstItem) {
        firstItem.querySelector('.ai-history-main').click();
        await wait(180);
        const st2 = window.DafanAiChat._getState();
        const activeConv = st2.conversations.find((c) => c.id === st2.activeId);
        switchedActiveTitle = activeConv ? activeConv.title : '';
        switchedHasReply = !!document.querySelector('#aiMessages .ai-msg-row.assistant .ai-markdown strong, #aiMessages .ai-msg-row.assistant .ai-msg-bubble');
        const userRow = document.querySelector('#aiMessages .ai-msg-row.user .ai-msg-text');
        switchedUserText = userRow ? userRow.textContent : '';
      }
      // 再开面板删除一条（当前 active 之外）
      document.getElementById('aiHistoryBtn').click();
      await wait(120);
      const beforeDel = window.DafanAiChat._getState();
      const delTarget = Array.from(document.querySelectorAll('#aiHistoryList .ai-history-item'))
        .find((item) => !item.classList.contains('is-active'));
      const beforeDelActiveId = beforeDel.activeId;
      if (delTarget) delTarget.querySelector('.ai-history-delete').click();
      await wait(140);
      // _getState().conversations 是 state 内数组的引用，必须立即读成标量，后面循环删会话会原地改动它
      const afterDelState = window.DafanAiChat._getState();
      const afterDelCount = afterDelState.conversations.length;
      const afterDelActiveId = afterDelState.activeId;
      // 连续删除非最后一条，直到只剩 1 条
      for (let guard = 0; guard < 12; guard += 1) {
        const list = Array.from(document.querySelectorAll('#aiHistoryList .ai-history-item'));
        if (list.length <= 1) break;
        const beforeState = window.DafanAiChat._getState();
        const beforeCount = beforeState.conversations.length;
        const beforeActiveId = beforeState.activeId;
        list[0].querySelector('.ai-history-delete').click();
        await wait(90);
        const curState = window.DafanAiChat._getState();
        if (curState.conversations.length >= beforeCount && curState.activeId === beforeActiveId) break;
      }
      const finalList = Array.from(document.querySelectorAll('#aiHistoryList .ai-history-item'));
      const beforeLast = window.DafanAiChat._getState();
      const lastDeletedId = beforeLast.activeId;
      if (finalList.length) {
        finalList[0].querySelector('.ai-history-delete').click();
        await wait(120);
      }
      const afterAll = window.DafanAiChat._getState();
      return {
        createdConvs,
        reusedEmpty: createdConvs,
        panelOpen: !!panel && !panel.classList.contains('hidden'),
        listCount: items.length,
        activeHighlighted: !!activeItem,
        switchedActiveTitle,
        switchedHasReply,
        switchedUserText,
        afterDeleteCount: afterDelCount,
        afterDeleteActiveChanged: afterDelActiveId !== beforeDelActiveId,
        afterDeleteAllCount: afterAll.conversations.length,
        afterDeleteAllFreshActive: afterAll.activeId !== lastDeletedId && afterAll.conversations.some((c) => c.id === afterAll.activeId),
        noticeText: notice ? notice.textContent : ''
      };
    })()`);
    expect(historyRes.createdConvs, '两个有内容会话 + 一个复用空会话 = 3').toBe(3);
    expect(historyRes.panelOpen).toBe(true);
    expect(historyRes.listCount).toBe(3);
    expect(historyRes.activeHighlighted).toBe(true);
    expect(historyRes.switchedActiveTitle).toBe('第一个会话');
    expect(historyRes.switchedUserText).toBe('第一个会话');
    expect(historyRes.afterDeleteCount, '删除 1 条非当前会话后剩 2 条').toBe(2);
    expect(historyRes.afterDeleteActiveChanged, '删除非当前会话不改变当前 active').toBe(false);
    expect(historyRes.afterDeleteAllCount).toBe(1);
    expect(historyRes.afterDeleteAllFreshActive, '删光后展示新空会话').toBe(true);
  }, 180000);

  it('T-015 AC4 按钮字号回调与取消自动弹键盘：320/360/390 单行、44/46px 底栏、7 入口焦点非输入框、Tab 不逃逸', async () => {
    await setDeviceMetrics(390, 844, true, 3);
    await navigate(baseUrl);
    await installM4RemoteStubs();
    await chrome!.ws.evaluate<boolean>(T015_PANTRY_MOCK);
    await chrome!.ws.evaluate<void>(`window.BentoService.pantry.reload()`);
    await chrome!.ws.evaluate<void>(`new Promise((r) => setTimeout(r, 160))`);

    const footMetrics: Array<{
      width: number;
      buttons: Array<{
        text: string;
        height: number;
        fontSize: number;
        top: number;
        whiteSpace: string;
        overflow: boolean;
      }>;
      singleLine: boolean;
      within: boolean;
    }> = [];
    for (const width of [320, 360, 390]) {
      await setDeviceMetrics(width, 760, true, 2);
      await chrome!.ws.evaluate<void>(`new Promise((r) => setTimeout(r, 120))`);
      const measured = await chrome!.ws.evaluate<{
        buttons: Array<{
          text: string;
          height: number;
          fontSize: number;
          top: number;
          whiteSpace: string;
          overflow: boolean;
        }>;
        singleLine: boolean;
        within: boolean;
      }>(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        window.BentoModal.closeAll();
        await wait(90);
        window.BentoModal.open('shoppingForm');
        await wait(220);
        const modal = document.getElementById('modalShoppingForm');
        const buttons = Array.from(modal.querySelectorAll('.m4-foot button'));
        const metrics = buttons.map((b) => {
          const r = b.getBoundingClientRect();
          const cs = getComputedStyle(b);
          return {
            text: (b.textContent || '').trim(),
            height: Math.round(r.height * 10) / 10,
            fontSize: Math.round(parseFloat(cs.fontSize) * 10) / 10,
            top: r.top,
            whiteSpace: cs.whiteSpace,
            overflow: b.scrollWidth > b.clientWidth + 1
          };
        });
        const within = buttons.every((b) => {
          const r = b.getBoundingClientRect();
          return r.left >= -0.5 && r.right <= window.innerWidth + 0.5;
        });
        const singleLine = metrics.length >= 2 && metrics.every((m) => m.whiteSpace === 'nowrap' && !m.overflow) && metrics.every((m) => Math.abs(m.top - metrics[0].top) <= 1);
        window.BentoModal.closeAll();
        await wait(80);
        return { buttons: metrics, singleLine, within };
      })()`);
      footMetrics.push({ width, ...measured });
    }
    for (const item of footMetrics) {
      expect(item.singleLine, `${item.width}px 待买表单底栏单行不折行不裁切`).toBe(true);
      expect(item.within, `${item.width}px 待买表单底栏不溢出视口`).toBe(true);
      const primary = item.buttons.find((b) => b.text.includes('加入清单'))!;
      const secondary = item.buttons.find((b) => b.text.includes('取消'))!;
      expect(primary, `${item.width}px 主按钮存在`).toBeTruthy();
      expect(secondary, `${item.width}px 次按钮存在`).toBeTruthy();
      expect(primary.height, `${item.width}px 主按钮高度 ${primary.height}`).toBeGreaterThanOrEqual(
        43.5,
      );
      expect(primary.height).toBeLessThanOrEqual(46);
      expect(primary.fontSize, `${item.width}px 主按钮字号 ${primary.fontSize}`).toBe(14);
      expect(
        secondary.height,
        `${item.width}px 次按钮高度 ${secondary.height}`,
      ).toBeGreaterThanOrEqual(43.5);
      expect(secondary.height).toBeLessThanOrEqual(46);
      expect(
        secondary.fontSize,
        `${item.width}px 次按钮字号 ${secondary.fontSize}`,
      ).toBeGreaterThanOrEqual(13);
      expect(secondary.fontSize).toBeLessThanOrEqual(14);
    }

    const detailAndRules = await chrome!.ws.evaluate<{
      detailButtons: Array<{ height: number; fontSize: number; whiteSpace: string }>;
      wheelRuleOk: boolean;
    }>(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      window.BentoModal.closeAll();
      await wait(80);
      window.BentoModal.open('ingredientDetail', 't15-milk');
      await wait(260);
      const modal = document.getElementById('modalIngredientDetail');
      const detailButtons = Array.from(modal.querySelectorAll('.m4-detail-foot button')).filter((b) => b.getBoundingClientRect().width > 0).map((b) => {
        const r = b.getBoundingClientRect();
        const cs = getComputedStyle(b);
        return { height: Math.round(r.height * 10) / 10, fontSize: Math.round(parseFloat(cs.fontSize) * 10) / 10, whiteSpace: cs.whiteSpace };
      });
      window.BentoModal.closeAll();
      await wait(80);
      let wheelRuleOk = false;
      try {
        for (const sheet of Array.from(document.styleSheets)) {
          let rules = [];
          try { rules = Array.from(sheet.cssRules || []); } catch (e) {}
          for (const rule of rules) {
            const text = rule.cssText || '';
            if (text.indexOf('.wl-winner-actions .lip-btn-primary') >= 0 && text.indexOf('44px') >= 0 && text.indexOf('14px') >= 0) wheelRuleOk = true;
          }
        }
      } catch (e) {}
      return { detailButtons, wheelRuleOk };
    })()`);
    expect(detailAndRules.detailButtons.length).toBeGreaterThanOrEqual(2);
    for (const btn of detailAndRules.detailButtons) {
      expect(btn.height, `详情底栏按钮高度 ${btn.height} 应约 46px`).toBeGreaterThanOrEqual(45.5);
      expect(btn.height).toBeLessThanOrEqual(48);
      expect(btn.fontSize, `详情底栏按钮字号 ${btn.fontSize}`).toBe(14);
      expect(btn.whiteSpace).toBe('nowrap');
    }
    expect(detailAndRules.wheelRuleOk, '中奖弹窗按钮样式须同步回调 44px / 14px').toBe(true);

    const focusRes = await chrome!.ws.evaluate<{
      entries: Array<{
        label: string;
        visible: boolean;
        tag: string;
        id: string;
        isInput: boolean;
      }>;
      userFocusedKept: boolean;
      containerFocusedOnOpen: boolean;
      tabMovedToFirst: boolean;
      shiftTabMovedToLast: boolean;
      tabStayedInside: boolean;
    }>(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const entries = [];
      const runEntry = async (label, open, modalId, waitMs) => {
        window.BentoModal.closeAll();
        document.getElementById('modalPinUnlock')?.classList.add('hidden');
        if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
        await wait(40);
        open();
        await wait(waitMs);
        const modal = document.getElementById(modalId);
        const visible = !!modal && !modal.classList.contains('hidden');
        const active = document.activeElement;
        const tag = active ? active.tagName : '';
        const isInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
        entries.push({ label, visible, tag, id: active && active.id || '', isInput });
        if (label === 'pinUnlock') window.DafanPinAdapter.cancelPinUnlock();
        if (label === 'tabooSettings') window.DafanDinerAdapter.closeTabooSettings();
      };
      await runEntry('recipeForm', () => window.BentoModal.open('recipeForm'), 'modalRecipeForm', 200);
      await runEntry('storeForm', () => window.BentoModal.open('storeForm'), 'modalStoreForm', 200);
      await runEntry('ingredientForm', () => window.BentoModal.open('ingredientForm'), 'modalIngredientForm', 200);
      await runEntry('shoppingForm', () => window.BentoModal.open('shoppingForm'), 'modalShoppingForm', 200);
      await runEntry('toolForm', () => window.BentoModal.open('toolForm'), 'modalToolForm', 200);
      await runEntry('pinUnlock', () => { window.DafanPinAdapter.ensurePinUnlock().catch(() => undefined); }, 'modalPinUnlock', 180);
      await runEntry('tabooSettings', () => { window.DafanDinerAdapter.openTabooSettings(); }, 'modalTabooSettings', 340);

      // 50ms 延迟期间用户已主动点击输入框：绝不把焦点抢回容器
      window.BentoModal.closeAll();
      await wait(90);
      window.BentoModal.open('recipeForm');
      const nameInput = document.getElementById('formRecipeName');
      nameInput.focus();
      await wait(160);
      const userFocusedKept = document.activeElement === nameInput;
      window.BentoModal.closeAll();
      await wait(80);

      // 容器焦点 + Tab / Shift+Tab 陷阱
      window.BentoModal.open('recipeForm');
      await wait(220);
      const modal = document.getElementById('modalRecipeForm');
      const containerFocusedOnOpen = document.activeElement === modal;
      const focusables = window.BentoModal.focusableElementsIn(modal);
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const tabEv = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
      document.dispatchEvent(tabEv);
      const tabMovedToFirst = document.activeElement === first;
      const tabStayedInside = modal.contains(document.activeElement);
      if (first) first.focus();
      const shiftEv = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true });
      document.dispatchEvent(shiftEv);
      const shiftTabMovedToLast = document.activeElement === last;
      window.BentoModal.closeAll();
      return { entries, userFocusedKept, containerFocusedOnOpen, tabMovedToFirst, shiftTabMovedToLast, tabStayedInside };
    })()`);
    expect(focusRes.entries.length).toBeGreaterThanOrEqual(7);
    for (const entry of focusRes.entries) {
      expect(entry.visible, `${entry.label} 应正常打开`).toBe(true);
      expect(
        entry.isInput,
        `${entry.label} activeElement 不得为输入框（实际 ${entry.tag}#${entry.id}）`,
      ).toBe(false);
    }
    expect(focusRes.userFocusedKept, '用户主动聚焦输入框后不得被抢回弹窗容器').toBe(true);
    expect(focusRes.containerFocusedOnOpen, '无交互时焦点落到弹窗容器').toBe(true);
    expect(focusRes.tabMovedToFirst, '容器焦点按 Tab 进入首个可聚焦控件').toBe(true);
    expect(focusRes.tabStayedInside).toBe(true);
    expect(focusRes.shiftTabMovedToLast, '首控件 Shift+Tab 循环到末控件').toBe(true);
  }, 180000);

  /** T-015 厨具/购物/自定义分类二次包装：在 T015_PANTRY_MOCK 之上补 tools、购物项与 check-in 路由。 */
  const T015_CATALOG_MOCK = `(() => {
    const prevFetch = window.fetch;
    const iso = () => new Date().toISOString();
    const st = window.__t15.state;
    st.tools = {};
    let seq = 0;
    const json = (data, status) => new Response(JSON.stringify({ success: true, data, error: null }), { status: status || 200, headers: { 'Content-Type': 'application/json' } });
    const fail = (status, code, message) => new Response(JSON.stringify({ success: false, data: null, error: { code, message } }), { status, headers: { 'Content-Type': 'application/json' } });
    const toolDto = (t) => ({ id: t.id, name: t.name, imagePath: null, icon: t.icon, category: t.category, quantity: 1, status: t.status, notes: t.notes, version: t.version, createdAt: iso(), updatedAt: iso() });
    const listDto = (l) => ({ id: l.id, name: l.name, status: 'ACTIVE', version: l.version, items: l.items.slice(), createdAt: iso(), updatedAt: iso() });
    window.fetch = async function (input, init) {
      const raw = typeof input === 'string' ? input : (input && input.url) || '';
      let url = null;
      try { url = new URL(raw, location.origin); } catch (e) { url = null; }
      if (!url || url.origin !== location.origin || url.pathname.indexOf('/api/v1/') !== 0) return prevFetch(input, init);
      const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
      const parts = url.pathname.slice('/api/v1/'.length).split('/').filter(Boolean);
      const body = init && init.body ? JSON.parse(String(init.body)) : {};
      const root = parts[0], id = parts[1], action = parts[2];
      const record = (response) => {
        st.requests.push({ method, path: url.pathname, body, status: response.status });
        return response;
      };
      if (root === 'tools') {
        if (method === 'GET' && !id) return record(json(Object.keys(st.tools).map((k) => toolDto(st.tools[k]))));
        if (method === 'POST' && !id) {
          const newId = 'tool-' + (++seq);
          st.tools[newId] = { id: newId, name: body.name, icon: body.icon || null, category: body.category || null, status: body.status || null, notes: body.notes || null, version: 1 };
          return record(json(toolDto(st.tools[newId]), 201));
        }
        if (method === 'PUT' && id) {
          const t = st.tools[id];
          if (!t) return record(fail(404, 'TOOL_NOT_FOUND', '设备不存在'));
          if (Number(body.version) !== Number(t.version)) return record(fail(409, 'VERSION_CONFLICT', '版本冲突'));
          ['name', 'icon', 'category', 'status', 'notes'].forEach((key) => { if (body[key] !== undefined) t[key] = body[key]; });
          t.version += 1;
          return record(json(toolDto(t)));
        }
      }
      if (root === 'shopping-lists') {
        const list = st.lists[0];
        if (method === 'POST' && id && action === 'items') {
          const itemId = 't15-shop-' + (++seq);
          list.items.push({ id: itemId, ingredientId: null, ingredientNameSnapshot: body.ingredientName, quantity: body.quantity == null ? null : body.quantity, unit: body.unit == null ? null : body.unit, amountText: body.amountText == null ? null : body.amountText, category: body.category == null ? null : body.category, sourceType: body.sourceType || 'MANUAL', sourceId: null, completed: body.completed === true, notes: null, version: 1, createdAt: iso(), updatedAt: iso() });
          list.version += 1;
          return record(json(listDto(list)));
        }
        if (method === 'POST' && id && action === 'check-in') {
          const ids = Array.isArray(body.itemIds) ? body.itemIds : [];
          ids.forEach((itemId) => {
            const item = list.items.find((x) => x.id === itemId);
            if (!item) return;
            const existing = Object.keys(st.ingredients).map((k) => st.ingredients[k]).find((x) => x.name === item.ingredientNameSnapshot);
            if (existing) {
              existing.quantity = Number(existing.quantity) + Number(item.quantity || 0);
              existing.version += 1;
            } else {
              const newIngId = 't15-ing-' + (++seq);
              st.ingredients[newIngId] = { id: newIngId, name: item.ingredientNameSnapshot, category: item.category || '其他', imagePath: null, quantity: Number(item.quantity || 0), unit: item.unit || 'PIECE', purchaseDate: null, expiryDate: null, location: null, minStock: null, maxStock: null, opened: false, notes: null, version: 1, batches: [{ id: 'b-sh-' + seq, quantity: Number(item.quantity || 0), unit: item.unit || 'PIECE', purchaseDate: null, expiryDate: null, location: null, opened: false, consumePriority: false }] };
            }
          });
          list.items = list.items.filter((x) => !ids.includes(x.id));
          list.version += 1;
          return record(json({ list: listDto(list), imported: { operationId: body.operationId, itemIds: ids } }));
        }
        if (method === 'PUT' && root === 'shopping-lists') return record(json(listDto(list)));
      }
      if (root === 'shopping-list-items' && method === 'PUT' && id) {
        const list = st.lists[0];
        const item = list.items.find((x) => x.id === id);
        if (!item) return record(fail(404, 'NOT_FOUND', '购物项不存在'));
        ['ingredientName', 'category', 'quantity', 'unit', 'amountText', 'completed'].forEach((key) => { if (body[key] !== undefined) item[key] = body[key]; });
        if (body.ingredientName !== undefined) item.ingredientNameSnapshot = body.ingredientName;
        if (body.completed !== undefined) item.completed = body.completed === true;
        list.version += 1;
        return record(json(listDto(list)));
      }
      if (root === 'ingredients' && method === 'DELETE' && id) {
        delete st.ingredients[id];
        return record(json({ deleted: true }));
      }
      return prevFetch(input, init);
    };
    return true;
  })()`;

  it('T-015 AC5a 厨具墙末尾虚线添加卡、自定义图标(≤16字)/分类创建、二次编辑回填无损与新建复位', async () => {
    await setDeviceMetrics(390, 844, true, 3);
    await navigate(baseUrl);
    await installM4RemoteStubs();
    await chrome!.ws.evaluate<boolean>(T015_PANTRY_MOCK);
    await chrome!.ws.evaluate<boolean>(T015_CATALOG_MOCK);
    await chrome!.ws.evaluate<void>(
      `window.BentoService.pantry.reload(); window.BentoService.shopping.reload(); new Promise((r) => setTimeout(r, 200))`,
    );

    const res = await chrome!.ws.evaluate<{
      emptyStateShown: boolean;
      addTileCountWithoutTools: number;
      openedFromEmpty: boolean;
      addTileIsLast: boolean;
      addTileText: string;
      openedFromAddTile: boolean;
      presetIconsExpanded: boolean;
      presetCategoriesExpanded: boolean;
      createdTool: { name: string; icon: string; category: string } | null;
      gridHasNewTool: boolean;
      addTileStillLast: boolean;
      editBackfill: {
        name: string;
        iconSelectValue: string;
        categorySelectValue: string;
        iconInputHidden: boolean;
        categoryInputHidden: boolean;
      };
      editedTool: { icon: string; category: string; notes: string } | null;
      resetAfterCreate: {
        name: string;
        iconSelectValue: string;
        categorySelectValue: string;
        iconInputValue: string;
        categoryInputValue: string;
        dynamicOptionGone: boolean;
      };
    }>(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      window.BentoModal.closeAll();
      window.switchPage('utensils');
      window.setUtensilsSegment('tools');
      await wait(220);
      const grid = document.getElementById('toolsCardGrid');
      // 空库时展示空态卡片，不重复渲染末尾添加卡（避免两条添加入口重叠）
      const emptyStateShown = !!grid && !!grid.querySelector('.m5-empty');
      const addTileCountWithoutTools = grid ? grid.querySelectorAll('.tool-add-tile').length : -1;
      const emptyAddBtn = grid ? grid.querySelector('.m5-empty-actions button') : null;
      if (emptyAddBtn) emptyAddBtn.click();
      await wait(240);
      const modal = document.getElementById('modalToolForm');
      const openedFromEmpty = !modal.classList.contains('hidden');
      const iconSelect = document.getElementById('formToolIcon');
      const categorySelect = document.getElementById('formToolCategory');
      const presetIconsExpanded = ['📻', '🫕', '🫖', '🥛', '☕', '🔌', '🔥', '🧋'].every((v) => Array.from(iconSelect.options).some((o) => o.value === v));
      const presetCategoriesExpanded = ['加热', '饮品'].every((v) => Array.from(categorySelect.options).some((o) => o.value === v));

      document.getElementById('formToolName').value = '微波炉小能手';
      iconSelect.value = '__custom__';
      iconSelect.dispatchEvent(new Event('change', { bubbles: true }));
      const iconInput = document.getElementById('formToolIconInput');
      iconInput.value = '🧪🧪🧪🧪';
      categorySelect.value = '__custom__';
      categorySelect.dispatchEvent(new Event('change', { bubbles: true }));
      const categoryInput = document.getElementById('formToolCategoryInput');
      categoryInput.value = '加热小神器';
      document.querySelector('#modalToolForm form').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
      await wait(360);
      const toolIds = Object.keys(window.__t15.state.tools);
      const created = toolIds.length ? window.__t15.state.tools[toolIds[0]] : null;
      const tiles = Array.from(document.querySelectorAll('#toolsCardGrid .tool-tile'));
      const gridHasNewTool = tiles.some((t) => t.textContent.indexOf('微波炉小能手') >= 0);
      const lastChild = grid.lastElementChild;
      const addTileIsLast = !!lastChild && lastChild.classList.contains('tool-add-tile');
      const addTileText = lastChild ? lastChild.textContent : '';
      const addTileStillLast = addTileIsLast;

      // 二次编辑：点击新工具的编辑键，回填不得丢失自定义图标/分类
      const editBtn = tiles.length ? tiles.find((t) => t.textContent.indexOf('微波炉小能手') >= 0)?.querySelector('.tool-edit-btn') : null;
      if (editBtn) editBtn.click();
      await wait(260);
      const editBackfill = {
        name: document.getElementById('formToolName').value,
        iconSelectValue: iconSelect.value,
        categorySelectValue: categorySelect.value,
        iconInputHidden: iconInput.classList.contains('hidden'),
        categoryInputHidden: categoryInput.classList.contains('hidden')
      };
      document.getElementById('formToolNotes').value = '加热均匀，二次回填验证';
      document.querySelector('#modalToolForm form').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
      await wait(360);
      const edited = Object.values(window.__t15.state.tools)[0];

      // 点击末尾虚线添加卡：入口可打开表单，新建态必须干净复位（无动态 option 残留、自定义输入隐藏清空）
      const openedFromAddTile = addTileIsLast;
      if (lastChild) lastChild.click();
      await wait(240);
      const resetAfterCreate = {
        name: document.getElementById('formToolName').value,
        iconSelectValue: iconSelect.value,
        categorySelectValue: categorySelect.value,
        iconInputValue: iconInput.value,
        categoryInputValue: categoryInput.value,
        dynamicOptionGone: !Array.from(iconSelect.options).some((o) => o.value === '🧪🧪🧪🧪')
      };
      window.BentoModal.closeAll();
      return {
        emptyStateShown,
        addTileCountWithoutTools,
        openedFromEmpty,
        addTileIsLast,
        addTileText,
        openedFromAddTile,
        presetIconsExpanded,
        presetCategoriesExpanded,
        createdTool: created ? { name: created.name, icon: created.icon, category: created.category } : null,
        gridHasNewTool,
        addTileStillLast,
        editBackfill,
        editedTool: edited ? { icon: edited.icon, category: edited.category, notes: edited.notes || '' } : null,
        resetAfterCreate
      };
    })()`);
    expect(res.emptyStateShown, '空库应先展示空态卡片').toBe(true);
    expect(res.addTileCountWithoutTools, '空库不重复渲染末尾添加卡').toBe(0);
    expect(res.openedFromEmpty, '空态「录入设备」按钮应能打开工具表单').toBe(true);
    expect(res.addTileIsLast, '有数据后厨具墙末尾必须是虚线添加卡').toBe(true);
    expect(res.addTileText).toContain('添加厨房工具');
    expect(res.openedFromAddTile).toBe(true);
    expect(res.presetIconsExpanded, '常见厨具图标预设须扩充').toBe(true);
    expect(res.presetCategoriesExpanded, '常见功能分类预设须扩充').toBe(true);
    expect(res.createdTool).toMatchObject({
      name: '微波炉小能手',
      icon: '🧪🧪🧪🧪',
      category: '加热小神器',
    });
    expect(res.gridHasNewTool).toBe(true);
    expect(res.addTileStillLast).toBe(true);
    expect(res.editBackfill).toEqual({
      name: '微波炉小能手',
      iconSelectValue: '🧪🧪🧪🧪',
      categorySelectValue: '加热小神器',
      iconInputHidden: true,
      categoryInputHidden: true,
    });
    expect(res.editedTool).toMatchObject({
      icon: '🧪🧪🧪🧪',
      category: '加热小神器',
      notes: '加热均匀，二次回填验证',
    });
    expect(res.resetAfterCreate).toEqual({
      name: '',
      iconSelectValue: '🍲',
      categorySelectValue: '慢炖',
      iconInputValue: '',
      categoryInputValue: '',
      dynamicOptionGone: true,
    });
  }, 180000);

  it('T-015 AC5b 自定义食材分类录入/编辑回填、动态筛选胶囊与回退、待买肉禽蛋奶胶囊按品名校正与自定义分类', async () => {
    await setDeviceMetrics(390, 844, true, 3);
    await navigate(baseUrl);
    await installM4RemoteStubs();
    await chrome!.ws.evaluate<boolean>(T015_PANTRY_MOCK);
    await chrome!.ws.evaluate<boolean>(T015_CATALOG_MOCK);
    await chrome!.ws.evaluate<void>(
      `window.BentoService.pantry.reload(); window.BentoService.shopping.reload(); new Promise((r) => setTimeout(r, 220))`,
    );

    const res = await chrome!.ws.evaluate<{
      kiwiCreated: { category: string; stock: number } | null;
      riceCreated: { category: string } | null;
      kiwiEditValue: string;
      kiwiEditOptionExists: boolean;
      kiwiEditPutCategory: string;
      riceEditValue: string;
      badFallback: Array<{ bad: string; ingError: string; shopError: string }>;
      okFallbackCategory: string;
      candidateValues: string[];
      dynamicChips: Array<{ category: string; count: string }>;
      staticChipCount: number;
      fruitFilteredNames: string[];
      fruitChipActive: boolean;
      pillMilkCategory: string;
      pillOverrideCategory: string;
      cherryCategory: string;
      cherryEditValue: string;
      afterDeleteFruitChipGone: boolean;
      afterDeleteAllActive: boolean;
      afterDeleteRemainingChips: string[];
      afterDeleteCardCount: number;
    }>(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const submitIng = async (name, customCategory, stock, unit) => {
        window.BentoModal.open('ingredientForm');
        await wait(220);
        document.getElementById('formIngName').value = name;
        const catSelect = document.getElementById('formIngCategory');
        catSelect.value = '__custom__';
        catSelect.dispatchEvent(new Event('change', { bubbles: true }));
        const customInput = document.getElementById('formIngCategoryCustom');
        await wait(40);
        customInput.value = customCategory;
        document.getElementById('formIngStockNum').value = String(stock);
        document.getElementById('formIngStockUnit').value = unit;
        document.querySelector('#modalIngredientForm form').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
        await wait(420);
      };
      window.BentoModal.closeAll();
      await wait(120);
      await submitIng('奇异果', '水果', 3, '个');
      await submitIng('米粉', '宝宝辅食', 2, '盒');

      const createdKiwi = Object.values(window.__t15.state.ingredients).find((x) => x.name === '奇异果') || null;
      const createdRice = Object.values(window.__t15.state.ingredients).find((x) => x.name === '米粉') || null;

      // 编辑回填：自定义分类原样补齐 option 并选中，提交不丢
      const kiwiItem = window.BentoService.pantry.getAll().find((x) => x.name === '奇异果');
      window.BentoModal.open('ingredientForm', kiwiItem);
      await wait(240);
      const catSelect = document.getElementById('formIngCategory');
      const kiwiEditValue = catSelect.value;
      const kiwiEditOptionExists = Array.from(catSelect.options).some((o) => o.value === '水果');
      window.__t15.state.requests.length = 0;
      document.querySelector('#modalIngredientForm form').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
      await wait(420);
      const lastPut = window.__t15.state.requests.filter((r) => r.method === 'PUT' && r.path.indexOf('/ingredients/') >= 0).pop();
      const kiwiEditPutCategory = lastPut ? lastPut.body.category : '';
      window.BentoModal.open('ingredientForm', window.BentoService.pantry.getAll().find((x) => x.name === '米粉'));
      await wait(240);
      const riceEditValue = document.getElementById('formIngCategory').value;
      window.BentoModal.closeAll();
      await wait(140);

      // A4：index fallback 解析器与归一化层同口径；候选记忆/草稿恢复过滤非法保留词
      const ingCatSel = document.getElementById('formIngCategory');
      const ingCatCustom = document.getElementById('formIngCategoryCustom');
      const shopCatSel = document.getElementById('formShopCategory');
      const shopCatCustom = document.getElementById('formShopCategoryCustom');
      const badFallback = [];
      for (const bad of ['ALL', '__custom__', '__proto__', 'constructor', '水果\\u200b']) {
        ingCatSel.value = '__custom__';
        ingCatCustom.value = bad;
        const rIng = window.resolveIngredientCategoryForSubmit();
        shopCatSel.value = '__custom__';
        shopCatSel.dataset.quickGroup = '';
        shopCatSel.dataset.userTouched = 'true';
        shopCatCustom.value = bad;
        const rShop = window.resolveShopCategoryForSubmit('牛奶', false);
        badFallback.push({ bad, ingError: rIng.error || '', shopError: rShop.error || '' });
      }
      ingCatSel.value = '__custom__';
      ingCatCustom.value = '水果';
      const okFallbackCategory = window.resolveIngredientCategoryForSubmit().category || '';
      window.rememberCustomIngredientCategory('ALL');
      window.rememberCustomIngredientCategory('__custom__');
      window.rememberCustomIngredientCategory('水果');
      window.BentoModal.open('ingredientForm');
      await wait(220);
      ingCatSel.value = '__custom__';
      ingCatSel.dispatchEvent(new Event('change', { bubbles: true }));
      await wait(60);
      const candidateValues = Array.from(document.getElementById('ingredientCustomCategoryList').options).map((o) => o.value);
      window.BentoModal.closeAll();
      await wait(120);

      // 冰箱筛选动态胶囊
      window.switchPage('utensils');
      window.setUtensilsSegment('fridge');
      await wait(240);
      const chipNodes = Array.from(document.querySelectorAll('#inventoryFilterGroup button[data-dynamic-category="1"]'));
      const dynamicChips = chipNodes.map((b) => ({
        category: b.dataset.category,
        count: b.querySelector('.m5-chip-count') ? b.querySelector('.m5-chip-count').textContent : ''
      }));
      const staticChipCount = document.querySelectorAll('#inventoryFilterGroup button[data-category]:not([data-dynamic-category])').length;
      const fruitChip = chipNodes.find((b) => b.dataset.category === '水果');
      if (fruitChip) fruitChip.click();
      await wait(220);
      const fruitCards = Array.from(document.querySelectorAll('#inventoryCardGrid [data-pantry-id]'));
      const fruitFilteredNames = fruitCards.map((c) => (c.querySelector('.m5-row-title') ? c.querySelector('.m5-row-title').textContent : ''));
      const fruitChipActive = !!document.querySelector('#inventoryFilterGroup button[data-category="水果"]') && document.querySelector('#inventoryFilterGroup button[data-category="水果"]').classList.contains('is-active');

      // 待买「肉禽蛋奶」胶囊：牛奶按品名校正为蛋奶豆制；手动改选下拉框则尊重显式选择
      const addShop = async (name, clickPill, overrideTo) => {
        window.BentoModal.open('shoppingForm');
        await wait(220);
        document.getElementById('formShopName').value = name;
        if (clickPill) {
          const pill = document.querySelector('#shopCategoryPills button[data-shop-cat="肉禽"]');
          if (pill) pill.click();
          await wait(40);
        }
        if (overrideTo) {
          const sel = document.getElementById('formShopCategory');
          sel.value = overrideTo;
          sel.dispatchEvent(new Event('change', { bubbles: true }));
        }
        window.__t15.state.requests.length = 0;
        document.querySelector('#modalShoppingForm form').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
        await wait(420);
        const post = window.__t15.state.requests.filter((r) => r.method === 'POST' && r.path.indexOf('/items') >= 0).pop();
        return post ? post.body.category : '';
      };
      const pillMilkCategory = await addShop('牛奶', true, null);
      const pillOverrideCategory = await addShop('牛奶', true, '肉禽');

      // 待买自定义分类新增 + 编辑回填
      window.BentoModal.open('shoppingForm');
      await wait(220);
      document.getElementById('formShopName').value = '车厘子';
      const shopCat = document.getElementById('formShopCategory');
      shopCat.value = '__custom__';
      shopCat.dispatchEvent(new Event('change', { bubbles: true }));
      await wait(40);
      document.getElementById('formShopCategoryCustom').value = '水果';
      document.querySelector('#modalShoppingForm form').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
      await wait(420);
      const cherryItem = window.BentoService.shopping.getAll().find((x) => x.name === '车厘子');
      const cherryCategory = cherryItem ? cherryItem.category : '';
      window.BentoModal.open('shoppingForm', cherryItem);
      await wait(240);
      const cherryEditValue = document.getElementById('formShopCategory').value;
      window.BentoModal.closeAll();
      await wait(120);

      // 删除最后一条自定义分类食材：当前筛选平滑回退 all，动态胶囊移除
      window.switchPage('utensils');
      window.setUtensilsSegment('fridge');
      await wait(160);
      const kiwiNow = window.BentoService.pantry.getAll().find((x) => x.name === '奇异果');
      await window.BentoService.pantry.delete(kiwiNow.id);
      await wait(320);
      const afterGroup = document.getElementById('inventoryFilterGroup');
      const allBtn = document.getElementById('tabInv-all');
      return {
        kiwiCreated: createdKiwi ? { category: createdKiwi.category, stock: createdKiwi.quantity } : null,
        riceCreated: createdRice ? { category: createdRice.category } : null,
        kiwiEditValue,
        kiwiEditOptionExists,
        kiwiEditPutCategory,
        riceEditValue,
        badFallback,
        okFallbackCategory,
        candidateValues,
        dynamicChips,
        staticChipCount,
        fruitFilteredNames,
        fruitChipActive,
        pillMilkCategory,
        pillOverrideCategory,
        cherryCategory,
        cherryEditValue,
        afterDeleteFruitChipGone: !afterGroup.querySelector('button[data-category="水果"][data-dynamic-category="1"]'),
        afterDeleteAllActive: allBtn.classList.contains('is-active') && allBtn.getAttribute('aria-pressed') === 'true',
        afterDeleteRemainingChips: Array.from(afterGroup.querySelectorAll('button[data-dynamic-category="1"]')).map((b) => b.dataset.category),
        afterDeleteCardCount: document.querySelectorAll('#inventoryCardGrid [data-pantry-id]').length
      };
    })()`);
    expect(res.kiwiCreated).toEqual({ category: '水果', stock: 3 });
    expect(res.riceCreated).toEqual({ category: '宝宝辅食' });
    expect(res.kiwiEditValue).toBe('水果');
    expect(res.kiwiEditOptionExists).toBe(true);
    expect(res.kiwiEditPutCategory).toBe('水果');
    expect(res.riceEditValue).toBe('宝宝辅食');
    expect(res.badFallback).toHaveLength(5);
    for (const entry of res.badFallback) {
      expect(entry.ingError, `index 食材提交解析器应拒绝「${entry.bad}」`).toContain(
        '自定义分类名',
      );
      expect(entry.shopError, `index 待买提交解析器应拒绝「${entry.bad}」`).toContain(
        '自定义分类名',
      );
    }
    expect(res.okFallbackCategory).toBe('水果');
    expect(res.candidateValues).toContain('水果');
    expect(res.candidateValues).not.toContain('ALL');
    expect(res.candidateValues).not.toContain('__custom__');
    expect(res.staticChipCount).toBe(8);
    expect(res.dynamicChips.map((c) => c.category).sort()).toEqual(['宝宝辅食', '水果'].sort());
    expect(res.dynamicChips.find((c) => c.category === '水果')?.count).toBe('1');
    expect(res.dynamicChips.find((c) => c.category === '宝宝辅食')?.count).toBe('1');
    expect(res.fruitFilteredNames).toEqual(['奇异果']);
    expect(res.fruitChipActive).toBe(true);
    expect(res.pillMilkCategory).toBe('蛋奶豆制');
    expect(res.pillOverrideCategory).toBe('肉禽');
    expect(res.cherryCategory).toBe('水果');
    expect(res.cherryEditValue).toBe('水果');
    expect(res.afterDeleteFruitChipGone, '删除最后一条水果后动态胶囊消失').toBe(true);
    expect(res.afterDeleteAllActive, '当前筛选平滑回退到 all').toBe(true);
    expect(res.afterDeleteRemainingChips).toEqual(['宝宝辅食']);
    expect(res.afterDeleteCardCount, '回退 all 后显示其余 4 条食材').toBe(4);
  }, 180000);

  it('T-015 AC5c 购物勾选入库合并已有食材：保留既有自定义分类不被购物项分类覆盖', async () => {
    await setDeviceMetrics(390, 844, true, 3);
    await navigate(baseUrl);
    await installM4RemoteStubs();
    await chrome!.ws.evaluate<boolean>(T015_PANTRY_MOCK);
    await chrome!.ws.evaluate<boolean>(T015_CATALOG_MOCK);
    await chrome!.ws.evaluate<void>(
      `window.BentoService.pantry.reload(); window.BentoService.shopping.reload(); new Promise((r) => setTimeout(r, 220))`,
    );

    const res = await chrome!.ws.evaluate<{
      before: { category: string; stock: number };
      after: { category: string; stock: number } | null;
      cardFound: boolean;
      checkboxChecked: boolean;
      importDisabled: boolean;
      importText: string;
      checkinCount: number;
      checkinStatus: number;
      checkinItemIds: string[];
      shoppingId: string;
      shoppingName: string;
    }>(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      window.BentoModal.closeAll();
      await wait(100);
      window.BentoModal.open('ingredientForm');
      await wait(220);
      document.getElementById('formIngName').value = '奇异果';
      const catSelect = document.getElementById('formIngCategory');
      catSelect.value = '__custom__';
      catSelect.dispatchEvent(new Event('change', { bubbles: true }));
      await wait(40);
      document.getElementById('formIngCategoryCustom').value = '水果';
      document.getElementById('formIngStockNum').value = '3';
      document.getElementById('formIngStockUnit').value = '个';
      document.querySelector('#modalIngredientForm form').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
      await wait(460);
      const beforeItem = window.BentoService.pantry.getAll().find((x) => x.name === '奇异果');

      window.BentoModal.open('shoppingForm');
      await wait(220);
      document.getElementById('formShopName').value = '奇异果';
      document.getElementById('formShopCategory').value = '蔬菜';
      document.getElementById('formShopCategory').dispatchEvent(new Event('change', { bubbles: true }));
      document.getElementById('formShopQty').value = '2';
      document.getElementById('formShopUnit').value = 'PIECE';
      document.getElementById('formShopUnit').dispatchEvent(new Event('change', { bubbles: true }));
      document.querySelector('#modalShoppingForm form').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
      await wait(420);
      const shoppingItem = window.BentoService.shopping.getAll().find((x) => x.name === '奇异果');
      // 真实点击：切到备料页 → 点卡片勾选框 → 点「买完了，放进冰箱」入库按钮
      window.BentoModal.closeAll();
      window.switchPage('shopping');
      await wait(320);
      const shopCards = Array.from(document.querySelectorAll('#shoppingListContainer .m5-shop-card'));
      const shopCard = shopCards.find((c) => ((c.querySelector('.m5-row-title') || {}).textContent || '').indexOf('奇异果') >= 0) || null;
      const cardFound = !!shopCard;
      const checkbox = shopCard ? shopCard.querySelector('input[type="checkbox"]') : null;
      let checkboxChecked = false;
      if (checkbox) {
        checkbox.click();
        await wait(460);
        const latestCard = Array.from(document.querySelectorAll('#shoppingListContainer .m5-shop-card'))
          .find((c) => ((c.querySelector('.m5-row-title') || {}).textContent || '').indexOf('奇异果') >= 0) || null;
        const latestCheckbox = latestCard ? latestCard.querySelector('input[type="checkbox"]') : null;
        checkboxChecked = !!latestCheckbox && latestCheckbox.checked;
      }
      const importBtn = document.getElementById('btnShoppingImport');
      const importDisabled = importBtn ? importBtn.disabled : true;
      const importText = importBtn ? (importBtn.textContent || '').replace(/\\s+/g, ' ').trim() : '';
      const requestsBeforeCheckin = window.__t15.state.requests.length;
      if (importBtn) importBtn.click();
      await wait(1000);
      const afterRequests = window.__t15.state.requests.slice(requestsBeforeCheckin);
      const checkinReqs = afterRequests.filter((r) => r.method === 'POST' && /\\/check-in$/.test(r.path));
      const checkinReq = checkinReqs[0] || null;
      const latest = window.BentoService.pantry.getById(beforeItem.id) || window.BentoService.pantry.getAll().find((x) => x.name === '奇异果');
      return {
        before: { category: beforeItem.category, stock: Number(beforeItem.stock) },
        after: latest ? { category: latest.category, stock: Number(latest.stock) } : null,
        cardFound,
        checkboxChecked,
        importDisabled,
        importText,
        checkinCount: checkinReqs.length,
        checkinStatus: checkinReq ? checkinReq.status : 0,
        checkinItemIds: checkinReq && checkinReq.body && Array.isArray(checkinReq.body.itemIds) ? checkinReq.body.itemIds : [],
        shoppingId: shoppingItem ? shoppingItem.id : '',
        shoppingName: shoppingItem ? shoppingItem.name : ''
      };
    })()`);
    expect(res.before).toEqual({ category: '水果', stock: 3 });
    expect(res.after, '入库后应仍保留既有自定义分类 水果').toBeTruthy();
    expect(res.after!.category).toBe('水果');
    expect(res.after!.stock).toBe(5);
    expect(res.cardFound, '备料页应渲染出奇异果卡片').toBe(true);
    expect(res.checkboxChecked, '真实点击勾选框后必须为已购态').toBe(true);
    expect(res.importDisabled, '勾选后入库按钮必须启用').toBe(false);
    expect(res.importText, `入库按钮文案「${res.importText}」`).toContain('买完了，放进冰箱 (1)');
    expect(res.checkinCount, '真实点击入库按钮必须严格触发一次 POST /check-in').toBe(1);
    expect(res.checkinStatus).toBe(200);
    expect(res.checkinItemIds).toEqual([res.shoppingId]);
    expect(res.shoppingName).toBe('奇异果');
  }, 180000);

  // __T015_TESTS__
});

describe.skipIf(!enableChromiumSuite)('Chromium 环境门禁', () => {
  it('前置条件（dist 构建产物 + Chrome）', () => {
    expect(distReady).toBe(true);
    expect(Boolean(chromeExe)).toBe(true);
  });
});
