package application

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/campus"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/plugins"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

func packagedPlugin(t *testing.T, id, variable string) string {
	t.Helper()
	location := os.Getenv(variable)
	if location == "" {
		t.Skipf("set %s to the packaged plugin directory", variable)
	}
	catalog, err := os.ReadFile(filepath.Join(location, "plugin-catalog-v1.json"))
	var releases []plugins.Release
	if err != nil || json.Unmarshal(catalog, &releases) != nil || len(releases) != 1 || releases[0].ID != id {
		t.Fatal("invalid plugin catalog", err)
	}
	release := releases[0]
	bundle, err := os.ReadFile(filepath.Join(location, release.ID+"-"+release.Version+".zip"))
	if err != nil {
		t.Fatal(err)
	}
	directory := t.TempDir()
	if err := os.WriteFile(filepath.Join(directory, release.SHA256+".zip"), bundle, 0600); err != nil {
		t.Fatal(err)
	}
	state, err := json.Marshal(map[string]any{"release": release, "enabled": true})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(directory, release.ID+".json"), state, 0600); err != nil {
		t.Fatal(err)
	}
	return directory
}

func TestExamplePluginBusinessBoundary(t *testing.T) {
	directory := packagedPlugin(t, "example-export", "NEU_QA_EXAMPLE_PLUGIN_DIR")
	api, _ := testApplication(t, "local-single")
	api.ConfigurePlugins(directory)
	router := http.NewServeMux()
	api.Register(router)
	handler := api.Boundary(router)
	path := "/api/plugins/example-export/business/"
	if result := apiRequest(handler, "POST", path+"preview", `{}`, nil); result.Code != 401 {
		t.Fatal(result.Code, result.Body.String())
	}
	cookie := loginCookie(t, handler, "test-student")
	if result := apiRequest(handler, "POST", path+"preview", `{}`, cookie); result.Code != 200 || !strings.Contains(result.Body.String(), "虚构同学") {
		t.Fatal(result.Code, result.Body.String())
	}
	for _, target := range []string{path + "refresh", path + "describe", path + "settings-write", "/api/plugins/example-export/run/preview", "/api/cache/refresh/example-export", "/api/offline/plugins/example-export/business/preview"} {
		if result := apiRequest(handler, "POST", target, `{}`, cookie); result.Code != 404 {
			t.Fatalf("%s: %d %s", target, result.Code, result.Body.String())
		}
	}
	if result := apiRequest(handler, "POST", "/api/plugins/example-export/disable", `{}`, cookie); result.Code != 200 {
		t.Fatal(result.Code, result.Body.String())
	}
	if result := apiRequest(handler, "POST", path+"preview", `{}`, cookie); result.Code != 404 {
		t.Fatal(result.Code, result.Body.String())
	}
}

type ecodeTestReader struct {
	testCampusClient
	reads int
}

func (reader *ecodeTestReader) CurrentEcode(context.Context) (campus.Ecode, error) {
	reader.reads++
	return campus.Ecode{Code: "example-" + reader.account}, nil
}

func TestEcodeCapabilityScope(t *testing.T) {
	api, _ := testApplication(t, "local-single")
	frame := plugins.Frame{Name: "ecode.read"}
	for _, test := range []struct {
		id      string
		offline bool
		data    json.RawMessage
	}{
		{"example-export", false, nil},
		{"ecode", true, nil},
		{"ecode", false, json.RawMessage(`{"account":"other"}`)},
	} {
		frame.Data = test.data
		call := api.pluginBusinessCalls(&plugins.Package{Manifest: plugins.Manifest{ID: test.id}}, store.Session{}, test.offline)
		if reply := call(context.Background(), frame); reply.Code != "CAPABILITY_DENIED" || len(reply.Data) > 0 {
			t.Fatal("unexpected capability grant")
		}
	}
	remote, _ := testApplication(t, "remote-single")
	call := remote.pluginBusinessCalls(&plugins.Package{Manifest: plugins.Manifest{ID: "ecode"}}, store.Session{}, false)
	if call(context.Background(), plugins.Frame{Name: "ecode.read"}).Code != "CAPABILITY_DENIED" {
		t.Fatal("unexpected remote access")
	}
}

func TestEcodePackagedPlugin(t *testing.T) {
	directory := packagedPlugin(t, "ecode", "NEU_QA_ECODE_PLUGIN_DIR")
	api, _ := testApplication(t, "local-single")
	reader := &ecodeTestReader{testCampusClient: testCampusClient{account: "student"}}
	api.accounts.factory = func(string) (CampusClient, error) { return reader, nil }
	api.ConfigurePlugins(directory)
	router := http.NewServeMux()
	api.Register(router)
	handler := api.Boundary(router)
	const path = "/api/plugins/ecode/business/current"
	if response := apiRequest(handler, "POST", path, `{}`, nil); response.Code != 401 {
		t.Fatal(response.Code)
	}
	cookie := loginCookie(t, handler, "student")
	for _, target := range []string{"/api/offline/plugins/ecode/business/current", "/api/plugins/ecode/business/describe", "/api/plugins/ecode/business/pay"} {
		if response := apiRequest(handler, "POST", target, `{}`, cookie); response.Code != 404 {
			t.Fatal(target, response.Code)
		}
	}
	if response := apiRequest(handler, "POST", path, `{"account":"other"}`, cookie); response.Code == 200 || reader.reads != 0 {
		t.Fatal("unexpected caller-supplied identity")
	}
	response := apiRequest(handler, "POST", path, `{}`, cookie)
	if response.Code != 200 || response.Header().Get("Cache-Control") != "no-store" || !strings.Contains(response.Body.String(), `"value":"example-student"`) || reader.reads != 1 {
		t.Fatal("failed to return current code", response.Code)
	}
	if response := apiRequest(handler, "POST", "/api/plugins/ecode/disable", `{}`, cookie); response.Code != 200 {
		t.Fatal(response.Code)
	}
	if response := apiRequest(handler, "POST", path, `{}`, cookie); response.Code != 404 || reader.reads != 1 {
		t.Fatal("disabled plugin remained accessible")
	}
}
