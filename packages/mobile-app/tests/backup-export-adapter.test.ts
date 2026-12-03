import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

/**
 * 用 Node vm 加载真实 public/google2-adapter.js，验证 exportBackup 的三条分支：
 * 原生分享、原生失败、Web <a download> 回退。
 *
 * 需要补齐的全局：window / document / localStorage / fetch / URL / Response / Blob /
 * console / setTimeout / queueMicrotask。document.readyState 固定为 'loading'，
 * 使 boot() 只注册 DOMContentLoaded，不触碰完整页面 DOM。
 */

const ADAPTER_PATH = resolve(import.meta.dirname, '..', 'public', 'google2-adapter.js');
const ADAPTER_PIN_KEY = 'dafan_google2_pin_token';

interface AnchorStub {
  href: string;
  download: string;
  click: () => void;
}

type ExportBlob = (blob: Blob) => Promise<string>;

interface AdapterWindow {
  DafanBackupAdapter: { exportBackup: (button: { disabled: boolean }) => Promise<unknown> };
  DafanOverlayAdapter: {
    isBusy: (kind: string) => boolean;
    isVisible: (kind: string) => boolean;
    close: (kind: string) => boolean;
  };
}

interface HarnessOptions {
  readonly fetch?: typeof fetch;
  readonly native?: boolean;
  readonly share?: { exportBlob: ExportBlob } | null;
}

interface Harness {
  readonly window: AdapterWindow;
  readonly anchors: AnchorStub[];
  readonly exportBlob: ReturnType<typeof vi.fn<ExportBlob>> | null;
  readonly showToast: ReturnType<typeof vi.fn>;
}

function loadAdapter(options: HarnessOptions = {}): Harness {
  const source = readFileSync(ADAPTER_PATH, 'utf8');
  const anchors: AnchorStub[] = [];

  const storage = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => (storage.has(key) ? (storage.get(key) as string) : null),
    setItem: (key: string, value: string) => void storage.set(key, String(value)),
    removeItem: (key: string) => void storage.delete(key),
  };

  const documentStub = {
    readyState: 'loading',
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: (tag: string) => {
      if (tag !== 'a') return { style: {}, classList: { add() {}, remove() {} }, appendChild() {} };
      const anchor: AnchorStub = { href: '', download: '', click: vi.fn() };
      anchors.push(anchor);
      return anchor;
    },
    body: null,
    head: null,
    documentElement: null,
  };

  const createObjectURL = vi.fn(() => 'blob:mock-backup');
  const revokeObjectURL = vi.fn();
  const URLStub = Object.assign(
    function URLStub(input: string, base?: string) {
      return new URL(input, base);
    },
    { createObjectURL, revokeObjectURL },
  );

  const showToast = vi.fn();
  const exportBlob = options.share
    ? (vi.fn<ExportBlob>(options.share.exportBlob) as ReturnType<typeof vi.fn<ExportBlob>>)
    : null;
  const windowStub: Record<string, unknown> = {
    location: { origin: 'http://localhost' },
    Capacitor: { isNativePlatform: () => options.native === true },
    showToast,
  };
  if (exportBlob) windowStub.DafanBackupShare = { exportBlob };

  const context: Record<string, unknown> = {
    window: windowStub,
    document: documentStub,
    localStorage,
    fetch:
      options.fetch ??
      (vi.fn(async () => new Response(new Blob(['zip']))) as unknown as typeof fetch),
    location: windowStub.location,
    console,
    URL: URLStub,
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

  vm.createContext(context);
  vm.runInContext(source, context, { filename: 'google2-adapter.js' });

  return {
    window: windowStub as unknown as AdapterWindow,
    anchors,
    exportBlob,
    showToast,
  };
}

describe('备份导出 adapter（真实脚本 + vm）', () => {
  it('原生环境走系统分享并提示已打开分享', async () => {
    const harness = loadAdapter({ native: true, share: { exportBlob: async () => 'shared' } });
    const button = { disabled: false };

    await harness.window.DafanBackupAdapter.exportBackup(button);

    expect(harness.exportBlob).toHaveBeenCalledTimes(1);
    const blob = harness.exportBlob?.mock.calls[0]?.[0];
    expect(blob).toBeInstanceOf(Blob);
    expect(await (blob as Blob).text()).toBe('zip');
    expect(harness.showToast).toHaveBeenCalledWith('备份已打开系统分享', 'success');
    expect(harness.anchors).toHaveLength(0);
    expect(button.disabled).toBe(false);
  });

  it('原生下载结果提示下载已开始', async () => {
    const harness = loadAdapter({ native: true, share: { exportBlob: async () => 'downloaded' } });
    const button = { disabled: false };

    await harness.window.DafanBackupAdapter.exportBackup(button);

    expect(harness.showToast).toHaveBeenCalledWith('备份下载已开始', 'success');
    expect(button.disabled).toBe(false);
  });

  it('原生分享失败走 fail 提示且恢复按钮', async () => {
    const harness = loadAdapter({
      native: true,
      share: {
        exportBlob: async () => {
          throw new Error('分享失败');
        },
      },
    });
    const button = { disabled: false };

    await expect(harness.window.DafanBackupAdapter.exportBackup(button)).resolves.toBeUndefined();

    expect(harness.showToast).toHaveBeenCalledWith('分享失败', 'error');
    expect(button.disabled).toBe(false);
  });

  it('Web 环境走 <a download> 且不调用原生分享', async () => {
    const harness = loadAdapter({ native: false, share: { exportBlob: async () => 'shared' } });
    const button = { disabled: false };

    await harness.window.DafanBackupAdapter.exportBackup(button);

    expect(harness.exportBlob).not.toHaveBeenCalled();
    expect(harness.anchors).toHaveLength(1);
    const [anchor] = harness.anchors;
    expect(anchor.href).toBe('blob:mock-backup');
    expect(anchor.download).toBe('dafan-backup.zip');
    expect(anchor.click).toHaveBeenCalledTimes(1);
    expect(harness.showToast).toHaveBeenCalledWith('备份下载已开始', 'success');
    expect(button.disabled).toBe(false);
  });

  it('原生环境但缺少 DafanBackupShare 时仍回退到下载', async () => {
    const harness = loadAdapter({ native: true, share: null });
    const button = { disabled: false };

    await harness.window.DafanBackupAdapter.exportBackup(button);

    expect(harness.anchors).toHaveLength(1);
    expect(harness.anchors[0].click).toHaveBeenCalledTimes(1);
    expect(button.disabled).toBe(false);
  });

  it('导出请求失败时提示错误且恢复按钮', async () => {
    const harness = loadAdapter({
      fetch: (async () => new Response('boom', { status: 500 })) as unknown as typeof fetch,
    });
    const button = { disabled: false };

    await harness.window.DafanBackupAdapter.exportBackup(button);

    expect(harness.showToast).toHaveBeenCalledWith(expect.any(String), 'error');
    expect(button.disabled).toBe(false);
    expect(harness.anchors).toHaveLength(0);
  });

  it('overlay 门面在无 DOM 时安全返回 false', () => {
    const harness = loadAdapter({});
    const overlay = harness.window.DafanOverlayAdapter;
    expect(typeof overlay.isBusy).toBe('function');
    expect(typeof overlay.isVisible).toBe('function');
    expect(overlay.isVisible('pinSettings')).toBe(false);
    expect(overlay.close('pinSettings')).toBe(false);
    expect(overlay.isBusy('tabooSettings')).toBe(false);
    expect(ADAPTER_PIN_KEY).toBe('dafan_google2_pin_token');
  });
});
