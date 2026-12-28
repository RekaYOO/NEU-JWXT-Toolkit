package application

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/campus"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

type jwxkContextClient struct {
	testCampusClient
	calls          int
	failed         bool
	mode           string
	issue          string
	confirmed      bool
	rejectPassword bool
	recoveries     int
}

func (client *jwxkContextClient) RecoverDirectService(_ context.Context, service, password string) error {
	client.recoveries++
	if service != "jwxk" || password != "test-only" || client.rejectPassword {
		return &campus.Error{Code: "WRONG_PASSWORD"}
	}
	client.issue = ""
	return nil
}

func (client *jwxkContextClient) RequestService(_ context.Context, input campus.ServiceRequest) ([]byte, error) {
	client.calls++
	client.mode = input.Mode
	if client.issue != "" {
		return nil, &campus.Error{Code: client.issue, ConfirmedServiceExpiry: client.confirmed}
	}
	if client.failed {
		return nil, &campus.Error{Code: "JWXK_NOT_IN_SELECTION_ROUND", Message: "当前不在选课轮次中"}
	}
	if strings.HasSuffix(input.Path, "/now") {
		return []byte(`{"code":200,"data":{"currentTime":1794800000000}}`), nil
	}
	return []byte(`{"code":200,"data":{"student":{"electiveBatchList":[],"expElectiveBatchList":[]}}}`), nil
}

func TestJWXKAutomaticRecoveryWaitsForBusyLoginAndStopsOnRejectedPassword(t *testing.T) {
	api, session, _ := setupJWXKMail(t)
	runtime := api.accounts.Runtime(session)
	client := &jwxkContextClient{issue: "SERVICE_AUTH_REQUIRED", confirmed: true, rejectPassword: true}
	client.account = session.Account
	client.active.Store(true)
	runtime.Client = client
	input := campus.ServiceRequest{Service: "jwxk", Mode: "direct", Method: "POST", Path: "/xsxk/web/studentInfo", ReadOnly: true}
	check := func(code string, count int) {
		t.Helper()
		_, err := runtime.RequestService(runtime.Context, input)
		if failure, ok := err.(*campus.Error); !ok || failure.Code != code || client.recoveries != count {
			t.Fatal(code, err, client.recoveries)
		}
	}
	runtime.recoveryMutex.Lock()
	check("SERVICE_RECOVERY_PENDING", 0)
	runtime.recoveryMutex.Unlock()
	check("WRONG_PASSWORD", 1)
	runtime.serviceRetryAfter["jwxk:direct"] = time.Now().Add(-time.Minute)
	check("WRONG_PASSWORD", 1)
	client.rejectPassword = false
	manual := context.WithValue(runtime.Context, jwxkReloginKey{}, true)
	if _, err := runtime.RequestService(manual, input); err != nil || client.recoveries != 2 {
		t.Fatal(err, client.recoveries)
	}
	client.issue = "SERVICE_AUTH_REQUIRED"
	check("SERVICE_RECOVERY_PENDING", 2)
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
	if status.Code != 200 || !strings.Contains(status.Body.String(), `"error_code":"SERVICE_RECOVERY_PENDING"`) || !strings.Contains(status.Body.String(), `"retry_after_seconds":`) || client.recoveries != 1 {
		t.Fatal(status)
	}
	entries, err := api.database.DiagnosticEntries(context.Background(), store.DiagnosticQuery{Account: "student-a", Search: "/jwxk/relogin", Newest: true, Limit: 1})
	if err != nil || len(entries) != 1 {
		t.Fatal(err, entries)
	}
	details := entries[0].Details
	if len(details) != 6 || details["network_mode"] != "direct" || details["service_auth_state"] != "service_unavailable" || details["error_kind"] != "SERVICE_RECOVERY_PENDING" {
		t.Fatal("missing or unexpected authentication diagnostics", details)
	}
	client.issue = ""
	status = apiRequest(handler, "POST", "/api/course-selection/jwxk/relogin", "", cookie)
	if !strings.Contains(status.Body.String(), `"service_authenticated":true`) || client.recoveries != 1 {
		t.Fatal("cooldown blocked an already usable connection", status)
	}
	if status := apiRequest(handler, "POST", "/api/course-selection/jwxk/relogin", "", nil); status.Code != 401 {
		t.Fatal(status)
	}
}

func TestJWXKStatusRecoversWithoutClickAndSharesOnlyPasswordCooldown(t *testing.T) {
	api, handler := testApplication(t, "remote-multi")
	ctx := context.Background()
	if err := api.database.AddAccount(ctx, "student-a"); err != nil {
		t.Fatal(err)
	}
	client := &jwxkContextClient{testCampusClient: testCampusClient{account: "student-a"}, confirmed: true, issue: "SERVICE_AUTH_REQUIRED"}
	api.accounts.factory = func(string) (CampusClient, error) { return client, nil }
	cookie := loginCookie(t, handler, "student-a")
	session, err := api.database.Session(ctx, cookie.Value)
	if err != nil {
		t.Fatal(err)
	}
	runtime := api.accounts.Runtime(session)
	check := func(method, path, expected string, recoveries int) {
		t.Helper()
		result := apiRequest(handler, method, "/api/course-selection/jwxk/"+path, "", cookie)
		if result.Code != 200 || !strings.Contains(result.Body.String(), expected) || client.recoveries != recoveries {
			t.Fatal(method, result, client.recoveries)
		}
	}
	check("GET", "status?probe=false", `"service_auth_state":"checking"`, 0)
	check("GET", "status", `"service_authenticated":true`, 1)
	client.issue = "SERVICE_AUTH_REQUIRED"
	check("POST", "relogin", `"error_code":"SERVICE_RECOVERY_PENDING"`, 1)
	if remaining := time.Until(runtime.serviceRetryAfter["jwxk:direct"]); remaining <= 0 || remaining > 5*time.Second {
		t.Fatal("unexpected initial password interval", remaining)
	}
	runtime.serviceRetryAfter["jwxk:direct"] = time.Now().Add(-time.Second)
	check("GET", "status", `"service_authenticated":true`, 2)
	if time.Until(runtime.serviceRetryAfter["jwxk:direct"]) > 5*time.Second {
		t.Fatal("successful account checks left a long password cooldown")
	}
	client.issue = "SERVICE_AUTH_REQUIRED"
	vpnCalls := 0
	api.accounts.recoverVPNService = func(_ context.Context, _ store.Session, _ *Runtime, target, password string) error {
		if target != "jwxk" || password != "test-only" {
			t.Fatal("unexpected login target")
		}
		vpnCalls++
		if vpnCalls <= 2 {
			return &campus.Error{Code: "UPSTREAM_UNAVAILABLE"}
		}
		return &campus.Error{Code: "SERVICE_RATE_LIMIT", RetryAfterSeconds: 115}
	}
	apiRequest(handler, "PUT", "/api/course-selection/jwxk/settings?probe=false", `{"network_mode":"webvpn"}`, cookie)
	check("GET", "status", `"error_code":"UPSTREAM_UNAVAILABLE"`, 2)
	check("POST", "relogin", `"error_code":"SERVICE_RECOVERY_PENDING"`, 2)
	runtime.serviceRetryAfter["jwxk:webvpn"] = time.Now().Add(-time.Second)
	check("GET", "status", `"error_code":"UPSTREAM_UNAVAILABLE"`, 2)
	if time.Until(runtime.serviceRetryAfter["jwxk:webvpn"]) < 59*time.Second {
		t.Fatal("repeated failed password attempts did not slow down")
	}
	runtime.serviceRetryAfter["jwxk:webvpn"] = time.Now().Add(-time.Second)
	check("GET", "status", `"retry_after_seconds":115`, 2)
	if time.Until(runtime.serviceRetryAfter["jwxk:webvpn"]) < 114*time.Second {
		t.Fatal("lost school cooldown")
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
