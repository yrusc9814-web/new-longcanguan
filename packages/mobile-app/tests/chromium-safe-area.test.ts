import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest';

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
});

describe.skipIf(!enableChromiumSuite)('Chromium 环境门禁', () => {
  it('前置条件（dist 构建产物 + Chrome）', () => {
    expect(distReady).toBe(true);
    expect(Boolean(chromeExe)).toBe(true);
  });
});
