package com.dafan.xiaoguan.ai;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import org.junit.After;
import org.junit.Before;
import org.junit.Test;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

public class AiStreamClientTest {

    @FunctionalInterface
    private interface RouteHandler {
        void handle(Map<String, String> headers, OutputStream out) throws Exception;
    }

    private ServerSocket serverSocket;
    private ExecutorService serverPool;
    private final Map<String, RouteHandler> routes = new ConcurrentHashMap<>();
    private AiStreamClient client;
    private String baseUrl;

    @Before
    public void setUp() throws Exception {
        client = new AiStreamClient();
        routes.clear();
        serverSocket = new ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"));
        serverPool = Executors.newCachedThreadPool(r -> {
            Thread t = new Thread(r, "test-http");
            t.setDaemon(true);
            return t;
        });
        serverPool.execute(this::acceptLoop);
        baseUrl = "http://127.0.0.1:" + serverSocket.getLocalPort();
    }

    @After
    public void tearDown() {
        client.shutdown();
        if (serverSocket != null) {
            try {
                serverSocket.close();
            } catch (IOException ignored) {
                // Ignore shutdown close error.
            }
        }
        if (serverPool != null) serverPool.shutdownNow();
    }

    private void acceptLoop() {
        while (!serverSocket.isClosed()) {
            try {
                Socket socket = serverSocket.accept();
                serverPool.execute(() -> serveConnection(socket));
            } catch (IOException ignored) {
                break;
            }
        }
    }

    private void serveConnection(Socket socket) {
        try (Socket s = socket) {
            BufferedReader reader = new BufferedReader(
                new InputStreamReader(s.getInputStream(), StandardCharsets.UTF_8)
            );
            String requestLine = reader.readLine();
            if (requestLine == null || requestLine.isEmpty()) return;
            String[] parts = requestLine.split(" ");
            String path = parts.length >= 2 ? parts[1] : "/";
            Map<String, String> headers = new HashMap<>();
            String line;
            int contentLength = 0;
            while ((line = reader.readLine()) != null && !line.isEmpty()) {
                int idx = line.indexOf(':');
                if (idx > 0) {
                    String k = line.substring(0, idx).trim().toLowerCase(Locale.ROOT);
                    String v = line.substring(idx + 1).trim();
                    headers.put(k, v);
                    if ("content-length".equals(k)) {
                        try {
                            contentLength = Integer.parseInt(v);
                        } catch (NumberFormatException ignored) {
                            contentLength = 0;
                        }
                    }
                }
            }
            if (contentLength > 0) {
                char[] discard = new char[contentLength];
                int offset = 0;
                while (offset < contentLength) {
                    int n = reader.read(discard, offset, contentLength - offset);
                    if (n < 0) break;
                    offset += n;
                }
            }
            OutputStream out = s.getOutputStream();
            RouteHandler handler = routes.get(path);
            if (handler == null) {
                writeHeaders(out, 404, "text/plain", 9);
                out.write("Not Found".getBytes(StandardCharsets.UTF_8));
                out.flush();
                return;
            }
            handler.handle(headers, out);
            out.flush();
        } catch (Exception ignored) {
            // Expected when client aborts mid-stream.
        }
    }

    private static void writeHeaders(OutputStream out, int status, String contentType, int contentLength)
        throws IOException {
        StringBuilder sb = new StringBuilder();
        sb.append("HTTP/1.1 ").append(status).append(" OK\r\n");
        sb.append("Content-Type: ").append(contentType).append("\r\n");
        if (contentLength >= 0) {
            sb.append("Content-Length: ").append(contentLength).append("\r\n");
        }
        sb.append("Connection: close\r\n\r\n");
        out.write(sb.toString().getBytes(StandardCharsets.ISO_8859_1));
        out.flush();
    }

    @Test
    public void validatesProtocolsAndRejectsCredentials() {
        assertEquals("https://api.openai.com/v1/models", AiStreamClient.validateUrl("https://api.openai.com/v1/models").toString());
        assertEquals("http://127.0.0.1:8080/v1/chat/completions", AiStreamClient.validateUrl("http://127.0.0.1:8080/v1/chat/completions").toString());
        for (String bad : new String[]{"file:///etc/passwd", "javascript:alert(1)", "https://user:pass@example.com/v1", "ftp://example.com"}) {
            try {
                AiStreamClient.validateUrl(bad);
                fail("Expected invalid URL: " + bad);
            } catch (IllegalArgumentException expected) {
                // ok
            }
        }
    }

    @Test
    public void streamsSseChunksIncrementallyIncludingSplitUtf8() throws Exception {
        AtomicReference<String> seenAuth = new AtomicReference<>("");
        routes.put("/v1/chat/completions", (headers, out) -> {
            seenAuth.set(headers.get("authorization"));
            writeHeaders(out, 200, "text/event-stream; charset=utf-8", -1);
            byte[] full = "data: {\"choices\":[{\"delta\":{\"content\":\"番茄炒蛋\"}}]}\n\n".getBytes(StandardCharsets.UTF_8);
            // Intentionally split right inside a 3-byte Chinese UTF-8 character.
            int split = full.length - 12;
            out.write(full, 0, split);
            out.flush();
            Thread.sleep(25);
            out.write(full, split, full.length - split);
            out.write("data: [DONE]\n\n".getBytes(StandardCharsets.UTF_8));
            out.flush();
        });

        List<String> chunks = new CopyOnWriteArrayList<>();
        CountDownLatch done = new CountDownLatch(1);
        AtomicBoolean abortedFlag = new AtomicBoolean(true);
        AtomicInteger statusCode = new AtomicInteger(0);

        client.startStream(
            "req-1",
            baseUrl + "/v1/chat/completions",
            "test-key",
            "{\"model\":\"test\",\"stream\":true}",
            Collections.emptyMap(),
            10_000,
            new AiStreamClient.StreamListener() {
                @Override
                public void onChunk(String requestId, String chunk) {
                    chunks.add(chunk);
                }

                @Override
                public void onDone(String requestId, int status, String contentType, boolean aborted) {
                    statusCode.set(status);
                    abortedFlag.set(aborted);
                    done.countDown();
                }

                @Override
                public void onError(String requestId, int status, String code, String message) {
                    done.countDown();
                }
            }
        );

        assertTrue(done.await(5, TimeUnit.SECONDS));
        assertEquals("Bearer test-key", seenAuth.get());
        assertEquals(200, statusCode.get());
        assertFalse(abortedFlag.get());
        String joined = String.join("", chunks);
        assertTrue("UTF-8 content preserved", joined.contains("番茄炒蛋"));
        assertTrue(joined.contains("data: [DONE]"));
        assertEquals(0, client.activeCount());
    }

    @Test
    public void abortsInFlightStreamImmediately() throws Exception {
        CountDownLatch firstChunkSeen = new CountDownLatch(1);
        CountDownLatch done = new CountDownLatch(1);
        AtomicBoolean abortedFlag = new AtomicBoolean(false);

        routes.put("/v1/slow", (headers, out) -> {
            writeHeaders(out, 200, "text/event-stream", -1);
            out.write("data: {\"choices\":[{\"delta\":{\"content\":\"先吐一半\"}}]}\n\n".getBytes(StandardCharsets.UTF_8));
            out.flush();
            Thread.sleep(5_000);
        });

        client.startStream(
            "req-abort",
            baseUrl + "/v1/slow",
            "",
            "{}",
            Collections.emptyMap(),
            10_000,
            new AiStreamClient.StreamListener() {
                @Override
                public void onChunk(String requestId, String chunk) {
                    firstChunkSeen.countDown();
                }

                @Override
                public void onDone(String requestId, int status, String contentType, boolean aborted) {
                    abortedFlag.set(aborted);
                    done.countDown();
                }

                @Override
                public void onError(String requestId, int status, String code, String message) {
                    done.countDown();
                }
            }
        );

        assertTrue(firstChunkSeen.await(3, TimeUnit.SECONDS));
        // Duplicate active requestId must be rejected instead of colliding on terminal events.
        try {
            client.startStream(
                "req-abort",
                baseUrl + "/v1/slow",
                "",
                "{}",
                Collections.emptyMap(),
                10_000,
                new AiStreamClient.StreamListener() {
                    @Override
                    public void onChunk(String requestId, String chunk) {}

                    @Override
                    public void onDone(String requestId, int status, String contentType, boolean aborted) {}

                    @Override
                    public void onError(String requestId, int status, String code, String message) {}
                }
            );
            fail("Expected duplicate active requestId to throw");
        } catch (IllegalArgumentException expected) {
            // ok
        }
        assertTrue(client.abortStream("req-abort"));
        assertTrue(done.await(3, TimeUnit.SECONDS));
        assertTrue(abortedFlag.get());
    }

    @Test
    public void forwardsHttpStatusOnErrorsAndModelsJson() throws Exception {
        routes.put("/v1/models", (headers, out) -> {
            byte[] body = "{\"data\":[{\"id\":\"gpt-demo\"}]}".getBytes(StandardCharsets.UTF_8);
            writeHeaders(out, 200, "application/json", body.length);
            out.write(body);
        });
        routes.put("/v1/fail", (headers, out) -> {
            byte[] body = "{\"error\":{\"message\":\"stream unsupported\"}}".getBytes(StandardCharsets.UTF_8);
            writeHeaders(out, 400, "application/json", body.length);
            out.write(body);
        });

        AiStreamClient.JsonResponse models = client.requestJson(
            baseUrl + "/v1/models",
            "GET",
            "sk-123",
            null,
            Collections.emptyMap(),
            5_000
        );
        assertEquals(200, models.status);
        assertTrue(models.ok);
        assertTrue(models.body.contains("gpt-demo"));

        CountDownLatch errDone = new CountDownLatch(1);
        AtomicInteger errStatus = new AtomicInteger(0);
        AtomicReference<String> errMsg = new AtomicReference<>("");
        client.startStream(
            "req-err",
            baseUrl + "/v1/fail",
            "sk-123",
            "{}",
            Collections.emptyMap(),
            5_000,
            new AiStreamClient.StreamListener() {
                @Override
                public void onChunk(String requestId, String chunk) {}

                @Override
                public void onDone(String requestId, int status, String contentType, boolean aborted) {
                    errDone.countDown();
                }

                @Override
                public void onError(String requestId, int status, String code, String message) {
                    errStatus.set(status);
                    errMsg.set(message);
                    errDone.countDown();
                }
            }
        );
        assertTrue(errDone.await(5, TimeUnit.SECONDS));
        assertEquals(400, errStatus.get());
        assertTrue(errMsg.get().contains("stream unsupported"));
    }

    @Test
    public void abortsInFlightJsonRequestByRequestId() throws Exception {
        CountDownLatch requestStarted = new CountDownLatch(1);
        CountDownLatch abortedLatch = new CountDownLatch(1);
        AtomicReference<Throwable> thrown = new AtomicReference<>();

        routes.put("/v1/slow-json", (headers, out) -> {
            requestStarted.countDown();
            Thread.sleep(5_000);
            byte[] body = "{\"data\":[]}".getBytes(StandardCharsets.UTF_8);
            writeHeaders(out, 200, "application/json", body.length);
            out.write(body);
        });

        Thread worker = new Thread(() -> {
            try {
                client.requestJson(
                    "json-abort-1",
                    baseUrl + "/v1/slow-json",
                    "GET",
                    "sk-test",
                    null,
                    Collections.emptyMap(),
                    10_000
                );
            } catch (Throwable ex) {
                thrown.set(ex);
            } finally {
                abortedLatch.countDown();
            }
        }, "test-json-abort");
        worker.start();

        assertTrue(requestStarted.await(3, TimeUnit.SECONDS));
        assertTrue(client.abort("json-abort-1"));
        assertTrue(abortedLatch.await(3, TimeUnit.SECONDS));
        assertTrue("Expected IOException on abort", thrown.get() instanceof IOException);
        assertEquals(0, client.activeCount());
    }

    @Test
    public void abortsReservedJsonRequestBeforeWorkerExecutesWithoutHittingServer() throws Exception {
        AtomicInteger hits = new AtomicInteger(0);
        routes.put("/v1/never-hit", (headers, out) -> {
            hits.incrementAndGet();
            byte[] body = "{\"data\":[]}".getBytes(StandardCharsets.UTF_8);
            writeHeaders(out, 200, "application/json", body.length);
            out.write(body);
        });

        AiStreamClient.ActiveStream reserved = client.reserveJsonRequest("json-pre-abort");
        assertTrue(client.abort("json-pre-abort"));

        try {
            client.executeReservedJsonRequest(
                "json-pre-abort",
                reserved,
                baseUrl + "/v1/never-hit",
                "GET",
                "sk-test",
                null,
                Collections.emptyMap(),
                5_000
            );
            fail("Expected IOException when executing an aborted reserved request");
        } catch (IOException ex) {
            assertEquals("请求已取消", ex.getMessage());
        }
        assertEquals(0, hits.get());
        assertEquals(0, client.activeCount());
    }
}
