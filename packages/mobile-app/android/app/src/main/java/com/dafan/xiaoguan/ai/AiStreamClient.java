package com.dafan.xiaoguan.ai;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.URL;
import java.nio.ByteBuffer;
import java.nio.CharBuffer;
import java.nio.charset.CharsetDecoder;
import java.nio.charset.CoderResult;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Pure-JVM HTTP streaming and JSON request client for OpenAI-compatible AI gateways.
 *
 * <p>Uses Android/JDK's built-in {@link HttpURLConnection} with zero third-party dependencies so
 * Capacitor's buffered {@code CapacitorHttp} and WebView CORS limitations are bypassed while
 * keeping the household cloud sync channel ({@code androidCloudFetch}) completely isolated.</p>
 */
public final class AiStreamClient {

    public static final int DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
    public static final int DEFAULT_STREAM_READ_TIMEOUT_MS = 90_000;
    public static final int DEFAULT_JSON_READ_TIMEOUT_MS = 20_000;
    public static final int MAX_JSON_RESPONSE_BYTES = 2 * 1024 * 1024;
    public static final int MAX_ERROR_BODY_BYTES = 64 * 1024;
    private static final int STREAM_BUFFER_BYTES = 1024;

    public interface StreamListener {
        void onChunk(String requestId, String chunk);
        void onDone(String requestId, int status, String contentType, boolean aborted);
        void onError(String requestId, int status, String code, String message);
    }

    public static final class JsonResponse {
        public final int status;
        public final boolean ok;
        public final String contentType;
        public final String body;

        public JsonResponse(int status, String contentType, String body) {
            this.status = status;
            this.ok = status >= 200 && status < 300;
            this.contentType = contentType == null ? "" : contentType;
            this.body = body == null ? "" : body;
        }
    }

    static final class ActiveStream {
        final AtomicBoolean aborted = new AtomicBoolean(false);
        volatile HttpURLConnection connection;

        void abort() {
            aborted.set(true);
            HttpURLConnection conn = connection;
            if (conn != null) {
                try {
                    conn.disconnect();
                } catch (RuntimeException ignored) {
                    // Best-effort abort.
                }
            }
        }
    }

    private final ExecutorService executor;
    private final ConcurrentHashMap<String, ActiveStream> activeStreams = new ConcurrentHashMap<>();

    public AiStreamClient() {
        this(Executors.newCachedThreadPool(runnable -> {
            Thread thread = new Thread(runnable, "dafan-ai-stream");
            thread.setDaemon(true);
            return thread;
        }));
    }

    AiStreamClient(ExecutorService executor) {
        this.executor = executor;
    }

    /** Validates http/https URLs without embedded credentials or header-injection characters. */
    public static URL validateUrl(String rawUrl) {
        if (rawUrl == null) throw new IllegalArgumentException("URL 不能为空");
        String trimmed = rawUrl.trim();
        if (trimmed.isEmpty() || trimmed.indexOf('\r') >= 0 || trimmed.indexOf('\n') >= 0) {
            throw new IllegalArgumentException("URL 格式无效");
        }
        try {
            URI uri = new URI(trimmed);
            String scheme = uri.getScheme();
            if (scheme == null || (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme))) {
                throw new IllegalArgumentException("仅允许 http 或 https 协议");
            }
            if (uri.getHost() == null || uri.getHost().isEmpty()) {
                throw new IllegalArgumentException("URL 缺少有效主机名");
            }
            if (uri.getRawUserInfo() != null) {
                throw new IllegalArgumentException("URL 不允许内嵌凭证");
            }
            return uri.toURL();
        } catch (URISyntaxException | IOException ex) {
            throw new IllegalArgumentException("URL 格式无效");
        }
    }

    public static String validateJsonMethod(String rawMethod) {
        String method = rawMethod == null ? "GET" : rawMethod.trim().toUpperCase(Locale.ROOT);
        if (!"GET".equals(method) && !"POST".equals(method)) {
            throw new IllegalArgumentException("method 仅支持 GET 或 POST");
        }
        return method;
    }

    public void startStream(
        String requestId,
        String rawUrl,
        String apiKey,
        String bodyJson,
        Map<String, String> extraHeaders,
        int timeoutMs,
        StreamListener listener
    ) {
        if (requestId == null || requestId.trim().isEmpty()) {
            throw new IllegalArgumentException("requestId 不能为空");
        }
        URL url = validateUrl(rawUrl);
        String payload = bodyJson == null ? "{}" : bodyJson;
        int readTimeout = clampTimeout(timeoutMs, DEFAULT_STREAM_READ_TIMEOUT_MS, 180_000);
        Map<String, String> safeHeaders = sanitizeHeaders(extraHeaders);

        ActiveStream active = new ActiveStream();
        if (activeStreams.putIfAbsent(requestId, active) != null) {
            throw new IllegalArgumentException("requestId 正在使用中");
        }

        executor.execute(() -> runStream(requestId, url, apiKey, payload, safeHeaders, readTimeout, active, listener));
    }

    public boolean abort(String requestId) {
        if (requestId == null || requestId.trim().isEmpty()) return false;
        ActiveStream active = activeStreams.remove(requestId);
        if (active == null) return false;
        active.abort();
        return true;
    }

    public boolean abortStream(String requestId) {
        return abort(requestId);
    }

    public int abortAll() {
        int count = 0;
        for (String id : activeStreams.keySet()) {
            if (abort(id)) count += 1;
        }
        return count;
    }

    public int activeCount() {
        return activeStreams.size();
    }

    public JsonResponse requestJson(
        String rawUrl,
        String rawMethod,
        String apiKey,
        String bodyJson,
        Map<String, String> extraHeaders,
        int timeoutMs
    ) throws IOException {
        return requestJson(null, rawUrl, rawMethod, apiKey, bodyJson, extraHeaders, timeoutMs);
    }

    ActiveStream reserveJsonRequest(String requestId) {
        String normalizedId = normalizeRequestId(requestId);
        if (normalizedId == null) return null;
        ActiveStream active = new ActiveStream();
        if (activeStreams.putIfAbsent(normalizedId, active) != null) {
            throw new IllegalArgumentException("requestId 正在使用中");
        }
        return active;
    }

    void releaseReservedRequest(String requestId, ActiveStream active) {
        String normalizedId = normalizeRequestId(requestId);
        if (normalizedId != null && active != null) {
            activeStreams.remove(normalizedId, active);
        }
    }

    public JsonResponse requestJson(
        String requestId,
        String rawUrl,
        String rawMethod,
        String apiKey,
        String bodyJson,
        Map<String, String> extraHeaders,
        int timeoutMs
    ) throws IOException {
        validateUrl(rawUrl);
        validateJsonMethod(rawMethod);
        ActiveStream active = reserveJsonRequest(requestId);
        return executeReservedJsonRequest(requestId, active, rawUrl, rawMethod, apiKey, bodyJson, extraHeaders, timeoutMs);
    }

    JsonResponse executeReservedJsonRequest(
        String requestId,
        ActiveStream active,
        String rawUrl,
        String rawMethod,
        String apiKey,
        String bodyJson,
        Map<String, String> extraHeaders,
        int timeoutMs
    ) throws IOException {
        String normalizedId = normalizeRequestId(requestId);
        HttpURLConnection conn = null;
        try {
            URL url = validateUrl(rawUrl);
            String method = validateJsonMethod(rawMethod);
            int readTimeout = clampTimeout(timeoutMs, DEFAULT_JSON_READ_TIMEOUT_MS, 60_000);
            Map<String, String> safeHeaders = sanitizeHeaders(extraHeaders);

            if (active != null && active.aborted.get()) {
                throw new IOException("请求已取消");
            }
            conn = openConnection(url, method, apiKey, safeHeaders, "application/json", readTimeout);
            if (active != null) {
                active.connection = conn;
                if (active.aborted.get()) {
                    throw new IOException("请求已取消");
                }
            }
            if ("POST".equals(method)) {
                byte[] bytes = (bodyJson == null ? "{}" : bodyJson).getBytes(StandardCharsets.UTF_8);
                conn.setDoOutput(true);
                conn.setFixedLengthStreamingMode(bytes.length);
                try (OutputStream out = conn.getOutputStream()) {
                    out.write(bytes);
                }
            }
            if (active != null && active.aborted.get()) {
                throw new IOException("请求已取消");
            }
            int status = conn.getResponseCode();
            String contentType = conn.getContentType();
            InputStream stream = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
            int cap = status >= 400 ? MAX_ERROR_BODY_BYTES : MAX_JSON_RESPONSE_BYTES;
            String body = readBoundedUtf8(stream, cap);
            if (active != null && active.aborted.get()) {
                throw new IOException("请求已取消");
            }
            return new JsonResponse(status, contentType, body);
        } catch (IOException ex) {
            if (active != null && active.aborted.get()) {
                throw new IOException("请求已取消", ex);
            }
            throw ex;
        } finally {
            if (normalizedId != null && active != null) {
                activeStreams.remove(normalizedId, active);
            }
            if (conn != null) {
                try {
                    conn.disconnect();
                } catch (RuntimeException ignored) {
                    // Best-effort cleanup.
                }
            }
        }
    }

    private static String normalizeRequestId(String requestId) {
        if (requestId == null) return null;
        String trimmed = requestId.trim();
        return trimmed.isEmpty() ? null : trimmed;
    }

    public void shutdown() {
        abortAll();
        executor.shutdownNow();
    }

    private void runStream(
        String requestId,
        URL url,
        String apiKey,
        String payload,
        Map<String, String> safeHeaders,
        int readTimeout,
        ActiveStream active,
        StreamListener listener
    ) {
        HttpURLConnection conn = null;
        int status = 0;
        String contentType = "";
        try {
            if (active.aborted.get()) {
                listener.onDone(requestId, 0, "", true);
                return;
            }
            conn = openConnection(
                url,
                "POST",
                apiKey,
                safeHeaders,
                "text/event-stream, application/json",
                readTimeout
            );
            active.connection = conn;
            byte[] bytes = payload.getBytes(StandardCharsets.UTF_8);
            conn.setDoOutput(true);
            conn.setFixedLengthStreamingMode(bytes.length);
            try (OutputStream out = conn.getOutputStream()) {
                out.write(bytes);
                out.flush();
            }

            if (active.aborted.get()) {
                listener.onDone(requestId, 0, "", true);
                return;
            }
            status = conn.getResponseCode();
            contentType = conn.getContentType() == null ? "" : conn.getContentType();

            if (status >= 300 && status < 400) {
                listener.onError(requestId, status, "REDIRECT_REFUSED", "网关返回重定向（HTTP " + status + "），请填写最终 API 地址");
                return;
            }
            if (status >= 400) {
                String detail = readBoundedUtf8(conn.getErrorStream(), MAX_ERROR_BODY_BYTES);
                listener.onError(requestId, status, "HTTP_" + status, detail);
                return;
            }

            InputStream input = conn.getInputStream();
            if (input != null) {
                streamUtf8Chunks(requestId, input, active, listener);
            }
            listener.onDone(requestId, status, contentType, active.aborted.get());
        } catch (IOException ex) {
            if (active.aborted.get()) {
                listener.onDone(requestId, status, contentType, true);
            } else {
                String msg = ex.getMessage();
                listener.onError(requestId, status, "NETWORK_ERROR", msg == null || msg.isEmpty() ? "网络连接失败" : msg);
            }
        } catch (RuntimeException ex) {
            if (active.aborted.get()) {
                listener.onDone(requestId, status, contentType, true);
            } else {
                listener.onError(requestId, status, "STREAM_ERROR", "流式读取异常");
            }
        } finally {
            activeStreams.remove(requestId, active);
            if (conn != null) {
                try {
                    conn.disconnect();
                } catch (RuntimeException ignored) {
                    // Best-effort cleanup.
                }
            }
        }
    }

    /** Incrementally decodes UTF-8 without breaking multi-byte characters split across reads. */
    private static void streamUtf8Chunks(
        String requestId,
        InputStream input,
        ActiveStream active,
        StreamListener listener
    ) throws IOException {
        CharsetDecoder decoder = StandardCharsets.UTF_8.newDecoder()
            .onMalformedInput(CodingErrorAction.REPLACE)
            .onUnmappableCharacter(CodingErrorAction.REPLACE);
        byte[] raw = new byte[STREAM_BUFFER_BYTES];
        byte[] leftover = new byte[4];
        int leftoverLen = 0;
        CharBuffer outChars = CharBuffer.allocate(STREAM_BUFFER_BYTES * 2);

        try (InputStream stream = input) {
            while (!active.aborted.get()) {
                int read = stream.read(raw, 0, raw.length);
                if (read == -1) break;
                if (read == 0) continue;

                byte[] combined;
                int totalLen;
                if (leftoverLen > 0) {
                    combined = new byte[leftoverLen + read];
                    System.arraycopy(leftover, 0, combined, 0, leftoverLen);
                    System.arraycopy(raw, 0, combined, leftoverLen, read);
                    totalLen = combined.length;
                    leftoverLen = 0;
                } else {
                    combined = raw;
                    totalLen = read;
                }

                ByteBuffer inBuf = ByteBuffer.wrap(combined, 0, totalLen);
                while (!active.aborted.get()) {
                    outChars.clear();
                    CoderResult res = decoder.decode(inBuf, outChars, false);
                    outChars.flip();
                    if (outChars.hasRemaining() && !active.aborted.get()) {
                        listener.onChunk(requestId, outChars.toString());
                    }
                    if (!res.isOverflow()) break;
                }
                if (inBuf.hasRemaining()) {
                    leftoverLen = Math.min(inBuf.remaining(), leftover.length);
                    inBuf.get(leftover, 0, leftoverLen);
                }
            }
            if (!active.aborted.get()) {
                ByteBuffer tail = ByteBuffer.wrap(leftover, 0, leftoverLen);
                outChars.clear();
                decoder.decode(tail, outChars, true);
                decoder.flush(outChars);
                outChars.flip();
                if (outChars.hasRemaining()) {
                    listener.onChunk(requestId, outChars.toString());
                }
            }
        }
    }

    private static HttpURLConnection openConnection(
        URL url,
        String method,
        String apiKey,
        Map<String, String> safeHeaders,
        String accept,
        int readTimeoutMs
    ) throws IOException {
        HttpURLConnection conn = (HttpURLConnection) url.openConnection();
        conn.setRequestMethod(method);
        conn.setConnectTimeout(DEFAULT_CONNECT_TIMEOUT_MS);
        conn.setReadTimeout(readTimeoutMs);
        conn.setInstanceFollowRedirects(false);
        conn.setUseCaches(false);
        conn.setRequestProperty("Accept", accept);
        conn.setRequestProperty("Accept-Encoding", "identity");
        if ("POST".equals(method)) {
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
        }
        for (Map.Entry<String, String> entry : safeHeaders.entrySet()) {
            conn.setRequestProperty(entry.getKey(), entry.getValue());
        }
        if (apiKey != null && !apiKey.trim().isEmpty()) {
            conn.setRequestProperty("Authorization", "Bearer " + apiKey.trim());
        }
        return conn;
    }

    private static Map<String, String> sanitizeHeaders(Map<String, String> input) {
        if (input == null || input.isEmpty()) return Collections.emptyMap();
        Map<String, String> out = new LinkedHashMap<>();
        for (Map.Entry<String, String> entry : input.entrySet()) {
            String key = entry.getKey();
            String val = entry.getValue();
            if (key == null || val == null) continue;
            String k = key.trim();
            if (k.isEmpty() || k.indexOf('\r') >= 0 || k.indexOf('\n') >= 0) continue;
            if (val.indexOf('\r') >= 0 || val.indexOf('\n') >= 0) continue;
            String lower = k.toLowerCase(Locale.ROOT);
            if ("authorization".equals(lower) || "host".equals(lower) || "content-length".equals(lower)) {
                continue;
            }
            out.put(k, val.trim());
        }
        return out;
    }

    private static int clampTimeout(int requested, int fallback, int max) {
        if (requested <= 0) return fallback;
        return Math.min(Math.max(requested, 1_000), max);
    }

    private static String readBoundedUtf8(InputStream stream, int maxBytes) throws IOException {
        if (stream == null) return "";
        try (InputStream in = stream) {
            ByteArrayOutputStream buffer = new ByteArrayOutputStream();
            byte[] chunk = new byte[2048];
            int remaining = maxBytes;
            int read;
            while (remaining > 0 && (read = in.read(chunk, 0, Math.min(chunk.length, remaining))) != -1) {
                buffer.write(chunk, 0, read);
                remaining -= read;
            }
            return new String(buffer.toByteArray(), StandardCharsets.UTF_8);
        }
    }
}
