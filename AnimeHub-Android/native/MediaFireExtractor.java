package com.animehub.mobile;

import java.net.URI;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Reads one MediaFire page and says what to do next. Pure Java (no Android, no Jsoup) so the
 * exact same code is exercised by the Node test suite.
 *
 * Mirrors the working Anime3rbtest resolver (AnimeWitcherSource.resolveMediaFire):
 *   1. the download button's href, whatever it points to, is the next hop;
 *   2. otherwise the first anchor that already points at downloadNNNN.mediafire.com.
 * On top of that it also finds links that moved out of the anchor (base64 data attributes, JSON/JS
 * state, percent-encoded state). A direct download URL always wins over an intermediate page.
 * Nothing here solves or evades a protection challenge.
 */
final class MediaFireExtractor {
    static final Pattern DOWNLOAD_HOST = Pattern.compile("download[0-9]*\\.mediafire\\.com", Pattern.CASE_INSENSITIVE);

    /** What the page told us: a finished download URL, or another MediaFire page to open. */
    static final class Step {
        final String url;
        final boolean direct;

        Step(String url, boolean direct) {
            this.url = url;
            this.direct = direct;
        }
    }

    private static final Pattern ANCHOR = Pattern.compile("<a\\b([^>]*)>", Pattern.CASE_INSENSITIVE | Pattern.DOTALL);
    private static final Pattern ATTRIBUTE = Pattern.compile(
            "([a-zA-Z_:][-a-zA-Z0-9_:.]*)\\s*(?:=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s\"'>]+)))?", Pattern.DOTALL);
    private static final Pattern SCRAMBLED = Pattern.compile(
            "data-scrambled-url\\s*=\\s*([\"'])(.*?)\\1", Pattern.CASE_INSENSITIVE | Pattern.DOTALL);
    private static final Pattern ANY_DATA_ATTRIBUTE = Pattern.compile(
            "\\bdata-[\\w:-]+\\s*=\\s*([\"'])(.*?)\\1", Pattern.CASE_INSENSITIVE | Pattern.DOTALL);
    private static final Pattern SERIALIZED_DIRECT = Pattern.compile(
            "(?:https?:)?//download[0-9]*\\.mediafire\\.com/[^\\s\"'<>\\\\]+", Pattern.CASE_INSENSITIVE);
    private static final Pattern ENCODED_DIRECT = Pattern.compile(
            "https?(?::|%3A)(?:/|%2F){2}download[0-9]*(?:\\.|%2E)mediafire(?:\\.|%2E)com(?:/|%2F)[^\\s\"'<>\\\\]+",
            Pattern.CASE_INSENSITIVE);
    private static final Pattern NUMERIC_ENTITY = Pattern.compile("&#(?:x([0-9a-fA-F]+)|([0-9]+));");

    /** Returns the next step, or null when the page has no usable download target. */
    static Step next(String html, String pageUrl) {
        if (html == null) return null;
        List<Map<String, String>> anchors = anchors(html);

        // 1. The download button (same selectors as the test app).
        String buttonHref = null;
        for (Map<String, String> anchor : anchors) {
            String href = anchor.get("href");
            if (href == null || href.trim().isEmpty()) continue;
            if ("downloadButton".equals(anchor.get("id"))
                    || "download file".equalsIgnoreCase(String.valueOf(anchor.get("aria-label")).trim())) {
                buttonHref = href;
                break;
            }
        }

        List<String> candidates = new ArrayList<>();
        if (buttonHref != null) candidates.add(buttonHref);

        // 2. Base64 payloads on data attributes (standard or URL-safe alphabet).
        Matcher scrambled = SCRAMBLED.matcher(html);
        while (scrambled.find()) candidates.add(decodeBase64(decodeEntities(scrambled.group(2))));
        // 3. Any anchor.
        for (Map<String, String> anchor : anchors) if (anchor.get("href") != null) candidates.add(anchor.get("href"));
        // 4. URLs serialized in scripts/JSON, with escaped slashes.
        String flattened = html.replace("\\/", "/").replaceAll("(?i)\\\\u002f", "/").replaceAll("(?i)\\\\x2f", "/");
        Matcher serialized = SERIALIZED_DIRECT.matcher(flattened);
        while (serialized.find()) candidates.add(serialized.group());
        // 5. Percent-encoded URLs in serialized state.
        Matcher encoded = ENCODED_DIRECT.matcher(html);
        while (encoded.find()) {
            try { candidates.add(URLDecoder.decode(encoded.group(), "UTF-8")); } catch (Exception ignored) { }
        }
        // 6. Any other data-* attribute, plain or base64.
        Matcher data = ANY_DATA_ATTRIBUTE.matcher(html);
        while (data.find()) {
            String value = decodeEntities(data.group(2)).trim();
            if (value.isEmpty()) continue;
            candidates.add(value);
            candidates.add(decodeBase64(value));
        }

        for (String raw : candidates) {
            URI uri = absolute(raw, pageUrl);
            if (uri != null && isDirect(uri)) return new Step(uri.toString(), true);
        }
        // No direct link in this page: follow the button, exactly like the test app does.
        if (buttonHref != null) {
            URI uri = absolute(buttonHref, pageUrl);
            if (uri != null && isPageHost(uri.getHost())) return new Step(uri.toString(), false);
        }
        return null;
    }

    /** Short facts about a page we could not read, for the error message (never page content). */
    static String describe(String html, int status) {
        String body = html == null ? "" : html;
        List<Map<String, String>> anchors = anchors(body);
        boolean button = false;
        String buttonHost = "";
        for (Map<String, String> anchor : anchors) {
            if ("downloadButton".equals(anchor.get("id"))) {
                button = true;
                URI uri = absolute(anchor.get("href"), "https://www.mediafire.com/");
                buttonHost = uri == null ? "href غير صالح" : uri.getHost();
            }
        }
        String lower = body.toLowerCase(Locale.ROOT);
        String hints = (lower.contains("captcha") ? " captcha" : "") + (lower.contains("challenge") ? " challenge" : "")
                + (lower.contains("scrambled") ? " scrambled" : "") + (lower.contains("blocked") ? " blocked" : "");
        return "HTTP " + status + ", " + body.length() + " bytes, " + anchors.size() + " anchors, downloadButton="
                + (button ? "نعم(" + buttonHost + ")" : "لا") + (hints.isEmpty() ? "" : ", علامات:" + hints);
    }

    static boolean isDirect(URI uri) {
        return uri.getHost() != null && DOWNLOAD_HOST.matcher(uri.getHost()).matches()
                && uri.getRawPath() != null && uri.getRawPath().length() > 1;
    }

    static boolean isPageHost(String host) {
        if (host == null) return false;
        String lower = host.toLowerCase(Locale.ROOT);
        return lower.equals("mediafire.com") || lower.equals("www.mediafire.com") || lower.equals("m.mediafire.com");
    }

    private static List<Map<String, String>> anchors(String html) {
        List<Map<String, String>> out = new ArrayList<>();
        Matcher tag = ANCHOR.matcher(html);
        while (tag.find()) {
            Map<String, String> attributes = new HashMap<>();
            Matcher attribute = ATTRIBUTE.matcher(tag.group(1));
            while (attribute.find()) {
                String value = attribute.group(2) != null ? attribute.group(2)
                        : attribute.group(3) != null ? attribute.group(3)
                        : attribute.group(4) != null ? attribute.group(4) : "";
                attributes.putIfAbsent(attribute.group(1).toLowerCase(Locale.ROOT), decodeEntities(value));
            }
            out.add(attributes);
        }
        return out;
    }

    /** Resolves a raw attribute/JSON value against the page; null for anything that is not a plain https URL. */
    private static URI absolute(String raw, String pageUrl) {
        if (raw == null) return null;
        String value = decodeEntities(raw.trim());
        if (value.isEmpty() || value.startsWith("#") || value.toLowerCase(Locale.ROOT).startsWith("javascript:")) return null;
        try {
            if (value.startsWith("//")) value = "https:" + value;
            URI uri = URI.create(pageUrl).resolve(value);
            if (!"https".equalsIgnoreCase(uri.getScheme()) || uri.getHost() == null || uri.getUserInfo() != null) return null;
            return uri;
        } catch (IllegalArgumentException e) {
            return null;
        }
    }

    private static String decodeBase64(String value) {
        String text = value == null ? "" : value.trim();
        if (text.length() < 8 || !text.matches("[A-Za-z0-9+/_=-]+")) return "";
        try {
            return new String(Base64.getDecoder().decode(pad(text.replace('-', '+').replace('_', '/'))), StandardCharsets.UTF_8);
        } catch (IllegalArgumentException e) {
            return "";
        }
    }

    private static String pad(String value) {
        StringBuilder out = new StringBuilder(value);
        while (out.length() % 4 != 0) out.append('=');
        return out.toString();
    }

    static String decodeEntities(String value) {
        String out = value.replace("&amp;", "&").replace("&quot;", "\"").replace("&apos;", "'")
                .replace("&lt;", "<").replace("&gt;", ">").replace("&sol;", "/").replace("&colon;", ":").replace("&period;", ".");
        Matcher numeric = NUMERIC_ENTITY.matcher(out);
        StringBuffer buffer = new StringBuffer();
        while (numeric.find()) {
            int code = numeric.group(1) != null ? Integer.parseInt(numeric.group(1), 16) : Integer.parseInt(numeric.group(2));
            numeric.appendReplacement(buffer, Matcher.quoteReplacement(new String(Character.toChars(code))));
        }
        numeric.appendTail(buffer);
        return buffer.toString().replace("&amp;", "&");
    }

    private MediaFireExtractor() {}
}
