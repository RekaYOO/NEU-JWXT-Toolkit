package main

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/distribution"
)

func TestReleaseManifest(t *testing.T) {
	const version = "2.5.10"
	dir := t.TempDir()
	targets := map[string]string{
		"windows-desktop": "NEU-JWXT-Toolkit-2.5.10-windows-amd64-go.zip",
		"linux-server":    "NEU-JWXT-Toolkit-2.5.10-linux-amd64-go.tar.gz",
		"android-client":  "NEU-JWXT-Toolkit-2.5.10-android-client-arm64.apk",
		"android-local":   "NEU-JWXT-Toolkit-2.5.10-android-local-arm64.apk",
	}
	expected := map[string]distribution.Asset{}
	for key, name := range targets {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte(key), 0644); err != nil {
			t.Fatal(err)
		}
		a, err := distribution.Describe(path)
		if err != nil {
			t.Fatal(err)
		}
		expected[key] = a
	}
	m := distribution.Manifest{Schema: 1, Version: version, Runtime: "go-web", Assets: map[string]distribution.Asset{
		"windows-amd64": expected["windows-desktop"], "linux-amd64": expected["linux-server"],
	}}
	if err := writeJSON(filepath.Join(dir, distribution.ManifestName), m); err != nil {
		t.Fatal(err)
	}
	args := []string{"--root", dir, "--version", version, "--android-version-code", "2005010"}
	if err := manifest(args); err != nil {
		t.Fatal(err)
	}
	var result struct {
		Assets map[string]distribution.Asset
		Code   int `json:"android_version_code"`
	}
	if err := readJSON(filepath.Join(dir, "release-manifest.json"), &result); err != nil {
		t.Fatal(err)
	}
	if result.Code != 2005010 || len(result.Assets) != len(expected) {
		t.Fatal(result)
	}
	for key, a := range expected {
		if result.Assets[key] != a {
			t.Errorf("wrong asset for %s", key)
		}
	}
	if err := os.WriteFile(filepath.Join(dir, targets["linux-server"]), []byte("changed"), 0644); err != nil {
		t.Fatal(err)
	}
	if manifest(args) == nil {
		t.Fatal("accepted modified release")
	}
}
