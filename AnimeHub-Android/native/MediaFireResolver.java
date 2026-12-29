package com.animehub.mobile;

import org.jsoup.Jsoup;
import org.jsoup.nodes.Document;
import org.jsoup.nodes.Element;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.HashSet;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Pattern;

/** Public MediaFire resolver ported from the experimental Android resolver flow.
 * Redirects are followed manually; protection challenges are reported, never bypassed.
 */
final class MediaFireResolver {
    private static final int MAX_HOPS = 6;
    private static final int CONNECT_TIMEOUT_MS = 15000;
    private static final int READ_TIMEOUT_MS = 30000;
    private static final int MAX_HTML_BYTES = 2 * 1024 * 1024;
    private static final Pattern DOWNLOAD_HOST = Pattern.compile("download[0-9]*\\.mediafire\\.com", Pattern.CASE_INSENSITIVE);

    static String resolve(String input) throws Exception {
        String current = input == null ? "" : input.trim();
        if (current.startsWith("//")) current = "https:" + current;
        Set<String> seen = new HashSet<>();
        Map<String, String> cookies = new HashMap<>();

        for (int hop = 0; hop < MAX_HOPS; hop++) {
            URI uri = safeUri(current);
            String host = uri.getHost().toLowerCase(Locale.ROOT);
            if (isDirectHost(host) && uri.getRawPath() != null && uri.getRawPath().length() > 1) return uri.toString();
            if (!isPageHost(host)) throw new IllegalArgumentException("MediaFire أعاد نطاقًا غير مسموح");
            if (!seen.add(current)) throw new IllegalArgumentException("MediaFire أعاد تحويلًا متكررًا");

            HttpURLConnection connection = (HttpURLConnection) new URL(current).openConnection();
            connection.setInstanceFollowRedirects(false);
            connection.setRequestMethod("GET");
            connection.setConnectTimeout(CONNECT_TIMEOUT_MS);
            connection.setReadTimeout(READ_TIMEOUT_MS);
            connection.setRequestProperty("User-Agent", "Mozilla/5.0 (Linux; Android 14; Mobile) AppleWebKit/537.36 Chrome/124.0 Mobile Safari/537.36");
            connection.setRequestProperty("Accept", "text/html,application/xhtml+xml");
            connection.setRequestProperty("Accept-Language", "ar,en-US;q=0.9,en;q=0.8");
            String cookie = cookies.get(host);
            if (cookie != null && !cookie.isEmpty()) connection.setRequestProperty("Cookie", cookie);
            try {
                int status = connection.getResponseCode();
                List<String> setCookies = connection.getHeaderFields().get("Set-Cookie");
                if (setCookies != null && !setCookies.isEmpty()) {
                    Map<String, String> jar = new HashMap<>();
                    String existing = cookies.get(host);
                    if (existing != null) for (String pair : existing.split(";\\s*")) {
                        int equals = pair.indexOf('=');
                        if (equals > 0) jar.put(pair.substring(0, equals), pair.substring(equals + 1));
                    }
                    for (String line : setCookies) {
                        String pair = line.split(";", 2)[0];
                        int equals = pair.indexOf('=');
                        if (equals > 0) jar.put(pair.substring(0, equals).trim(), pair.substring(equals + 1).trim());
                    }
                    StringBuilder joined = new StringBuilder();
                    for (Map.Entry<String, String> entry : jar.entrySet()) {
                        if (joined.length() > 0) joined.append("; ");
                        joined.append(entry.getKey()).append('=').append(entry.getValue());
                    }
                    cookies.put(host, joined.toString());
                }
                if (status >= 300 && status < 400) {
                    String location = connection.getHeaderField("Location");
                    if (location == null || location.isEmpty()) throw new IllegalArgumentException("MediaFire أعاد تحويلًا بلا عنوان");
                    current = URI.create(current).resolve(location).toString();
                    URI next = safeUri(current);
                    String nextHost = next.getHost().toLowerCase(Locale.ROOT);
                    if (!isPageHost(nextHost) && !isDirectHost(nextHost)) {
                        throw new IllegalArgumentException("تحويل MediaFire إلى نطاق غير موثوق");
                    }
                    continue;
                }
                if (status == 403 || status == 503) {
                    throw new IllegalStateException("MediaFire يرفض الطلب أو يعرض تحدي حماية (HTTP " + status + ")؛ لم تتم محاولة تجاوزه");
                }
                if (status < 200 || status >= 300) {
                    throw new IllegalStateException("تعذر فتح صفحة MediaFire (HTTP " + status + ")");
                }
                String html;
                try (InputStream stream = connection.getInputStream()) {
                    html = readLimited(stream);
                }
                Document doc = Jsoup.parse(html, current);
                Element button = doc.selectFirst("a#downloadButton");
                if (button == null) button = doc.selectFirst("#download_link a[aria-label='Download file']");
                String href = button == null ? null : button.absUrl("href");
                if (href == null || href.isEmpty()) {
                    for (Element anchor : doc.select("a[href]")) {
                        String candidate = anchor.absUrl("href");
                        if (candidate.isEmpty()) continue;
                        URI candidateUri;
                        try { candidateUri = safeUri(candidate); } catch (Exception ignored) { continue; }
                        if (isDirectHost(candidateUri.getHost().toLowerCase(Locale.ROOT))
                                && candidateUri.getRawPath() != null && candidateUri.getRawPath().length() > 1) {
                            href = candidate;
                            break;
                        }
                    }
                }
                if (href == null || href.isEmpty()) throw new IllegalStateException("لم يُعثر على زر التنزيل في صفحة MediaFire");
                // The download button may point to another MediaFire redirect/page first.
                // Match the experimental resolver: resolve it relative to the current page,
                // then validate/follow it on the next loop iteration instead of requiring
                // the button href itself to already be the final download host.
                current = URI.create(current).resolve(href).toString();
                URI next = safeUri(current);
                String nextHost = next.getHost().toLowerCase(Locale.ROOT);
                if (!isPageHost(nextHost) && !isDirectHost(nextHost)) {
                    throw new IllegalArgumentException("تحويل زر تنزيل MediaFire إلى نطاق غير موثوق");
                }
                continue;
            } finally {
                connection.disconnect();
            }
        }
        throw new IllegalStateException("MediaFire: تجاوز عدد التحويلات المسموح (" + MAX_HOPS + ")");
    }

    private static URI safeUri(String value) {
        URI uri = URI.create(value);
        if (!"https".equalsIgnoreCase(uri.getScheme()) || uri.getHost() == null || uri.getUserInfo() != null) {
            throw new IllegalArgumentException("رابط MediaFire غير صالح: HTTPS فقط");
        }
        return uri;
    }

    private static boolean isPageHost(String host) {
        return host.equals("mediafire.com") || host.equals("www.mediafire.com") || host.equals("m.mediafire.com");
    }

    private static boolean isDirectHost(String host) {
        return DOWNLOAD_HOST.matcher(host).matches();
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

    private MediaFireResolver() {}
}
