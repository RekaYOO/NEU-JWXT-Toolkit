package io.github.rekayoo.neujwxt.local;

import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.ApplicationInfo;

import io.github.rekayoo.neujwxt.shared.AppUpdateManager;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;

final class DebugPlugins {
    private DebugPlugins() { }

    static void stage(Context context) throws IOException {
        if ((context.getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) == 0) return;
        String[] names = context.getAssets().list("debug-plugins");
        if (names == null || names.length == 0) return;
        File directory = new File(context.getFilesDir(), "plugins");
        if (!directory.isDirectory() && !directory.mkdirs()) throw new IOException("无法创建插件目录");
        SharedPreferences staged = context.getSharedPreferences("debug-plugins", Context.MODE_PRIVATE);
        for (String name : names) {
            if (!name.endsWith(".json")) continue;
            File state = new File(directory, name);
            boolean installed = staged.contains(name);
            // Respect explicit uninstall and installations outside the debug catalog.
            if (installed != state.exists()) continue;
            try {
                JSONObject incoming = read(context.getAssets().open("debug-plugins/" + name));
                if (installed && !upgrade(read(new FileInputStream(state)), incoming)) continue;
                String digest = incoming.getJSONObject("release").getString("sha256");
                if (!digest.matches("[a-f0-9]{64}")) continue;
                String bundle = digest + ".zip";
                File target = new File(directory, bundle);
                if (!target.exists()) {
                    try (InputStream input = context.getAssets().open("debug-plugins/" + bundle)) {
                        File temp = new File(directory, "." + bundle + ".tmp");
                        try (FileOutputStream output = new FileOutputStream(temp)) {
                            copy(input, output);
                        }
                        if (!temp.renameTo(target)) throw new IOException("无法写入调试插件");
                    }
                }
                File next = new File(directory, "." + name + ".tmp");
                try (FileOutputStream output = new FileOutputStream(next)) {
                    output.write(incoming.toString().getBytes(StandardCharsets.UTF_8));
                }
                if (!next.renameTo(state)) throw new IOException("无法更新调试插件");
                staged.edit().putBoolean(name, true).apply();
            } catch (JSONException invalidState) {
                // The Go installer rejects malformed installation records independently.
                continue;
            }
        }
    }

    static boolean upgrade(JSONObject current, JSONObject incoming) throws JSONException {
        JSONObject old = current.getJSONObject("release");
        JSONObject next = incoming.getJSONObject("release");
        if (!old.getString("id").equals(next.getString("id"))
                || !AppUpdateManager.newer(next.getString("version"), old.getString("version"))) return false;
        incoming.put("enabled", current.getBoolean("enabled"));
        return true;
    }

    private static JSONObject read(InputStream input) throws IOException, JSONException {
        try (InputStream stream = input) {
            ByteArrayOutputStream bytes = new ByteArrayOutputStream();
            copy(stream, bytes);
            return new JSONObject(bytes.toString("UTF-8"));
        }
    }

    private static void copy(InputStream input, java.io.OutputStream output) throws IOException {
        byte[] buffer = new byte[8192];
        int count;
        while ((count = input.read(buffer)) != -1) output.write(buffer, 0, count);
    }
}
