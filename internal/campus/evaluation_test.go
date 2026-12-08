package campus

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"
)

func TestEvaluationRecoversExpiredCASWithoutReplacingDirectJWXT(t *testing.T) {
	client, _ := NewClient("student-a")
	client.setStatus(true, "direct")
	primary, _ := url.Parse(primaryService)
	client.jar.SetCookies(primary, []*http.Cookie{{Name: "primary", Value: "keep", Path: "/"}})
	passwordPosts, ticketExchanges := 0, 0
	const readPath = "/api/TSysDdJxapController/tSysDdJxap/findJdpXqByTaskidHZ"
	client.http.Transport = transportFunc(func(request *http.Request) (*http.Response, error) {
		switch {
		case request.URL.Host == "pass.neu.edu.cn" && request.URL.Query().Get("service") == evaluationCallback:
			if request.Method == http.MethodGet {
				return mockResponse(request, 200, `<form id="loginForm"><input type="hidden" name="execution" value="test-flow"></form>`), nil
			}
			passwordPosts++
			response := mockResponse(request, 303, "")
			response.Header.Set("Location", evaluationCallback+"?ticket=ST-test")
			response.Header.Set("Set-Cookie", "CASTGC=candidate; Path=/; Secure")
			return response, nil
		case request.URL.Host == evaluationHost && request.URL.Path == "/api/cas_ticket_verify" && request.URL.Query().Get("ticket") == "ST-test" && request.Method == http.MethodGet:
			ticketExchanges++
			return mockResponse(request, 200, `{"accessToken":"fresh"}`), nil
		case request.URL.Host == evaluationHost && request.URL.Path == readPath && request.Header.Get("Authorization") == "Bearer fresh":
			return mockResponse(request, 200, `{"rowCount":0,"items":[]}`), nil
		default:
			t.Fatalf("unexpected upstream request %s %s", request.Method, request.URL.Path)
			return nil, nil
		}
	})
	ctx := context.Background()
	if _, err := client.EvaluationRequest(ctx, readPath, nil); err == nil || !err.(*Error).ConfirmedServiceExpiry {
		t.Fatal("explicit CAS challenge was not classified as expired", err)
	}
	if err := client.RecoverDirectService(ctx, EvaluationService, "test-only"); err != nil {
		t.Fatal(err)
	}
	if _, err := client.EvaluationRequest(ctx, readPath, nil); err != nil {
		t.Fatal(err)
	}
	if active, mode := client.Status(); !active || mode != "direct" || passwordPosts != 1 || ticketExchanges != 1 {
		t.Fatal(active, mode, passwordPosts, ticketExchanges)
	}
	if cookies := client.jar.Snapshot(); len(cookies) != 1 || cookies[0].Cookie.Name != "primary" {
		t.Fatal("evaluation recovery modified primary cookies")
	}
}

func TestEvaluationTemporaryErrorsAndInvalidTicketsDoNotRequestPassword(t *testing.T) {
	for _, scenario := range []struct {
		status   int
		location string
		body     string
	}{
		{429, "", `<form id="loginForm"><input name="execution" value="test"></form>`},
		{503, "", `<form id="loginForm"><input name="execution" value="test"></form>`},
		{200, "", `<html>unexpected page</html>`},
		{302, "https://outside.example/caslogin?ticket=example", ""},
		{302, evaluationCallback, ""},
		{302, evaluationCallback + "?ticket=ST-test", ""},
	} {
		client, _ := NewClient("student-a")
		client.setStatus(true, "direct")
		client.http.Transport = transportFunc(func(request *http.Request) (*http.Response, error) {
			if request.URL.Host == evaluationHost && request.URL.Path == "/api/cas_ticket_verify" {
				return mockResponse(request, 401, "ticket unavailable"), nil
			}
			response := mockResponse(request, scenario.status, scenario.body)
			response.Header.Set("Location", scenario.location)
			return response, nil
		})
		_, err := client.EvaluationRequest(context.Background(), "/api/qsmart/datacenter/TSysCycleController/tSysCycle/findCycle", nil)
		if failure, ok := err.(*Error); !ok || failure.ConfirmedServiceExpiry {
			t.Fatalf("status=%d: unexpected recovery decision: %v", scenario.status, err)
		}
	}
}

func TestEvaluationWebVPNRecoveryTransfersTokenAndPreservesPrimaryCookie(t *testing.T) {
	primary, _ := NewClient("student-a")
	primary.setStatus(true, "webvpn")
	primaryURL, _ := WebVPNURL(primaryService)
	primaryPage, _ := url.Parse(primaryURL)
	primary.jar.SetCookies(primaryPage, []*http.Cookie{{Name: "primary", Value: "keep"}})
	candidate, _ := NewLoginClient("student-a")
	if err := candidate.SetVPNTarget(EvaluationService); err != nil {
		t.Fatal(err)
	}
	login, _ := WebVPNURL(casLogin)
	passwordPosts := 0
	candidate.http.Transport = transportFunc(func(request *http.Request) (*http.Response, error) {
		switch {
		case request.URL.String() == vpnEntry:
			response := mockResponse(request, 302, "")
			response.Header.Set("Location", login)
			return response, nil
		case request.URL.String() == login && request.Method == http.MethodGet:
			return mockResponse(request, 200, `<form id="loginForm"><input type="hidden" name="execution" value="test-flow"></form>`), nil
		case request.URL.String() == login && request.Method == http.MethodPost:
			passwordPosts++
			response := mockResponse(request, 303, "")
			response.Header.Set("Location", "https://"+vpnHost+"/")
			return response, nil
		case request.URL.Path == "/":
			response := mockResponse(request, 200, "gateway")
			response.Header.Set("Set-Cookie", "gateway=current; Path=/; Secure")
			return response, nil
		case strings.HasPrefix(request.URL.String(), login+"?") && request.URL.Query().Get("service") == evaluationCallback:
			response := mockResponse(request, 302, "")
			response.Header.Set("Location", evaluationCallback+"?ticket=ST-test")
			return response, nil
		case request.URL.Host == vpnHost && strings.HasSuffix(request.URL.Path, "/api/cas_ticket_verify"):
			return mockResponse(request, 200, `{"accessToken":"vpn-fresh"}`), nil
		default:
			t.Fatalf("unexpected VPN route %s %s", request.Method, request.URL.Path)
			return nil, nil
		}
	})
	result, err := candidate.StartVPNPassword(context.Background(), "test-only")
	if err != nil || result["status"] != "authenticated" || passwordPosts != 1 {
		t.Fatal(result, err, passwordPosts)
	}
	if err := primary.AdoptEvaluationVPNGateway("student-a", candidate); err != nil {
		t.Fatal(err)
	}
	if active, mode := primary.Status(); !active || mode != "webvpn" || primary.evaluationToken != "vpn-fresh" {
		t.Fatal("gateway adoption replaced the primary status or lost the evaluation token")
	}
	for _, cookie := range primary.jar.Cookies(primaryPage) {
		if cookie.Name == "primary" && cookie.Value == "keep" {
			return
		}
	}
	t.Fatal("proxied primary cookie lost during service recovery")
}

func TestEvaluationTicketExchangeAndTokenReuse(t *testing.T) {
	client, _ := NewClient("student-a")
	client.setStatus(true, "direct")
	claims := base64.RawURLEncoding.EncodeToString([]byte(fmt.Sprintf(`{"exp":%d}`, time.Now().Add(time.Hour).Unix())))
	token := "header." + claims + ".signature"
	calls := 0
	client.http.Transport = transportFunc(func(request *http.Request) (*http.Response, error) {
		calls++
		switch calls {
		case 1:
			if request.URL.Host != "pass.neu.edu.cn" || request.URL.Query().Get("service") != evaluationOrigin+"/caslogin" || request.Header.Get("Authorization") != "" {
				t.Fatal("incorrect CAS request")
			}
			response := mockResponse(request, 302, "")
			response.Header.Set("Location", evaluationOrigin+"/caslogin?ticket=ST-test")
			return response, nil
		case 2:
			if request.URL.Path != "/api/cas_ticket_verify" || request.URL.Query().Get("ticket") != "ST-test" {
				t.Fatal("incorrect ticket exchange")
			}
			return mockResponse(request, 200, `{"accessToken":"`+token+`"}`), nil
		default:
			if request.Method != "POST" || request.Header.Get("Authorization") != "Bearer "+token || request.Header.Get("X-Tenant-ID") != "default" {
				t.Fatal("missing evaluation credentials")
			}
			payload, _ := io.ReadAll(request.Body)
			if string(payload) != `{"taskid":"task"}` {
				t.Fatal(string(payload))
			}
			return mockResponse(request, 200, `{"items":[],"rowCount":0}`), nil
		}
	})
	for attempt := 0; attempt < 2; attempt++ {
		if _, err := client.EvaluationRequest(context.Background(), "/api/tasks", json.RawMessage(`{"taskid":"task"}`)); err != nil {
			t.Fatal(err)
		}
	}
	if calls != 4 {
		t.Fatal("token was not reused")
	}
	client.Close()
	if client.evaluationToken != "" {
		t.Fatal("token survived logout")
	}
}

func TestEvaluationRejectsRedirectAndDoesNotReplay(t *testing.T) {
	for _, status := range []int{301, 302, 303, 307, 308, 401, 403} {
		client, _ := NewClient("student-a")
		client.setStatus(true, "direct")
		client.evaluationToken = "token"
		client.evaluationExpiry = time.Now().Add(time.Hour)
		calls := 0
		client.http.Transport = transportFunc(func(request *http.Request) (*http.Response, error) {
			calls++
			response := mockResponse(request, status, "")
			response.Header.Set("Location", "https://outside.example/steal")
			return response, nil
		})
		if _, err := client.EvaluationRequest(context.Background(), "/api/save", json.RawMessage(`{}`)); err == nil || calls != 1 {
			t.Fatalf("status=%d calls=%d err=%v", status, calls, err)
		}
		if client.evaluationToken != "" {
			t.Fatal("stale token retained")
		}
		if active, _ := client.Status(); !active {
			t.Fatal("evaluation failure logged out primary service")
		}
	}
}

func TestEvaluationRetainsOnlyValidationResponseForSubmission(t *testing.T) {
	const readPath = "/api/TSysDdJxapController/tSysDdJxap/findJdpXqByTaskid"
	const body = `{"message":"评价选项不能全部相同"}`
	for _, scenario := range []struct {
		path   string
		status int
		keep   bool
	}{
		{EvaluationSavePath, http.StatusBadRequest, true},
		{EvaluationSavePath, http.StatusUnprocessableEntity, true},
		{EvaluationSavePath, http.StatusInternalServerError, false},
		{EvaluationSavePath, http.StatusForbidden, false},
		{readPath, http.StatusBadRequest, false},
	} {
		client, _ := NewClient("student-a")
		client.setStatus(true, "direct")
		client.evaluationToken = "token"
		client.evaluationExpiry = time.Now().Add(time.Hour)
		calls := 0
		client.http.Transport = transportFunc(func(request *http.Request) (*http.Response, error) {
			calls++
			return mockResponse(request, scenario.status, body), nil
		})
		payload, err := client.EvaluationRequest(context.Background(), scenario.path, json.RawMessage(`{}`))
		failure, ok := err.(*Error)
		if !ok || failure.UpstreamStatus() != scenario.status || calls != 1 || (scenario.keep && string(payload) != body) || (!scenario.keep && len(payload) != 0) {
			t.Fatalf("path=%s status=%d calls=%d payload=%q err=%v", scenario.path, scenario.status, calls, payload, err)
		}
	}
}

func TestEvaluationTaskReadRefreshesRejectedTokenOnce(t *testing.T) {
	for _, responseStatus := range []int{200, http.StatusUnauthorized} {
		client, _ := NewClient("student-a")
		client.setStatus(true, "direct")
		client.evaluationToken = "stale-token"
		client.evaluationExpiry = time.Now().Add(time.Hour)
		const taskPath = "/api/TSysDdJxapController/tSysDdJxap/findJdpXqByTaskidHZ"
		calls := 0
		client.http.Transport = transportFunc(func(request *http.Request) (*http.Response, error) {
			calls++
			switch calls {
			case 1:
				if request.URL.Path != taskPath || request.Header.Get("Authorization") != "Bearer stale-token" {
					t.Fatal("expected the task read with the cached token")
				}
				return mockResponse(request, 401, ""), nil
			case 2:
				if request.URL.Host != "pass.neu.edu.cn" || request.Method != http.MethodGet {
					t.Fatal("expected a fresh CAS ticket")
				}
				response := mockResponse(request, 302, "")
				response.Header.Set("Location", evaluationOrigin+"/caslogin?ticket=ST-test")
				return response, nil
			case 3:
				if request.URL.Path != "/api/cas_ticket_verify" {
					t.Fatal("expected a fresh evaluation token")
				}
				return mockResponse(request, 200, `{"accessToken":"fresh-token"}`), nil
			case 4:
				if request.URL.Path != taskPath || request.Header.Get("Authorization") != "Bearer fresh-token" {
					t.Fatal("expected the same task read with the fresh token")
				}
				return mockResponse(request, responseStatus, `{"items":[],"rowCount":0}`), nil
			default:
				t.Fatal("unexpected repeated evaluation request")
				return nil, nil
			}
		})
		_, err := client.EvaluationRequest(context.Background(), taskPath, json.RawMessage(`{"xnxq":"2026-2027-1"}`))
		if calls != 4 || (err == nil) != (responseStatus == 200) {
			t.Fatalf("status=%d calls=%d err=%v", responseStatus, calls, err)
		}
		if active, _ := client.Status(); !active {
			t.Fatal("evaluation failure logged out primary service")
		}
	}
}

func TestEvaluationUntrustedTicketAndPathNeverDispatch(t *testing.T) {
	for _, location := range []string{"https://outside.example/caslogin?ticket=secret", evaluationOrigin + "/wrong?ticket=secret", evaluationOrigin + "/caslogin", evaluationOrigin + "/caslogin?ticket=secret#fragment"} {
		client, _ := NewClient("student-a")
		client.setStatus(true, "direct")
		calls := 0
		client.http.Transport = transportFunc(func(request *http.Request) (*http.Response, error) {
			calls++
			response := mockResponse(request, 302, "")
			response.Header.Set("Location", location)
			return response, nil
		})
		if _, err := client.EvaluationRequest(context.Background(), "/api/tasks", nil); err == nil || calls != 1 {
			t.Fatal("untrusted ticket destination accepted")
		}
	}
	client, _ := NewClient("student-a")
	client.setStatus(true, "direct")
	client.http.Transport = transportFunc(func(*http.Request) (*http.Response, error) { t.Fatal("invalid path dispatched"); return nil, nil })
	for _, path := range []string{"https://outside.example/api", "//outside.example/api", "/api/../login", "/api/%2e%2e/login", "/api/test#fragment"} {
		if _, err := client.EvaluationRequest(context.Background(), path, nil); err == nil {
			t.Fatal(path)
		}
	}
}

func TestEvaluationWebVPNRouting(t *testing.T) {
	client, _ := NewClient("student-a")
	client.setStatus(true, "webvpn")
	client.evaluationToken = "token"
	client.evaluationExpiry = time.Now().Add(time.Hour)
	client.http.Transport = transportFunc(func(request *http.Request) (*http.Response, error) {
		expected, _ := WebVPNURL(evaluationOrigin + "/api/tasks")
		if request.URL.String() != expected || !strings.HasPrefix(request.URL.Path, "/http/") {
			t.Fatal(request.URL)
		}
		return mockResponse(request, 200, `[]`), nil
	})
	if _, err := client.EvaluationRequest(context.Background(), "/api/tasks", nil); err != nil {
		t.Fatal(err)
	}
}
