package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestPortableStylesheetAssets(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "logo.png"), []byte("test"), 0600); err != nil {
		t.Fatal(err)
	}
	css, err := inlinePluginAssets(dir, []byte("a{background:url(asset:logo.png)}b{background:url(kept.png)}"))
	if err != nil || string(css) != "a{background:url(data:image/png;base64,dGVzdA==)}b{background:url(kept.png)}" {
		t.Fatalf("inline asset: %s (%v)", css, err)
	}
	for _, asset := range []string{"unknown.webp", "../logo.png", "logo.js", "https://example.test/logo.png"} {
		if _, err := inlinePluginAssets(dir, []byte("url(asset:"+asset+")")); err == nil {
			t.Errorf("unexpected asset accepted: %s", asset)
		}
	}
}
