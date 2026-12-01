package application

import (
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestServerUpdateQueueAndRestart(t *testing.T) {
	api, handler, access, admin := setupSiteAdmin(t, "remote-multi")
	api.version = "2.4.4"
	directory := t.TempDir()
	api.serverUpdater = &systemdUpdater{socket: filepath.Join(directory, "update.sock"), result: filepath.Join(directory, "result.json")}
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: api.serverUpdater.socket, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	if err := api.ConfigureUpdateDirectory(directory); err != nil {
		t.Fatal(err)
	}
	api.releaseChecker.latest = &runtimeRelease{Version: "2.5.0"}
	api.releaseChecker.checked = time.Now()
	if response := requestWithSiteCookies(handler, "GET", "/api/runtime/update", "", access, admin); !strings.Contains(response.Body.String(), `"go-linux-auto"`) {
		t.Fatal(response.Body.String())
	}
	apply := "/api/runtime/update/apply"
	if response := requestWithSiteCookies(handler, "POST", apply, `{"version":"2.6.0"}`, access, admin); response.Code != 409 {
		t.Fatal(response.Code, response.Body.String())
	}
	response := requestWithSiteCookies(handler, "POST", apply, `{"version":"2.5.0"}`, access, admin)
	var job runtimeUpdateJob
	if response.Code != 202 || json.Unmarshal(response.Body.Bytes(), &job) != nil || job.State != "requested" {
		t.Fatal(response.Code, response.Body.String())
	}
	if err := listener.SetDeadline(time.Now().Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	connection, err := listener.AcceptUnix()
	if err != nil {
		t.Fatal(err)
	}
	defer connection.Close()
	var request serverUpdateRequest
	if err := json.NewDecoder(connection).Decode(&request); err != nil || request.ID != job.ID || request.Version != job.TargetVersion {
		t.Fatal(request, err)
	}
	response = requestWithSiteCookies(handler, "POST", apply, `{"version":"2.5.0"}`, access, admin)
	if response.Code != 202 || !strings.Contains(response.Body.String(), job.ID) {
		t.Fatal(response.Code, response.Body.String())
	}
	publish := func(id, state string) {
		t.Helper()
		result, err := json.Marshal(serverUpdateResult{serverUpdateRequest{ID: id, Version: job.TargetVersion}, state})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(api.serverUpdater.result, result, 0600); err != nil {
			t.Fatal(err)
		}
	}
	progress := "/api/runtime/update/" + job.ID
	publish(strings.Repeat("a", 32), "failed")
	if response := requestWithSiteCookies(handler, "GET", progress, "", access, admin); !strings.Contains(response.Body.String(), `"state":"requested"`) {
		t.Fatal(response.Body.String())
	}
	publish(job.ID, "installing")
	if response := requestWithSiteCookies(handler, "GET", progress, "", access, admin); !strings.Contains(response.Body.String(), `"state":"installing"`) {
		t.Fatal(response.Body.String())
	}
	resumed := NewInactiveAPI(api.database, api.accounts, request.Version)
	resumed.adminAccount, resumed.serverUpdater = api.adminAccount, api.serverUpdater
	publish(job.ID, "completed")
	if err := resumed.ConfigureUpdateDirectory(directory); err != nil {
		t.Fatal(err)
	}
	if resumed.releaseChecker.job.State != "completed" || len(resumed.releaseChecker.job.History) != 3 {
		t.Fatal(resumed.releaseChecker.job)
	}
}
