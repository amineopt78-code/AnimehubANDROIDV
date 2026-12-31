package com.animehub.mobile;

import android.graphics.Bitmap;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.app.Dialog;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONObject;
import org.json.JSONTokener;

@CapacitorPlugin(name = "WitanimeWebView")
public class WitanimeWebViewPlugin extends Plugin {
    private static final long TIMEOUT_MS = 90000L;
    private static final long POLL_MS = 300L;
    private static final String BLANK_PAGE = "<!doctype html><html><head><meta name=\"referrer\" content=\"no-referrer\"></head><body></body></html>";
    private final Handler handler = new Handler(Looper.getMainLooper());
    private WebView activeView;
    private String activeWatchUrl;
    private Runnable activePoll;
    private PluginCall activeCall;
    private long deadline;
    private Dialog watchDialog;

    @PluginMethod
    public void getSources(PluginCall call) {
        String url = call.getString("url");
        if (!isAllowedEpisode(url)) {
            call.reject("رابط حلقة Witanime غير صالح");
            return;
        }
        getActivity().runOnUiThread(() -> {
            cleanup();
            activeCall = call;
            deadline = android.os.SystemClock.elapsedRealtime() + TIMEOUT_MS;
            try {
                WebView view = new WebView(getContext());
                activeView = view;
                configure(view);
                showWatchPage(view);
                view.setWebViewClient(new WebViewClient() {
                    @Override public void onPageStarted(WebView v, String address, Bitmap favicon) {
                        if (!isAllowedWitanimeHost(address)) fail("تم تحويل صفحة Witanime إلى نطاق غير متوقع: " + safeHost(address));
                    }
                    @Override public void onReceivedError(WebView v, WebResourceRequest request, WebResourceError error) {
                        if (request.isForMainFrame()) fail("تعذر تحميل صفحة Witanime داخل WebView");
                    }
                    @Override public void onReceivedHttpError(WebView v, WebResourceRequest request, android.webkit.WebResourceResponse response) {
                        if (request.isForMainFrame()) fail("رفض Witanime تحميل الصفحة (HTTP " + response.getStatusCode() + ")");
                    }
                    @Override public void onPageFinished(WebView v, String address) {
                        if (isAllowedEpisode(address)) pollSources(v);
                    }
                });
                view.loadUrl(url);
                scheduleTimeout(call, "انتهت مهلة انتظار قائمة سيرفرات Witanime (30 ثانية)");
            } catch (Exception error) {
                fail(error.getMessage() == null ? "تعذر تشغيل WebView الخاص بـ Witanime" : error.getMessage());
            }
        });
    }

    @PluginMethod
    public void resolveServer(PluginCall call) {
        String watchUrl = call.getString("watchUrl");
        String kind = call.getString("kind");
        String token = call.getString("token");
        String csrf = call.getString("csrfToken");
        if (!isAllowedEpisode(watchUrl) || !("stream".equals(kind) || "download".equals(kind))
                || token == null || !token.matches("[A-Fa-f0-9]{64}") || csrf == null || csrf.isEmpty()) {
            call.reject("بيانات فتح سيرفر Witanime غير صالحة");
            return;
        }
        getActivity().runOnUiThread(() -> {
            boolean reusePage = activeView != null && isSameEpisode(activeWatchUrl, watchUrl);
            if (!reusePage) cleanup();
            activeCall = call;
            deadline = android.os.SystemClock.elapsedRealtime() + TIMEOUT_MS;
            try {
                WebView view = activeView;
                if (view == null) {
                    view = new WebView(getContext());
                    activeView = view;
                    configure(view);
                }
                final WebView resolveView = view;
                showWatchPage(view);
                view.setWebViewClient(new WebViewClient() {
                    @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest request) {
                        Uri uri = request.getUrl();
                        if (isKnownInterstitial(uri)) {
                            failKeepPage("Witanime أعاد نطاق تحويل وسيطًا وليس رابط تشغيل: " + safeHost(uri.toString()));
                            return true;
                        }
                        if (isExternalHttps(uri)) {
                            JSObject result = new JSObject();
                            result.put("url", uri.toString());
                            finishSuccess(result, true);
                            return true;
                        }
                        return false;
                    }
                    @Override public void onPageStarted(WebView v, String address, Bitmap favicon) {
                        Uri uri = Uri.parse(address);
                        if (isKnownInterstitial(uri)) {
                            failKeepPage("Witanime أعاد نطاق تحويل وسيطًا وليس رابط تشغيل: " + safeHost(address));
                            return;
                        }
                        if (isExternalHttps(uri)) {
                            JSObject result = new JSObject();
                            result.put("url", address);
                            finishSuccess(result, true);
                        }
                    }
                    @Override public void onReceivedError(WebView v, WebResourceRequest request, WebResourceError error) {
                        if (request.isForMainFrame()) fail("تعذر فتح بوابة سيرفر Witanime داخل WebView");
                    }
                    @Override public void onReceivedHttpError(WebView v, WebResourceRequest request, android.webkit.WebResourceResponse response) {
                        String path = request.getUrl().getPath();
                        if (path != null && path.contains("-gate/")) fail("رفض Witanime بوابة السيرفر (HTTP " + response.getStatusCode() + ")");
                    }
                    @Override public void onPageFinished(WebView v, String address) {
                        if (address.startsWith("data:") || address.equals("about:blank") || isAllowedEpisode(address)) pollUnlock(v, kind, token, csrf);
                    }
                });
                if (reusePage) {
                    pollUnlock(resolveView, kind, token, csrf);
                } else {
                    // Load the real episode document before POSTing source tokens. A synthetic
                    // data: document can suppress the Referer and does not establish the site's
                    // normal same-origin page context.
                    view.loadUrl(watchUrl);
                }
                scheduleTimeout(call, "انتهت مهلة فتح سيرفر Witanime (30 ثانية)");
            } catch (Exception error) {
                fail(error.getMessage() == null ? "تعذر تشغيل WebView لفتح سيرفر Witanime" : error.getMessage());
            }
        });
    }


    // Keep Witanime's real WebView attached to a visible in-app dialog.
    // Its visibility and user-activation checks are never spoofed.
    private void showWatchPage(WebView view) {
        if (getActivity() == null || getActivity().isFinishing()) return;
        if (watchDialog != null && watchDialog.isShowing()) {
            detachView(view);
            return;
        }
        Dialog dialog = new Dialog(getActivity());
        LinearLayout root = new LinearLayout(getContext());
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(android.graphics.Color.BLACK);
        LinearLayout bar = new LinearLayout(getContext());
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setPadding(20, 12, 12, 12);
        TextView title = new TextView(getContext());
        title.setText("Witanime — المس الصفحة مرة للمتابعة");
        title.setTextColor(android.graphics.Color.WHITE);
        title.setTextSize(16);
        title.setGravity(android.view.Gravity.CENTER_VERTICAL);
        bar.addView(title, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        Button close = new Button(getContext());
        close.setText("إغلاق");
        close.setOnClickListener(v -> {
            if (activeCall != null) fail("أُغلقت صفحة Witanime قبل اكتمال العملية");
            else hideWatchPage();
        });
        bar.addView(close, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        root.addView(bar, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        detachView(view);
        root.addView(view, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        dialog.setContentView(root);
        dialog.setCancelable(false);
        dialog.setOnDismissListener(d -> {
            if (watchDialog == dialog) watchDialog = null;
        });
        watchDialog = dialog;
        dialog.show();
        Window window = dialog.getWindow();
        if (window != null) {
            window.setLayout(WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.MATCH_PARENT);
            window.setFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON, WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        }
    }

    private void hideWatchPage() {
        Dialog dialog = watchDialog;
        watchDialog = null;
        if (activeView != null) detachView(activeView);
        if (dialog != null && dialog.isShowing()) dialog.dismiss();
    }

    private static void detachView(android.view.View view) {
        if (view.getParent() instanceof ViewGroup) {
            ((ViewGroup) view.getParent()).removeView(view);
        }
    }

    private void configure(WebView view) {
        view.getSettings().setJavaScriptEnabled(true);
        view.getSettings().setDomStorageEnabled(true);
        view.getSettings().setBlockNetworkImage(true);
    }

    private void pollSources(WebView view) {
        if (activeView != view || activeCall == null) return;
        if (expired()) { fail("انتهت مهلة تحميل بيانات سيرفرات Witanime"); return; }
        String script = "(function(){" +
                "var status=document.documentElement&&document.documentElement.dataset.status;" +
                "if(status)return 'E:رفض Witanime صفحة الحلقة ('+status+')';" +
                "var p=document.querySelector('[x-data^=\\\"watchPlayer(\\\"]');" +
                "if(!p||!window.Alpine||!p._x_dataStack)return '';" +
                "var d=Alpine.$data(p);if(!d.sourcesLoaded)return '';" +
                "if(d.sourcesError)return 'E:Witanime رفض تحميل قائمة السيرفرات';" +
                "var m=document.querySelector('meta[name=csrf-token]');" +
                "return 'R:'+JSON.stringify({players:d.players||{},downloads:d.downloads||{},csrfToken:m?m.content:''});" +
                "})()";
        view.evaluateJavascript(script, raw -> {
            if (activeView != view || activeCall == null) return;
            try {
                Object decoded = new JSONTokener(raw == null ? "null" : raw).nextValue();
                String value = decoded instanceof String ? (String) decoded : "";
                if (value.startsWith("R:")) {
                    JSObject result = new JSObject(new JSONObject(value.substring(2)).toString());
                    String finalUrl = view.getUrl();
                    if (finalUrl != null && isAllowedEpisode(finalUrl)) result.put("watchUrl", finalUrl);
                    finishSuccess(result, true);
                    return;
                }
                if (value.startsWith("E:")) { fail(value.substring(2)); return; }
            } catch (Exception ignored) { }
            schedulePoll(() -> pollSources(view));
        });
    }

    private void pollUnlock(WebView view, String kind, String token, String csrf) {
        if (activeView != view || activeCall == null) return;
        if (expired()) { failKeepPage("انتهت مهلة فتح سيرفر Witanime"); return; }
        // Use Witanime's own Alpine resolver instead of recreating its private AJAX request.
        // resolveAndMount handles the current CSRF, captcha flow, source response and iframe policy.
        String script = "(function(){try{" +
                "if(navigator.userActivation && !navigator.userActivation.hasBeenActive)return 'W:';" +
                "var p=document.querySelector('[x-data^=\\\"watchPlayer(\\\"]');" +
                "if(!p||!window.Alpine||!p._x_dataStack)return '';" +
                "var d=Alpine.$data(p);" +
                // Wait for the previous source request; never force a concurrent resolver.
                "if(d.sourceLoading)return 'B:';" +
                "var token='" + jsEscape(token) + "';" +
                "if(!window.witNativeFetchProbe){window.witNativeFetchProbe=1;window.witNativeSourceStatus=null;window.witNativeSourceNetworkError='';window.witNativeSourcePath='';window.witNativeSourceDetail='';var originalFetch=window.fetch;window.fetch=function(){var input=arguments[0],href='';try{href=typeof input==='string'?input:(input&&input.url)||'';var u=new URL(href,location.href);var watched=u.origin===location.origin&&/^\\/watch\\/(?:stream|download)-source\\//.test(u.pathname);}catch(e){var watched=false;}var pending=originalFetch.apply(this,arguments);if(watched)return pending.then(function(response){window.witNativeSourceStatus=response.status;try{window.witNativeSourcePath=new URL(response.url||href,location.href).pathname.replace(/\\/[A-Fa-f0-9]{24,}(?=\\/|$)/g,'/<token>');}catch(e){}try{var ct=response.headers.get('content-type')||'';window.witNativeSourceDetail='type='+ct;response.clone().text().then(function(body){window.witNativeSourceDetail=('type='+ct+'; body='+String(body||'').replace(/[A-Fa-f0-9]{24,}/g,'<token>').replace(/\\s+/g,' ').slice(0,220));});}catch(e){}return response;},function(error){window.witNativeSourceNetworkError=String(error&&error.name||'NetworkError').slice(0,40);throw error;});return pending;};}" +
                "window.witNativeSourceStatus=null;window.witNativeSourceNetworkError='';window.witNativeSourceDetail='';" +
                "var all=d.allEntries||[];" +
                "var item=all.find(function(x){return String(x.token||'')===token;});" +
                "if(!item)return 'E:لم يعد سيرفر Witanime موجودًا في قائمة الصفحة';" +
                "d.sourceError=null;d.sourceStale=false;d.downloadError=null;window.witNativeResolveError='';" +
                "d.selectedVersion=d.versionOf(item);d.selectedLang=d.langOf(item);" +
                "var qualities=" + ("download".equals(kind) ? "d.downloadQualities" : "d.availableQualities") + "||[];" +
                "var q=qualities.find(function(q){var a=" +
                ("download".equals(kind) ? "d.downloadsIn(q)" : "d.playersIn(q)") +
                "||[];return a.some(function(x){return String(x.token||'')===token;});});" +
                "if(q===undefined)return 'E:تعذر تحديد جودة سيرفر Witanime';" +
                "d.selectedQuality=q;" +
                "var current=(" + ("download".equals(kind) ? "d.downloadsIn(d.selectedQuality)" : "d.playersIn(d.selectedQuality)") + ")||[];" +
                "var index=current.findIndex(function(x){return String(x.token||'')===token;});" +
                "if(index<0)return 'E:السيرفر غير موجود في قائمة " + ("download".equals(kind) ? "التحميل" : "المشاهدة") + " للجودة المحددة';" +
                "var own=Object.getOwnPropertyDescriptor(d,'currentServers');" +
                "try{Object.defineProperty(d,'currentServers',{configurable:true,value:current});}catch(e){return 'E:تعذر تحديد قائمة سيرفرات Witanime: '+String(e&&e.message||e);}" +
                "d.selectedServer=index;" +
                "if(own)Object.defineProperty(d,'currentServers',own);else delete d.currentServers;" +
                "if(" + ("download".equals(kind) ? "true" : "false") + "){" +
                "d.openDownload(token);" +
                "}else{" +
                "d.isPlayerLoaded=true;d.focusFrameOnMount=true;" +
                "var pending=d.resolveAndMount();" +
                "Promise.resolve(pending).catch(function(e){window.witNativeResolveError=String(e&&e.message||e);});" +
                "}" +
                "return 'S:';" +
                "}catch(e){return 'E:'+String(e&&e.message||e);}})()";
        view.evaluateJavascript(script, raw -> {
            if (activeView != view || activeCall == null) return;
            try {
                Object decoded = new JSONTokener(raw == null ? "null" : raw).nextValue();
                String value = decoded instanceof String ? (String) decoded : "";
                if (value.startsWith("E:")) { failKeepPage(value.substring(2)); return; }
                if (value.startsWith("W:") || value.startsWith("B:")) { schedulePoll(() -> pollUnlock(view, kind, token, csrf)); return; }
            } catch (Exception ignored) { }
            schedulePoll(() -> checkUnlock(view));
        });
    }

    private void checkUnlock(WebView view) {
        if (activeView != view || activeCall == null) return;
        if (expired()) { failKeepPage("انتهت مهلة فتح سيرفر Witanime؛ لم يصل رابط تشغيل. تحقق مما إذا كانت الصفحة تتطلب إكمال تحقق يدويًا."); return; }
        String script = "(function(){try{" +
                "if(window.witNativeResolveError)return 'E:'+window.witNativeResolveError;" +
                "var p=document.querySelector('[x-data^=\\\"watchPlayer(\\\"]');" +
                "if(!p||!window.Alpine||!p._x_dataStack)return '';" +
                "var d=Alpine.$data(p);" +
                "if(d.captchaPending)return 'E:تتطلب هذه المحاولة إكمال تحقق Witanime يدويًا داخل الصفحة';" +
                "if(d.downloadError)return 'E:'+String(d.downloadError);" +
                "if(d.sourceError){var status=window.witNativeSourceStatus;var stale=d.sourceStale?'؛ قد تكون الجلسة منتهية (404/419)':'';var net=window.witNativeSourceNetworkError;var path=window.witNativeSourcePath;var detail=window.witNativeSourceDetail;return 'E:فشل حل المصدر'+(status!==null?' (HTTP '+status+')':'')+(path?'؛ المسار='+path:'')+(detail?'؛ '+detail:'')+stale+(net?'؛ '+net:'');}" +
                "if(d.sourceLoading)return '';" +
                "var frame=d.playerContainerEl&&d.playerContainerEl.querySelector('iframe');" +
                "if(frame&&frame.src&&frame.src!=='about:blank'){" +
                "try{var u=new URL(frame.src,location.href);var h=u.hostname.toLowerCase();if(h==='displayendpointstarring.com'||h.endsWith('.displayendpointstarring.com'))return 'E:Witanime أعاد نطاق تحويل وسيطًا داخل إطار المشغل ('+h+') وليس رابط فيديو';if(u.protocol==='https:'&&h!=='witanime.site'&&!h.endsWith('.witanime.site'))return 'U:'+u.href;}catch(e){}}" +
                "return '';" +
                "}catch(e){return 'E:'+String(e&&e.message||e);}})()";
        view.evaluateJavascript(script, raw -> {
            if (activeView != view || activeCall == null) return;
            try {
                Object decoded = new JSONTokener(raw == null ? "null" : raw).nextValue();
                String value = decoded instanceof String ? (String) decoded : "";
                if (value.startsWith("E:")) { failKeepPage(value.substring(2)); return; }
                if (value.startsWith("U:")) {
                    Uri uri = Uri.parse(value.substring(2));
                    if (isExternalHttps(uri)) {
                        JSObject result = new JSObject();
                        result.put("url", uri.toString());
                        finishSuccess(result, true);
                        return;
                    }
                }
            } catch (Exception ignored) { }
            schedulePoll(() -> checkUnlock(view));
        });
    }

    private boolean isSameEpisode(String first, String second) {
        try {
            Uri a = Uri.parse(first), b = Uri.parse(second);
            String ap = a.getPath() == null ? "" : a.getPath().replaceAll("/+$", "");
            String bp = b.getPath() == null ? "" : b.getPath().replaceAll("/+$", "");
            return a.getScheme().equalsIgnoreCase(b.getScheme())
                    && a.getHost().equalsIgnoreCase(b.getHost()) && ap.equals(bp);
        } catch (Exception error) { return false; }
    }

    private boolean expired() { return android.os.SystemClock.elapsedRealtime() >= deadline; }
    private void schedulePoll(Runnable action) { activePoll = action; handler.postDelayed(action, POLL_MS); }
    private void scheduleTimeout(PluginCall call, String message) {
        handler.postDelayed(() -> { if (activeCall == call) fail(message); }, TIMEOUT_MS);
    }
    private String jsEscape(String value) { return value.replace("\\", "\\\\").replace("'", "\\'").replace("\n", "\\n").replace("\r", "\\r"); }

    private boolean isKnownInterstitial(Uri uri) {
        String host = uri == null ? null : uri.getHost();
        if (host == null) return false;
        host = host.toLowerCase();
        return host.equals("displayendpointstarring.com") || host.endsWith(".displayendpointstarring.com");
    }
    private boolean isExternalHttps(Uri uri) {
        String scheme = uri.getScheme(), host = uri.getHost();
        return "https".equalsIgnoreCase(scheme) && host != null
                && !host.equalsIgnoreCase("witanime.site") && !host.toLowerCase().endsWith(".witanime.site");
    }
    private boolean isAllowedWitanimeHost(String value) {
        try {
            Uri uri = Uri.parse(value);
            String host = uri.getHost();
            return "https".equalsIgnoreCase(uri.getScheme()) && host != null
                    && (host.equalsIgnoreCase("witanime.site") || host.toLowerCase().endsWith(".witanime.site"));
        } catch (Exception error) { return false; }
    }
    private String safeHost(String value) {
        try { String host = Uri.parse(value).getHost(); return host == null ? "غير معروف" : host; }
        catch (Exception error) { return "غير معروف"; }
    }
    private boolean isAllowedEpisode(String value) {
        try {
            Uri uri = Uri.parse(value);
            return isAllowedWitanimeHost(value) && uri.getPath() != null && uri.getPath().startsWith("/watch/");
        } catch (Exception error) { return false; }
    }
    private void finishSuccess(JSObject result) { PluginCall call = activeCall; cleanup(); if (call != null) call.resolve(result); }
    private void finishSuccess(JSObject result, boolean keepPage) {
        PluginCall call = activeCall;
        if (activePoll != null) handler.removeCallbacks(activePoll);
        activePoll = null;
        activeCall = null;
        hideWatchPage();
        if (keepPage && activeView != null && isAllowedEpisode(activeView.getUrl())) activeWatchUrl = activeView.getUrl();
        else cleanup();
        if (call != null) call.resolve(result);
    }
    private void failKeepPage(String message) {
        PluginCall call = activeCall;
        if (activePoll != null) handler.removeCallbacks(activePoll);
        activePoll = null;
        activeCall = null;
        hideWatchPage();
        if (activeView != null && isAllowedEpisode(activeView.getUrl())) activeWatchUrl = activeView.getUrl();
        else cleanup();
        if (call != null) call.reject(message);
    }
    private void fail(String message) { PluginCall call = activeCall; cleanup(); if (call != null) call.reject(message); }
    private void cleanup() {
        hideWatchPage();
        if (activePoll != null) handler.removeCallbacks(activePoll);
        activePoll = null;
        WebView view = activeView; activeView = null; activeWatchUrl = null; activeCall = null;
        if (view != null) { view.stopLoading(); view.setWebViewClient(null); view.destroy(); }
    }
    @Override protected void handleOnDestroy() { cleanup(); handler.removeCallbacksAndMessages(null); }
}
