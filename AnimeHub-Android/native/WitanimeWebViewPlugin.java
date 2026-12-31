package com.animehub.mobile;

import android.graphics.Bitmap;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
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
    private static final long TIMEOUT_MS = 30000L;
    private static final long POLL_MS = 300L;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private WebView activeView;
    private Runnable activePoll;
    private PluginCall activeCall;
    private long deadline;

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
                view.getSettings().setJavaScriptEnabled(true);
                view.getSettings().setDomStorageEnabled(true);
                view.getSettings().setBlockNetworkImage(true);
                view.setWebViewClient(new WebViewClient() {
                    @Override
                    public void onPageStarted(WebView v, String address, Bitmap favicon) {
                        if (!isAllowedEpisode(address)) fail("تم تحويل صفحة Witanime إلى نطاق غير متوقع");
                    }

                    @Override
                    public void onReceivedError(WebView v, WebResourceRequest request, WebResourceError error) {
                        if (request.isForMainFrame()) fail("تعذر تحميل صفحة Witanime داخل WebView");
                    }

                    @Override
                    public void onReceivedHttpError(WebView v, WebResourceRequest request, android.webkit.WebResourceResponse response) {
                        if (request.isForMainFrame()) fail("رفض Witanime تحميل الصفحة (HTTP " + response.getStatusCode() + ")");
                    }

                    @Override
                    public void onPageFinished(WebView v, String address) {
                        if (isAllowedEpisode(address)) poll(v);
                    }
                });
                view.loadUrl(url);
                handler.postDelayed(() -> {
                    if (activeCall == call) fail("انتهت مهلة انتظار قائمة سيرفرات Witanime (30 ثانية)");
                }, TIMEOUT_MS);
            } catch (Exception error) {
                fail(error.getMessage() == null ? "تعذر تشغيل WebView الخاص بـ Witanime" : error.getMessage());
            }
        });
    }

    private void poll(WebView view) {
        if (activeView != view || activeCall == null) return;
        if (android.os.SystemClock.elapsedRealtime() >= deadline) {
            fail("انتهت مهلة تحميل بيانات سيرفرات Witanime");
            return;
        }
        String script = "(function(){"
                + "var status=document.documentElement&&document.documentElement.dataset.status;"
                + "if(status)return 'E:رفض Witanime صفحة الحلقة ('+status+')';"
                + "var p=document.querySelector('[x-data^=\"watchPlayer(\"]');"
                + "if(!p||!window.Alpine||!p._x_dataStack)return '';"
                + "var d=Alpine.$data(p);"
                + "if(!d.sourcesLoaded)return '';"
                + "if(d.sourcesError)return 'E:Witanime رفض تحميل قائمة السيرفرات';"
                + "var m=document.querySelector('meta[name=csrf-token]');"
                + "return 'R:'+JSON.stringify({players:d.players||{},downloads:d.downloads||{},csrfToken:m?m.content:''});"
                + "})()";
        view.evaluateJavascript(script, raw -> {
            if (activeView != view || activeCall == null) return;
            try {
                Object decoded = new JSONTokener(raw == null ? "null" : raw).nextValue();
                String value = decoded instanceof String ? (String) decoded : "";
                if (value.startsWith("R:")) {
                    JSONObject data = new JSONObject(value.substring(2));
                    JSObject result = new JSObject(data.toString());
                    finishSuccess(result);
                    return;
                }
                if (value.startsWith("E:")) {
                    fail(value.substring(2));
                    return;
                }
            } catch (Exception ignored) {
                // The page may still be initializing; keep polling until the bounded timeout.
            }
            activePoll = () -> poll(view);
            handler.postDelayed(activePoll, POLL_MS);
        });
    }

    private boolean isAllowedEpisode(String value) {
        try {
            Uri uri = Uri.parse(value);
            String host = uri.getHost();
            return "https".equalsIgnoreCase(uri.getScheme())
                    && host != null
                    && (host.equalsIgnoreCase("witanime.site") || host.toLowerCase().endsWith(".witanime.site"))
                    && uri.getPath() != null && uri.getPath().startsWith("/watch/");
        } catch (Exception error) {
            return false;
        }
    }

    private void finishSuccess(JSObject result) {
        PluginCall call = activeCall;
        cleanup();
        if (call != null) call.resolve(result);
    }

    private void fail(String message) {
        PluginCall call = activeCall;
        cleanup();
        if (call != null) call.reject(message);
    }

    private void cleanup() {
        if (activePoll != null) handler.removeCallbacks(activePoll);
        activePoll = null;
        WebView view = activeView;
        activeView = null;
        activeCall = null;
        if (view != null) {
            view.stopLoading();
            view.setWebViewClient(null);
            view.destroy();
        }
    }

    @Override
    protected void handleOnDestroy() {
        cleanup();
        handler.removeCallbacksAndMessages(null);
    }
}
