package application

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/notifications"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

func TestMobileBoundaryRestartAndNotificationDelivery(t *testing.T) {
	var allowed atomic.Bool
	files := t.TempDir()
	ctx := context.Background()
	token := strings.Repeat("a", 64)
	open := func() *MobileServer {
		server, err := StartMobile(files, token, "1.0.0", allowed.Load)
		if err != nil {
			t.Fatal(err)
		}
		return server
	}
	server := open()
	defer func() { server.Close() }()
	server.api.accounts.factory = func(account string) (CampusClient, error) { return &testCampusClient{account: account}, nil }
	call := func(method, path, body, key string, status int) map[string]any {
		req, err := http.NewRequest(method, fmt.Sprintf("http://127.0.0.1:%d/api/%s", server.Port, path), strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-NEU-Mobile-Token", key)
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		raw, _ := io.ReadAll(res.Body)
		if res.StatusCode != status || len(res.Cookies()) != 0 {
			t.Fatalf("%s: %d %s", path, res.StatusCode, raw)
		}
		var result map[string]any
		json.Unmarshal(raw, &result)
		return result
	}
	call("GET", "health", "", "", 403)
	call("GET", "runtime/update", "", token, 404)
	call("GET", "system-settings/mail", "", token, 404)
	if health := call("GET", "health", "", token, 200); health["profile"] != "mobile" || health["backend"] != "go" {
		t.Fatal(health)
	}
	legacy := filepath.Join(files, "data", "成绩")
	if err := os.MkdirAll(legacy, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(legacy, "plan.json"), []byte(`{"courses":[],"export_info":{"exported_by":"20990001"}}`), 0600); err != nil {
		t.Fatal(err)
	}
	if call("POST", "login", `{"username":"20990001","password":"test-only","remember":true}`, token, 200)["success"] != true {
		t.Fatal("login")
	}
	db := server.api.database
	raw, err := db.ReadSecret(ctx, "20990001", "mobile-session")
	if err != nil {
		t.Fatal(err)
	}
	session, err := db.Session(ctx, string(raw))
	if err != nil {
		t.Fatal(err)
	}
	if docs, err := db.ListDocuments(ctx, session, "gpa"); err != nil || len(docs) != 1 {
		t.Fatal(docs, err)
	}
	call("PATCH", "grade-tracking/enabled", `{"enabled":true}`, token, 409)
	allowed.Store(true)
	call("PATCH", "grade-tracking/enabled", `{"enabled":true}`, token, 200)
	if call("GET", "mobile/background-state", "", token, 200)["required"] != true {
		t.Fatal("foreground not requested")
	}
	state, _, err := server.api.readTrackingState(ctx, session)
	if err != nil {
		t.Fatal(err)
	}
	payload, _ := json.Marshal(notifications.MailMessage{Subject: "test", Body: "example", Context: map[string]string{"activation_id": state["activation_id"].(string)}})
	if _, err = db.QueueMail(ctx, session, "grade_tracking", "test", payload); err != nil {
		t.Fatal(err)
	}
	pending := call("GET", "mobile/notifications", "", token, 200)["notifications"].([]any)
	if len(pending) != 1 {
		t.Fatal(pending)
	}
	ack := "mobile/notifications/" + pending[0].(map[string]any)["id"].(string) + "/ack"
	call("POST", ack, "{}", token, 200)
	call("POST", ack, "{}", token, 404)
	call("PATCH", "grade-tracking/enabled", `{"enabled":false}`, token, 200)
	allowed.Store(false)
	server.Close()
	old := token
	token = strings.Repeat("b", 64)
	server = open()
	call("GET", "client/bootstrap", "", old, 403)
	if call("GET", "client/bootstrap", "", token, 200)["auth"].(map[string]any)["current_user"] != "20990001" {
		t.Fatal("session was lost")
	}
	if err := os.WriteFile(filepath.Join(legacy, "new.json"), []byte(`{"courses":[],"export_info":{"exported_by":"20990001"}}`), 0600); err != nil {
		t.Fatal(err)
	}
	call("POST", "logout?clear_data=true", "{}", token, 200)
	if _, err = server.api.database.ReadSecret(ctx, "20990001", "mobile-session"); err == nil {
		t.Fatal("mobile session retained")
	}
	if call("GET", "status", "", token, 200)["current_user"] != nil {
		t.Fatal("logout failed")
	}
	server.api.accounts.factory = func(account string) (CampusClient, error) { return &testCampusClient{account: account}, nil }
	call("POST", "login", `{"username":"20990001","password":"test-only","remember":true}`, token, 200)
	raw, err = server.api.database.ReadSecret(ctx, "20990001", "mobile-session")
	if err != nil {
		t.Fatal(err)
	}
	session, err = server.api.database.Session(ctx, string(raw))
	if err != nil {
		t.Fatal(err)
	}
	if docs, err := server.api.database.ListDocuments(ctx, session, "gpa"); err != nil || len(docs) != 1 || docs[0].Key != "plan.json" {
		t.Fatal("logout lost the user document or repeated migration", docs, err)
	}
}
