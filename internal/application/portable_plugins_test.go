package application

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/campus"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/plugins"
)

type libraryReader struct{ testCampusClient }

func (client *libraryReader) ReadJSON(ctx context.Context, session *campus.JSONSession, source campus.JSONRead) (map[string]any, error) {
	if source.Path != "/seats" || source.Host != "library.neu.edu.cn" {
		return nil, campus.ErrReadLogin
	}
	return map[string]any{"free": 7}, ctx.Err()
}

func portableFixture(t *testing.T, directory string) {
	t.Helper()
	script := []byte("export function create() {}")
	spec := plugins.Manifest{
		ID: "library", HostAPI: plugins.PortableAPI, Version: "0.1.0",
		Tool: plugins.Tool{Title: "图书馆"}, Shortcut: true, Frontend: "ui/index.js",
		Operations: []string{"rooms"},
		Reads: map[string]campus.JSONRead{
			"rooms": {Host: "library.neu.edu.cn", Login: "/login", Path: "/seats",
				Referer: "/", Fields: map[string]string{"free": "available"}},
		},
		Files: map[string]string{"ui/index.js": fmt.Sprintf("%x", sha256.Sum256(script))},
	}
	manifest, _ := json.Marshal(spec)
	var archive bytes.Buffer
	writer := zip.NewWriter(&archive)
	for name, data := range map[string][]byte{"manifest.json": manifest, spec.Frontend: script} {
		entry, err := writer.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = entry.Write(data); err != nil {
			t.Fatal(err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	release := plugins.Release{ID: spec.ID, HostAPI: spec.HostAPI, Version: spec.Version, Tool: spec.Tool, SHA256: fmt.Sprintf("%x", sha256.Sum256(archive.Bytes()))}
	state, _ := json.Marshal(map[string]any{"release": release, "enabled": true})
	if err := os.WriteFile(filepath.Join(directory, release.SHA256+".zip"), archive.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(directory, "library.json"), state, 0600); err != nil {
		t.Fatal(err)
	}
}

func TestPortablePluginReadsAndLifecycle(t *testing.T) {
	for _, kind := range []string{"mobile", "server"} {
		t.Run(kind, func(t *testing.T) {
			directory := t.TempDir()
			portableFixture(t, directory)
			api, _ := testApplication(t, "local-single")
			api.accounts.factory = func(account string) (CampusClient, error) {
				return &libraryReader{testCampusClient{account: account}}, nil
			}
			if kind == "mobile" {
				api.plugins = plugins.NewPortable(directory)
			} else {
				api.ConfigurePlugins(directory)
			}
			router := http.NewServeMux()
			api.Register(router)
			handler := api.Boundary(router)
			legacy := apiRequest(handler, "GET", "/api/plugins", "", nil)
			modern := apiRequest(handler, "GET", "/api/plugins?host_api=2", "", nil)
			if strings.Contains(legacy.Body.String(), "library") || !strings.Contains(modern.Body.String(), "library") {
				t.Fatal("plugin list does not match the client runtime")
			}
			if api.pluginEnabled(festivalPluginID) != (kind == "mobile") {
				t.Fatal("wrong built-in availability")
			}
			if asset := apiRequest(handler, "GET", "/api/plugins/library/assets/0.1.0/index.js", "", nil); asset.Code != 200 {
				t.Fatal("plugin not restored", asset.Code)
			}
			path := "/api/plugins/library/business/rooms"
			if result := apiRequest(handler, "POST", path, `{}`, nil); result.Code != 401 {
				t.Fatal("unprotected read", result.Code)
			}
			cookie := loginCookie(t, handler, "test-student")
			result := apiRequest(handler, "POST", path, `{}`, cookie)
			if result.Code != 200 || result.Header().Get("Cache-Control") != "no-store" || !strings.Contains(result.Body.String(), `"free":7`) {
				t.Fatal(result.Code, result.Body.String())
			}
			if result := apiRequest(handler, "POST", path, `{"url":"https://invalid.test"}`, cookie); result.Code != 422 {
				t.Fatal("accepted runtime parameters", result.Code)
			}
			for _, target := range []string{strings.Replace(path, "/api/", "/api/offline/", 1), path + "-extra"} {
				if result := apiRequest(handler, "POST", target, `{}`, cookie); result.Code != 404 {
					t.Fatal(target, result.Code)
				}
			}
			if result := apiRequest(handler, "POST", "/api/plugins/library/disable", `{}`, cookie); result.Code != 200 {
				t.Fatal("disable failed", result.Code)
			}
			if result := apiRequest(handler, "POST", path, `{}`, cookie); result.Code != 404 {
				t.Fatal("disabled read", result.Code)
			}
		})
	}
}
