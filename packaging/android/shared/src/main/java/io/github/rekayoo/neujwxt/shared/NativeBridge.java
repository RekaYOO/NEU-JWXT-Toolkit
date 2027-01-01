package io.github.rekayoo.neujwxt.shared;

import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import android.content.Intent;
import android.content.ActivityNotFoundException;
import android.net.Uri;
import android.provider.Settings;
import androidx.core.app.NotificationManagerCompat;

import org.json.JSONObject;

import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Supplier;

public final class NativeBridge {
    private final BaseShellActivity activity;
    private final WebView webView;
    private final Supplier<ApiTransport> transport;
    private final Supplier<JSONObject> shellInfo;
    private final AppUpdateManager updates;
    private final AtomicBoolean updating = new AtomicBoolean();
    private String currentExamTerm = "";
    private long examTermEpoch = -1;

    public NativeBridge(BaseShellActivity activity, WebView webView,
                        Supplier<ApiTransport> transport, Supplier<JSONObject> shellInfo) {
        this.activity = activity;
        this.webView = webView;
        this.transport = transport;
        this.shellInfo = shellInfo;
        this.updates = new AppUpdateManager(activity);
    }

    @JavascriptInterface
    public boolean hasShakeSensor() {
        return activity.shakeShortcut.supported();
    }

    @JavascriptInterface
    public void setShakeLevel(int level) {
        activity.runOnUiThread(() -> activity.shakeShortcut.setLevel(level));
    }

    @JavascriptInterface
    public String getShellInfo() {
        try {
            JSONObject value = new JSONObject(shellInfo.get().toString());
            android.content.pm.PackageInfo info = activity.getPackageManager().getPackageInfo(activity.getPackageName(), 0);
            value.put("application_id", activity.getPackageName())
                .put("version", info.versionName)
                .put("desktop_companion", true)
                .put("widget_modes", true)
                .put("widget_preferences", WidgetOptions.settings(activity))
                .put("widget_exam_checked", Companion.prefs(activity).getLong(WidgetExams.CHECKED, 0))
                .put("widget_exam_cache", WidgetExams.policy(Companion.prefs(activity)))
                .put("widget_room_focus", Companion.prefs(activity).getBoolean(TimetableWidget.ROOM_FOCUS, true))
                .put("notifications_enabled", NotificationManagerCompat.from(activity).areNotificationsEnabled())
                .put("version_code", android.os.Build.VERSION.SDK_INT >= 28 ? info.getLongVersionCode() : info.versionCode)
                .put("update_supported", AppUpdateManager.isSupportedPackage(activity.getPackageName()));
            return value.toString();
        } catch (Exception ignored) {
            return shellInfo.get().toString();
        }
    }

    @JavascriptInterface
    public String request(String rawRequest) {
        String id = UUID.randomUUID().toString();
        try {
            NativeRequest request = NativeRequest.parse(rawRequest);
            long examRequest = request.path.startsWith("/api/exams") ? WidgetExams.begin() : 0;
            long epoch = Companion.prefs(activity).getLong("epoch", 0);
            transport.get().request(id, request, payload -> {
                int status = payload.optInt("status");
                if (status >= 200 && status < 300) {
                    try {
                        observeCompanion(request, payload, epoch, examRequest);
                    } catch (RuntimeException ignored) { }
                }
                deliver(id, payload);
            });
        } catch (Exception exception) {
            deliver(id, error("原生请求参数无效", "ERR_INVALID_REQUEST"));
        }
        return id;
    }

    private void observeCompanion(NativeRequest request, JSONObject payload, long epoch, long examRequest) {
        synchronized (Companion.STATE) {
            if (epoch != Companion.prefs(activity).getLong("epoch", 0)) return;
            String path = request.path.split("\\?", 2)[0];
            if (path.equals("/api/logout") && request.method.equals("POST")) {
                Companion.clearSession(activity);
            } else if (path.equals("/api/status") || path.equals("/api/client/bootstrap") || path.equals("/api/client/updates")) {
                try {
                    JSONObject body = new JSONObject(payload.optString("body"));
                    JSONObject data = path.equals("/api/status") ? body : body.optJSONObject("auth");
                    if (data != null && !data.isNull("current_user") && (data.optBoolean("is_logged_in") || data.optBoolean("has_local_data"))) {
                        String account = data.optString("current_user").trim();
                        if (account.isEmpty()) return;
                        if (data.optBoolean("is_logged_in")) Companion.onAuthenticated(activity, account);
                        if (CompanionJob.digest(account).equals(Companion.prefs(activity).getString("identity", ""))) {
                            TimetableWidget.accept(activity, body.optJSONObject("timetable"), false);
                        }
                    }
                } catch (org.json.JSONException ignored) { }
            } else if (request.method.equals("GET") && path.equals("/api/exams/terms")) {
                try {
                    currentExamTerm = new JSONObject(payload.optString("body")).optString("current", "");
                    examTermEpoch = epoch;
                } catch (org.json.JSONException ignored) { }
            } else if (request.method.equals("GET") && path.equals("/api/exams")) {
                try {
                    String term = Uri.parse(request.path).getQueryParameter("term_code");
                    JSONObject response = new JSONObject(payload.optString("body"));
                    boolean automatic = term == null || term.isEmpty();
                    if (!automatic && !term.equals(response.optString("term_code"))) return;
                    TimetableWidget.acceptExams(activity, response, automatic || epoch == examTermEpoch && term.equals(currentExamTerm), examRequest);
                } catch (org.json.JSONException ignored) { }
            } else if (request.method.equals("GET") && (path.equals("/api/timetable/bootstrap") || path.equals("/api/timetable/personal"))) {
                try {
                    TimetableWidget.accept(activity, new JSONObject(payload.optString("body")), path.endsWith("/personal"));
                } catch (org.json.JSONException ignored) { }
            }
        }
    }

    @JavascriptInterface
    public void cancel(String id) {
        transport.get().cancel(id);
    }

    @JavascriptInterface
    public void commitCredentialAutofill(int requestId) {
        activity.runOnUiThread(() -> {
            if (activity.isFinishing() || activity.isDestroyed()) return;
            try {
                if (android.os.Build.VERSION.SDK_INT >= 26) {
                    android.view.autofill.AutofillManager manager = activity.getSystemService(android.view.autofill.AutofillManager.class);
                    if (manager != null && manager.isEnabled()) manager.commit();
                }
            } catch (RuntimeException ignored) {
            } finally {
                webView.evaluateJavascript("window.__neuAutofillCommitted?.(" + requestId + ")", null);
            }
        });
    }

    @JavascriptInterface
    public boolean setWidgetExamCache(long epoch, boolean enabled, int minutes) {
        return WidgetExams.savePolicy(Companion.prefs(activity), epoch, enabled, minutes);
    }

    @JavascriptInterface
    public boolean claimWidgetExamRefresh(boolean adding) {
        return WidgetExams.claim(activity, adding);
    }

    @JavascriptInterface
    public boolean setWidgetOptions(String mode, boolean tomorrow, boolean focus, boolean exams, boolean periods) {
        for (TimetableWidget.Preset preset : TimetableWidget.Preset.values()) {
            if (!preset.name().equals(mode)) continue;
            WidgetOptions.save(activity, preset, 0, new WidgetOptions(tomorrow, focus, exams, periods));
            return true;
        }
        return false;
    }

    @JavascriptInterface
    public void setWidgetRoomFocus(boolean enabled) {
        Companion.prefs(activity).edit().putBoolean(TimetableWidget.ROOM_FOCUS, enabled).apply();
        activity.runOnUiThread(() -> TimetableWidget.render(activity));
    }

    @JavascriptInterface
    public void pinWidgetMode(String mode) {
        for (TimetableWidget.Preset preset : TimetableWidget.Preset.values()) {
            if (!preset.name().equals(mode)) continue;
            activity.runOnUiThread(() -> {
                if (!activity.isFinishing() && !activity.isDestroyed()) Companion.pinWidget(activity, preset);
            });
            return;
        }
    }

    @JavascriptInterface
    public void addTimetableWidget() {
        activity.runOnUiThread(() -> {
            if (!activity.isFinishing() && !activity.isDestroyed()) Companion.pinWidget(activity);
        });
    }

    @JavascriptInterface
    public void openCompanionSettings() {
        activity.runOnUiThread(() -> {
            if (!activity.isFinishing() && !activity.isDestroyed()) {
                Companion.showSettings(activity, "client".equals(shellInfo.get().optString("kind")));
            }
        });
    }

    @JavascriptInterface
    public void openNotificationPermission() {
        activity.runOnUiThread(() -> {
            if (!activity.isFinishing() && !activity.isDestroyed()) {
                try {
                    Companion.manageNotificationPermission(activity);
                } catch (ActivityNotFoundException unavailable) {
                    activity.showError("请在安卓系统设置中手动管理工具箱通知");
                }
            }
        });
    }

    @JavascriptInterface
    public void openBackgroundSettings() {
        activity.runOnUiThread(() -> {
            if (activity.isFinishing() || activity.isDestroyed()) return;
            try {
                activity.startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
                    .setData(Uri.fromParts("package", activity.getPackageName(), null)));
            } catch (ActivityNotFoundException unavailable) {
                activity.showError("请在安卓系统设置中手动管理工具箱电池用量");
            }
        });
    }

    @JavascriptInterface
    public String saveFile(String filename, String mediaType, String base64) {
        try {
            NativeFileRegistry files = activity.nativeFiles();
            if ("@begin".equals(base64)) return files.beginUpload();
            if (base64 != null && base64.startsWith("@chunk:")) {
                if (base64.length() > 90000) throw new IllegalArgumentException("Oversized chunk");
                files.appendUpload(filename, android.util.Base64.decode(
                    base64.substring(7), android.util.Base64.DEFAULT));
                return "ok";
            }
            if (base64 != null && base64.startsWith("@abort:")) {
                files.discard(base64.substring(7));
                return "ok";
            }
            if (base64 != null && base64.startsWith("@native:")) {
                files.finishUpload(base64.substring(8));
            }
        } catch (Exception exception) {
            activity.showError("文件准备失败，请重试");
            return "";
        }
        activity.runOnUiThread(() -> activity.saveFile(filename, mediaType, base64));
        return "ok";
    }

    @JavascriptInterface
    public void openServerSettings() {
        activity.runOnUiThread(activity::openServerSettings);
    }

    @JavascriptInterface
    public String checkAppUpdate() {
        return runUpdate(null);
    }

    @JavascriptInterface
    public String installAppUpdate(String version) {
        if (version == null || version.isEmpty() || !AppUpdateManager.isSupportedPackage(activity.getPackageName())) return null;
        return runUpdate(version);
    }

    private boolean mayInstall() {
        return android.os.Build.VERSION.SDK_INT < 26 || activity.getPackageManager().canRequestPackageInstalls();
    }

    private String runUpdate(String version) {
        if (!updating.compareAndSet(false, true)) return null;
        String id = UUID.randomUUID().toString();
        if (version == null || mayInstall()) {
            startUpdate(id, version);
        } else {
            long opened = android.os.SystemClock.elapsedRealtime();
            activity.runOnUiThread(() -> {
                try {
                    activity.requestInstallPermission(() -> {
                        if (!mayInstall()) finishUpdate(id, error("需要允许此应用安装更新包", "ERR_PERMISSION"));
                        else if (android.os.SystemClock.elapsedRealtime() - opened > 300000) finishUpdate(id, error("请重新确认更新", "ERR_UPDATE"));
                        else startUpdate(id, version);
                    });
                } catch (RuntimeException unavailable) {
                    finishUpdate(id, error("请在系统设置中允许此应用安装更新包", "ERR_PERMISSION"));
                }
            });
        }
        return id;
    }

    private void startUpdate(String id, String version) {
        new Thread(() -> {
            try {
                if (version == null) {
                    finishUpdate(id, updates.check());
                    return;
                }
                JSONObject result = updates.prepare(version, percent -> {
                    try { deliverUpdate(id, new JSONObject().put("progress", percent)); }
                    catch (org.json.JSONException ignored) { }
                });
                activity.runOnUiThread(() -> {
                    if (activity.isDestroyed() || activity.isFinishing()) return;
                    try {
                        updates.launchInstaller(result);
                        finishUpdate(id, result);
                    } catch (Exception unavailable) {
                        finishUpdate(id, error("无法打开系统安装器，请从发行页手动安装", "ERR_INSTALL"));
                    }
                });
            } catch (Exception exception) {
                finishUpdate(id, error(exception.getMessage() == null ? "更新检查失败" : exception.getMessage(), "ERR_UPDATE"));
            }
        }, "neu-app-update").start();
    }

    private void finishUpdate(String id, JSONObject payload) {
        updating.set(false);
        deliverUpdate(id, payload);
    }

    private void deliver(String id, JSONObject payload) {
        String script = "window.__neuNativeDeliver(" + JSONObject.quote(id) + "," + payload + ");";
        webView.post(() -> {
            if (!activity.isDestroyed() && !activity.isFinishing()) {
                webView.evaluateJavascript(script, null);
            }
        });
    }

    private void deliverUpdate(String id, JSONObject payload) {
        String script = "window.__neuNativeUpdateDeliver(" + JSONObject.quote(id) + "," + payload + ");";
        webView.post(() -> {
            if (!activity.isDestroyed() && !activity.isFinishing()) webView.evaluateJavascript(script, null);
        });
    }

    private static JSONObject error(String message, String code) {
        try {
            return new JSONObject().put("status", 0).put("error", message).put("code", code);
        } catch (Exception impossible) {
            return new JSONObject();
        }
    }
}
