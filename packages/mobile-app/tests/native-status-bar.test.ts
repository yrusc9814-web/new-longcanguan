import { describe, expect, it, vi } from 'vitest';
import {
  STATUS_BAR_BACKGROUNDS,
  createCapacitorStatusBarBridge,
  createStatusBarController,
  resolveThemeForStatusBar,
  statusBarAppearance,
  type StatusBarBridge,
} from '../src/native/status-bar.js';

describe('statusBarAppearance', () => {
  it('light → style LIGHT（浅色背景配深色图标）+ 燕麦奶白背景', () => {
    expect(statusBarAppearance('light')).toEqual({
      style: 'LIGHT',
      backgroundColor: STATUS_BAR_BACKGROUNDS.light,
    });
    expect(STATUS_BAR_BACKGROUNDS.light).toBe('#F9F5EB');
    expect(statusBarAppearance('light').backgroundColor).toBe('#F9F5EB');
  });

  it('dark → style DARK（深色背景配浅色图标）+ 苔夜深绿背景', () => {
    expect(statusBarAppearance('dark')).toEqual({
      style: 'DARK',
      backgroundColor: STATUS_BAR_BACKGROUNDS.dark,
    });
    expect(STATUS_BAR_BACKGROUNDS.dark).toBe('#141A17');
    expect(statusBarAppearance('dark').backgroundColor).toBe('#141A17');
  });
});

describe('resolveThemeForStatusBar', () => {
  it('system 跟随 prefersDark；light/dark 原样返回', () => {
    expect(resolveThemeForStatusBar('system', true)).toBe('dark');
    expect(resolveThemeForStatusBar('system', false)).toBe('light');
    expect(resolveThemeForStatusBar('light', true)).toBe('light');
    expect(resolveThemeForStatusBar('dark', false)).toBe('dark');
  });
});

describe('createStatusBarController.apply', () => {
  function createBridge(): StatusBarBridge & { calls: string[] } {
    const calls: string[] = [];
    return {
      calls,
      async setStyle(options) {
        calls.push(`style:${options.style}`);
      },
      async setBackgroundColor(options) {
        calls.push(`bg:${options.color}`);
      },
      async setOverlaysWebView(options) {
        calls.push(`overlay:${options.overlay}`);
      },
      async setSystemBars(options) {
        calls.push(
          `sysbars:${options.theme}:${options.backgroundColor}:lightNav=${options.lightNavigationBars}`,
        );
      },
    };
  }

  it('非原生返回 false 且不调用桥', async () => {
    const bridge = createBridge();
    const controller = createStatusBarController(bridge, () => false);
    expect(await controller.apply('light')).toBe(false);
    expect(bridge.calls).toEqual([]);
  });

  it('无桥（undefined）返回 false', async () => {
    const controller = createStatusBarController(undefined, () => true);
    expect(await controller.apply('dark')).toBe(false);
  });

  it('调用顺序：首次 setOverlaysWebView → setBackgroundColor → setSystemBars → setStyle，后续跳过重复 setOverlaysWebView', async () => {
    const bridge = createBridge();
    const controller = createStatusBarController(bridge, () => true);
    expect(await controller.apply('light')).toBe(true);
    expect(bridge.calls).toEqual([
      'overlay:false',
      'bg:#F9F5EB',
      'sysbars:light:#F9F5EB:lightNav=true',
      'style:LIGHT',
    ]);

    bridge.calls.length = 0;
    expect(await controller.apply('dark')).toBe(true);
    expect(bridge.calls).toEqual([
      'bg:#141A17',
      'sysbars:dark:#141A17:lightNav=false',
      'style:DARK',
    ]);
  });

  it('setOverlaysWebView 首次抛错不阻塞后续设置，且下次切主题仍会重试直至成功', async () => {
    const bridge = createBridge();
    const spy = vi
      .spyOn(bridge, 'setOverlaysWebView')
      .mockRejectedValueOnce(new Error('overlay failure'))
      .mockImplementationOnce(async (options) => {
        bridge.calls.push(`overlay:${options.overlay}`);
      });
    const controller = createStatusBarController(bridge, () => true);
    expect(await controller.apply('light')).toBe(true);
    expect(bridge.calls).toEqual([
      'bg:#F9F5EB',
      'sysbars:light:#F9F5EB:lightNav=true',
      'style:LIGHT',
    ]);

    bridge.calls.length = 0;
    expect(await controller.apply('dark')).toBe(true);
    expect(bridge.calls).toEqual([
      'overlay:false',
      'bg:#141A17',
      'sysbars:dark:#141A17:lightNav=false',
      'style:DARK',
    ]);

    bridge.calls.length = 0;
    expect(await controller.apply('light')).toBe(true);
    expect(bridge.calls).toEqual([
      'bg:#F9F5EB',
      'sysbars:light:#F9F5EB:lightNav=true',
      'style:LIGHT',
    ]);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('setBackgroundColor / setSystemBars 抛错仍继续 setStyle', async () => {
    const bridge2 = createBridge();
    vi.spyOn(bridge2, 'setBackgroundColor').mockRejectedValue(new Error('bg failure'));
    vi.spyOn(bridge2, 'setSystemBars').mockRejectedValue(new Error('sysbars failure'));
    const controller2 = createStatusBarController(bridge2, () => true);
    expect(await controller2.apply('dark')).toBe(true);
    expect(bridge2.calls).toEqual(['overlay:false', 'style:DARK']);
  });

  it('setStyle 抛错返回 false 且不抛出', async () => {
    const bridge = createBridge();
    vi.spyOn(bridge, 'setStyle').mockRejectedValue(new Error('style failure'));
    const controller = createStatusBarController(bridge, () => true);
    expect(await controller.apply('light')).toBe(false);
  });

  it('只实现 setStyle 的最小桥也能工作', async () => {
    const calls: string[] = [];
    const minimal: StatusBarBridge = {
      async setStyle(options) {
        calls.push(options.style);
      },
    };
    const controller = createStatusBarController(minimal, () => true);
    expect(await controller.apply('dark')).toBe(true);
    expect(calls).toEqual(['DARK']);
  });

  it('并发切主题：共享首次 setOverlaysWebView，旧请求被 applySeq 拦截且最后一次胜出', async () => {
    let resolveOverlay!: () => void;
    const overlayPromise = new Promise<void>((resolve) => {
      resolveOverlay = resolve;
    });
    const calls: string[] = [];
    let overlayCount = 0;
    const bgCalls: string[] = [];
    const styleCalls: string[] = [];
    const bridge: StatusBarBridge = {
      async setOverlaysWebView(options) {
        overlayCount += 1;
        calls.push(`overlay:${options.overlay}`);
        await overlayPromise;
      },
      async setBackgroundColor(options) {
        bgCalls.push(options.color);
        calls.push(`bg:${options.color}`);
      },
      async setStyle(options) {
        styleCalls.push(options.style);
        calls.push(`style:${options.style}`);
      },
    };

    const controller = createStatusBarController(bridge, () => true);
    const pDark = controller.apply('dark');
    const pLight = controller.apply('light');
    resolveOverlay();
    const [rDark, rLight] = await Promise.all([pDark, pLight]);

    expect(overlayCount).toBe(1);
    expect(rDark).toBe(false);
    expect(rLight).toBe(true);
    expect(bgCalls).toEqual([STATUS_BAR_BACKGROUNDS.light]);
    expect(styleCalls).toEqual(['LIGHT']);
    expect(calls).toEqual(['overlay:false', `bg:${STATUS_BAR_BACKGROUNDS.light}`, 'style:LIGHT']);
  });
});

describe('createCapacitorStatusBarBridge', () => {
  it('返回具备四个方法的桥对象且不抛错（适配器工厂本身不访问插件）', () => {
    const bridge = createCapacitorStatusBarBridge();
    expect(typeof bridge.setStyle).toBe('function');
    expect(typeof bridge.setBackgroundColor).toBe('function');
    expect(typeof bridge.setOverlaysWebView).toBe('function');
    expect(typeof bridge.setSystemBars).toBe('function');
  });
});
