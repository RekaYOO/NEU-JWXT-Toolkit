package io.github.rekayoo.neujwxt.local;

import java.io.*;
import java.net.*;
import java.lang.reflect.Field;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicInteger;
import static java.nio.charset.StandardCharsets.UTF_8;

// Instrumentation-only loopback responses. Never forward test logins to a real service.
final class LoopbackFixture implements AutoCloseable {
    private final ServerSocket server = new ServerSocket(0, 10, InetAddress.getByName("127.0.0.1"));
    private final ExecutorService pool = Executors.newCachedThreadPool();
    private final Field endpoint = LocalBackendService.class.getDeclaredField("endpoint");
    private final String original = LocalBackendService.endpoint();
    final AtomicInteger calls = new AtomicInteger();
    volatile boolean required, acknowledged;

    LoopbackFixture() throws Exception {
        endpoint.setAccessible(true);
        endpoint.set(null, "http://127.0.0.1:" + server.getLocalPort() + "/");
        pool.execute(() -> {
            while (!server.isClosed()) {
                try {
                    Socket socket = server.accept();
                    pool.execute(() -> respond(socket));
                } catch (IOException stopped) { return; }
            }
        });
    }

    private void respond(Socket socket) {
        try (Socket client = socket) {
            client.setSoTimeout(5000);
            DataInputStream input = new DataInputStream(client.getInputStream());
            String path = input.readLine().split(" ")[1].split("[?]")[0];
            String header;
            int size = 0;
            boolean authorized = false;
            while (!(header = input.readLine()).isEmpty()) {
                if (header.startsWith("Content-Length:")) size = Integer.parseInt(header.substring(15).trim());
                if (header.equalsIgnoreCase("X-NEU-Mobile-Token: " + LocalBackendService.sessionToken())) authorized = true;
            }
            if (!authorized || size > 65536) return;
            input.readFully(new byte[size]);
            String body;
            switch (path) {
                case "/api/login": body = "{\"requires_webvpn\":true}"; break;
                case "/api/webvpn/sms/verify": body = "{\"status\":\"authenticated\"}"; break;
                case "/api/course-outlines/search": body = "{\"total\":1}"; break;
                case "/api/mobile/notifications/fixture/ack": acknowledged = true; body = "{}"; break;
                case "/api/mobile/notifications":
                    body = acknowledged ? "{}" : "{\"notifications\":[{\"id\":\"fixture\",\"source\":\"auth_recovery\",\"route\":\"/login\"}]}";
                    break;
                case "/api/mobile/background-state": body = "{\"required\":" + required + "}"; break;
                case "/api/client/bootstrap": body = "{\"schema_version\":1,\"runtime\":{\"profile\":\"mobile\"},\"auth\":{\"is_logged_in\":false}}"; break;
                default: body = "{}";
            }
            if (path.matches("/api/(login|webvpn/sms/verify|course-outlines/search)")) {
                calls.incrementAndGet();
                Thread.sleep(11000);
            }
            String headers = "HTTP/1.1 200 OK\r\nCache-Control: no-store\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: " + body.length() + "\r\n\r\n";
            client.getOutputStream().write((headers + body).getBytes(UTF_8));
        } catch (IOException | InterruptedException ignored) { }
    }

    @Override public void close() throws Exception {
        endpoint.set(null, original);
        server.close();
        pool.shutdownNow();
    }
}
