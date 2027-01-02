package plugins

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/campus"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/plugins/festival_activities/festivalgo"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (roundTrip roundTripFunc) RoundTrip(request *http.Request) (*http.Response, error) {
	return roundTrip(request)
}

func TestPackagedPluginLifecycle(t *testing.T) {
	dir := os.Getenv("NEU_QA_PLUGIN_DIR")
	if dir == "" {
		t.Skip("set NEU_QA_PLUGIN_DIR to a release build directory")
	}
	catalog, err := os.ReadFile(filepath.Join(dir, "plugin-catalog-v1.json"))
	if err != nil {
		t.Fatal(err)
	}
	releases, err := ParseCatalog(catalog)
	if err != nil || len(releases) == 0 {
		t.Fatal("missing new catalog entry", err)
	}
	// The packager appends one release to the existing catalog.
	release := releases[len(releases)-1]
	name := release.ID + "-" + release.Version + ".zip"
	bundle, err := os.ReadFile(filepath.Join(dir, name))
	if err != nil {
		t.Fatal(err)
	}
	for _, mobile := range []bool{false, true} {
		root := t.TempDir()
		open := func() *Manager {
			if mobile {
				return NewPortable(root)
			}
			return New(root, Check)
		}
		manager := open()
		downloads := 0
		manager.client.Transport = roundTripFunc(func(request *http.Request) (*http.Response, error) {
			var body []byte
			switch request.URL.String() {
			case releaseBase + "plugins-v1/plugin-catalog-v1.json":
				body = catalog
			case releaseBase + "plugin-" + release.ID + "-v" + release.Version + "/" + name:
				downloads++
				body = bundle
			default:
				t.Fatal("unexpected download path")
			}
			return &http.Response{StatusCode: 200, Body: io.NopCloser(bytes.NewReader(body)), ContentLength: int64(len(body))}, nil
		})
		if _, err := manager.Catalog(t.Context()); err != nil || downloads != 0 || len(manager.List()) != 0 {
			t.Fatal("catalog browsing must leave the installation empty", err)
		}
		err := manager.Change(t.Context(), release.ID, "install", release.Version)
		if mobile && release.HostAPI == HostAPI {
			if err == nil || downloads != 0 || len(manager.List()) != 0 {
				t.Fatal("portable host accepted a worker package")
			}
			continue
		}
		if err != nil || downloads != 1 || manager.Active(release.ID) == nil {
			t.Fatal("install failed", err)
		}
		if release.ID == "festival-activities" {
			checkFestivalArchive(t, manager.Active(release.ID))
		}
		for _, action := range []string{"disable", "enable", "uninstall"} {
			if err := manager.Change(t.Context(), release.ID, action, ""); err != nil {
				t.Fatal(action, err)
			}
			manager = open()
			if (manager.Active(release.ID) != nil) != (action == "enable") || (len(manager.List()) == 0) != (action == "uninstall") {
				t.Fatal("unexpected state after restart", action)
			}
		}
	}
}

func TestPackagedFestivalWorker(t *testing.T) {
	location := os.Getenv("NEU_QA_PLUGIN_BUNDLE")
	if location == "" {
		t.Skip("set NEU_QA_PLUGIN_BUNDLE to a packaged festival ZIP")
	}
	archive, err := os.ReadFile(location)
	if err != nil {
		t.Fatal(err)
	}
	manager := New(t.TempDir(), Check)
	version := os.Getenv("NEU_QA_PLUGIN_VERSION")
	if version == "" {
		version = "1.0.0"
	}
	release := Release{ID: "festival-activities", Version: version, HostAPI: HostAPI, SHA256: digest(archive),
		Tool: Tool{Title: "四节活动", Description: "查看参加记录、按日期批量导出证书", Offline: "festival-activities"}}
	catalog, _ := json.Marshal([]Release{release})
	manager.client.Transport = roundTripFunc(func(request *http.Request) (*http.Response, error) {
		body := catalog
		if strings.HasSuffix(request.URL.Path, ".zip") {
			body = archive
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(bytes.NewReader(body)), ContentLength: int64(len(body))}, nil
	})
	if err := manager.Change(t.Context(), release.ID, "install", version); err != nil {
		t.Fatal(err)
	}
	checkFestivalArchive(t, manager.Active(release.ID))
}

func checkFestivalArchive(t *testing.T, plugin *Package) {
	t.Helper()
	var output festivalgo.ArchiveResult
	var streamed bytes.Buffer
	date, _ := time.Parse("2006-01-02", "2025-04-20")
	err := plugin.InvokeStream(t.Context(), "archive", festivalgo.ArchiveInput{Start: date, End: date, Mode: "direct"}, &output, func(_ context.Context, frame Frame) Frame {
		var result any
		switch frame.Name {
		case "cxcy.read":
			var request campus.ServiceRequest
			if err := json.Unmarshal(frame.Data, &request); err != nil {
				t.Fatal(err)
			}
			switch {
			case strings.HasPrefix(request.Path, "/popscience/comp/ucenter/"):
				result = []byte(`<div class="list_item"><a href="../../front/comp/info?id=1">activity</a><img src="/static/uploads/res/popsciencecert/1.png"></div>`)
			case strings.Contains(request.Path, "/comp/front/"):
				result = []byte(`<h1>测试活动</h1><div>活动时间：2025-04-20</div>`)
			default:
				result = []byte(`<html><body>暂无记录</body></html>`)
			}
		case "cxcy.image":
			var image festivalgo.ImageRequest
			if err := json.Unmarshal(frame.Data, &image); err != nil {
				t.Fatal(err)
			}
			result = campus.ServiceFile{ContentType: "image/png", URL: image.URL, Body: []byte("\x89PNG\r\n\x1a\nsynthetic")}
		default:
			t.Fatalf("unexpected callback %q", frame.Name)
		}
		payload, _ := json.Marshal(result)
		return Frame{Data: payload}
	}, &streamed)
	if err != nil || output.Succeeded != 1 || output.Code != "" {
		t.Fatalf("archive failed: %+v %v", output, err)
	}
	reader, err := zip.NewReader(bytes.NewReader(streamed.Bytes()), int64(streamed.Len()))
	if err != nil || len(reader.File) != 1 || reader.File[0].Name != "2025-04-20_科普节_测试活动.png" {
		t.Fatalf("unexpected archive: %v", err)
	}
}

func fixture(t *testing.T, version string) (Release, []byte) {
	t.Helper()
	files := map[string][]byte{"ui/index.js": []byte("export function create() {}"), "bin/worker": []byte("fixture")}
	manifest := Manifest{ID: "sample", Version: version, HostAPI: HostAPI, Tool: Tool{Title: "Sample"}, Frontend: "ui/index.js",
		Backends: map[string]string{runtime.GOOS + "-" + runtime.GOARCH: "bin/worker"}, Files: map[string]string{}}
	for name, data := range files {
		manifest.Files[name] = digest(data)
	}
	files["manifest.json"], _ = json.Marshal(manifest)
	var buffer bytes.Buffer
	archive := zip.NewWriter(&buffer)
	for name, data := range files {
		entry, err := archive.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := entry.Write(data); err != nil {
			t.Fatal(err)
		}
	}
	if err := archive.Close(); err != nil {
		t.Fatal(err)
	}
	return Release{ID: manifest.ID, Version: version, HostAPI: HostAPI, Tool: manifest.Tool, SHA256: digest(buffer.Bytes())}, buffer.Bytes()
}

func TestOfficialCatalogInstallUpdateAndRevoke(t *testing.T) {
	first, bundle := fixture(t, "1.0.0")
	second, later := fixture(t, "2.0.0")
	corrupt, _ := fixture(t, "3.0.0")
	incompatible, _ := fixture(t, "4.0.0")
	incompatible.HostAPI++
	payload, _ := json.Marshal([]Release{first, second, corrupt, incompatible})
	root := filepath.Join(t.TempDir(), "plugins")
	manager := New(root, func(_ context.Context, plugin *Package) error {
		if plugin.Version == "2.0.0" {
			return errors.New("self-check failed")
		}
		return nil
	})
	manager.client.Transport = roundTripFunc(func(request *http.Request) (*http.Response, error) {
		body := payload
		switch {
		case strings.HasSuffix(request.URL.Path, "sample-1.0.0.zip"):
			body = bundle
		case strings.HasSuffix(request.URL.Path, "sample-2.0.0.zip"):
			body = later
		case strings.HasSuffix(request.URL.Path, "sample-3.0.0.zip"):
			body = bundle
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(bytes.NewReader(body)), ContentLength: int64(len(body))}, nil
	})
	ctx := t.Context()
	if err := manager.Change(ctx, "sample", "install", "1.0.0"); err != nil {
		t.Fatal(err)
	}
	active := manager.Active("sample")
	lease, release := active.Context(ctx)
	defer release()
	if err := manager.Change(ctx, "sample", "update", "2.0.0"); err == nil || manager.Active("sample") != active {
		t.Fatal("failed update replaced active plugin")
	}
	for _, version := range []string{"3.0.0", "4.0.0"} {
		if err := manager.Change(ctx, "sample", "update", version); err == nil || manager.Active("sample") != active {
			t.Fatalf("invalid update %s replaced active plugin", version)
		}
	}
	if _, err := ParseCatalog([]byte(`{"payload":"old-envelope"}`)); err == nil {
		t.Fatal("non-array catalog accepted")
	}
	if err := manager.Change(ctx, "sample", "disable", ""); err != nil {
		t.Fatal(err)
	}
	<-lease.Done()
	if restored := New(root, nil); len(restored.List()) != 1 || restored.Active("sample") != nil {
		t.Fatal("disabled state was not preserved")
	}
	if err := manager.Change(ctx, "sample", "enable", ""); err != nil {
		t.Fatal(err)
	}
	if err := manager.Change(ctx, "sample", "uninstall", ""); err != nil {
		t.Fatal(err)
	}
	if restored := New(root, nil); len(restored.List()) != 0 {
		t.Fatal("uninstalled package was restored")
	}
}
