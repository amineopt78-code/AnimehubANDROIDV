package com.animehub.mobile;

import android.content.Intent;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import org.json.JSONObject;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

@CapacitorPlugin(name = "Media3Player")
public class Media3PlayerPlugin extends Plugin {
    private final ExecutorService resolverExecutor = Executors.newSingleThreadExecutor();

    @PluginMethod
    public void resolveMediaFire(PluginCall call) {
        String url = call.getString("url");
        if (url == null || url.isEmpty()) {
            call.reject("رابط MediaFire غير موجود");
            return;
        }
        resolverExecutor.execute(() -> {
            try {
                JSObject result = new JSObject();
                result.put("url", MediaFireResolver.resolve(url));
                call.resolve(result);
            } catch (Exception error) {
                call.reject(error.getMessage() == null ? "فشل حل رابط MediaFire" : error.getMessage());
            }
        });
    }

    @Override
    protected void handleOnDestroy() {
        resolverExecutor.shutdownNow();
    }
    @PluginMethod
    public void play(PluginCall call) {
        String url = call.getString("url");
        if (url == null || !isSafeHttps(url)) {
            call.reject("رابط التشغيل غير صالح: HTTPS فقط");
            return;
        }

        Map<String, String> headers = new LinkedHashMap<>();
        JSObject supplied = call.getObject("headers");
        if (supplied != null) {
            Iterator<String> keys = supplied.keys();
            while (keys.hasNext()) {
                String name = keys.next();
                String value = supplied.optString(name, "");
                if (value == null || value.isEmpty() || value.contains("\r") || value.contains("\n")) continue;
                if (!name.matches("[A-Za-z0-9-]+") || name.matches("(?i)^(host|content-length|connection|accept-encoding|range|transfer-encoding|upgrade)$")) continue;
                headers.put(name, value);
            }
        }

        String subtitle = call.getData().optString("subtitleText", "");
        String subtitleFormat = call.getData().optString("subtitleFormat", "").toLowerCase();
        if (!subtitle.isEmpty() && "ass".equals(subtitleFormat)) {
            call.reject("ترجمة ASS تبقى على مسار libass القديم حتى لا نفقد تنسيقها");
            return;
        }
        if (!subtitle.isEmpty() && !("srt".equals(subtitleFormat) || "vtt".equals(subtitleFormat))) {
            call.reject("صيغة الترجمة غير مدعومة في المشغّل الأصلي");
            return;
        }

        Intent intent = new Intent(getActivity(), Media3PlayerActivity.class);
        intent.putExtra(Media3PlayerActivity.EXTRA_URL, url);
        intent.putExtra(Media3PlayerActivity.EXTRA_HEADERS, new JSONObject(headers).toString());
        intent.putExtra(Media3PlayerActivity.EXTRA_SUBTITLE, subtitle);
        intent.putExtra(Media3PlayerActivity.EXTRA_SUBTITLE_FORMAT, subtitleFormat);
        intent.putExtra(Media3PlayerActivity.EXTRA_TITLE, call.getData().optString("title", "AnimeHub"));
        intent.putExtra(Media3PlayerActivity.EXTRA_POSITION, Math.max(0L, call.getData().optLong("position", 0L)));
        startActivityForResult(call, intent, "onPlayerClosed");
    }

    @ActivityCallback
    private void onPlayerClosed(PluginCall call, ActivityResult result) {
        if (call == null) return;
        JSObject response = new JSObject();
        response.put("closed", true);
        call.resolve(response);
    }

    private static boolean isSafeHttps(String value) {
        try {
            java.net.URI uri = java.net.URI.create(value);
            return "https".equalsIgnoreCase(uri.getScheme())
                    && uri.getHost() != null && uri.getUserInfo() == null;
        } catch (Exception ignored) {
            return false;
        }
    }
}
