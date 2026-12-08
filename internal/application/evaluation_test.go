package application

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/campus"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

type evaluationTestClient struct {
	testCampusClient
	calls  atomic.Int32
	failed bool
}

type evaluationRecoveryClient struct {
	evaluationTestClient
	recoveries int
	writes     int
	reject     bool
}

func (client *evaluationRecoveryClient) EvaluationRequest(ctx context.Context, path string, body json.RawMessage) ([]byte, error) {
	if !campus.IsEvaluationRead(path) {
		client.writes++
		return nil, &campus.Error{Code: "EVALUATION_AUTH_REQUIRED", ConfirmedServiceExpiry: true}
	}
	if client.failed {
		return nil, &campus.Error{Code: "EVALUATION_AUTH_REQUIRED", ConfirmedServiceExpiry: true}
	}
	return client.evaluationTestClient.EvaluationRequest(ctx, path, body)
}

func (client *evaluationRecoveryClient) RecoverDirectService(_ context.Context, service, password string) error {
	client.recoveries++
	if service != campus.EvaluationService || password != "fixture-only" || client.reject {
		return &campus.Error{Code: "LOGIN_REJECTED"}
	}
	client.failed = false
	return nil
}

func TestEvaluationRecoversWhilePrimaryIsAuthenticated(t *testing.T) {
	for _, scenario := range []struct {
		name     string
		password string
		reject   bool
		attempts int
		status   int
	}{
		{"saved password", "fixture-only", false, 1, 200},
		{"no password", "", false, 0, 503},
		{"recovery rejected", "fixture-only", true, 1, 503},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			ctx := context.Background()
			api, handler := testApplication(t, "remote-multi")
			primary := &evaluationRecoveryClient{evaluationTestClient: evaluationTestClient{testCampusClient: testCampusClient{account: "student-a"}, failed: true}, reject: scenario.reject}
			primary.active.Store(true)
			if err := api.database.AddAccount(ctx, primary.Account()); err != nil {
				t.Fatal(err)
			}
			generation, err := api.database.Generation(ctx, primary.Account())
			if err != nil {
				t.Fatal(err)
			}
			if err := api.accounts.installClient(ctx, primary, scenario.password, scenario.password != "", generation); err != nil {
				t.Fatal(err)
			}
			token, err := api.accounts.CreateSession(ctx, primary.Account(), time.Hour)
			if err != nil {
				t.Fatal(err)
			}
			cookie := &http.Cookie{Name: sessionCookie, Value: token}
			runtime := api.accounts.Runtime(store.Session{Account: primary.Account(), Generation: generation})
			_, err = runtime.EvaluationRequest(ctx, "/api/TSysDdEvalResultJdpController/tSysDdEvalResultJdp/saveJdp", json.RawMessage(`{}`))
			var failure *campus.Error
			if !errors.As(err, &failure) || primary.writes != 1 || primary.recoveries != 0 {
				t.Fatal("dispatched evaluation write entered recovery", err, primary.writes, primary.recoveries)
			}
			for range 2 {
				response := apiRequest(handler, "GET", "/api/evaluation/tasks", "", cookie)
				if response.Code != scenario.status || (scenario.status == 200 && !strings.Contains(response.Body.String(), `"pending_count":1`)) {
					t.Fatal(response)
				}
			}
			if active, _ := primary.Status(); !active || primary.recoveries != scenario.attempts || api.accounts.Runtime(store.Session{Account: primary.Account(), Generation: generation}) != runtime {
				t.Fatal("evaluation recovery changed primary state or ignored retry limits", active, primary.recoveries)
			}
		})
	}
}

func TestEvaluationExposesOnlyItsOwnPendingVPNChallenge(t *testing.T) {
	ctx := context.Background()
	api, handler := testApplication(t, "remote-multi")
	primary := &evaluationTestClient{testCampusClient: testCampusClient{account: "student-a"}, failed: true}
	primary.active.Store(true)
	if err := api.database.AddAccount(ctx, primary.Account()); err != nil {
		t.Fatal(err)
	}
	generation, err := api.database.Generation(ctx, primary.Account())
	if err != nil {
		t.Fatal(err)
	}
	if err := api.accounts.installClient(ctx, primary, "", false, generation); err != nil {
		t.Fatal(err)
	}
	token, err := api.accounts.CreateSession(ctx, primary.Account(), time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	cookie := &http.Cookie{Name: sessionCookie, Value: token}
	session := store.Session{Account: primary.Account(), Generation: generation}
	runtime := api.accounts.Runtime(session)
	for _, target := range []string{"cxcy", campus.EvaluationService} {
		flowContext, cancel := context.WithCancel(runtime.Context)
		defer cancel()
		api.vpnMutex.Lock()
		api.pendingVPN[session.Account] = &browserVPNFlow{
			client: &testVPNClient{}, context: flowContext, cancel: cancel, created: time.Now(), target: target,
			bound: session, original: runtime, state: map[string]any{"status": "sms_required", "flow_id": "fixture-flow"},
		}
		api.vpnMutex.Unlock()
		response := apiRequest(handler, "GET", "/api/evaluation/tasks", "", cookie)
		if response.Code != 503 || strings.Contains(response.Body.String(), `"flow_id":"fixture-flow"`) != (target == campus.EvaluationService) {
			t.Fatal(response)
		}
	}
}

func (client *evaluationTestClient) EvaluationRequest(_ context.Context, path string, _ json.RawMessage) ([]byte, error) {
	client.calls.Add(1)
	if client.failed {
		return nil, &campus.Error{Code: "EVALUATION_AUTH_REQUIRED", Message: "评教登录失效"}
	}
	if strings.HasSuffix(path, "findCycle") {
		return []byte(`[{"value":"2025-2026-2","isdefault":1}]`), nil
	}
	if strings.HasSuffix(path, "findJdpXqByTaskidHZ") {
		return []byte(`{"rowCount":1,"items":[{"taskid":"task","taskname":"评教任务","count":2,"ypcount":1,"wpcount":1}]}`), nil
	}
	return []byte(`{"rowCount":0,"items":[]}`), nil
}

func TestEvaluationHTTPContractsAndAuthentication(t *testing.T) {
	api, handler := testApplication(t, "local-single")
	client := &evaluationTestClient{testCampusClient: testCampusClient{account: "student-a"}}
	api.accounts.factory = func(string) (CampusClient, error) { return client, nil }
	for _, path := range []string{"/api/evaluation/cycles", "/api/evaluation/tasks", "/api/evaluation/tasks/task/courses", "/api/evaluation/courses/record/indicators?task_id=task"} {
		if response := apiRequest(handler, "GET", path, "", nil); response.Code != 401 {
			t.Fatal(response)
		}
	}
	if client.calls.Load() != 0 {
		t.Fatal("anonymous request reached school")
	}
	cookie := loginCookie(t, handler, "student-a")
	response := apiRequest(handler, "GET", "/api/evaluation/tasks", "", cookie)
	if response.Code != 200 || !strings.Contains(response.Body.String(), `"pending_count":1`) || !strings.Contains(response.Body.String(), `"xnxq":"2025-2026-2"`) || response.Header().Get("Cache-Control") != "no-store" {
		t.Fatal(response)
	}
	before := client.calls.Load()
	if response := apiRequest(handler, "GET", "/api/evaluation/courses/record/indicators", "", cookie); response.Code != 422 || client.calls.Load() != before {
		t.Fatal("missing task was dispatched")
	}
	client.failed = true
	if response := apiRequest(handler, "GET", "/api/evaluation/tasks", "", cookie); response.Code == 200 || !strings.Contains(response.Body.String(), "EVALUATION_AUTH_REQUIRED") {
		t.Fatal("failure presented as empty tasks")
	}
	if active, _ := client.Status(); !active {
		t.Fatal("service error invalidated primary login")
	}
	apiRequest(handler, "POST", "/api/logout", "", cookie)
	if response := apiRequest(handler, "GET", "/api/evaluation/cycles", "", cookie); response.Code != 401 {
		t.Fatal("logout ignored")
	}
}
