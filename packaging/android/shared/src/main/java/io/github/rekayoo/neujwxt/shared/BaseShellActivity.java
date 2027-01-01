package io.github.rekayoo.neujwxt.shared;

import android.annotation.SuppressLint;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.os.Build;
import android.provider.Settings;
import android.util.Base64;
import android.view.View;
import android.webkit.MimeTypeMap;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.webkit.WebChromeClient;
import android.webkit.ValueCallback;

import androidx.annotation.Nullable;
import androidx.appcompat.app.AppCompatActivity;
import androidx.webkit.WebViewAssetLoader;

import org.json.JSONObject;

import java.io.FileNotFoundException;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.ByteArrayInputStream;
import java.util.HashMap;
import java.util.Map;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public abstract class BaseShellActivity extends AppCompatActivity {
    public static final String ASSET_ORIGIN = "https://appassets.androidplatform.net";
    private static final int SAVE_REQUEST = 8102;
    private static final int OPEN_REQUEST = 8104;
    private static final int INSTALL_REQUEST = 8105;
    private Runnable installPermissionResult;

    protected WebView webView;
    private ApiTransport transport;
    private byte[] pendingFile;
    private String pendingNativeToken;
    private NativeFileRegistry nativeFiles;
    private ValueCallback<Uri[]> fileChooser;
    private boolean choosingSave;
    private boolean initialized;
    ShakeShortcut shakeShortcut;
    private final ExecutorService fileWorker = Executors.newSingleThreadExecutor();

    protected abstract void prepareShell(Runnable ready);
    protected abstract ApiTransport createTransport();
    protected abstract JSONObject createShellInfo();

    protected WebViewAssetLoader.PathHandler createAssetPathHandler() {
        return new WebViewAssetLoader.AssetsPathHandler(this);
    }

    protected InputStream openWebAsset(String path) throws IOException {
        return getAssets().open(path);
    }

    @Override
    protected void onCreate(@Nullable Bundle state) {
        super.onCreate(state);
        setContentView(R.layout.activity_shell);
        findViewById(R.id.startup_retry).setOnClickListener(view -> recreate());
        webView = findViewById(R.id.webview);
        shakeShortcut = new ShakeShortcut(getSystemService(android.hardware.SensorManager.class),
            () -> webView.evaluateJavascript("window.dispatchEvent(new Event('neu-shake'))", null),
            () -> android.widget.Toast.makeText(this, "系统未允许读取运动传感器，可从「系统设置 → 插件」打开或更改入口", android.widget.Toast.LENGTH_LONG).show());
        if (state != null) {
            pendingFile = state.getByteArray("pendingFile");
            pendingNativeToken = state.getString("pendingNativeToken");
            choosingSave = state.getBoolean("choosingSave");
        }
        View content = findViewById(android.R.id.content);
        androidx.core.view.ViewCompat.setOnApplyWindowInsetsListener(content, (view, insets) -> {
            androidx.core.graphics.Insets bars = insets.getInsets(
                androidx.core.view.WindowInsetsCompat.Type.systemBars()
                | androidx.core.view.WindowInsetsCompat.Type.ime());
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom);
            return insets;
        });
        prepareShell(() -> runOnUiThread(this::initializeWebView));
    }

    @SuppressLint({"SetJavaScriptEnabled", "JavascriptInterface"})
    private void initializeWebView() {
        if (isFinishing() || isDestroyed() || initialized) return;
        initialized = true;
        transport = createTransport();
        nativeFiles = nativeFiles == null ? new NativeFileRegistry(this) : nativeFiles;
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setAllowFileAccessFromFileURLs(false);
        settings.setAllowUniversalAccessFromFileURLs(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) settings.setSafeBrowsingEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(true);
        webView.setBackgroundColor(Color.WHITE);

        android.webkit.CookieManager cookies = android.webkit.CookieManager.getInstance();
        cookies.setAcceptCookie(false);
        cookies.setAcceptThirdPartyCookies(webView, false);

        WebViewAssetLoader loader = new WebViewAssetLoader.Builder()
            .addPathHandler("/", createAssetPathHandler())
            .build();
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (isAssetOrigin(uri)) {
                    return false;
                }
                if (!request.isForMainFrame()) return true;
                String scheme = uri.getScheme();
                if (!"https".equals(scheme) && !"http".equals(scheme)
                    && !"mailto".equals(scheme) && !"tel".equals(scheme)) return true;
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, uri));
                } catch (ActivityNotFoundException ignored) {
                    showError("无法打开外部链接");
                }
                return true;
            }

            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (!isAssetOrigin(uri) || !"GET".equals(request.getMethod())) return blocked();
                if (uri.getPath() != null && uri.getPath().startsWith("/plugin-assets/")) return loadPluginAsset(uri);
                // AssetLoader returns a non-null 404 for absent routes, so SPA routing comes first.
                if (request.isForMainFrame() && !lastPathSegment(uri).contains(".")
                    && !uri.getPath().startsWith("/api/")) {
                    try {
                        return secured(new WebResourceResponse(
                            "text/html", "UTF-8", openWebAsset("index.html")
                        ));
                    } catch (IOException ignored) {
                        return blocked();
                    }
                }
                WebResourceResponse response = loader.shouldInterceptRequest(uri);
                return response == null ? blocked() : secured(response);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                findViewById(R.id.progress).setVisibility(View.GONE);
            }
        });
        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                             FileChooserParams params) {
                if (fileChooser != null) fileChooser.onReceiveValue(null);
                fileChooser = callback;
                Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT)
                    .addCategory(Intent.CATEGORY_OPENABLE).setType("*/*")
                    .putExtra(Intent.EXTRA_ALLOW_MULTIPLE,
                        params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE);
                try {
                    startActivityForResult(intent, OPEN_REQUEST);
                } catch (ActivityNotFoundException exception) {
                    fileChooser.onReceiveValue(null);
                    fileChooser = null;
                }
                return true;
            }
        });
        webView.addJavascriptInterface(
            new NativeBridge(this, webView, () -> transport, this::createShellInfo),
            "NeuNative"
        );
        loadRoute(getIntent());
    }

    private static boolean isAssetOrigin(Uri uri) {
        return "https".equals(uri.getScheme()) && "appassets.androidplatform.net".equals(uri.getHost())
            && (uri.getPort() == -1 || uri.getPort() == 443) && uri.getUserInfo() == null;
    }

    private WebResourceResponse loadPluginAsset(Uri uri) {
        String path = uri.getEncodedPath();
        if (transport == null || uri.getEncodedQuery() != null || path == null || !path.matches(
            "/plugin-assets/[a-z][a-z0-9-]{0,62}/assets/[0-9]{1,6}\\.[0-9]{1,6}\\.[0-9]{1,6}/index\\.(js|css)")) return blocked();
        ApiTransport activeTransport = transport;
        String requestId = java.util.UUID.randomUUID().toString();
        String endpoint = "/api/plugins" + path.substring("/plugin-assets".length());
        java.util.concurrent.CountDownLatch completed = new java.util.concurrent.CountDownLatch(1);
        java.util.concurrent.atomic.AtomicReference<org.json.JSONObject> result = new java.util.concurrent.atomic.AtomicReference<>();
        activeTransport.request(requestId, NativeRequest.pluginAsset(endpoint), response -> {
            result.set(response);
            completed.countDown();
        });
        try {
            if (!completed.await(16, java.util.concurrent.TimeUnit.SECONDS)) {
                activeTransport.cancel(requestId);
                return blocked();
            }
        } catch (InterruptedException exception) {
            activeTransport.cancel(requestId);
            Thread.currentThread().interrupt();
            return blocked();
        }
        org.json.JSONObject response = result.get();
        if (response == null || response.optInt("status") != 200) return blocked();
        org.json.JSONObject headers = response.optJSONObject("headers");
        String media = path.endsWith(".css") ? "text/css" : "text/javascript";
        if (headers == null || !headers.optString("content-type").startsWith(media)) return blocked();
        WebResourceResponse asset = new WebResourceResponse(media, "UTF-8", new ByteArrayInputStream(
            response.optString("body").getBytes(java.nio.charset.StandardCharsets.UTF_8)));
        asset.setResponseHeaders(java.util.Collections.singletonMap("Cache-Control", "no-store"));
        return secured(asset);
    }

    private static WebResourceResponse secured(WebResourceResponse response) {
        Map<String, String> headers = new HashMap<>();
        if (response.getResponseHeaders() != null) headers.putAll(response.getResponseHeaders());
        headers.put("Content-Security-Policy", "default-src 'self'; script-src 'self'; "
            + "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; "
            + "connect-src 'none'; frame-src 'none'; frame-ancestors 'none'; object-src 'none'; "
            + "base-uri 'none'; form-action 'none'");
        headers.put("X-Content-Type-Options", "nosniff");
        response.setResponseHeaders(headers);
        return response;
    }

    private static WebResourceResponse blocked() {
        return new WebResourceResponse("text/plain", "UTF-8", 403, "Forbidden",
            java.util.Collections.emptyMap(), new ByteArrayInputStream(new byte[0]));
    }

    private void loadRoute(Intent intent) {
        String route = intent.getStringExtra("route");
        Uri uri = Uri.parse(ASSET_ORIGIN + (route == null ? "/" : route));
        if (route == null || !route.startsWith("/") || route.startsWith("//")
            || route.contains("\\") || !isAssetOrigin(uri)) route = "/";
        shakeShortcut.setLevel(0);
        webView.loadUrl(ASSET_ORIGIN + route);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (initialized) loadRoute(intent);
    }

    @Override
    protected void onResume() {
        super.onResume();
        shakeShortcut.setForeground(true);
        Companion.schedule(this, true);
        refreshCompanionStatus();
    }

    @Override
    protected void onPause() {
        shakeShortcut.setForeground(false);
        if (initialized) webView.evaluateJavascript("window.dispatchEvent(new Event('neu-native-pause'))", null);
        super.onPause();
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, @androidx.annotation.NonNull String[] permissions, @androidx.annotation.NonNull int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        Companion.schedule(this, true);
        refreshCompanionStatus();
    }

    private void refreshCompanionStatus() {
        if (initialized && webView != null) {
            webView.evaluateJavascript("window.dispatchEvent(new Event('neu-native-companion-change'))", null);
        }
    }

    private static String lastPathSegment(Uri uri) {
        String segment = uri.getLastPathSegment();
        return segment == null ? "" : segment.toLowerCase(Locale.ROOT);
    }

    public void replaceTransport() {
        if (!initialized) return;
        if (transport != null) transport.close();
        transport = createTransport();
        if (webView != null) webView.reload();
    }

    protected void clearSessionAndReload() {
        if (!initialized) return;
        if (transport != null) transport.close();
        // Keep the old page on a closed transport until its JavaScript context is destroyed.
        webView.evaluateJavascript("sessionStorage.clear()", ignored -> {
            if (!isFinishing() && !isDestroyed()) recreate();
        });
    }

    @Override
    protected void onSaveInstanceState(Bundle state) {
        super.onSaveInstanceState(state);
        state.putByteArray("pendingFile", pendingFile);
        state.putString("pendingNativeToken", pendingNativeToken);
        state.putBoolean("choosingSave", choosingSave);
    }

    public void saveFile(String filename, String mediaType, String base64) {
        String incomingToken = base64 != null && base64.startsWith("@native:")
            ? base64.substring("@native:".length()) : null;
        if (choosingSave) {
            if (incomingToken != null && !incomingToken.equals(pendingNativeToken)) {
                nativeFiles().discard(incomingToken);
            }
            showError("请先完成当前文件保存");
            return;
        }
        pendingNativeToken = null;
        if (incomingToken != null) {
            pendingNativeToken = incomingToken;
            pendingFile = null;
        } else {
        try {
            pendingFile = Base64.decode(base64, Base64.DEFAULT);
        } catch (IllegalArgumentException | NullPointerException exception) {
            showError("文件数据无效");
            return;
        }
        }
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType(mediaType == null || mediaType.trim().isEmpty() ? "application/octet-stream"
                : mediaType.split(";")[0])
            .putExtra(Intent.EXTRA_TITLE, safeFilename(filename));
        try {
            choosingSave = true;
            startActivityForResult(intent, SAVE_REQUEST);
        } catch (ActivityNotFoundException exception) {
            choosingSave = false;
            pendingFile = null;
            if (pendingNativeToken != null) nativeFiles().discard(pendingNativeToken);
            pendingNativeToken = null;
            showError("系统文件选择器不可用");
        }
    }

    private static String safeFilename(String value) {
        String filename = value == null ? "download" : value.replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "_");
        return filename.trim().isEmpty() ? "download" : filename;
    }

    void requestInstallPermission(Runnable result) {
        if (android.os.Build.VERSION.SDK_INT < 26) {
            result.run();
            return;
        }
        Intent settings = new Intent(android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
            Uri.parse("package:" + getPackageName()));
        startActivityForResult(settings, INSTALL_REQUEST);
        installPermissionResult = result;
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, @Nullable Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == INSTALL_REQUEST) {
            Runnable result = installPermissionResult;
            installPermissionResult = null;
            if (result != null) result.run();
            return;
        }
        if (requestCode == OPEN_REQUEST) {
            if (fileChooser != null) {
                fileChooser.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(resultCode, data));
                fileChooser = null;
            }
            return;
        }
        if (requestCode != SAVE_REQUEST) return;
        choosingSave = false;
        nativeFiles();
        byte[] content = pendingFile;
        String nativeToken = pendingNativeToken;
        pendingFile = null;
        pendingNativeToken = null;
        if (resultCode != RESULT_OK || data == null || data.getData() == null
            || (content == null && nativeToken == null)) {
            if (nativeToken != null) {
                try (InputStream ignored = nativeFiles.claim(nativeToken)) {
                    // Closing a claimed temporary file deletes it.
                } catch (IOException ignored) {}
            }
            return;
        }
        Uri destination = data.getData();
        fileWorker.execute(() -> {
        try (InputStream nativeInput = nativeToken == null ? null : nativeFiles.claim(nativeToken);
             OutputStream stream = getContentResolver().openOutputStream(destination)) {
            if (stream == null) throw new FileNotFoundException();
            if (nativeInput == null) stream.write(content);
            else {
                byte[] buffer = new byte[65536];
                int count;
                while ((count = nativeInput.read(buffer)) >= 0) stream.write(buffer, 0, count);
            }
        } catch (IOException | SecurityException exception) {
            showError("文件保存失败");
        }
        });
    }

    protected NativeFileRegistry nativeFiles() {
        if (nativeFiles == null) nativeFiles = new NativeFileRegistry(this);
        return nativeFiles;
    }

    public void openServerSettings() {
        startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
            .setData(Uri.parse("package:" + getPackageName())));
    }

    protected void showError(String message) {
        runOnUiThread(() -> {
            if (isFinishing() || isDestroyed()) return;
            new AlertDialog.Builder(this)
            .setTitle("NEU 工具箱")
            .setMessage(message)
            .setPositiveButton("确定", null)
            .show();
        });
    }

    protected void showStartupError(String message) {
        runOnUiThread(() -> {
            if (isFinishing() || isDestroyed()) return;
            findViewById(R.id.progress).setVisibility(View.GONE);
            webView.setVisibility(View.GONE);
            findViewById(R.id.startup_error).setVisibility(View.VISIBLE);
            ((android.widget.TextView) findViewById(R.id.startup_error_message)).setText(message);
        });
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) webView.goBack();
        else super.onBackPressed();
    }

    @Override
    protected void onDestroy() {
        if (transport != null) transport.close();
        if (fileChooser != null) fileChooser.onReceiveValue(null);
        fileWorker.shutdown();
        if (webView != null) {
            webView.removeJavascriptInterface("NeuNative");
            webView.destroy();
        }
        super.onDestroy();
    }
}
