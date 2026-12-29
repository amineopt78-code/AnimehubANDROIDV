package com.animehub.mobile;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/** Runs the real extractor and resolver against saved page shapes. Prints "PASS name" / "FAIL name: why". */
public class MediaFireCases {
    static Path dir;
    static int failures = 0;

    interface Body { void run() throws Exception; }

    static String page(String name) throws Exception {
        return new String(Files.readAllBytes(dir.resolve(name + ".html")), StandardCharsets.UTF_8);
    }

    static void check(String name, Body body) {
        try { body.run(); System.out.println("PASS " + name); }
        catch (Throwable t) { failures++; System.out.println("FAIL " + name + ": " + t); }
    }

    static void eq(Object expected, Object actual) {
        if (!String.valueOf(expected).equals(String.valueOf(actual))) throw new AssertionError("expected <" + expected + "> but was <" + actual + ">");
    }

    static final String PAGE = "https://www.mediafire.com/file/abc/Ep.mp4/file";

    static MediaFireExtractor.Step extract(String fixture) throws Exception {
        return MediaFireExtractor.next(page(fixture), PAGE);
    }

    static void direct(String fixture, String expected) {
        check("extract " + fixture, () -> {
            MediaFireExtractor.Step step = extract(fixture);
            if (step == null) throw new AssertionError("no step");
            eq(true, step.direct);
            eq(expected, step.url);
        });
    }

    /** Scripted site: url -> reply, records every request. */
    static final class Site implements MediaFireResolver.Fetcher {
        final Map<String, MediaFireResolver.Reply> replies = new HashMap<>();
        final List<String> requests = new ArrayList<>();
        final List<String> cookies = new ArrayList<>();
        Site page(String url, String html) { replies.put(url, new MediaFireResolver.Reply(200, null, html, null)); return this; }
        Site redirect(String url, String to) { replies.put(url, new MediaFireResolver.Reply(302, to, "", Arrays.asList("ukey=abc123; path=/", "other=1; HttpOnly"))); return this; }
        Site status(String url, int code) { replies.put(url, new MediaFireResolver.Reply(code, null, "<html>x</html>", null)); return this; }
        public MediaFireResolver.Reply get(String url, String cookieHeader) {
            requests.add(url); cookies.add(cookieHeader);
            MediaFireResolver.Reply reply = replies.get(url);
            return reply != null ? reply : new MediaFireResolver.Reply(404, null, "", null);
        }
    }

    static void fails(String name, Site site, String start, String messagePart) {
        check(name, () -> {
            try { MediaFireResolver.resolve(start, site); }
            catch (Exception e) { if (!String.valueOf(e.getMessage()).contains(messagePart)) throw new AssertionError("wrong message: " + e.getMessage()); return; }
            throw new AssertionError("expected failure containing: " + messagePart);
        });
    }

    public static void main(String[] args) throws Exception {
        dir = Path.of(args[0]);

        // ---- page shapes: the extractor must find the direct download URL
        direct("button-direct", "https://download1234.mediafire.com/xx11/abc123/Ep01.mp4");
        direct("button-entities", "https://download9.mediafire.com/p/q/Ep02.mp4?token=a&sig=b&x=1");
        direct("button-attribute-order", "https://download88.mediafire.com/p/Ep04.mp4");
        direct("scrambled-standard", "https://download2390.mediafire.com/aaa/bbb/Ep03.mp4?k=1");
        direct("scrambled-urlsafe", "https://download2390.mediafire.com/aaa/bbb/Ep03.mp4?k=1&j=2?");
        direct("json-escaped-slashes", "https://download4521.mediafire.com/zz/yy/Ep05.mp4");
        direct("json-unicode-slashes", "https://download17.mediafire.com/a/b/Ep06.mp4");
        direct("percent-encoded", "https://download77.mediafire.com/q/r/Ep07.mp4?k=1");
        direct("other-data-attribute", "https://download3.mediafire.com/m/n/Ep08.mp4");
        direct("direct-wins-over-intermediate", "https://download6.mediafire.com/k/l/Ep09.mp4");

        // ---- the case the test app handles and the old Media3 resolver did not: button -> another MediaFire page
        for (String fixture : new String[] {"intermediate-button", "intermediate-relative", "intermediate-protocol-relative"}) {
            check("extract " + fixture + " follows the button", () -> {
                MediaFireExtractor.Step step = extract(fixture);
                if (step == null) throw new AssertionError("old behavior: no step");
                eq(false, step.direct);
                eq("https://www.mediafire.com/download/abcdef123", step.url);
            });
        }
        check("extract nav-only returns nothing (navigation links are never followed)", () -> eq(null, extract("nav-only")));
        check("extract foreign/insecure/lookalike hosts are never accepted", () -> {
            MediaFireExtractor.Step step = extract("foreign-button");
            if (step != null) throw new AssertionError("accepted " + step.url);
        });

        // ---- full resolver loop
        String download = "https://download555.mediafire.com/f/g/Ep.mp4";
        check("resolve: page with direct button, one request", () -> {
            Site site = new Site().page(PAGE, page("button-direct"));
            eq("https://download1234.mediafire.com/xx11/abc123/Ep01.mp4", MediaFireResolver.resolve(PAGE, site));
            eq(1, site.requests.size());
        });
        check("resolve: button -> intermediate page -> 302 -> direct (test-app flow)", () -> {
            Site site = new Site().page(PAGE, page("intermediate-button")).redirect("https://www.mediafire.com/download/abcdef123", download);
            eq(download, MediaFireResolver.resolve(PAGE, site));
            eq(2, site.requests.size());
        });
        check("resolve: relative button, intermediate page carries the link", () -> {
            Site site = new Site().page(PAGE, page("intermediate-relative")).page("https://www.mediafire.com/download/abcdef123", page("button-direct"));
            eq("https://download1234.mediafire.com/xx11/abc123/Ep01.mp4", MediaFireResolver.resolve(PAGE, site));
        });
        check("resolve: page redirects through two mediafire pages", () -> {
            Site site = new Site().redirect(PAGE, "/x/1").redirect("https://www.mediafire.com/x/1", "https://www.mediafire.com/x/2").redirect("https://www.mediafire.com/x/2", download);
            eq(download, MediaFireResolver.resolve(PAGE, site));
        });
        check("resolve: cookies from one hop are sent on the next hop of the same host", () -> {
            Site site = new Site().redirect(PAGE, "/x/1").page("https://www.mediafire.com/x/1", page("button-direct"));
            MediaFireResolver.resolve(PAGE, site);
            eq(null, site.cookies.get(0));
            eq(true, String.valueOf(site.cookies.get(1)).contains("ukey=abc123"));
        });
        check("resolve: already-direct input needs no request", () -> {
            Site site = new Site();
            eq(download, MediaFireResolver.resolve(download, site));
            eq(0, site.requests.size());
        });
        check("resolve: protocol-relative input", () -> {
            Site site = new Site().page(PAGE, page("button-direct"));
            eq("https://download1234.mediafire.com/xx11/abc123/Ep01.mp4", MediaFireResolver.resolve("//www.mediafire.com/file/abc/Ep.mp4/file", site));
        });
        fails("resolve: page without a link explains what it saw", new Site().page(PAGE, page("nav-only")), PAGE, "anchors");
        fails("resolve: button pointing at itself stops (no endless loop)", new Site().page(PAGE, page("self-loop")), PAGE, "حلقة");
        fails("resolve: foreign host from button is rejected", new Site().page(PAGE, page("foreign-button")), PAGE, "لم يُعثر");
        fails("resolve: redirect to foreign host is rejected", new Site().redirect(PAGE, "https://evil.example/a.mp4"), PAGE, "غير موثوق");
        fails("resolve: 403 is reported as protection, never bypassed", new Site().status(PAGE, 403), PAGE, "لم تتم محاولة تجاوزه");
        fails("resolve: 404", new Site().status(PAGE, 404), PAGE, "HTTP 404");
        fails("resolve: http input rejected", new Site(), "http://www.mediafire.com/file/a/b/file", "HTTPS");
        fails("resolve: credentials rejected", new Site(), "https://u:p@www.mediafire.com/file/a/b/file", "HTTPS");
        check("resolve: hop limit", () -> {
            Site site = new Site();
            for (int i = 0; i < 9; i++) site.redirect(i == 0 ? PAGE : "https://www.mediafire.com/h/" + i, "https://www.mediafire.com/h/" + (i + 1));
            try { MediaFireResolver.resolve(PAGE, site); throw new AssertionError("no failure"); }
            catch (IllegalStateException e) { eq(true, e.getMessage().contains("6")); eq(6, site.requests.size()); }
        });

        System.out.println(failures == 0 ? "DONE ok" : "DONE failures=" + failures);
        System.exit(failures == 0 ? 0 : 1);
    }
}
