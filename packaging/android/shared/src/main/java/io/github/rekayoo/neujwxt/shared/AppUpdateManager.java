package io.github.rekayoo.neujwxt.shared;

import android.content.Intent;
import android.content.pm.PackageInfo;
import android.net.Uri;
import android.os.Build;

import androidx.core.content.FileProvider;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.Locale;
import java.util.function.IntConsumer;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Official GitHub-only Android update checker and installer. */
public final class AppUpdateManager {
    static final String REPOSITORY = "RekaYOO/NEU-JWXT-Toolkit";
    private static final String API = "https://api.github.com/repos/" + REPOSITORY + "/releases/latest";
    private static final String RELEASES = "https://github.com/" + REPOSITORY + "/releases/";
    private static final String MANIFEST = "release-manifest.json";
    private static final long MAX_BYTES = 1024L * 1024L * 1024L;
    private static final Object DOWNLOAD_LOCK = new Object();
    private final BaseShellActivity activity;

    public AppUpdateManager(BaseShellActivity activity) { this.activity = activity; }

    public JSONObject check() throws Exception {
        String packageName = activity.getPackageName();
        PackageInfo info = activity.getPackageManager().getPackageInfo(packageName, 0);
        String current = info.versionName == null ? "0.0.0" : info.versionName;
        long currentCode = Build.VERSION.SDK_INT >= 28 ? info.getLongVersionCode() : info.versionCode;
        if (!isSupportedPackage(packageName)) {
            return new JSONObject().put("current_version", current).put("supported", false).put("available", false);
        }
        JSONObject release = requestJson(open(API));
        String tag = release.optString("tag_name");
        if (!tag.startsWith("v") || !isSemVer(tag.substring(1)) || release.optBoolean("draft") || release.optBoolean("prerelease")) {
            throw new IOException("未找到正式发行版本");
        }
        JSONObject metadata = asset(release, MANIFEST);
        return validate(release, requestJson(openAsset(metadata.getString("browser_download_url"), metadata.optLong("id"))),
            packageName, current, currentCode);
    }

    static JSONObject validate(JSONObject release, JSONObject manifest, String packageName, String current, long currentCode) throws Exception {
        String latest = manifest.optString("version");
        String tag = "v" + latest;
        long latestCode = manifest.optLong("android_version_code");
        if (!isSupportedPackage(packageName) || manifest.optInt("schema_version") != 1 || !isSemVer(latest)
            || !REPOSITORY.equals(manifest.optString("repository")) || !tag.equals(release.optString("tag_name"))
            || !tag.equals(manifest.optString("tag")) || latestCode < 1) {
            throw new IOException("应用更新清单与正式发行不一致");
        }
        String key = packageName.endsWith(".local") ? "android-local" : "android-client";
        JSONObject entry = manifest.getJSONObject("assets").optJSONObject(key);
        String name = "NEU-JWXT-Toolkit-" + latest + "-" + key + "-arm64.apk";
        JSONObject remote = asset(release, name);
        if (entry == null || !name.equals(entry.optString("name")) || remote.getLong("size") != entry.optLong("size")
            || !entry.optString("sha256").matches("[0-9a-f]{64}")) {
            throw new IOException("APK 名称、大小或摘要与发行清单不符");
        }
        return new JSONObject().put("current_version", current).put("current_version_code", currentCode)
            .put("supported", true).put("latest_version", latest).put("latest_version_code", latestCode)
            .put("available", newer(latest, current) && latestCode > currentCode)
            .put("release_url", RELEASES + "tag/" + tag).put("asset_name", name)
            .put("download_url", remote.getString("browser_download_url")).put("asset_id", remote.optLong("id"))
            .put("size", remote.getLong("size")).put("sha256", entry.getString("sha256"));
    }

    private static JSONObject asset(JSONObject release, String name) throws Exception {
        JSONArray assets = release.getJSONArray("assets");
        String expected = RELEASES + "download/" + release.getString("tag_name") + "/" + name;
        JSONObject found = null;
        for (int i = 0; i < assets.length(); i++) {
            JSONObject item = assets.getJSONObject(i);
            if (!name.equals(item.optString("name"))) continue;
            if (found != null || !expected.equals(item.optString("browser_download_url"))
                || item.optLong("size") <= 0 || item.optLong("size") > MAX_BYTES) {
                throw new IOException("发行附件地址或大小无效");
            }
            found = item;
        }
        if (found == null) throw new IOException("当前版本缺少应用更新附件");
        return found;
    }

    public JSONObject prepare(String version, IntConsumer progress) throws Exception {
        JSONObject metadata = check();
        if (!metadata.optBoolean("available") || !metadata.optString("latest_version").equals(version)) {
            throw new IOException("可用版本已变化，请重新检查更新");
        }
        synchronized (DOWNLOAD_LOCK) {
            File target = apk(metadata);
            File directory = target.getParentFile();
            if (!directory.isDirectory() && !directory.mkdirs()) throw new IOException("无法创建更新目录");
            if (!verified(target, metadata)) {
                File temporary = new File(target.getPath() + ".part");
                try {
                    download(metadata, temporary, progress);
                    if (!verified(temporary, metadata)) throw new IOException("APK 校验失败");
                    if (!temporary.renameTo(target)) throw new IOException("无法保存 APK");
                } finally {
                    if (temporary.exists()) temporary.delete();
                }
            }
        }
        return metadata.put("downloaded", true);
    }

    static boolean verified(File file, JSONObject metadata) throws Exception {
        return file.isFile() && file.length() == metadata.getLong("size") && metadata.getString("sha256").equals(sha256(file));
    }

    private File apk(JSONObject metadata) throws Exception {
        return new File(new File(activity.getCacheDir(), "updates"), safeName(metadata.getString("asset_name")));
    }

    public void launchInstaller(JSONObject metadata) throws Exception {
        Uri uri = FileProvider.getUriForFile(activity, activity.getPackageName() + ".fileprovider", apk(metadata));
        Intent intent = new Intent(Intent.ACTION_VIEW)
            .setDataAndType(uri, "application/vnd.android.package-archive")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
        activity.startActivity(intent);
    }

    static boolean isSupportedPackage(String name) {
        return "io.github.rekayoo.neujwxt.client".equals(name)
            || "io.github.rekayoo.neujwxt.local".equals(name);
    }

    private static HttpURLConnection openAsset(String direct, long id) throws IOException {
        try {
            return open(direct);
        } catch (IOException failure) {
            if (id <= 0) throw failure;
            return open("https://api.github.com/repos/" + REPOSITORY + "/releases/assets/" + id + "?download=1");
        }
    }

    private static HttpURLConnection open(String source) throws IOException {
        URL url = new URL(source);
        for (int i = 0; i <= 5; i++) {
            if (!"https".equals(url.getProtocol()) || !allowedHost(url.getHost()) || url.getPort() != -1 || url.getUserInfo() != null) {
                throw new IOException("不允许的更新地址");
            }
            HttpURLConnection connection = (HttpURLConnection) url.openConnection();
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(12000);
            connection.setReadTimeout(30000);
            connection.setRequestProperty("User-Agent", "NEU-JWXT-Toolkit-Android");
            connection.setRequestProperty("Accept", source.equals(API) ? "application/vnd.github+json" : "application/octet-stream");
            try {
                int code = connection.getResponseCode();
                if (code == 200) return connection;
                String redirect = connection.getHeaderField("Location");
                if (code < 300 || code >= 400 || redirect == null) throw new IOException("GitHub Release 暂不可用");
                url = new URL(url, redirect);
            } catch (Exception failure) {
                connection.disconnect();
                throw failure;
            }
            connection.disconnect();
        }
        throw new IOException("更新请求重定向过多");
    }

    private static JSONObject requestJson(HttpURLConnection connection) throws Exception {
        try (java.io.InputStream input = connection.getInputStream(); java.io.ByteArrayOutputStream output = new java.io.ByteArrayOutputStream()) {
            byte[] buffer = new byte[65536];
            int count;
            while ((count = input.read(buffer)) != -1) {
                if (output.size() + count > 4 * 1024 * 1024) throw new IOException("更新清单过大");
                output.write(buffer, 0, count);
            }
            return new JSONObject(output.toString("UTF-8"));
        } finally { connection.disconnect(); }
    }

    private static void download(JSONObject metadata, File target, IntConsumer progress) throws Exception {
        long size = metadata.getLong("size");
        HttpURLConnection connection = openAsset(metadata.getString("download_url"), metadata.optLong("asset_id"));
        try (java.io.InputStream input = connection.getInputStream(); FileOutputStream output = new FileOutputStream(target)) {
            byte[] buffer = new byte[65536];
            int count;
            long total = 0;
            int percent = -1;
            while ((count = input.read(buffer)) != -1) {
                total += count;
                if (total > size) throw new IOException("APK 文件过大");
                output.write(buffer, 0, count);
                int next = (int) (total * 100 / size);
                if (next != percent) {
                    percent = next;
                    progress.accept(next);
                }
            }
        } finally { connection.disconnect(); }
    }

    private static String sha256(File file) throws Exception {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        try (FileInputStream input = new FileInputStream(file)) { byte[] buffer = new byte[65536]; int count; while ((count = input.read(buffer)) != -1) digest.update(buffer, 0, count); }
        StringBuilder result = new StringBuilder(); for (byte value : digest.digest()) result.append(String.format(Locale.ROOT, "%02x", value)); return result.toString();
    }

    private static String safeName(String value) { return value.replaceAll("[^A-Za-z0-9._-]", "_"); }

    private static boolean allowedHost(String host) {
        return "api.github.com".equalsIgnoreCase(host)
            || "github.com".equalsIgnoreCase(host)
            || "release-assets.githubusercontent.com".equalsIgnoreCase(host)
            || "objects.githubusercontent.com".equalsIgnoreCase(host);
    }

    private static boolean isSemVer(String value) {
        return Pattern.matches("^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)(?:-[0-9A-Za-z.-]+)?(?:\\+[0-9A-Za-z.-]+)?$", value);
    }

    private static boolean newer(String remote, String current) {
        return compareVersions(remote, current) > 0;
    }

    private static int compareVersions(String left, String right) {
        try {
            if (!isSemVer(left) || !isSemVer(right)) return Integer.MIN_VALUE;
            Matcher a = Pattern.compile("^(\\d+)\\.(\\d+)\\.(\\d+)(?:-([^+]+))?(?:\\+.*)?$").matcher(left);
            Matcher b = Pattern.compile("^(\\d+)\\.(\\d+)\\.(\\d+)(?:-([^+]+))?(?:\\+.*)?$").matcher(right);
            if (!a.matches() || !b.matches()) return Integer.MIN_VALUE;
            for (int i = 1; i <= 3; i++) {
                int result = Integer.compare(Long.parseLong(a.group(i)) > Integer.MAX_VALUE ? Integer.MAX_VALUE : Integer.parseInt(a.group(i)),
                    Long.parseLong(b.group(i)) > Integer.MAX_VALUE ? Integer.MAX_VALUE : Integer.parseInt(b.group(i)));
                if (result != 0) return result;
            }
            String[] ap = a.group(4) == null ? new String[0] : a.group(4).split("\\.");
            String[] bp = b.group(4) == null ? new String[0] : b.group(4).split("\\.");
            if (ap.length == 0 && bp.length == 0) return 0;
            if (ap.length == 0) return 1;
            if (bp.length == 0) return -1;
            for (int i = 0; i < Math.min(ap.length, bp.length); i++) {
                String x = ap[i], y = bp[i];
                boolean xn = x.matches("0|[1-9][0-9]*"), yn = y.matches("0|[1-9][0-9]*");
                if (xn && yn) { int result = Integer.compare(Integer.parseInt(x), Integer.parseInt(y)); if (result != 0) return result; }
                else if (xn != yn) return xn ? -1 : 1;
                else { int result = x.compareTo(y); if (result != 0) return result; }
            }
            return Integer.compare(ap.length, bp.length);
        } catch (Exception ignored) { return Integer.MIN_VALUE; }
    }
}
