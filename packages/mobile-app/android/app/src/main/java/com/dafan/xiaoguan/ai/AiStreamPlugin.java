package com.dafan.xiaoguan.ai;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.IOException;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Capacitor plugin bridging true SSE streaming and JSON requests for the AI chat assistant.
 *
 * <p>Events emitted to JS:</p>
 * <ul>
 *     <li>{@code aiStreamChunk}: {@code {requestId, chunk}}</li>
 *     <li>{@code aiStreamDone}: {@code {requestId, status, contentType, aborted}}</li>
 *     <li>{@code aiStreamError}: {@code {requestId, status, code, message}}</li>
 * </ul>
 */
@CapacitorPlugin(name = "AiStream")
public final class AiStreamPlugin extends Plugin {

    private final AiStreamClient client = new AiStreamClient();
    private final ExecutorService jsonExecutor = Executors.newCachedThreadPool(runnable -> {
        Thread thread = new Thread(runnable, "dafan-ai-json");
        thread.setDaemon(true);
        return thread;
    });

    @PluginMethod
    public void startChatStream(PluginCall call) {
        String requestId = call.getString("requestId");
        String url = call.getString("url");
        String apiKey = call.getString("apiKey");
        String bodyJson = call.getString("bodyJson");
        Integer timeoutMs = call.getInt("timeoutMs", AiStreamClient.DEFAULT_STREAM_READ_TIMEOUT_MS);
        Map<String, String> headers = extractHeaders(call.getObject("headers"));

        try {
            client.startStream(
                requestId,
                url,
                apiKey,
                bodyJson,
                headers,
                timeoutMs == null ? AiStreamClient.DEFAULT_STREAM_READ_TIMEOUT_MS : timeoutMs,
                new AiStreamClient.StreamListener() {
                    @Override
                    public void onChunk(String id, String chunk) {
                        JSObject event = new JSObject();
                        event.put("requestId", id);
                        event.put("chunk", chunk);
                        notifyListeners("aiStreamChunk", event);
                    }

                    @Override
                    public void onDone(String id, int status, String contentType, boolean aborted) {
                        JSObject event = new JSObject();
                        event.put("requestId", id);
                        event.put("status", status);
                        event.put("contentType", contentType);
                        event.put("aborted", aborted);
                        notifyListeners("aiStreamDone", event);
                    }

                    @Override
                    public void onError(String id, int status, String code, String message) {
                        JSObject event = new JSObject();
                        event.put("requestId", id);
                        event.put("status", status);
                        event.put("code", code);
                        event.put("message", message);
                        notifyListeners("aiStreamError", event);
                    }
                }
            );
            JSObject result = new JSObject();
            result.put("requestId", requestId);
            result.put("started", true);
            call.resolve(result);
        } catch (IllegalArgumentException ex) {
            call.reject(ex.getMessage(), "INVALID_INPUT");
        }
    }

    @PluginMethod
    public void abortChatStream(PluginCall call) {
        String requestId = call.getString("requestId");
        boolean aborted = client.abort(requestId);
        JSObject result = new JSObject();
        result.put("aborted", aborted);
        call.resolve(result);
    }

    @PluginMethod
    public void abortStream(PluginCall call) {
        String requestId = call.getString("requestId");
        boolean aborted = client.abort(requestId);
        JSObject result = new JSObject();
        result.put("aborted", aborted);
        call.resolve(result);
    }

    @PluginMethod
    public void abortAllStreams(PluginCall call) {
        int abortedCount = client.abortAll();
        JSObject result = new JSObject();
        result.put("abortedCount", abortedCount);
        call.resolve(result);
    }

    @PluginMethod
    public void requestJson(PluginCall call) {
        String requestId = call.getString("requestId");
        String url = call.getString("url");
        String method = call.getString("method", "GET");
        String apiKey = call.getString("apiKey");
        String bodyJson = call.getString("bodyJson");
        Integer timeoutMs = call.getInt("timeoutMs", AiStreamClient.DEFAULT_JSON_READ_TIMEOUT_MS);
        Map<String, String> headers = extractHeaders(call.getObject("headers"));

        final AiStreamClient.ActiveStream active;
        try {
            AiStreamClient.validateUrl(url);
            AiStreamClient.validateJsonMethod(method);
            active = client.reserveJsonRequest(requestId);
        } catch (IllegalArgumentException ex) {
            call.reject(ex.getMessage(), "INVALID_INPUT");
            return;
        }

        try {
            jsonExecutor.execute(() -> {
                try {
                    AiStreamClient.JsonResponse response = client.executeReservedJsonRequest(
                        requestId,
                        active,
                        url,
                        method,
                        apiKey,
                        bodyJson,
                        headers,
                        timeoutMs == null ? AiStreamClient.DEFAULT_JSON_READ_TIMEOUT_MS : timeoutMs
                    );
                    JSObject result = new JSObject();
                    result.put("status", response.status);
                    result.put("ok", response.ok);
                    result.put("contentType", response.contentType);
                    result.put("body", response.body);
                    call.resolve(result);
                } catch (IllegalArgumentException ex) {
                    call.reject(ex.getMessage(), "INVALID_INPUT");
                } catch (IOException ex) {
                    String msg = ex.getMessage();
                    if ("请求已取消".equals(msg)) {
                        call.reject(msg, "ABORTED");
                    } else {
                        call.reject(msg == null || msg.isEmpty() ? "网络请求失败" : msg, "NETWORK_ERROR");
                    }
                } catch (RuntimeException ex) {
                    call.reject("请求执行异常", "REQUEST_ERROR");
                }
            });
        } catch (RuntimeException ex) {
            client.releaseReservedRequest(requestId, active);
            call.reject("请求执行异常", "REQUEST_ERROR");
        }
    }

    @Override
    protected void handleOnDestroy() {
        client.shutdown();
        jsonExecutor.shutdownNow();
        super.handleOnDestroy();
    }

    private static Map<String, String> extractHeaders(JSObject object) {
        Map<String, String> map = new LinkedHashMap<>();
        if (object == null) return map;
        Iterator<String> keys = object.keys();
        while (keys.hasNext()) {
            String key = keys.next();
            Object val = object.opt(key);
            if (val instanceof String) {
                map.put(key, (String) val);
            }
        }
        return map;
    }
}
