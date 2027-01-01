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

type libraryReader struct {
	testCampusClient
	beforeResult func()
}

func (client *libraryReader) ReadJSON(ctx context.Context, session *campus.JSONSession, source campus.JSONRead) (map[string]any, error) {
	if source.Path != "/seats" || source.Host != "library.neu.edu.cn" {
		return nil, campus.ErrReadLogin
	}
	if client.beforeResult != nil {
		client.beforeResult()
	}
	return map[string]any{"free": 7, "reader": client.Account()}, ctx.Err()
}

func TestPortablePluginRemotePermissions(t *testing.T) {
	api, _, access, admin := setupSiteAdmin(t, "remote-multi")
	directory := t.TempDir()
	portableFixture(t, directory)
	api.ConfigurePlugins(directory)
	api.accounts.factory = func(account string) (CampusClient, error) {
		return &libraryReader{testCampusClient: testCampusClient{account: account}}, nil
	}
	mux := http.NewServeMux()
	api.Register(mux)
	handler := api.Boundary(mux)
	const business = "/api/plugins/library/business/rooms"
	const manage = "/api/plugins/library/disable"
	if result := requestWithSiteCookies(handler, "POST", business, `{}`, access); result.Code != 401 {
		t.Fatal("site password alone must not permit reading personal data", result.Code)
	}
	for _, account := range []string{"20990002", "20990003"} {
		if err := api.database.AdmitAccount(t.Context(), account, false); err != nil {
			t.Fatal(err)
		}
		credentials, _ := json.Marshal(map[string]string{"username": account, "password": "test-only"})
		response := requestWithSiteCookies(handler, "POST", "/api/login", string(credentials), access)
		member := responseCookie(t, response.Result(), sessionCookie)
		if result := requestWithSiteCookies(handler, "POST", business, `{}`, member); result.Code != 401 {
			t.Fatal("missing site session allowed", result.Code)
		}
		if result := requestWithSiteCookies(handler, "POST", business, `{}`, access, member); result.Code != 200 || !strings.Contains(result.Body.String(), account) {
			t.Fatal("incorrect account", result.Code)
		}
		if result := requestWithSiteCookies(handler, "POST", business, `{"account":"20990001"}`, access, member); result.Code != 422 {
			t.Fatal("accepted account override", result.Code)
		}
		if result := requestWithSiteCookies(handler, "POST", manage, `{}`, access, member); result.Code != 403 {
			t.Fatal("non-admin can manage plugins", result.Code)
		}
	}
	if result := requestWithSiteCookies(handler, "POST", manage, `{}`, access, admin); result.Code != 200 {
		t.Fatal("administrator cannot disable plugin", result.Code)
	}
}

func TestPortableReadDiscardsResultsAfterRevocation(t *testing.T) {
	for _, revoked := range []string{"site", "school", "plugin"} {
		t.Run(revoked, func(t *testing.T) {
			api, _, access, _ := setupSiteAdmin(t, "remote-multi")
			directory := t.TempDir()
			portableFixture(t, directory)
			api.ConfigurePlugins(directory)
			reader := &libraryReader{testCampusClient: testCampusClient{account: "20990002"}}
			api.accounts.factory = func(string) (CampusClient, error) { return reader, nil }
			mux := http.NewServeMux()
			api.Register(mux)
			handler := api.Boundary(mux)
			if err := api.database.AdmitAccount(t.Context(), reader.Account(), false); err != nil {
				t.Fatal(err)
			}
			login := requestWithSiteCookies(handler, "POST", "/api/login", `{"username":"20990002","password":"test-only"}`, access)
			member := responseCookie(t, login.Result(), sessionCookie)
			var called bool
			reader.beforeResult = func() {
				called = true
				var err error
				switch revoked {
				case "site":
					err = api.database.RevokeSiteSession(t.Context(), "access", access.Value)
				case "school":
					err = api.database.RevokeSession(t.Context(), member.Value)
				case "plugin":
					err = api.plugins.Change(t.Context(), "library", "disable", "")
				}
				if err != nil {
					t.Fatal(err)
				}
			}
			result := requestWithSiteCookies(handler, "POST", "/api/plugins/library/business/rooms", `{}`, access, member)
			if !called || result.Code < 400 || strings.Contains(result.Body.String(), "reader") {
				t.Fatal("late response not discarded", result.Code)
			}
		})
	}
}

func portableFixture(t *testing.T, directory string) {
	t.Helper()
	script := []byte("export function create() {}")
	spec := plugins.Manifest{
		ID: "library", HostAPI: plugins.PortableAPI, Version: "0.1.0",
		Tool: plugins.Tool{Title: "图书馆"}, Shortcut: true, ShortcutPage: true, Frontend: "ui/index.js",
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
				return &libraryReader{testCampusClient: testCampusClient{account: account}}, nil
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
			if strings.Contains(legacy.Body.String(), "library") || !strings.Contains(modern.Body.String(), `"shortcut_page":true`) {
				t.Fatal("plugin list does not match the client runtime")
			}
			if api.pluginEnabled(festivalPluginID) != (kind == "mobile") {
				t.Fatal("wrong built-in availability")
			}
			const script = "/api/plugins/library/assets/0.1.0/index.js"
			if asset := apiRequest(handler, "GET", script, "", nil); asset.Code != 401 {
				t.Fatal("unprotected asset", asset.Code)
			}
			if result := apiRequest(handler, "POST", "/api/plugins/library/disable", `{}`, nil); result.Code != 401 {
				t.Fatal("unprotected management", result.Code)
			}
			path := "/api/plugins/library/business/rooms"
			if result := apiRequest(handler, "POST", path, `{}`, nil); result.Code != 401 {
				t.Fatal("unprotected read", result.Code)
			}
			cookie := loginCookie(t, handler, "test-student")
			if asset := apiRequest(handler, "GET", script, "", cookie); asset.Code != 200 {
				t.Fatal("plugin not restored", asset.Code)
			}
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
