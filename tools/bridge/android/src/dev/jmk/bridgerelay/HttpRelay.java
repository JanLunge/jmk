package dev.jmk.bridgerelay;

import android.util.Log;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Locale;

/**
 * The HTTP side, as tools/bridge/src/relay.rs expects it:
 * GET /status, POST /packet, GET /frame.jpg; all with a bearer token, and
 * only from Tailscale addresses (100.64.0.0/10) or this phone itself (adb
 * forward).
 */
final class HttpRelay {
    static final int PORT = 8765;
    private static final String TAG = "JmkBridgeRelay";

    interface Camera {
        /** The newest picture as JPEG, or null. */
        byte[] jpeg();
    }

    private final Bridge bridge;
    private final Camera camera;
    private final String token;
    private volatile ServerSocket server;
    volatile String lastRequest = "none yet";

    HttpRelay(Bridge bridge, Camera camera, String token) {
        this.bridge = bridge;
        this.camera = camera;
        this.token = token;
    }

    void start() {
        Thread thread = new Thread(() -> {
            try (ServerSocket s = new ServerSocket(PORT)) {
                server = s;
                while (!s.isClosed()) {
                    Socket client = s.accept();
                    new Thread(() -> serve(client), "relay-client").start();
                }
            } catch (IOException e) {
                Log.w(TAG, "relay stopped: " + e);
            }
        }, "relay-server");
        thread.setDaemon(true);
        thread.start();
    }

    void stop() {
        try {
            if (server != null) server.close();
        } catch (IOException ignored) {
        }
    }

    static boolean allowed(InetAddress address) {
        byte[] a = address.getAddress();
        if (address.isLoopbackAddress()) return true;
        // Tailscale's IPv4 range, 100.64.0.0/10.
        return a.length == 4 && (a[0] & 0xff) == 100 && (a[1] & 0xc0) == 64;
    }

    private static String readLine(InputStream in) throws IOException {
        ByteArrayOutputStream line = new ByteArrayOutputStream();
        int c;
        while ((c = in.read()) != -1 && c != '\n') {
            if (c != '\r') line.write(c);
            if (line.size() > 8192) throw new IOException("line too long");
        }
        return c == -1 && line.size() == 0 ? null : line.toString("ISO-8859-1");
    }

    private void serve(Socket client) {
        try (Socket s = client; InputStream in = s.getInputStream(); OutputStream out = s.getOutputStream()) {
            s.setSoTimeout(90000);
            if (!allowed(s.getInetAddress())) {
                respond(out, 403, "text/plain", "only over Tailscale\n".getBytes(StandardCharsets.UTF_8));
                return;
            }
            String request = readLine(in);
            if (request == null) return;
            String[] parts = request.split(" ");
            if (parts.length < 2) return;
            String method = parts[0];
            String path = parts[1];
            int length = 0;
            String auth = "";
            String header;
            while ((header = readLine(in)) != null && !header.isEmpty()) {
                int colon = header.indexOf(':');
                if (colon < 0) continue;
                String key = header.substring(0, colon).trim().toLowerCase(Locale.ROOT);
                String value = header.substring(colon + 1).trim();
                if (key.equals("content-length")) length = Integer.parseInt(value);
                if (key.equals("authorization")) auth = value;
            }
            if (length < 0 || length > 4096) {
                respond(out, 413, "text/plain", "too large\n".getBytes(StandardCharsets.UTF_8));
                return;
            }
            byte[] body = new byte[length];
            int read = 0;
            while (read < length) {
                int n = in.read(body, read, length - read);
                if (n < 0) throw new IOException("short body");
                read += n;
            }
            lastRequest = method + " " + path + " from " + s.getInetAddress().getHostAddress();
            byte[] expected = ("Bearer " + token).getBytes(StandardCharsets.UTF_8);
            if (!MessageDigest.isEqual(expected, auth.getBytes(StandardCharsets.UTF_8))) {
                respond(out, 401, "text/plain", "token missing or wrong\n".getBytes(StandardCharsets.UTF_8));
                return;
            }
            handle(method, path, body, out);
        } catch (Exception e) {
            Log.w(TAG, "request failed: " + e);
        }
    }

    private void handle(String method, String path, byte[] body, OutputStream out) throws IOException {
        try {
            if (method.equals("GET") && path.equals("/status")) {
                byte[] status = bridge.readStatus();
                respond(out, 200, "text/plain", (hex(status) + "\n").getBytes(StandardCharsets.UTF_8));
            } else if (method.equals("POST") && path.equals("/packet")) {
                if (body.length < 3 || body.length > Math.min(64, bridge.mtu() - 3)) {
                    respond(out, 400, "text/plain",
                            ("packet must be 3 to " + Math.min(64, bridge.mtu() - 3) + " bytes\n")
                                    .getBytes(StandardCharsets.UTF_8));
                    return;
                }
                bridge.write(body);
                byte[] status = bridge.status();
                respond(out, 200, "text/plain",
                        ((status == null ? "" : hex(status)) + "\n").getBytes(StandardCharsets.UTF_8));
            } else if (method.equals("GET") && path.startsWith("/frame.jpg")) {
                byte[] jpeg = camera.jpeg();
                if (jpeg == null) {
                    respond(out, 503, "text/plain", "no camera picture yet\n".getBytes(StandardCharsets.UTF_8));
                } else {
                    respond(out, 200, "image/jpeg", jpeg);
                }
            } else {
                respond(out, 404, "text/plain", "GET /status, POST /packet, GET /frame.jpg\n"
                        .getBytes(StandardCharsets.UTF_8));
            }
        } catch (IllegalStateException e) {
            respond(out, 503, "text/plain", (e.getMessage() + "\n").getBytes(StandardCharsets.UTF_8));
        } catch (Exception e) {
            respond(out, 500, "text/plain", (e + "\n").getBytes(StandardCharsets.UTF_8));
        }
    }

    static String hex(byte[] bytes) {
        StringBuilder text = new StringBuilder();
        for (byte b : bytes) text.append(String.format(Locale.ROOT, "%02x", b & 0xff));
        return text.toString();
    }

    private static void respond(OutputStream out, int code, String type, byte[] body) throws IOException {
        String reason = code == 200 ? "OK" : "Error";
        String head = "HTTP/1.1 " + code + " " + reason + "\r\nContent-Type: " + type + "\r\nContent-Length: "
                + body.length + "\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n";
        out.write(head.getBytes(StandardCharsets.ISO_8859_1));
        out.write(body);
        out.flush();
    }
}
