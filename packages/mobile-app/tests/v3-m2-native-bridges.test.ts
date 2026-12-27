import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AiStreamHttpError,
  assertAiHttpUrl,
  createAiStreamBridge,
  type AiStreamChunkEvent,
  type AiStreamDoneEvent,
  type AiStreamErrorEvent,
  type AiStreamNativePlugin,
} from '../src/native/ai-stream.js';
import {
  buildMapWebUrl,
  createMapNavigationController,
  type MapNavigationNativeBridge,
} from '../src/native/map-navigation.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(THIS_DIR, '..');
const MANIFEST_PATH = path.join(APP_ROOT, 'android', 'app', 'src', 'main', 'AndroidManifest.xml');
const MAIN_ACTIVITY_PATH = path.join(
  APP_ROOT,
  'android',
  'app',
  'src',
  'main',
  'java',
  'com',
  'dafan',
  'xiaoguan',
  'MainActivity.java',
);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('M2 MapNavigation 桥接（堂食外部导航与外卖隔离）', () => {
  it('双重拦截 TAKEOUT（大小写与空格不敏感）且拒绝空地址', async () => {
    const openNative = vi.fn();
    const openExternalWeb = vi.fn(() => true);
    const controller = createMapNavigationController({
      isNativeAndroid: () => true,
      plugin: {
        getAvailableApps: vi.fn(async () => ({
          amap: true,
          baidu: false,
          tencent: false,
          geo: true,
        })),
        openMap: openNative,
      },
      openExternalWeb,
    });

    await expect(
      controller.openMap({ address: '北京市朝阳区建国路 88 号', storeType: 'TAKEOUT' }),
    ).rejects.toThrow('外卖店铺不支持地图导航');
    await expect(
      controller.openMap({ address: '北京市朝阳区建国路 88 号', storeType: ' takeout ' }),
    ).rejects.toThrow('外卖店铺不支持地图导航');
    await expect(controller.openMap({ address: '   \n  ', storeType: 'DINE_IN' })).rejects.toThrow(
      '店铺地址不能为空',
    );
    expect(openNative).not.toHaveBeenCalled();
    expect(openExternalWeb).not.toHaveBeenCalled();
  });

  it('Android 端优先走原生插件 Intent，不可用时自动降级复制地址', async () => {
    const copyText = vi.fn(async () => true);
    const plugin: MapNavigationNativeBridge = {
      getAvailableApps: vi.fn(async () => ({ amap: true, baidu: false, tencent: true, geo: true })),
      openMap: vi
        .fn()
        .mockResolvedValueOnce({
          opened: true,
          mode: 'app',
          provider: 'amap',
          uri: 'androidamap://poi?keywords=%E6%9C%9D%E9%98%B3%E8%B7%AF',
        })
        .mockResolvedValueOnce({
          opened: false,
          mode: 'none',
          provider: 'none',
          webUrl: 'https://uri.amap.com/search?keyword=%E6%9C%9D%E9%98%B3%E8%B7%AF',
        }),
    };

    const controller = createMapNavigationController({
      isNativeAndroid: () => true,
      plugin,
      copyText,
    });

    await expect(controller.getAvailableApps()).resolves.toEqual({
      amap: true,
      baidu: false,
      tencent: true,
      geo: true,
    });

    const ok = await controller.openMap({
      address: '朝阳路 18 号\n底商',
      name: '小满家常菜',
      storeType: 'DINE_IN',
      provider: 'amap',
    });
    expect(ok).toMatchObject({ opened: true, mode: 'app', provider: 'amap' });
    expect(plugin.openMap).toHaveBeenCalledWith({
      address: '朝阳路 18 号 底商',
      name: '小满家常菜',
      storeType: 'DINE_IN',
      provider: 'amap',
    });

    const fallback = await controller.openMap({
      address: '朝阳路 18 号',
      storeType: 'DINE_IN',
    });
    expect(fallback).toMatchObject({ opened: false, mode: 'copied', provider: 'clipboard' });
    expect(copyText).toHaveBeenCalledWith('朝阳路 18 号');
  });

  it('Web 端用外部新窗打开且被拦截时降级复制，绝不修改 location.href', async () => {
    const openExternalWeb = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);
    const copyText = vi.fn(async () => true);
    const controller = createMapNavigationController({
      isNativeAndroid: () => false,
      openExternalWeb,
      copyText,
    });

    await expect(controller.getAvailableApps()).resolves.toEqual({
      amap: false,
      baidu: false,
      tencent: false,
      geo: false,
    });

    const opened = await controller.openMap({
      address: '杭州市西湖区龙井路 1 号',
      name: '茶香小馆',
      storeType: 'DINE_IN',
      provider: 'tencent',
    });
    expect(opened.opened).toBe(true);
    expect(opened.mode).toBe('web');
    expect(opened.provider).toBe('tencent');
    expect(openExternalWeb).toHaveBeenCalledWith(
      buildMapWebUrl('杭州市西湖区龙井路 1 号', '茶香小馆', 'tencent'),
    );

    const copied = await controller.openMap({
      address: '杭州市西湖区龙井路 1 号',
      storeType: 'DINE_IN',
    });
    expect(copied).toMatchObject({ opened: false, mode: 'copied', provider: 'clipboard' });
    expect(copyText).toHaveBeenCalledWith('杭州市西湖区龙井路 1 号');
  });

  it('buildMapWebUrl 编码中文并对重复店名去重', () => {
    const deduped = buildMapWebUrl('上海市静安区愚园路老王面馆', '老王面馆', 'amap');
    expect(deduped).toBe(
      `https://uri.amap.com/search?keyword=${encodeURIComponent('上海市静安区愚园路老王面馆')}&src=dafanxiaoguan`,
    );
    const baidu = buildMapWebUrl('建国路 88 号', '川味小厨', 'baidu');
    expect(baidu).toContain('https://api.map.baidu.com/geocoder?address=');
    expect(baidu).toContain(encodeURIComponent('建国路 88 号 川味小厨'));
  });
});

describe('M2 AiStream 桥接（真流式 SSE、JSON 与取消隔离）', () => {
  it('URL 安全校验拒绝非 http/https 与内嵌凭证', () => {
    expect(assertAiHttpUrl('https://api.openai.com/v1/chat/completions')).toBe(
      'https://api.openai.com/v1/chat/completions',
    );
    expect(() => assertAiHttpUrl('file:///etc/passwd')).toThrow('http 或 https');
    expect(() => assertAiHttpUrl('javascript:alert(1)')).toThrow('http 或 https');
    expect(() => assertAiHttpUrl('https://user:pass@api.openai.com/v1/models')).toThrow('内嵌凭证');
  });

  it('Android 端按增量事件逐块回调、完成、报错与 AbortSignal 中止', async () => {
    let onChunk: ((e: AiStreamChunkEvent) => void) | undefined;
    let onDone: ((e: AiStreamDoneEvent) => void) | undefined;
    let onError: ((e: AiStreamErrorEvent) => void) | undefined;
    const removed = vi.fn(async () => undefined);
    const abortedIds: string[] = [];

    const plugin: AiStreamNativePlugin = {
      addListener: vi.fn(async (eventName: string, listener: (event: unknown) => void) => {
        if (eventName === 'aiStreamChunk') onChunk = listener as (e: AiStreamChunkEvent) => void;
        if (eventName === 'aiStreamDone') onDone = listener as (e: AiStreamDoneEvent) => void;
        if (eventName === 'aiStreamError') onError = listener as (e: AiStreamErrorEvent) => void;
        return { remove: removed };
      }) as AiStreamNativePlugin['addListener'],
      startChatStream: vi.fn(async ({ requestId }) => {
        queueMicrotask(() => {
          onChunk?.({ requestId: 'other-req', chunk: 'IGNORED' });
          onChunk?.({ requestId, chunk: 'data: {"delta":"番茄"}\n\n' });
          onChunk?.({ requestId, chunk: 'data: {"delta":"炒蛋"}\n\n' });
          onDone?.({
            requestId,
            status: 200,
            contentType: 'text/event-stream',
            aborted: false,
          });
        });
        return { requestId, started: true };
      }),
      abortChatStream: vi.fn(async ({ requestId }) => {
        abortedIds.push(requestId);
        onDone?.({ requestId, status: 200, contentType: 'text/event-stream', aborted: true });
        return { aborted: true };
      }),
      abortAllStreams: vi.fn(async () => ({ abortedCount: 2 })),
      requestJson: vi.fn(async () => ({
        status: 200,
        ok: true,
        contentType: 'application/json',
        body: '{"data":[{"id":"gpt-4o-mini"}]}',
      })),
    };

    const bridge = createAiStreamBridge({ isNativeAndroid: () => true, plugin });
    const chunks: string[] = [];
    const result = await bridge.streamChat({
      url: 'https://api.example.com/v1/chat/completions',
      apiKey: 'sk-test-key',
      bodyJson: '{"stream":true}',
      onChunk: (chunk) => chunks.push(chunk),
    });

    expect(result).toEqual({ status: 200, contentType: 'text/event-stream', aborted: false });
    expect(chunks).toEqual(['data: {"delta":"番茄"}\n\n', 'data: {"delta":"炒蛋"}\n\n']);
    expect(removed).toHaveBeenCalledTimes(3);

    // HTTP 错误事件映射为 AiStreamHttpError
    vi.mocked(plugin.startChatStream).mockImplementationOnce(async ({ requestId }) => {
      queueMicrotask(() => {
        onError?.({ requestId, status: 401, code: 'HTTP_401', message: 'Invalid API key' });
      });
      return { requestId, started: true };
    });
    await expect(
      bridge.streamChat({
        url: 'https://api.example.com/v1/chat/completions',
        bodyJson: '{}',
        onChunk: () => undefined,
      }),
    ).rejects.toMatchObject({ name: 'AiStreamHttpError', status: 401, code: 'HTTP_401' });

    // AbortSignal 触发原生 abortChatStream
    const controller = new AbortController();
    vi.mocked(plugin.startChatStream).mockImplementationOnce(async ({ requestId }) => {
      queueMicrotask(() => controller.abort());
      return { requestId, started: true };
    });
    const abortedResult = await bridge.streamChat({
      url: 'https://api.example.com/v1/chat/completions',
      bodyJson: '{}',
      signal: controller.signal,
      onChunk: () => undefined,
    });
    expect(abortedResult.aborted).toBe(true);
    expect(abortedIds).toHaveLength(1);

    // onChunk 同步抛错时应中止原生流并 reject，且完整移除监听器
    vi.mocked(plugin.startChatStream).mockImplementationOnce(async ({ requestId }) => {
      queueMicrotask(() => {
        onChunk?.({ requestId, chunk: 'malformed-chunk' });
      });
      return { requestId, started: true };
    });
    const removedBeforeErr = removed.mock.calls.length;
    await expect(
      bridge.streamChat({
        url: 'https://api.example.com/v1/chat/completions',
        bodyJson: '{}',
        onChunk: () => {
          throw new Error('chunk parse failed');
        },
      }),
    ).rejects.toThrow('chunk parse failed');
    expect(removed.mock.calls.length).toBe(removedBeforeErr + 3);
    expect(abortedIds).toHaveLength(2);

    // requestJson 代理与 abortAll 清理
    const models = await bridge.requestJson({
      url: 'https://api.example.com/v1/models',
      apiKey: 'sk-test-key',
    });
    expect(models.ok).toBe(true);
    expect(models.body).toContain('gpt-4o-mini');
    await expect(bridge.abortAll()).resolves.toBe(2);
  });

  it('Android 端 requestJson 响应 AbortSignal 并触发原生 abortStream', async () => {
    const abortStream = vi.fn(async () => ({ aborted: true }));
    let resolvePending!: (val: {
      status: number;
      ok: boolean;
      contentType: string;
      body: string;
    }) => void;
    const requestJson = vi.fn(
      () =>
        new Promise<{ status: number; ok: boolean; contentType: string; body: string }>(
          (resolve) => {
            resolvePending = resolve;
          },
        ),
    );
    const plugin: AiStreamNativePlugin = {
      addListener: vi.fn(async () => ({ remove: vi.fn(async () => undefined) })),
      startChatStream: vi.fn(async ({ requestId }) => ({ requestId, started: true })),
      abortChatStream: vi.fn(async () => ({ aborted: true })),
      abortStream,
      abortAllStreams: vi.fn(async () => ({ abortedCount: 0 })),
      requestJson,
    };
    const bridge = createAiStreamBridge({ isNativeAndroid: () => true, plugin });

    // 预中止信号：直接 reject AbortError，不调原生 requestJson
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      bridge.requestJson({
        url: 'https://api.example.com/v1/models',
        signal: preAborted.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(requestJson).not.toHaveBeenCalled();

    // 运行中中止：立即 reject AbortError，并带同 requestId 调用原生 abortStream
    const ctrl = new AbortController();
    const pending = bridge.requestJson({
      url: 'https://api.example.com/v1/models',
      signal: ctrl.signal,
    });
    const sentId = (requestJson.mock.calls[0] as unknown as [{ requestId: string }])[0].requestId;
    expect(typeof sentId).toBe('string');
    ctrl.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(abortStream).toHaveBeenCalledWith({ requestId: sentId });
    // 原生晚到响应不得触发未处理异常
    resolvePending({ status: 200, ok: true, contentType: 'application/json', body: '{}' });
  });

  it('Web 端降级走 ReadableStream 增量解码并处理 HTTP 错误', async () => {
    const encoder = new TextEncoder();
    const chinese = encoder.encode('data: 宫保鸡丁\n\n');
    // 刻意在多字节汉字中间切分 chunk，验证 TextDecoder({ stream: true }) 不乱码
    const part1 = chinese.slice(0, 7);
    const part2 = chinese.slice(7);

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          new ReadableStream({
            start(ctrl) {
              ctrl.enqueue(part1);
              ctrl.enqueue(part2);
              ctrl.close();
            },
          }),
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        ),
      )
      .mockResolvedValueOnce(new Response('rate limited', { status: 429 }));

    const bridge = createAiStreamBridge({ isNativeAndroid: () => false, fetchImpl: fetchMock });
    const chunks: string[] = [];
    const res = await bridge.streamChat({
      url: 'https://api.example.com/v1/chat/completions',
      apiKey: 'sk-web',
      bodyJson: '{"stream":true}',
      onChunk: (c) => chunks.push(c),
    });

    expect(res.status).toBe(200);
    expect(chunks.join('')).toBe('data: 宫保鸡丁\n\n');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.example.com/v1/chat/completions',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ Authorization: 'Bearer sk-web' }),
      }),
    );

    await expect(
      bridge.streamChat({
        url: 'https://api.example.com/v1/chat/completions',
        bodyJson: '{}',
        onChunk: () => undefined,
      }),
    ).rejects.toBeInstanceOf(AiStreamHttpError);
  });
});

describe('M2 Android 原生清单与插件注册静态防回归', () => {
  it('AndroidManifest.xml 声明高德/百度/腾讯地图包与 geo/https 查询可见性', () => {
    const xml = readFileSync(MANIFEST_PATH, 'utf8');
    expect(xml).toContain('<queries>');
    expect(xml).toContain('com.autonavi.minimap');
    expect(xml).toContain('com.baidu.BaiduMap');
    expect(xml).toContain('com.tencent.map');
    expect(xml).toContain('android:scheme="geo"');
    expect(xml).toContain('android:scheme="https"');
  });

  it('MainActivity 注册 MapNavigationPlugin 与 AiStreamPlugin', () => {
    const java = readFileSync(MAIN_ACTIVITY_PATH, 'utf8');
    expect(java).toContain('registerPlugin(MapNavigationPlugin.class);');
    expect(java).toContain('registerPlugin(AiStreamPlugin.class);');
  });
});

describe('M2 成员退出/撤权彻底清理 AI 隐私与草稿', () => {
  it('清退时中止在途 AI 流、清空 localStorage AI Key/草稿并显式删除 dafan_v3_ai_chat_db', async () => {
    const store = new Map<string, string>([
      ['dafan_v3_ai_config_v1', '{"apiKey":"sk-secret","baseUrl":"https://api.example.com/v1"}'],
      ['dafan_v3_draft_recipe', '{"name":"草稿菜"}'],
    ]);
    const deletedDbs: string[] = [];
    const abortAllStreams = vi.fn(async () => ({ abortedCount: 1 }));
    let locked = false;

    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      clear: () => store.clear(),
    });
    vi.stubGlobal('sessionStorage', { clear: vi.fn() });
    vi.stubGlobal('indexedDB', {
      deleteDatabase: (name: string) => {
        deletedDbs.push(name);
        const req: { onsuccess?: () => void; onerror?: () => void; onblocked?: () => void } = {};
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
    });
    vi.stubGlobal('location', { origin: 'https://localhost', reload: vi.fn() });

    vi.resetModules();
    vi.doMock('@capacitor/core', () => ({
      Capacitor: { getPlatform: () => 'android' },
      registerPlugin: (name: string) => (name === 'AiStream' ? { abortAllStreams } : {}),
    }));
    vi.doMock('@capacitor-community/sqlite', () => ({ CapacitorSQLite: {} }));
    vi.doMock('../src/db/index.js', () => ({
      openCapacitorDatabase: async () => ({
        query: async () => [{ pinEnabled: 0 }],
        close: async () => undefined,
      }),
    }));
    vi.doMock('../src/modules/backup/service.js', () => ({
      recoverBackupFiles: async () => undefined,
    }));
    vi.doMock('../src/native/app-security.js', () => ({
      appSecurity: {
        getGateState: async () => ({
          lockedPendingWipe: locked,
          pinRequired: false,
          pinUnlocked: false,
        }),
        setGateState: async (u: { lockedPendingWipe?: boolean }) => {
          if (u.lockedPendingWipe !== undefined) locked = u.lockedPendingWipe;
          return { lockedPendingWipe: locked, pinRequired: false, pinUnlocked: false };
        },
        getMemberToken: async () => ({ memberToken: null }),
        setMemberToken: async () => undefined,
        clearMemberToken: async () => undefined,
        purgeLocalData: async () => ({
          complete: true,
          databaseRemoved: true,
          uploadsRemoved: true,
          restoreRemoved: true,
          safetyBackupsRemoved: true,
          failed: [],
        }),
        clearWebViewData: async () => ({ cleared: true }),
        getMemberRemovedNotice: async () => ({ notice: null }),
        consumeMemberRemovedNotice: async () => ({ notice: null }),
        setMemberRemovedNotice: async () => undefined,
      },
    }));

    const bootstrap = await import('../src/local-api/bootstrap.js');
    await bootstrap.handleTrustedMemberRevocation(() => undefined, {
      householdId: 'hh-1',
      memberId: 'm-1',
    });

    expect(abortAllStreams).toHaveBeenCalled();
    expect(store.size).toBe(0);
    expect(deletedDbs).toEqual([bootstrap.AI_CHAT_DB_NAME]);
    expect(bootstrap.AI_CHAT_DB_NAME).toBe('dafan_v3_ai_chat_db');

    vi.doUnmock('@capacitor/core');
    vi.doUnmock('@capacitor-community/sqlite');
    vi.doUnmock('../src/db/index.js');
    vi.doUnmock('../src/modules/backup/service.js');
    vi.doUnmock('../src/native/app-security.js');
  });

  it('IndexedDB 删除失败时清退抛错并保持 lockedPendingWipe 不误解锁', async () => {
    let locked = false;
    vi.stubGlobal('localStorage', { clear: vi.fn() });
    vi.stubGlobal('sessionStorage', { clear: vi.fn() });
    vi.stubGlobal('indexedDB', {
      deleteDatabase: () => {
        const req: { onsuccess?: () => void; onerror?: () => void; onblocked?: () => void } = {};
        queueMicrotask(() => req.onerror?.());
        return req;
      },
    });
    vi.stubGlobal('location', { origin: 'https://localhost', reload: vi.fn() });

    vi.resetModules();
    vi.doMock('@capacitor/core', () => ({
      Capacitor: { getPlatform: () => 'android' },
      registerPlugin: () => ({ abortAllStreams: vi.fn(async () => ({ abortedCount: 0 })) }),
    }));
    vi.doMock('@capacitor-community/sqlite', () => ({ CapacitorSQLite: {} }));
    vi.doMock('../src/db/index.js', () => ({
      openCapacitorDatabase: async () => ({
        query: async () => [{ pinEnabled: 0 }],
        close: async () => undefined,
      }),
    }));
    vi.doMock('../src/modules/backup/service.js', () => ({
      recoverBackupFiles: async () => undefined,
    }));
    vi.doMock('../src/native/app-security.js', () => ({
      appSecurity: {
        getGateState: async () => ({
          lockedPendingWipe: locked,
          pinRequired: false,
          pinUnlocked: false,
        }),
        setGateState: async (u: { lockedPendingWipe?: boolean }) => {
          if (u.lockedPendingWipe !== undefined) locked = u.lockedPendingWipe;
          return { lockedPendingWipe: locked, pinRequired: false, pinUnlocked: false };
        },
        getMemberToken: async () => ({ memberToken: null }),
        setMemberToken: async () => undefined,
        clearMemberToken: async () => undefined,
        purgeLocalData: async () => ({
          complete: true,
          databaseRemoved: true,
          uploadsRemoved: true,
          restoreRemoved: true,
          safetyBackupsRemoved: true,
          failed: [],
        }),
        clearWebViewData: async () => ({ cleared: true }),
        getMemberRemovedNotice: async () => ({ notice: null }),
        consumeMemberRemovedNotice: async () => ({ notice: null }),
        setMemberRemovedNotice: async () => undefined,
      },
    }));

    const bootstrap = await import('../src/local-api/bootstrap.js');
    await expect(
      bootstrap.handleTrustedMemberRevocation(() => undefined, {
        householdId: 'hh-1',
        memberId: 'm-1',
      }),
    ).rejects.toThrow();
    expect(locked).toBe(true);

    vi.doUnmock('@capacitor/core');
    vi.doUnmock('@capacitor-community/sqlite');
    vi.doUnmock('../src/db/index.js');
    vi.doUnmock('../src/modules/backup/service.js');
    vi.doUnmock('../src/native/app-security.js');
  });
});
