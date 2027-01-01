package io.github.rekayoo.neujwxt.local;

import org.json.JSONObject;
import org.junit.Test;

import static org.junit.Assert.*;

public class DebugPluginsTest {
    private JSONObject install(String id, String version, boolean enabled) throws Exception {
        return new JSONObject().put("enabled", enabled).put("release",
            new JSONObject().put("id", id).put("version", version));
    }

    @Test public void upgradeRespectsVersionAndDisabledState() throws Exception {
        JSONObject current = install("library", "0.1.0", false);
        JSONObject next = install("library", "0.1.1", true);
        assertTrue(DebugPlugins.upgrade(current, next));
        assertFalse(next.getBoolean("enabled"));
        assertFalse(DebugPlugins.upgrade(next, current));
        assertFalse(DebugPlugins.upgrade(next, next));
        assertFalse(DebugPlugins.upgrade(current, install("other", "0.1.1", true)));
    }
}
