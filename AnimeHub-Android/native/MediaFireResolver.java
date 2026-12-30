package com.animehub.mobile;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/**
 * Resolves a MediaFire page to its direct downloadNNNN.mediafire.com URL for the Media3 player.
 *
 * Same algorithm as the Anime3rbtest app (AnimeWitcherSource.resolveMediaFire), which is known to work:
 * at most MAX_HOPS requests, redirects followed by hand, never leave mediafire.com except for a
 * download host, never accept user:password URLs, https only. Each page is read by MediaFireExtractor,
 * which follows the download button even when it points at another MediaFire page.
 * Protection challenges are reported and never bypassed.
 */
final class MediaFireResolver {
    private static final int MAX_HOPS = 6;
    private static final int CONNECT_TIMEOUT_MS = 15000;
    private static final int READ_TIMEOUT_MS = 30000;
    private static final int MAX_HTML_BYTES = 2 * 1024 * 1024;
    private static final String USER_AGENT =
            "Mozilla/5.0 (Linux; Android 14; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36";

    /** One HTTP exchange. Redirects are reported (status + location), never followed by the fetcher. */
    static final class Reply {
        final int status;
        final String location;
        final String body;
        final List<String> setCookies;

        Reply(int status, String location, String body, List<String> setCookies) {
            this.status = status;
            this.location = location;
            this.body = body;
            this.setCookies = setCookies;
        }
    }

    interface Fetcher {
        Reply get(String url, String cookieHeader) throws Exception;
    }

    static String resolve(String input) throws Exception {
        return resolve(input, new HttpFetcher());
    }

    static String resolve(String input, Fetcher fetcher) throws Exception {
        String current = input == null ? "" : input.trim();
        if (current.startsWith("//")) current = "https:" + current;
        Set<String> seen = new HashSet<>();
        Map<String, Map<String, String>> jars = new HashMap<>();

        for (int hop = 0; hop < MAX_HOPS; hop++) {
            URI uri = safeUri(current);
            String host = uri.getHost().toLowerCase(Locale.ROOT);
            if (MediaFireExtractor.isDirect(uri)) return uri.toString();
            if (!MediaFireExtractor.isPageHost(host)) throw new IllegalArgumentException("MediaFire أعاد نطاقًا غير مسموح: " + host);
            if (!seen.add(current)) throw new IllegalStateException("MediaFire أعاد الصفحة نفسها (حلقة تحويل) دون رابط تنزيل مباشر");

            Reply reply = fetcher.get(current, cookieHeader(jars.get(host)));
            remember(jars, host, reply.setCookies);

            String next;
            if (reply.status >= 300 && reply.status < 400 && reply.status != 304) {
                if (reply.location == null || reply.location.isEmpty()) throw new IllegalArgumentException("MediaFire أعاد تحويلًا بلا عنوان");
                next = URI.create(current).resolve(reply.location).toString();
            } else {
                if (reply.status == 403 || reply.status == 503) {
                    throw new IllegalStateException("MediaFire يرفض الطلب أو يعرض تحدي حماية (HTTP " + reply.status + ")؛ لم تتم محاولة تجاوزه");
                }
                if (reply.status < 200 || reply.status >= 300) {
                    throw new IllegalStateException("تعذر فتح صفحة MediaFire (HTTP " + reply.status + ")");
                }
                MediaFireExtractor.Step step = MediaFireExtractor.next(reply.body, current);
                if (step == null) {
                    throw new IllegalStateException("لم يُعثر على رابط التنزيل في صفحة MediaFire (قد تكون بنية الصفحة تغيّرت أو لم يصل HTML الكامل) ["
                            + MediaFireExtractor.describe(reply.body, reply.status) + "]");
                }
                next = step.url;
            }

            URI target = safeUri(next);
            String targetHost = target.getHost().toLowerCase(Locale.ROOT);
            if (!MediaFireExtractor.isPageHost(targetHost) && !MediaFireExtractor.isDirect(target)) {
                throw new IllegalArgumentException("MediaFire حوّل إلى نطاق غير موثوق: " + targetHost);
            }
            current = next;
        }
        throw new IllegalStateException("MediaFire: تجاوز عدد التحويلات المسموح (" + MAX_HOPS + ")");
    }

    private static void remember(Map<String, Map<String, String>> jars, String host, List<String> setCookies) {
        if (setCookies == null) return;
        Map<String, String> jar = jars.computeIfAbsent(host, key -> new HashMap<>());
        for (String line : setCookies) {
            String pair = line.split(";", 2)[0];
            int equals = pair.indexOf('=');
            if (equals < 1) continue;
            String name = pair.substring(0, equals).trim();
            String value = pair.substring(equals + 1).trim();
            if (value.isEmpty()) jar.remove(name); else jar.put(name, value);
        }
    }

    private static String cookieHeader(Map<String, String> jar) {
        if (jar == null || jar.isEmpty()) return null;
        StringBuilder joined = new StringBuilder();
        for (Map.Entry<String, String> entry : jar.entrySet()) {
            if (joined.length() > 0) joined.append("; ");
            joined.append(entry.getKey()).append('=').append(entry.getValue());
        }
        return joined.toString();
    }

    private static URI safeUri(String value) {
        URI uri = URI.create(value);
        if (!"https".equalsIgnoreCase(uri.getScheme()) || uri.getHost() == null || uri.getUserInfo() != null) {
            throw new IllegalArgumentException("رابط MediaFire غير صالح: HTTPS فقط");
        }
        return uri;
    }

    /** Production fetcher: HttpURLConnection with the exact request shape the test app uses. */
    private static final class HttpFetcher implements Fetcher {
        @Override
        public Reply get(String url, String cookieHeader) throws Exception {
            HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
            try {
                connection.setInstanceFollowRedirects(false);
                connection.setRequestMethod("GET");
                connection.setConnectTimeout(CONNECT_TIMEOUT_MS);
                connection.setReadTimeout(READ_TIMEOUT_MS);
                connection.setRequestProperty("User-Agent", USER_AGENT);
                connection.setRequestProperty("Accept-Language", "ar,en-US;q=0.9,en;q=0.8");
                connection.setRequestProperty("Accept", "text/html");
                if (cookieHeader != null && !cookieHeader.isEmpty()) connection.setRequestProperty("Cookie", cookieHeader);
                int status = connection.getResponseCode();
                String location = connection.getHeaderField("Location");
                List<String> cookies = connection.getHeaderFields().get("Set-Cookie");
                String body = "";
                if (status >= 200 && status < 300) {
                    try (InputStream stream = connection.getInputStream()) {
                        body = readLimited(stream);
                    }
                }
                return new Reply(status, location, body, cookies);
            } finally {
                connection.disconnect();
            }
        }

        private static String readLimited(InputStream input) throws Exception {
            ByteArrayOutputStream output = new ByteArrayOutputStream();
            byte[] buffer = new byte[8192];
            int count;
            while ((count = input.read(buffer)) >= 0) {
                if (output.size() + count > MAX_HTML_BYTES) throw new IllegalStateException("صفحة MediaFire أكبر من الحد المسموح");
                output.write(buffer, 0, count);
            }
            return output.toString(StandardCharsets.UTF_8.name());
        }
    }

    private MediaFireResolver() {}
}
