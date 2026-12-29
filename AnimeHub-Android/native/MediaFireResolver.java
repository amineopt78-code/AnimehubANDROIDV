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
            connection.setRequestProperty("User-Agent", "Mozilla/5.0 (Linux; Android 14; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36");
            // Match the experimental app request headers exactly; do not attempt to solve
            // or evade any server-side protection challenge.
            connection.setRequestProperty("Accept", "text/html");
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
                String href = findDownloadTarget(doc, html, current);
                if (href == null || href.isEmpty()) {
                    throw new IllegalStateException("لم يُعثر على رابط التنزيل في صفحة MediaFire (قد تكون بنية الصفحة تغيّرت أو لم يصل HTML الكامل)");
                }
                // Never follow arbitrary MediaFire page links discovered in anchors:
                // navigation/header links can point back to the same page and create a loop.
                // Only a verified direct download host is a valid extraction result.
                URI download = safeUri(URI.create(current).resolve(href).toString());
                if (!isDirectHost(download.getHost().toLowerCase(Locale.ROOT))
                        || download.getRawPath() == null || download.getRawPath().length() <= 1) {
                    throw new IllegalStateException("رابط زر التنزيل ليس رابط MediaFire مباشرًا");
                }
                return download.toString();
            } finally {
                connection.disconnect();
            }
        }
        throw new IllegalStateException("MediaFire: تجاوز عدد التحويلات المسموح (" + MAX_HOPS + ")");
    }


    /**
     * MediaFire changes the markup of its download page periodically. Mirror the
     * experimental JS resolver: inspect the known button, encoded URL attributes,
     * all anchors, and direct URLs embedded in scripts/configuration.
     */
    private static String findDownloadTarget(Document doc, String html, String pageUrl) {
        java.util.ArrayList<String> candidates = new java.util.ArrayList<>();
        Element button = doc.selectFirst("a#downloadButton[href], #download_link a[aria-label='Download file'][href], a#downloadButton, #download_link a[href]");
        if (button != null) candidates.add(button.attr("href"));

        for (Element element : doc.select("[data-scrambled-url]")) {
            String encoded = element.attr("data-scrambled-url").trim();
            if (!encoded.isEmpty()) {
                try {
                    String decoded = new String(java.util.Base64.getDecoder().decode(encoded), StandardCharsets.UTF_8);
                    candidates.add(decoded);
                } catch (IllegalArgumentException ignored) {
                    try {
                        String decoded = new String(java.util.Base64.getUrlDecoder().decode(encoded), StandardCharsets.UTF_8);
                        candidates.add(decoded);
                    } catch (IllegalArgumentException ignoredAgain) { }
                }
            }
        }
        for (Element anchor : doc.select("a[href]")) candidates.add(anchor.attr("href"));

        // Modern MediaFire pages may serialize the download URL inside JSON/JS
        // with escaped slashes or unicode slash escapes rather than a literal href.
        String normalizedHtml = html.replace("\\\\/", "/").replaceAll("(?i)\\\\\\\\u002f", "/");
        java.util.regex.Matcher directMatcher = Pattern.compile("(?:https?:)?//download[0-9]*\\\\.mediafire\\\\.com/[^\\\\s\\\"'<>\\\\\\\\]+", Pattern.CASE_INSENSITIVE).matcher(normalizedHtml);
        while (directMatcher.find()) candidates.add(directMatcher.group());
        // Also inspect URL-encoded values commonly used in serialized page state.
        java.util.regex.Matcher encodedMatcher = Pattern.compile("https?%3A(?:%2F|/)%2Fdownload[0-9]*%2Emediafire%2Ecom%2F[^\\\\s\\\"'<>]+", Pattern.CASE_INSENSITIVE).matcher(html);
        while (encodedMatcher.find()) {
            try { candidates.add(java.net.URLDecoder.decode(encodedMatcher.group(), "UTF-8")); }
            catch (Exception ignored) { }
        }

        for (String raw : candidates) {
            String decoded = decodeHtmlEntities(raw == null ? "" : raw.trim());
            if (decoded.isEmpty()) continue;
            try {
                String absolute = URI.create(pageUrl).resolve(decoded.startsWith("//") ? "https:" + decoded : decoded).toString();
                URI candidate = safeUri(absolute);
                String host = candidate.getHost().toLowerCase(Locale.ROOT);
                if (isDirectHost(host)
                        && candidate.getRawPath() != null && candidate.getRawPath().length() > 1) {
                    return candidate.toString();
                }
            } catch (Exception ignored) { }
        }
        return null;
    }

    private static String decodeHtmlEntities(String value) {
        return value.replace("&amp;", "&").replace("&#38;", "&").replace("&#038;", "&")
                .replace("&quot;", "\\\"").replace("&#39;", "'").replace("&apos;", "'")
                .replace("&lt;", "<").replace("&gt;", ">");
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
