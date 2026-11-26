package application

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/campus"
)

type jwxkContextClient struct {
	testCampusClient
	calls      int
	failed     bool
	mode       string
	issue      string
	recoveries int
}

func (client *jwxkContextClient) RecoverDirectService(_ context.Context, service, password string) error {
	if service != "jwxk" || password != "test-only" {
		return &campus.Error{Code: "WRONG_PASSWORD"}
	}
	client.recoveries++
	client.issue = ""
	return nil
}

func (client *jwxkContextClient) RequestService(_ context.Context, input campus.ServiceRequest) ([]byte, error) {
	client.calls++
	client.mode = input.Mode
	if client.issue != "" {
		return nil, &campus.Error{Code: client.issue}
	}
	if client.failed {
		return nil, &campus.Error{Code: "JWXK_NOT_IN_SELECTION_ROUND", Message: "当前不在选课轮次中"}
	}
	if strings.HasSuffix(input.Path, "/now") {
		return []byte(`{"code":200,"data":{"currentTime":1794800000000}}`), nil
	}
	return []byte(`{"code":200,"data":{"student":{"electiveBatchList":[],"expElectiveBatchList":[]}}}`), nil
}

func TestJWXKManualReloginUsesSavedCredentialsOnlyForAuthentication(t *testing.T) {
	api, handler := testApplication(t, "remote-multi")
	if err := api.database.AddAccount(context.Background(), "student-a"); err != nil {
		t.Fatal(err)
	}
	client := &jwxkContextClient{testCampusClient: testCampusClient{account: "student-a"}}
	api.accounts.factory = func(string) (CampusClient, error) { return client, nil }
	cookie := loginCookie(t, handler, "student-a")
	client.issue = "SERVICE_AUTH_REQUIRED"
	status := apiRequest(handler, "GET", "/api/course-selection/jwxk/status", "", cookie)
	if status.Code != 200 || !strings.Contains(status.Body.String(), `"can_relogin":true`) || client.recoveries != 0 {
		t.Fatal(status)
	}
	client.issue = "UPSTREAM_UNAVAILABLE"
	status = apiRequest(handler, "POST", "/api/course-selection/jwxk/relogin", "", cookie)
	if status.Code != 200 || !strings.Contains(status.Body.String(), `"service_auth_state":"network_unreachable"`) || client.recoveries != 0 {
		t.Fatal(status)
	}
	client.issue = "SERVICE_AUTH_REQUIRED"
	status = apiRequest(handler, "POST", "/api/course-selection/jwxk/relogin", "", cookie)
	if status.Code != 200 || !strings.Contains(status.Body.String(), `"service_authenticated":true`) || client.recoveries != 1 || strings.Contains(status.Body.String(), "test-only") {
		t.Fatal(status)
	}
	client.issue = "SERVICE_AUTH_REQUIRED"
	status = apiRequest(handler, "POST", "/api/course-selection/jwxk/relogin", "", cookie)
	if status.Code != 200 || !strings.Contains(status.Body.String(), `"error_code":"SERVICE_RATE_LIMIT"`) || client.recoveries != 1 {
		t.Fatal(status)
	}
	if status := apiRequest(handler, "POST", "/api/course-selection/jwxk/relogin", "", nil); status.Code != 401 {
		t.Fatal(status)
	}
}

func TestJWXKPassiveStatusSettingsAndAccountIsolation(t *testing.T) {
	api, handler := testApplication(t, "remote-multi")
	for _, account := range []string{"student-a", "student-b"} {
		if err := api.database.AddAccount(context.Background(), account); err != nil {
			t.Fatal(err)
		}
	}
	clients := map[string]*jwxkContextClient{}
	api.accounts.factory = func(account string) (CampusClient, error) {
		client := &jwxkContextClient{testCampusClient: testCampusClient{account: account}}
		clients[account] = client
		return client, nil
	}
	cookieA := loginCookie(t, handler, "student-a")
	cookieB := loginCookie(t, handler, "student-b")
	response := apiRequest(handler, "PUT", "/api/course-selection/jwxk/settings?probe=false", `{"network_mode":"webvpn"}`, cookieA)
	if response.Code != 200 || !strings.Contains(response.Body.String(), `"effective_network_mode":"webvpn"`) || clients["student-a"].calls != 0 {
		t.Fatal(response)
	}
	response = apiRequest(handler, "GET", "/api/course-selection/jwxk/status?probe=false", "", cookieB)
	if response.Code != 200 || !strings.Contains(response.Body.String(), `"network_mode":"follow"`) || clients["student-b"].calls != 0 {
		t.Fatal("other account inherited route")
	}
	session, err := api.database.Session(context.Background(), cookieA.Value)
	if err != nil {
		t.Fatal(err)
	}
	api.pendingVPN[session.Account] = &browserVPNFlow{bound: session, target: "jwxk", context: context.Background(), created: time.Now(), state: map[string]any{"status": "sms_required", "captcha_image": "fixture-private-image"}}
	response = apiRequest(handler, "GET", "/api/course-selection/jwxk/status", "", cookieA)
	delete(api.pendingVPN, session.Account)
	if response.Code != 200 || !strings.Contains(response.Body.String(), `"service_auth_state":"interaction_required"`) || strings.Contains(response.Body.String(), "fixture-private-image") || clients["student-a"].calls != 0 {
		t.Fatal("pending challenge was not isolated from school probe", response.Body.String())
	}
	response = apiRequest(handler, "GET", "/api/course-selection/jwxk/status", "", cookieA)
	if response.Code != 200 || !strings.Contains(response.Body.String(), `"service_authenticated":true`) || clients["student-a"].mode != "webvpn" {
		t.Fatal(response)
	}
	clients["student-a"].failed = true
	response = apiRequest(handler, "GET", "/api/course-selection/jwxk/status", "", cookieA)
	if response.Code != 200 || !strings.Contains(response.Body.String(), `"service_auth_state":"not_in_selection_round"`) || !strings.Contains(response.Body.String(), `"network_mode":"webvpn"`) {
		t.Fatal(response)
	}
	if active, _ := clients["student-a"].Status(); !active {
		t.Fatal("service failure logged out primary")
	}
	before := clients["student-a"].calls
	if response := apiRequest(handler, "GET", "/api/course-selection/jwxk/status?probe=0", "", cookieA); response.Code != 200 || clients["student-a"].calls != before {
		t.Fatal("disabled probe contacted school")
	}
	if response := apiRequest(handler, "PUT", "/api/course-selection/jwxk/settings?probe=invalid", `{"network_mode":"direct"}`, cookieA); response.Code != 422 {
		t.Fatal("invalid probe accepted")
	}
	response = apiRequest(handler, "GET", "/api/course-selection/jwxk/status?probe=false", "", cookieA)
	if !strings.Contains(response.Body.String(), `"network_mode":"webvpn"`) {
		t.Fatal("invalid request changed saved preference")
	}
	if response := apiRequest(handler, "GET", "/api/course-selection/jwxk/status?probe=false", "", nil); response.Code != 401 {
		t.Fatal("anonymous account settings exposed")
	}
}
