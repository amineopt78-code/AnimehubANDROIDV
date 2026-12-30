package com.animehub.mobile;

import android.app.Activity;
import android.os.Bundle;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.graphics.Color;
import android.net.Uri;
import androidx.annotation.Nullable;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MimeTypes;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.datasource.DefaultHttpDataSource;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;
import androidx.media3.ui.PlayerView;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.io.FileOutputStream;
import java.util.Collections;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.Map;
import org.json.JSONObject;

public class Media3PlayerActivity extends Activity {
    public static final String EXTRA_URL = "animehub.media3.url";
    public static final String EXTRA_HEADERS = "animehub.media3.headers";
    public static final String EXTRA_SUBTITLE = "animehub.media3.subtitle";
    public static final String EXTRA_SUBTITLE_FORMAT = "animehub.media3.subtitle_format";
    public static final String EXTRA_TITLE = "animehub.media3.title";
    public static final String EXTRA_POSITION = "animehub.media3.position";

    private ExoPlayer player;
    private PlayerView playerView;
    private TextView errorView;
    private File subtitleFile;

    @Override
    protected void onCreate(@Nullable Bundle state) {
        super.onCreate(state);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        String playerTitle = getIntent().getStringExtra(EXTRA_TITLE);
        if (playerTitle != null && !playerTitle.isEmpty()) setTitle(playerTitle);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Color.BLACK);
        playerView = new PlayerView(this);
        playerView.setUseController(true);
        root.addView(playerView, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        errorView = new TextView(this);
        errorView.setTextColor(Color.WHITE);
        errorView.setPadding(20, 12, 20, 20);
        errorView.setVisibility(android.view.View.GONE);
        root.addView(errorView, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        setContentView(root);

        try {
            startPlayback();
        } catch (Exception error) {
            showError("تعذر تجهيز المشغّل: " + error.getMessage());
        }
    }

    private void startPlayback() throws Exception {
        String url = getIntent().getStringExtra(EXTRA_URL);
        if (!isSafeHttps(url)) throw new IllegalArgumentException("رابط HTTPS غير صالح");

        Map<String, String> headers = readHeaders(getIntent().getStringExtra(EXTRA_HEADERS));
        if (!headers.containsKey("User-Agent") && !headers.containsKey("user-agent")) {
            headers.put("User-Agent", "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/124.0 Mobile Safari/537.36");
        }

        DefaultHttpDataSource.Factory httpFactory = new DefaultHttpDataSource.Factory()
                .setAllowCrossProtocolRedirects(false)
                .setConnectTimeoutMs(15000)
                .setReadTimeoutMs(30000)
                .setDefaultRequestProperties(headers);

        player = new ExoPlayer.Builder(this)
                .setMediaSourceFactory(new DefaultMediaSourceFactory(httpFactory))
                .build();
        playerView.setPlayer(player);
        player.addListener(new Player.Listener() {
            @Override
            public void onPlayerError(PlaybackException error) {
                showError("تعذر تشغيل المصدر: " + error.getErrorCodeName()
                        + " — قد يكون الرابط منتهيًا أو رفض الخادم الطلب.");
            }
        });

        MediaItem.Builder item = new MediaItem.Builder().setUri(Uri.parse(url));
        String subtitle = getIntent().getStringExtra(EXTRA_SUBTITLE);
        String format = getIntent().getStringExtra(EXTRA_SUBTITLE_FORMAT);
        if (subtitle != null && !subtitle.isEmpty()) {
            String extension;
            String mime;
            if ("srt".equals(format)) {
                extension = ".srt";
                mime = MimeTypes.APPLICATION_SUBRIP;
            } else if ("vtt".equals(format)) {
                extension = ".vtt";
                mime = MimeTypes.TEXT_VTT;
            } else {
                throw new IllegalArgumentException("صيغة الترجمة غير مدعومة");
            }
            subtitleFile = File.createTempFile("animehub-subtitle-", extension, getCacheDir());
            try (FileOutputStream stream = new FileOutputStream(subtitleFile)) {
                stream.write(subtitle.getBytes(StandardCharsets.UTF_8));
            }
            MediaItem.SubtitleConfiguration track = new MediaItem.SubtitleConfiguration.Builder(
                    Uri.fromFile(subtitleFile))
                    .setMimeType(mime)
                    .setLanguage("ar")
                    .setLabel("العربية")
                    .setSelectionFlags(C.SELECTION_FLAG_DEFAULT)
                    .build();
            item.setSubtitleConfigurations(Collections.singletonList(track));
        }

        player.setMediaItem(item.build());
        long position = Math.max(0L, getIntent().getLongExtra(EXTRA_POSITION, 0L));
        if (position > 0) player.seekTo(position);
        player.prepare();
        player.play();
    }

    private Map<String, String> readHeaders(String json) {
        Map<String, String> out = new LinkedHashMap<>();
        try {
            JSONObject object = new JSONObject(json == null ? "{}" : json);
            Iterator<String> keys = object.keys();
            while (keys.hasNext()) {
                String key = keys.next();
                String value = object.optString(key, "");
                if (!value.isEmpty()) out.put(key, value);
            }
        } catch (Exception ignored) { }
        return out;
    }

    private boolean isSafeHttps(String value) {
        try {
            Uri uri = Uri.parse(value);
            return "https".equalsIgnoreCase(uri.getScheme())
                    && uri.getHost() != null && uri.getUserInfo() == null;
        } catch (Exception ignored) {
            return false;
        }
    }

    private void showError(String message) {
        errorView.setText(message);
        errorView.setVisibility(android.view.View.VISIBLE);
    }

    @Override
    protected void onStop() {
        super.onStop();
        if (player != null) {
            player.release();
            player = null;
        }
    }

    @Override
    protected void onDestroy() {
        super.onDestroy();
        if (subtitleFile != null && subtitleFile.exists()) subtitleFile.delete();
    }
}
