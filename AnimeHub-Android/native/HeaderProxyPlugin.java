// HeaderProxyPlugin.java — loopback HTTP proxy that lets an HTML5 <video> play links that need
// request headers (Referer / Origin / User-Agent). <video src> cannot send custom headers, so the
// page registers (url, headers) here and plays http://127.0.0.1:<port>/p/<id> instead.
//
// Safety: binds to 127.0.0.1 only; the session id is 128 random bits; only https upstreams without
// credentials are fetched; redirects are followed manually (max 5) and must stay https; an upstream
// that answers with a web page is reported as an error instead of being fed to the player.
// This proxy forwards headers the resolver supplied. It does not solve or bypass any challenge.
package com.animehub.mobile;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

@CapacitorPlugin(name = "HeaderProxy")
public class HeaderProxyPlugin extends Plugin {
    private static final int MAX_REDIRECTS = 5;
    private static final int CONNECT_TIMEOUT_MS = 15_000;
    private static final int READ_TIMEOUT_MS = 30_000;
    private static final Pattern REQUEST_LINE = Pattern.compile("^(GET|HEAD) /p/([0-9a-f]{32}) HTTP/1\\.[01]$");
    private static final Pattern RANGE_HEADER = Pattern.compile("^bytes=\\d*-\\d*$");
    private static final Pattern BLOCKED_NAME = Pattern.compile("(?i)^(host|content-length|connection|accept-encoding|range|transfer-encoding|upgrade)$");

    private static final class Session {
        final String url;
        final Map<String, String> headers;

        Session(String url, Map<String, String> headers) {
            this.url = url;
            this.headers = headers;
        }
    }

    private final Map<String, Session> sessions = new ConcurrentHashMap<>();
    private final ExecutorService pool = Executors.newCachedThreadPool();
    private final SecureRandom random = new SecureRandom();
    private ServerSocket server;

    @PluginMethod
    public void open(PluginCall call) {
        String url = call.getString("url");
        if (url == null || !isSafeHttps(url)) {
            call.reject("رابط غير صالح: HTTPS فقط وبلا بيانات دخول");
            return;
        }
        Map<String, String> headers = new LinkedHashMap<>();
        JSObject given = call.getObject("headers");
        if (given != null) {
            Iterator<String> names = given.keys();
            while (names.hasNext()) {
                String name = names.next();
                String value = given.getString(name);
                if (value == null || value.isEmpty() || value.contains("\r") || value.contains("\n")) continue;
                if (!name.matches("[A-Za-z0-9-]+") || BLOCKED_NAME.matcher(name).matches()) continue;
                headers.put(name, value);
            }
        }
        try {
            int port = ensureServer();
            byte[] raw = new byte[16];
            random.nextBytes(raw);
            StringBuilder id = new StringBuilder();
            for (byte b : raw) id.append(String.format(Locale.ROOT, "%02x", b));
            sessions.put(id.toString(), new Session(url, headers));
            JSObject result = new JSObject();
            result.put("id", id.toString());
            result.put("playUrl", "http://127.0.0.1:" + port + "/p/" + id);
            call.resolve(result);
        } catch (IOException e) {
            call.reject("تعذر تشغيل الوسيط المحلي: " + e.getMessage());
        }
    }

    @PluginMethod
    public void close(PluginCall call) {
        String id = call.getString("id");
        if (id != null) sessions.remove(id);
        call.resolve();
    }

    @Override
    protected void handleOnDestroy() {
        sessions.clear();
        try {
            if (server != null) server.close();
        } catch (IOException ignored) {
        }
        pool.shutdownNow();
    }

    private synchronized int ensureServer() throws IOException {
        if (server != null && !server.isClosed()) return server.getLocalPort();
        server = new ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"));
        final ServerSocket listening = server;
        Thread acceptor = new Thread(() -> {
            while (!listening.isClosed()) {
                try {
                    final Socket client = listening.accept();
                    pool.execute(() -> serve(client));
                } catch (IOException e) {
                    return;
                }
            }
        }, "header-proxy-accept");
        acceptor.setDaemon(true);
        acceptor.start();
        return server.getLocalPort();
    }

    private void serve(Socket client) {
        try (Socket socket = client) {
            socket.setSoTimeout(READ_TIMEOUT_MS);
            InputStream in = socket.getInputStream();
            OutputStream out = socket.getOutputStream();
            String requestLine = readLine(in);
            if (requestLine == null) return;
            Matcher match = REQUEST_LINE.matcher(requestLine);
            String range = null;
            for (String line = readLine(in); line != null && !line.isEmpty(); line = readLine(in)) {
                int colon = line.indexOf(':');
                if (colon > 0 && line.substring(0, colon).trim().equalsIgnoreCase("Range")) {
                    String candidate = line.substring(colon + 1).trim();
                    if (RANGE_HEADER.matcher(candidate).matches()) range = candidate;
                }
            }
            if (!match.matches()) {
                reply(out, 400, "Bad Request", "طلب غير صالح");
                return;
            }
            Session session = sessions.get(match.group(2));
            if (session == null) {
                reply(out, 404, "Not Found", "جلسة غير موجودة");
                return;
            }
            relay(session, "HEAD".equals(match.group(1)), range, out);
        } catch (IOException ignored) {
            // The player closes the socket on every seek; that is normal.
        }
    }

    private void relay(Session session, boolean headOnly, String range, OutputStream out) throws IOException {
        String current = session.url;
        HttpURLConnection connection = null;
        try {
            for (int hop = 0; ; hop++) {
                if (!isSafeHttps(current)) {
                    reply(out, 502, "Bad Gateway", "المصدر حوّل إلى رابط غير مسموح");
                    return;
                }
                connection = (HttpURLConnection) new URL(current).openConnection();
                connection.setInstanceFollowRedirects(false);
                connection.setConnectTimeout(CONNECT_TIMEOUT_MS);
                connection.setReadTimeout(READ_TIMEOUT_MS);
                connection.setRequestMethod("GET");
                for (Map.Entry<String, String> header : session.headers.entrySet()) {
                    connection.setRequestProperty(header.getKey(), header.getValue());
                }
                if (range != null) connection.setRequestProperty("Range", range);
                int code;
                try {
                    code = connection.getResponseCode();
                } catch (IOException e) {
                    reply(out, 502, "Bad Gateway", "تعذر الاتصال بالمصدر: " + e.getClass().getSimpleName());
                    return;
                }
                if (code >= 300 && code < 400 && code != 304) {
                    String location = connection.getHeaderField("Location");
                    connection.disconnect();
                    if (location == null || hop >= MAX_REDIRECTS) {
                        reply(out, 502, "Bad Gateway", "تحويلات المصدر غير صالحة");
                        return;
                    }
                    current = URI.create(current).resolve(location).toString();
                    continue;
                }
                String type = connection.getContentType();
                boolean page = type != null && (type.toLowerCase(Locale.ROOT).startsWith("text/")
                        || type.toLowerCase(Locale.ROOT).contains("json"));
                if (code >= 400 || page) {
                    reply(out, code >= 400 ? code : 502, code >= 400 ? "Upstream Error" : "Bad Gateway",
                            code >= 400 ? "ردّ المصدر بـ HTTP " + code : "المصدر أعاد صفحة ويب وليس ملف وسائط");
                    return;
                }
                StringBuilder head = new StringBuilder();
                head.append("HTTP/1.1 ").append(code).append(code == 206 ? " Partial Content" : " OK").append("\r\n");
                head.append("Content-Type: ").append(mediaType(type, current)).append("\r\n");
                String length = connection.getHeaderField("Content-Length");
                if (length != null) head.append("Content-Length: ").append(length).append("\r\n");
                String contentRange = connection.getHeaderField("Content-Range");
                if (contentRange != null) head.append("Content-Range: ").append(contentRange).append("\r\n");
                String ranges = connection.getHeaderField("Accept-Ranges");
                head.append("Accept-Ranges: ").append(ranges != null ? ranges : "bytes").append("\r\n");
                head.append("Connection: close\r\n\r\n");
                out.write(head.toString().getBytes(StandardCharsets.ISO_8859_1));
                if (!headOnly) {
                    try (InputStream body = connection.getInputStream()) {
                        byte[] chunk = new byte[64 * 1024];
                        int read;
                        while ((read = body.read(chunk)) >= 0) out.write(chunk, 0, read);
                    }
                }
                out.flush();
                return;
            }
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private static String mediaType(String upstream, String url) {
        if (upstream != null && upstream.toLowerCase(Locale.ROOT).startsWith("video/")) return upstream;
        String path = URI.create(url).getPath();
        String lower = path == null ? "" : path.toLowerCase(Locale.ROOT);
        if (lower.endsWith(".mkv")) return "video/x-matroska";
        if (lower.endsWith(".webm")) return "video/webm";
        return "video/mp4";
    }

    private static boolean isSafeHttps(String value) {
        try {
            URI uri = URI.create(value);
            return "https".equalsIgnoreCase(uri.getScheme()) && uri.getHost() != null && uri.getUserInfo() == null;
        } catch (IllegalArgumentException e) {
            return false;
        }
    }

    private static void reply(OutputStream out, int code, String reason, String message) throws IOException {
        byte[] body = message.getBytes(StandardCharsets.UTF_8);
        String head = "HTTP/1.1 " + code + " " + reason + "\r\nContent-Type: text/plain; charset=utf-8\r\n"
                + "Content-Length: " + body.length + "\r\nConnection: close\r\n\r\n";
        out.write(head.getBytes(StandardCharsets.ISO_8859_1));
        out.write(body);
        out.flush();
    }

    private static String readLine(InputStream in) throws IOException {
        ByteArrayOutputStream line = new ByteArrayOutputStream();
        int previous = -1;
        while (line.size() < 8192) {
            int next = in.read();
            if (next < 0) return line.size() == 0 ? null : line.toString("ISO-8859-1");
            if (next == '\n') {
                byte[] bytes = line.toByteArray();
                int end = previous == '\r' ? bytes.length - 1 : bytes.length;
                return new String(bytes, 0, Math.max(0, end), StandardCharsets.ISO_8859_1);
            }
            line.write(next);
            previous = next;
        }
        throw new IOException("ترويسة طويلة جدًا");
    }
}
