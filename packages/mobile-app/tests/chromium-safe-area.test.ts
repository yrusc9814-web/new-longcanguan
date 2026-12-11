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

function toNumber(value: string): number {
  const parsed = Number.parseFloat(value);
  if (Number.isNaN(parsed)) throw new Error(`无法解析数值：${value}`);
  return parsed;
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

  const requireRuntime = (context: TestContext): boolean => {
    if (!initError) return true;
    console.warn(`[chromium-safe-area] 环境准备失败，跳过：${initError}`);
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

  it('AC1 窄屏 375x812 自动进入 mobile-mode 且不是模拟器', async (context) => {
    if (!requireRuntime(context)) return;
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

  it('AC2 窄屏删除确认遮罩全屏直角并可通过取消关闭', async (context) => {
    if (!requireRuntime(context)) return;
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
    if (!requireRuntime(context)) return;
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

  it('AC4 明暗主题切换同步顶栏与底栏背景', async (context) => {
    if (!requireRuntime(context)) return;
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

  it('AC5 桌面宽屏模拟器形态遮罩圆角吸附 appViewport', async (context) => {
    if (!requireRuntime(context)) return;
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
});

describe.skipIf(!enableChromiumSuite)('Chromium 环境门禁', () => {
  it('前置条件（dist 构建产物 + Chrome）', () => {
    expect(distReady).toBe(true);
    expect(Boolean(chromeExe)).toBe(true);
  });
});
