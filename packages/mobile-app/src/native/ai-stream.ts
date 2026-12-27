import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';

export interface AiStreamChunkEvent {
  readonly requestId: string;
  readonly chunk: string;
}

export interface AiStreamDoneEvent {
  readonly requestId: string;
  readonly status: number;
  readonly contentType: string;
  readonly aborted: boolean;
}

export interface AiStreamErrorEvent {
  readonly requestId: string;
  readonly status: number;
  readonly code: string;
  readonly message: string;
}

export interface AiStreamRequestOptions {
  readonly url: string;
  readonly apiKey?: string;
  readonly bodyJson: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly onChunk: (chunk: string) => void;
}

export interface AiStreamResult {
  readonly status: number;
  readonly contentType: string;
  readonly aborted: boolean;
}

export interface AiJsonRequestOptions {
  readonly url: string;
  readonly method?: 'GET' | 'POST';
  readonly apiKey?: string;
  readonly bodyJson?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface AiJsonResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly contentType: string;
  readonly body: string;
}

export interface AiStreamNativePlugin {
  startChatStream(options: {
    requestId: string;
    url: string;
    apiKey?: string;
    bodyJson: string;
    headers?: Record<string, string>;
    timeoutMs?: number;
  }): Promise<{ requestId: string; started: boolean }>;
  abortChatStream(options: { requestId: string }): Promise<{ aborted: boolean }>;
  abortStream?(options: { requestId: string }): Promise<{ aborted: boolean }>;
  abortAllStreams(): Promise<{ abortedCount: number }>;
  requestJson(options: {
    requestId?: string;
    url: string;
    method: 'GET' | 'POST';
    apiKey?: string;
    bodyJson?: string;
    headers?: Record<string, string>;
    timeoutMs?: number;
  }): Promise<AiJsonResponse>;
  addListener(
    eventName: 'aiStreamChunk',
    listener: (event: AiStreamChunkEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'aiStreamDone',
    listener: (event: AiStreamDoneEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'aiStreamError',
    listener: (event: AiStreamErrorEvent) => void,
  ): Promise<PluginListenerHandle>;
}

const nativePlugin = registerPlugin<AiStreamNativePlugin>('AiStream');

export class AiStreamHttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message || `HTTP ${status}`);
    this.name = 'AiStreamHttpError';
    this.status = status;
    this.code = code;
  }
}

export function assertAiHttpUrl(rawUrl: string): string {
  const trimmed = (rawUrl ?? '').trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('AI 接口地址格式无效');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('AI 接口地址仅支持 http 或 https 协议');
  }
  if (!parsed.hostname || parsed.username || parsed.password) {
    throw new Error('AI 接口地址无效或包含内嵌凭证');
  }
  return parsed.href;
}

export interface AiStreamClientBridge {
  streamChat(options: AiStreamRequestOptions): Promise<AiStreamResult>;
  requestJson(options: AiJsonRequestOptions): Promise<AiJsonResponse>;
  abortAll(): Promise<number>;
}

export interface AiStreamDeps {
  readonly isNativeAndroid: () => boolean;
  readonly plugin?: AiStreamNativePlugin;
  readonly fetchImpl?: typeof fetch;
}

let requestCounter = 0;
function nextRequestId(): string {
  requestCounter += 1;
  return `ai_${Date.now().toString(36)}_${requestCounter}`;
}

function createAbortError(): Error {
  if (typeof DOMException === 'function') {
    return new DOMException('The operation was aborted.', 'AbortError');
  }
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

/**
 * 厨房小搭真流式 HTTP 桥接：
 * - Android 端通过原生 `AiStreamPlugin` 绕过 WebView CORS 与 `CapacitorHttp` 整包缓冲；
 * - Web/单测环境自动走标准 `fetch` + `ReadableStream` + `AbortController` 同构降级；
 * - 与家庭云 `androidCloudFetch` 完全物理隔离，不共享鉴权或重试队列。
 */
export function createAiStreamBridge(deps: AiStreamDeps): AiStreamClientBridge {
  const plugin = deps.plugin ?? nativePlugin;
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const activeWebControllers = new Set<AbortController>();

  return {
    async streamChat(options) {
      const url = assertAiHttpUrl(options.url);
      if (options.signal?.aborted) {
        return { status: 0, contentType: '', aborted: true };
      }

      if (deps.isNativeAndroid()) {
        const requestId = nextRequestId();
        return new Promise<AiStreamResult>((resolve, reject) => {
          let settled = false;
          const handles: PluginListenerHandle[] = [];
          const cleanup = () => {
            if (options.signal) options.signal.removeEventListener('abort', onAbort);
            for (const handle of handles) {
              void Promise.resolve(handle.remove()).catch(() => undefined);
            }
          };
          const finishResolve = (result: AiStreamResult) => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(result);
          };
          const finishReject = (error: Error) => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(error);
          };
          const onAbort = () => {
            void plugin.abortChatStream({ requestId }).catch(() => undefined);
          };
          if (options.signal) {
            options.signal.addEventListener('abort', onAbort, { once: true });
          }

          void (async () => {
            try {
              handles.push(
                await plugin.addListener('aiStreamChunk', (event) => {
                  if (event.requestId !== requestId || settled) return;
                  try {
                    options.onChunk(event.chunk);
                  } catch (error) {
                    finishReject(error instanceof Error ? error : new Error(String(error)));
                    void plugin.abortChatStream({ requestId }).catch(() => undefined);
                  }
                }),
              );
              handles.push(
                await plugin.addListener('aiStreamDone', (event) => {
                  if (event.requestId !== requestId) return;
                  finishResolve({
                    status: event.status,
                    contentType: event.contentType,
                    aborted: event.aborted,
                  });
                }),
              );
              handles.push(
                await plugin.addListener('aiStreamError', (event) => {
                  if (event.requestId !== requestId) return;
                  finishReject(new AiStreamHttpError(event.status, event.code, event.message));
                }),
              );

              if (options.signal?.aborted) {
                finishResolve({ status: 0, contentType: '', aborted: true });
                return;
              }
              await plugin.startChatStream({
                requestId,
                url,
                ...(options.apiKey ? { apiKey: options.apiKey } : {}),
                bodyJson: options.bodyJson,
                ...(options.headers ? { headers: { ...options.headers } } : {}),
                ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
              });
            } catch (error) {
              finishReject(error instanceof Error ? error : new Error(String(error)));
            }
          })();
        });
      }

      // Web / 测试同构降级：标准 fetch + ReadableStream
      const controller = new AbortController();
      activeWebControllers.add(controller);
      const onExternalAbort = () => controller.abort();
      options.signal?.addEventListener('abort', onExternalAbort, { once: true });
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream, application/json',
        ...(options.headers ?? {}),
      };
      if (options.apiKey?.trim()) {
        headers.Authorization = `Bearer ${options.apiKey.trim()}`;
      }

      try {
        const res = await fetchImpl(url, {
          method: 'POST',
          headers,
          body: options.bodyJson,
          signal: controller.signal,
        });
        const contentType = res.headers.get('content-type') ?? '';
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          throw new AiStreamHttpError(res.status, `HTTP_${res.status}`, text);
        }
        if (!res.body || typeof res.body.getReader !== 'function') {
          const text = await res.text();
          if (text) options.onChunk(text);
          return { status: res.status, contentType, aborted: false };
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder('utf-8');
        while (true) {
          const step = await reader.read();
          if (step.done) break;
          const chunk = decoder.decode(step.value, { stream: true });
          if (chunk) options.onChunk(chunk);
        }
        const tail = decoder.decode();
        if (tail) options.onChunk(tail);
        return { status: res.status, contentType, aborted: false };
      } catch (error) {
        if (controller.signal.aborted || options.signal?.aborted) {
          return { status: 0, contentType: '', aborted: true };
        }
        throw error;
      } finally {
        activeWebControllers.delete(controller);
        options.signal?.removeEventListener('abort', onExternalAbort);
      }
    },

    async requestJson(options) {
      const url = assertAiHttpUrl(options.url);
      const method = options.method ?? 'GET';
      if (deps.isNativeAndroid()) {
        if (options.signal?.aborted) {
          throw createAbortError();
        }
        const requestId = nextRequestId();
        return new Promise<AiJsonResponse>((resolve, reject) => {
          let settled = false;
          const cleanup = () => {
            options.signal?.removeEventListener('abort', onAbort);
          };
          const onAbort = () => {
            if (settled) return;
            settled = true;
            cleanup();
            const abortPromise = plugin.abortStream
              ? plugin.abortStream({ requestId })
              : plugin.abortChatStream({ requestId });
            void Promise.resolve(abortPromise).catch(() => undefined);
            reject(createAbortError());
          };
          if (options.signal) {
            options.signal.addEventListener('abort', onAbort, { once: true });
          }
          void plugin
            .requestJson({
              requestId,
              url,
              method,
              ...(options.apiKey ? { apiKey: options.apiKey } : {}),
              ...(options.bodyJson !== undefined ? { bodyJson: options.bodyJson } : {}),
              ...(options.headers ? { headers: { ...options.headers } } : {}),
              ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
            })
            .then(
              (res) => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve(res);
              },
              (err: unknown) => {
                if (settled) return;
                settled = true;
                cleanup();
                reject(err instanceof Error ? err : new Error(String(err)));
              },
            );
        });
      }

      const controller = new AbortController();
      activeWebControllers.add(controller);
      const onExternalAbort = () => controller.abort();
      options.signal?.addEventListener('abort', onExternalAbort, { once: true });
      const timer = options.timeoutMs
        ? setTimeout(() => controller.abort(), options.timeoutMs)
        : undefined;
      const headers: Record<string, string> = {
        Accept: 'application/json',
        ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
        ...(options.headers ?? {}),
      };
      if (options.apiKey?.trim()) {
        headers.Authorization = `Bearer ${options.apiKey.trim()}`;
      }
      try {
        const res = await fetchImpl(url, {
          method,
          headers,
          ...(method === 'POST' && options.bodyJson !== undefined
            ? { body: options.bodyJson }
            : {}),
          signal: controller.signal,
        });
        const body = await res.text().catch(() => '');
        return {
          status: res.status,
          ok: res.ok,
          contentType: res.headers.get('content-type') ?? '',
          body,
        };
      } finally {
        if (timer) clearTimeout(timer);
        activeWebControllers.delete(controller);
        options.signal?.removeEventListener('abort', onExternalAbort);
      }
    },

    async abortAll() {
      let count = activeWebControllers.size;
      for (const controller of activeWebControllers) {
        try {
          controller.abort();
        } catch {
          // Ignore individual abort errors.
        }
      }
      activeWebControllers.clear();
      if (deps.isNativeAndroid()) {
        try {
          const res = await plugin.abortAllStreams();
          count += res.abortedCount;
        } catch {
          // Ignore native plugin absence during shutdown.
        }
      }
      return count;
    },
  };
}

export const aiStream = createAiStreamBridge({
  isNativeAndroid: () => Capacitor.getPlatform() === 'android',
});
