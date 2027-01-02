package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/plugins"
)

func writePluginSource(t *testing.T, directory, id string) {
	t.Helper()
	root := filepath.Join("plugins", directory)
	if err := os.MkdirAll(root, 0755); err != nil {
		t.Fatal(err)
	}
	manifest := map[string]any{
		"id": id, "host_api": plugins.PortableAPI, "frontend": "ui/index.js",
		"export_tool": plugins.Tool{Title: "Sample"}, "operations": []string{"rooms"},
		"reads": map[string]any{"rooms": map[string]any{
			"host": "library.neu.edu.cn", "login": "/login", "path": "/rooms", "referer": "/",
			"fields": map[string]string{"free": "available"},
		}},
	}
	if err := writeJSON(filepath.Join(root, "manifest.json"), manifest); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "index.js"), []byte("export function create() {}"), 0644); err != nil {
		t.Fatal(err)
	}
}

func TestPluginReleaseByManifestID(t *testing.T) {
	t.Chdir(t.TempDir())
	writePluginSource(t, "folder_one", "library")
	writePluginSource(t, "folder_two", "schedule-tool")
	build := func(id, version, output, previous string) error {
		args := []string{"--id", id, "--version", version, "--output", output}
		if previous != "" {
			args = append(args, "--previous", filepath.Join(previous, "plugin-catalog-v1.json"))
		}
		return plugin(args)
	}
	if err := build("library", "1.0.0", "first", ""); err != nil {
		t.Fatal(err)
	}
	if err := build("schedule-tool", "1.0.0", "second", "first"); err != nil {
		t.Fatal(err)
	}
	if err := build("library", "1.0.1", "third", "second"); err != nil {
		t.Fatal(err)
	}
	var releases []plugins.Release
	if err := readJSON("third/plugin-catalog-v1.json", &releases); err != nil || len(releases) != 3 ||
		releases[0].ID != "library" || releases[1].ID != "schedule-tool" || releases[2].Version != "1.0.1" {
		t.Fatal("catalog lost a previous plugin or version", err)
	}
	for i, dir := range []string{"first", "second", "third"} {
		release := releases[i]
		bundle, err := os.ReadFile(filepath.Join(dir, release.ID+"-"+release.Version+".zip"))
		if err != nil || plugins.VerifyBundle(bundle, release) != nil {
			t.Fatal("catalog and ZIP do not match", dir, err)
		}
	}
	if err := build("library", "1.0.0", "failed", "third"); err == nil {
		t.Fatal("reused a published version")
	}
	if err := build("library", "1.0.2", "failed", "missing"); err == nil {
		t.Fatal("silently replaced a missing catalog")
	}
	if err := writeJSON("third/plugin-catalog-v1.json", []json.RawMessage{json.RawMessage(`{}`)}); err != nil {
		t.Fatal(err)
	}
	if err := build("library", "1.0.2", "failed", "third"); err == nil {
		t.Fatal("published an invalid prior catalog")
	}
	writePluginSource(t, "duplicate", "library")
	for _, id := range []string{"", "library", "unknown", "../folder_one", "folder_one"} {
		if err := build(id, "1.0.2", "failed", ""); err == nil {
			t.Fatalf("accepted ambiguous or invalid selection %q", id)
		}
	}
}
