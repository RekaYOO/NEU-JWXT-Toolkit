package application

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/plugins"
)

func TestExamplePluginBusinessBoundary(t *testing.T) {
	location := os.Getenv("NEU_QA_EXAMPLE_PLUGIN_DIR")
	if location == "" {
		t.Skip("set NEU_QA_EXAMPLE_PLUGIN_DIR to a packaged example")
	}
	catalog, err := os.ReadFile(filepath.Join(location, "plugin-catalog-v1.json"))
	var releases []plugins.Release
	if err != nil || json.Unmarshal(catalog, &releases) != nil || len(releases) != 1 || releases[0].ID != "example-export" {
		t.Fatal("invalid example plugin catalog", err)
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
