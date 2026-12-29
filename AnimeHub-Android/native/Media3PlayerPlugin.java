package com.animehub.mobile;

import android.content.pm.ActivityInfo;
import android.content.res.Configuration;
import android.graphics.Color;
import android.net.Uri;
import android.view.Gravity;
import android.view.LayoutInflater;
import android.view.View;
import android.view.ViewGroup;
import android.view.ViewParent;
import android.view.ViewTreeObserver;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.PopupMenu;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MimeTypes;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.common.PlaybackParameters;
import androidx.media3.datasource.DefaultHttpDataSource;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;
import androidx.media3.ui.PlayerView;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import org.json.JSONObject;
import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

@CapacitorPlugin(name = "Media3Player")
public class Media3PlayerPlugin extends Plugin {
    private final ExecutorService resolverExecutor = Executors.newSingleThreadExecutor();
    private FrameLayout overlayParent;
    private FrameLayout playerOverlay;
    private ExoPlayer player;
    private PlayerView playerView;
    private File subtitleFile;
    private PluginCall activeCall;
    private boolean fullscreen = false;
    private int originalOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED;
    private int boundX, boundY, boundWidth, boundHeight;
    private int boundScrollX, boundScrollY;
    private View webView;
    private ViewTreeObserver webViewObserver;
    private ViewTreeObserver.OnScrollChangedListener webScrollListener;
    private View.OnLayoutChangeListener webLayoutListener;
    private View.OnLayoutChangeListener parentLayoutListener;
    private int originalSystemUiVisibility;
    private boolean normalBoundsApplied = false;

    @PluginMethod
    public void resolveMediaFire(PluginCall call) {
        String url = call.getString("url");
        if (url == null || url.isEmpty()) { call.reject("رابط MediaFire غير موجود"); return; }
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

    @PluginMethod
    public void updateBounds(PluginCall call) {
        JSObject bounds = call.getObject("bounds");
        if (bounds != null) {
            boundX = bounds.optInt("x", boundX);
            boundY = bounds.optInt("y", boundY);
            boundWidth = Math.max(1, bounds.optInt("width", boundWidth));
            boundHeight = Math.max(1, bounds.optInt("height", boundHeight));
            getActivity().runOnUiThread(() -> {
                // New bounds came from getBoundingClientRect() at the current
                // viewport scroll position; establish a fresh native scroll origin.
                if (webView != null) {
                    boundScrollX = webView.getScrollX();
                    boundScrollY = webView.getScrollY();
                }
                applyBounds();
            });
        }
        call.resolve();
    }

    @PluginMethod
    public void stop(PluginCall call) {
        getActivity().runOnUiThread(this::removePlayerOverlay);
        call.resolve();
    }

    @PluginMethod
    public void play(PluginCall call) {
        String url = call.getString("url");
        if (url == null || !isSafeHttps(url)) { call.reject("رابط التشغيل غير صالح: HTTPS فقط"); return; }
        JSObject bounds = call.getObject("bounds");
        if (bounds != null) {
            boundX = bounds.optInt("x", 0); boundY = bounds.optInt("y", 0);
            boundWidth = Math.max(1, bounds.optInt("width", 320));
            boundHeight = Math.max(1, bounds.optInt("height", 180));
        }
        Map<String, String> headers = new LinkedHashMap<>();
        JSObject supplied = call.getObject("headers");
        if (supplied != null) {
            Iterator<String> keys = supplied.keys();
            while (keys.hasNext()) {
                String name = keys.next(), value = supplied.optString(name, "");
                if (value == null || value.isEmpty() || value.contains("\r") || value.contains("\n")) continue;
                if (!name.matches("[A-Za-z0-9-]+") || name.matches("(?i)^(host|content-length|connection|accept-encoding|range|transfer-encoding|upgrade)$")) continue;
                headers.put(name, value);
            }
        }
        String subtitle = call.getData().optString("subtitleText", "");
        String format = call.getData().optString("subtitleFormat", "").toLowerCase();
        if (!subtitle.isEmpty() && "ass".equals(format)) { call.reject("ترجمة ASS تبقى على المشغّل القديم"); return; }
        if (!subtitle.isEmpty() && !("srt".equals(format) || "vtt".equals(format))) { call.reject("صيغة الترجمة غير مدعومة"); return; }

        getActivity().runOnUiThread(() -> {
            if (playerOverlay != null) {
                call.reject("مشغّل Media3 مفتوح بالفعل"); return;
            }
            activeCall = call;
            try {
                showPlayer(url, headers, subtitle, format, call.getData().optLong("position", 0L),
                        call.getData().optString("title", "AnimeHub"));
            } catch (Exception error) {
                releasePlayer();
                activeCall = null;
                call.reject(error.getMessage() == null ? "تعذر تجهيز Media3" : error.getMessage());
            }
        });
    }

    private void showPlayer(String url, Map<String, String> headers, String subtitle,
                            String format, long position, String title) throws Exception {
        if (!headers.containsKey("User-Agent") && !headers.containsKey("user-agent")) {
            headers.put("User-Agent", "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/124.0 Mobile Safari/537.36");
        }
        DefaultHttpDataSource.Factory http = new DefaultHttpDataSource.Factory()
                .setAllowCrossProtocolRedirects(false).setConnectTimeoutMs(15000)
                .setReadTimeoutMs(30000).setDefaultRequestProperties(headers);
        player = new ExoPlayer.Builder(getContext())
                .setMediaSourceFactory(new DefaultMediaSourceFactory(http)).build();

        FrameLayout root = new FrameLayout(getContext());
        root.setBackgroundColor(Color.BLACK);
        int playerLayoutId = getContext().getResources().getIdentifier(
                "animehub_media3_player_view", "layout", getContext().getPackageName());
        if (playerLayoutId == 0) {
            throw new IllegalStateException("ملف تخطيط Media3 غير مثبت؛ أعد مزامنة الإضافة الأصلية");
        }
        playerView = (PlayerView) LayoutInflater.from(getContext()).inflate(playerLayoutId, root, false);
        playerView.setUseController(true);
        playerView.setControllerAutoShow(true);
        playerView.setControllerHideOnTouch(true);
        playerView.setPlayer(player);
        root.addView(playerView, new FrameLayout.LayoutParams(-1, -1));

        LinearLayout tools = new LinearLayout(getContext());
        tools.setOrientation(LinearLayout.HORIZONTAL);
        tools.setGravity(Gravity.END);
        tools.setBackgroundColor(0x66000000);
        Button speed = new Button(getContext()); speed.setText("1×");
        speed.setOnClickListener(v -> {
            PopupMenu menu = new PopupMenu(getContext(), speed);
            for (String value : new String[]{"0.5", "0.75", "1", "1.25", "1.5", "1.75", "2"}) {
                menu.getMenu().add(value + "×").setOnMenuItemClickListener(item -> {
                    float rate = Float.parseFloat(value);
                    player.setPlaybackParameters(new PlaybackParameters(rate));
                    speed.setText(value + "×"); return true;
                });
            }
            menu.show();
        });
        Button rotate = new Button(getContext()); rotate.setText("⟳");
        rotate.setOnClickListener(v -> {
            int current = getContext().getResources().getConfiguration().orientation;
            getActivity().setRequestedOrientation(current == Configuration.ORIENTATION_LANDSCAPE
                    ? ActivityInfo.SCREEN_ORIENTATION_PORTRAIT : ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE);
        });
        Button full = new Button(getContext()); full.setText("⛶");
        full.setOnClickListener(v -> { fullscreen = !fullscreen; applyBounds(); });
        Button close = new Button(getContext()); close.setText("✕");
        close.setOnClickListener(v -> removePlayerOverlay());
        tools.addView(speed); tools.addView(rotate); tools.addView(full); tools.addView(close);
        FrameLayout.LayoutParams toolParams = new FrameLayout.LayoutParams(-2, -2, Gravity.TOP | Gravity.END);
        root.addView(tools, toolParams);

        if (subtitle != null && !subtitle.isEmpty()) {
            String ext = "srt".equals(format) ? ".srt" : ".vtt";
            String mime = "srt".equals(format) ? MimeTypes.APPLICATION_SUBRIP : MimeTypes.TEXT_VTT;
            subtitleFile = File.createTempFile("animehub-subtitle-", ext, getContext().getCacheDir());
            try (FileOutputStream stream = new FileOutputStream(subtitleFile)) {
                stream.write(subtitle.getBytes(StandardCharsets.UTF_8));
            }
        }
        MediaItem.Builder item = new MediaItem.Builder().setUri(Uri.parse(url));
        if (subtitleFile != null) {
            String mime = subtitleFile.getName().endsWith(".srt") ? MimeTypes.APPLICATION_SUBRIP : MimeTypes.TEXT_VTT;
            item.setSubtitleConfigurations(Collections.singletonList(
                    new MediaItem.SubtitleConfiguration.Builder(Uri.fromFile(subtitleFile))
                            .setMimeType(mime).setLanguage("ar").setLabel("العربية")
                            .setSelectionFlags(C.SELECTION_FLAG_DEFAULT).build()));
        }
        player.addListener(new Player.Listener() {
            @Override public void onPlayerError(PlaybackException error) {
                android.widget.Toast.makeText(getContext(), "تعذر تشغيل المصدر: " + error.getErrorCodeName(), android.widget.Toast.LENGTH_LONG).show();
            }
        });
        player.setMediaItem(item.build());
        if (position > 0) player.seekTo(position);
        player.prepare(); player.play();

        originalOrientation = getActivity().getRequestedOrientation();
        View decor = getActivity().getWindow().getDecorView();
        originalSystemUiVisibility = decor.getSystemUiVisibility();
        webView = getBridge().getWebView();
        if (webView == null) throw new IllegalStateException("WebView غير جاهز");
        ViewParent ancestor = webView.getParent();
        FrameLayout sharedParent = null;
        while (ancestor instanceof View) {
            if (ancestor instanceof FrameLayout) { sharedParent = (FrameLayout) ancestor; break; }
            ancestor = ancestor.getParent();
        }
        if (sharedParent == null) throw new IllegalStateException("تعذر العثور على حاوية Android مشتركة مع WebView");
        overlayParent = sharedParent;
        boundScrollX = webView.getScrollX();
        boundScrollY = webView.getScrollY();
        playerOverlay = root;
        overlayParent.addView(playerOverlay, new FrameLayout.LayoutParams(1, 1));
        playerOverlay.bringToFront();

        // Observe WebView scroll without replacing its OnScrollChangeListener.
        // The native player is a sibling in the same Android parent as WebView;
        // scrolling is applied as a compositor translation, not repeated relayout.
        webViewObserver = webView.getViewTreeObserver();
        webScrollListener = this::syncScrollTranslation;
        webViewObserver.addOnScrollChangedListener(webScrollListener);
        webLayoutListener = (v, left, top, right, bottom, oldLeft, oldTop, oldRight, oldBottom) -> applyBounds();
        parentLayoutListener = (v, left, top, right, bottom, oldLeft, oldTop, oldRight, oldBottom) -> applyBounds();
        webView.addOnLayoutChangeListener(webLayoutListener);
        overlayParent.addOnLayoutChangeListener(parentLayoutListener);
        applyBounds();
    }

    private void applyBounds() {
        if (playerOverlay == null || overlayParent == null || webView == null) return;
        View decor = getActivity().getWindow().getDecorView();
        if (fullscreen) {
            decor.setSystemUiVisibility(
                    View.SYSTEM_UI_FLAG_FULLSCREEN
                    | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                    | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                    | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                    | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                    | View.SYSTEM_UI_FLAG_LAYOUT_STABLE);
            FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);
            lp.gravity = Gravity.TOP | Gravity.LEFT;
            playerOverlay.setLayoutParams(lp);
            playerOverlay.setTranslationX(0f);
            playerOverlay.setTranslationY(0f);
            playerOverlay.bringToFront();
            normalBoundsApplied = false;
            return;
        }

        decor.setSystemUiVisibility(originalSystemUiVisibility);
        float scale = getBridge().getWebView().getScale();
        int[] web = new int[2];
        int[] parent = new int[2];
        webView.getLocationOnScreen(web);
        overlayParent.getLocationOnScreen(parent);
        int x = web[0] - parent[0] + Math.round(boundX * scale);
        int y = web[1] - parent[1] + Math.round(boundY * scale);
        int width = Math.max(1, Math.round(boundWidth * scale));
        int height = Math.max(1, Math.round(boundHeight * scale));

        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(width, height);
        lp.gravity = Gravity.TOP | Gravity.LEFT;
        lp.leftMargin = x;
        lp.topMargin = y;
        playerOverlay.setLayoutParams(lp);
        normalBoundsApplied = true;
        syncScrollTranslation();
        playerOverlay.bringToFront();
    }

    private void syncScrollTranslation() {
        if (playerOverlay == null || webView == null || fullscreen || !normalBoundsApplied) return;
        // WebView scroll offsets are already Android view pixels. Only translate
        // the sibling surface; do not request a new layout for every scroll frame.
        playerOverlay.setTranslationX(-(webView.getScrollX() - boundScrollX));
        playerOverlay.setTranslationY(-(webView.getScrollY() - boundScrollY));
    }

    private void removePlayerOverlay() {
        if (playerOverlay == null) return;
        if (webView != null && webLayoutListener != null) webView.removeOnLayoutChangeListener(webLayoutListener);
        if (webViewObserver != null && webViewObserver.isAlive() && webScrollListener != null) {
            webViewObserver.removeOnScrollChangedListener(webScrollListener);
        }
        if (overlayParent != null && parentLayoutListener != null) overlayParent.removeOnLayoutChangeListener(parentLayoutListener);
        if (fullscreen) getActivity().getWindow().getDecorView().setSystemUiVisibility(originalSystemUiVisibility);
        webView = null; webViewObserver = null; webScrollListener = null;
        webLayoutListener = null; parentLayoutListener = null; normalBoundsApplied = false;
        if (overlayParent != null) overlayParent.removeView(playerOverlay);
        playerOverlay = null;
        overlayParent = null;
        releasePlayer();
        getActivity().setRequestedOrientation(originalOrientation);
        PluginCall finished = activeCall;
        activeCall = null;
        if (finished != null) {
            JSObject result = new JSObject();
            result.put("closed", true);
            finished.resolve(result);
        }
    }

    private void releasePlayer() {
        if (player != null) { player.release(); player = null; }
        playerView = null;
        if (subtitleFile != null) { subtitleFile.delete(); subtitleFile = null; }
        fullscreen = false;
        normalBoundsApplied = false;
    }

    @Override protected void handleOnDestroy() {
        if (playerOverlay != null) removePlayerOverlay();
        else releasePlayer();
        resolverExecutor.shutdownNow();
    }

    private static boolean isSafeHttps(String value) {
        try {
            java.net.URI uri = java.net.URI.create(value);
            return "https".equalsIgnoreCase(uri.getScheme()) && uri.getHost() != null && uri.getUserInfo() == null;
        } catch (Exception ignored) { return false; }
    }
}
