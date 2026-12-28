package io.github.rekayoo.neujwxt.shared;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;

import static org.junit.Assert.*;

public class AppUpdateManagerTest {
    private static final String CLIENT = "io.github.rekayoo.neujwxt.client";
    private static final String LOCAL = "io.github.rekayoo.neujwxt.local";
    private static final String HASH = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    @Rule public TemporaryFolder files = new TemporaryFolder();

    private static JSONObject asset(String flavor) throws Exception {
        String name = "NEU-JWXT-Toolkit-3.0.0-android-" + flavor + "-arm64.apk";
        return new JSONObject().put("name", name).put("size", 3).put("sha256", HASH)
            .put("browser_download_url", "https://github.com/" + AppUpdateManager.REPOSITORY + "/releases/download/v3.0.0/" + name);
    }

    private static JSONObject release() throws Exception {
        return new JSONObject().put("tag_name", "v3.0.0").put("assets", new JSONArray().put(asset("local")).put(asset("client")));
    }

    private static JSONObject manifest() throws Exception {
        return new JSONObject().put("schema_version", 1).put("version", "3.0.0").put("tag", "v3.0.0")
            .put("repository", AppUpdateManager.REPOSITORY).put("android_version_code", 3000000)
            .put("assets", new JSONObject().put("android-local", asset("local")).put("android-client", asset("client")));
    }

    @Test public void eachPackageNeedsBothANewerVersionAndCode() throws Exception {
        for (String id : new String[]{LOCAL, CLIENT}) {
            JSONObject value = AppUpdateManager.validate(release(), manifest(), id, "2.9.9", 2999999);
            assertTrue(value.getBoolean("available"));
            assertTrue(value.getString("asset_name").endsWith(id.substring(id.lastIndexOf('.') + 1) + "-arm64.apk"));
            assertFalse(AppUpdateManager.validate(release(), manifest(), id, "2.9.9", 3000000).getBoolean("available"));
            assertFalse(AppUpdateManager.validate(release(), manifest(), id, "3.0.0", 2999999).getBoolean("available"));
        }
    }

    @Test public void refusesAnotherSourceOrAmbiguousPackage() throws Exception {
        JSONObject release = release();
        JSONArray assets = release.getJSONArray("assets");
        assets.getJSONObject(0).put("browser_download_url", "https://github.com/other/project/file.apk");
        assertThrows(java.io.IOException.class, () -> AppUpdateManager.validate(release, manifest(), LOCAL, "1.0.0", 1));
        assets.put(asset("client"));
        assertThrows(java.io.IOException.class, () -> AppUpdateManager.validate(release, manifest(), CLIENT, "1.0.0", 1));
        JSONObject invalid = manifest();
        invalid.getJSONObject("assets").getJSONObject("android-client").put("size", 4);
        assertThrows(java.io.IOException.class, () -> AppUpdateManager.validate(release(), invalid, CLIENT, "1.0.0", 1));
    }

    @Test public void reuseRequiresMatchingSizeAndDigest() throws Exception {
        File apk = files.newFile();
        JSONObject metadata = asset("client");
        for (String body : new String[]{"abc", "xyz", "ab"}) {
            try (FileOutputStream stream = new FileOutputStream(apk)) {
                stream.write(body.getBytes(StandardCharsets.UTF_8));
            }
            assertEquals(body.equals("abc"), AppUpdateManager.verified(apk, metadata));
        }
    }
}
