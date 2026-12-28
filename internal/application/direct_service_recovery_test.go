package application

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"testing"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/campus"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

type countedServiceClient struct {
	testCampusClient
	requests, recoveries int
	confirmed, ready     bool
}

func TestDirectRecoveryFromHandshakeToRead(t *testing.T) {
	for _, service := range []string{"jwxk", "cxcy"} {
		t.Run(service+"/handshake", func(t *testing.T) { checkDirectRecoveryFromHandshakeToRead(t, service, "handshake") })
		t.Run(service+"/business", func(t *testing.T) { checkDirectRecoveryFromHandshakeToRead(t, service, "business") })
	}
	t.Run("jwxk/token", func(t *testing.T) { checkDirectRecoveryFromHandshakeToRead(t, "jwxk", "token") })
	t.Run("jwxk/batch", func(t *testing.T) { checkDirectRecoveryFromHandshakeToRead(t, "jwxk", "batch") })
	t.Run("jwxk/cas-identity", func(t *testing.T) { checkDirectRecoveryFromHandshakeToRead(t, "jwxk", "identity") })
	t.Run("jwxk/cas-ticket", func(t *testing.T) { checkDirectRecoveryFromHandshakeToRead(t, "jwxk", "ticket") })
	t.Run("jwxk/missing-session", func(t *testing.T) { checkDirectRecoveryFromHandshakeToRead(t, "jwxk", "missing-session") })
	t.Run("jwxk/primary-replaced", func(t *testing.T) { checkDirectRecoveryFromHandshakeToRead(t, "jwxk", "primary-replaced") })
}

func checkDirectRecoveryFromHandshakeToRead(t *testing.T, service, scenario string) {
	businessExpiry := scenario == "business" || scenario == "token" || scenario == "batch"
	host, callback, home, path, cookie := "jwxk.neu.edu.cn", "/xsxk/auth/cas", "/xsxk/profile/index.html", "/xsxk/web/now", "token=recovered; Path=/xsxk/; Secure"
	if service == "cxcy" {
		host, callback, home, path, cookie = "cxcy.neu.edu.cn", "/ucenter/auth/caslogin?type=student", "/ucenter/home", "/popscience/comp/ucenter/index", "session=recovered; Path=/; Secure"
	}
	if scenario == "batch" {
		path = "/xsxk/elective/user"
	}
	callbackPath, _, _ := strings.Cut(callback, "?")
	ctx := context.Background()
	api, _ := testApplication(t, "remote-multi")
	previous := http.DefaultTransport
	t.Cleanup(func() { http.DefaultTransport = previous })
	posts, reads, denied := 0, 0, 0
	entries, callbacks := 0, 0
	http.DefaultTransport = releaseTransport(func(request *http.Request) (*http.Response, error) {
		response := &http.Response{Request: request, StatusCode: 200, Header: make(http.Header)}
		body := "home"
		switch request.URL.Host + request.URL.Path {
		case "pass.neu.edu.cn/tpass/login":
			if request.URL.Query().Get("service") != "https://"+host+callback {
				t.Fatal("wrong CAS target")
			}
			if request.Method == http.MethodGet {
				body = `<input type="hidden" name="lt" value="ticket">`
			} else {
				if request.ParseForm() != nil || request.PostForm.Get("pd") != "test-only" || request.PostForm.Get("un") != "student" || request.PostForm.Get("lt") != "ticket" {
					t.Fatal("incorrect credentials or login ticket")
				}
				posts++
				response.StatusCode = 302
				response.Header.Set("Location", "https://"+host+callback)
			}
		case host + callbackPath:
			callbacks++
			if posts == 0 && !businessExpiry {
				denied++
				switch scenario {
				case "ticket":
					response.StatusCode = 302
					response.Header.Set("Location", "https://pass.neu.edu.cn/tpass/login?service=https%3A%2F%2Fjwxk.neu.edu.cn%2Fxsxk%2Fauth%2Fcas")
				case "missing-session":
					response.StatusCode = 302
					response.Header.Set("Location", home)
				default:
					response.StatusCode = 401
				}
			} else {
				response.StatusCode = 302
				response.Header.Set("Set-Cookie", cookie)
				response.Header.Set("Location", home)
			}
		case host + home:
			if scenario == "missing-session" && posts == 0 {
				body = `<script>loginVue.batchList = [];</script>`
			}
		case "jwxt.neu.edu.cn/jwapp/sys/homeapp/index.do":
			entries++
			if request.Method != http.MethodGet || scenario != "identity" || posts != 1 || entries > 1 {
				t.Fatal("unexpected identity bootstrap")
			}
		case "jwxt.neu.edu.cn/jwapp/sys/homeapp/api/home/currentUser.do":
			if service == "jwxk" && posts > 0 && scenario != "identity" && scenario != "primary-replaced" {
				t.Fatal("direct selection recovery unexpectedly required access to the primary service")
			}
			body = `{"code":0,"datas":{"userId":"student"}}`
			if scenario == "identity" && posts == 1 && entries == 0 {
				body = `{"code":401,"message":"未登录"}`
			}
		case "jwxk.neu.edu.cn/xsxk/web/studentInfo":
			if scenario == "batch" && posts == 0 {
				body = `{"code":401,"msg":"token失效"}`
				break
			}
			if posts != 1 || request.Header.Get("Authorization") != "recovered" || request.FormValue("token") != "recovered" {
				t.Fatal("missing candidate session")
			}
			body = `{"code":200,"data":{"student":{"XH":"student"}}}`
			if scenario == "identity" {
				body = `{"code":200,"data":{"student":{}}}`
			}
		case host + path:
			if scenario == "batch" && (request.Method != http.MethodPost || request.FormValue("batchId") != "round") {
				t.Fatal("lost requested round")
			}
			if businessExpiry && posts == 0 {
				denied++
				response.StatusCode = 401
				if scenario == "token" {
					response.StatusCode = 200
					body = `{"code":401,"msg":"token失效"}`
				}
				if service == "cxcy" {
					response.StatusCode = 200
					body = `<html>统一身份认证<input type="password"></html>`
				}
				break
			}
			if service == "cxcy" {
				if session, err := request.Cookie("session"); err != nil || session.Value != "recovered" || request.Header.Get("Authorization") != "" {
					t.Fatal("festival read missing isolated session")
				}
			} else if request.Header.Get("Authorization") != "recovered" {
				t.Fatal("read missing recovered token")
			}
			reads++
			body = `{"code":200}`
		default:
			t.Fatal("unexpected request", request.URL)
		}
		response.Body = io.NopCloser(strings.NewReader(body))
		return response, nil
	})
	client, err := campus.NewClient("student")
	if err != nil {
		t.Fatal(err)
	}
	if err := client.VerifySaved(ctx); err != nil {
		t.Fatal(err)
	}
	if err := api.database.AddAccount(ctx, "student"); err != nil {
		t.Fatal(err)
	}
	generation, err := api.database.Generation(ctx, "student")
	if err != nil {
		t.Fatal(err)
	}
	if err := api.accounts.installClient(ctx, client, "test-only", true, generation); err != nil {
		t.Fatal(err)
	}
	runtime := api.accounts.Runtime(store.Session{Account: "student", Generation: generation})
	input := campus.ServiceRequest{Service: service, Mode: "direct", Method: http.MethodGet, Path: path, ReadOnly: true}
	if scenario == "batch" {
		input.Method = http.MethodPost
		input.Form = url.Values{"batchId": {"round"}}
	}
	payload, err := runtime.RequestService(ctx, input)
	expectedDenied := 1
	if businessExpiry && scenario != "batch" || scenario == "missing-session" {
		expectedDenied = 2
	}
	if err != nil || string(payload) != `{"code":200}` || posts != 1 || reads != 1 || denied != expectedDenied {
		t.Fatalf("payload=%q err=%v posts=%d reads=%d denied=%d", payload, err, posts, reads, denied)
	}
	if scenario == "primary-replaced" {
		next, _ := campus.NewClient("student")
		if err := next.VerifySaved(ctx); err != nil {
			t.Fatal(err)
		}
		if err := api.accounts.installClient(ctx, next, "test-only", true, generation); err != nil {
			t.Fatal(err)
		}
		runtime = api.accounts.Runtime(store.Session{Account: "student", Generation: generation})
		_, err := runtime.RequestService(ctx, campus.ServiceRequest{Service: service, Mode: "direct", Method: http.MethodGet, Path: path, ReadOnly: true})
		if err != nil || posts != 1 || callbacks != 2 || reads != 2 {
			t.Fatalf("service was re-established on primary login: err=%v posts=%d callbacks=%d reads=%d", err, posts, callbacks, reads)
		}
	}
}

func (client *countedServiceClient) RequestService(ctx context.Context, input campus.ServiceRequest) ([]byte, error) {
	client.requests++
	if client.ready {
		return []byte("records"), nil
	}
	return nil, &campus.Error{Code: "SERVICE_AUTH_REQUIRED", ConfirmedServiceExpiry: client.confirmed}
}

func (client *countedServiceClient) RecoverDirectService(ctx context.Context, service, password string) error {
	client.recoveries++
	if password != "test-only" || service != "jwxk" && service != "cxcy" {
		return errors.New("unexpected recovery credentials or service")
	}
	client.ready = true
	return nil
}

func (client *countedServiceClient) DownloadService(ctx context.Context, mode, path string, normalize func(string) string) (campus.ServiceFile, error) {
	body, err := client.RequestService(ctx, campus.ServiceRequest{Service: "cxcy", Mode: mode, Path: path, ReadOnly: true})
	return campus.ServiceFile{Body: body}, err
}

func TestJWXKConfirmedStandaloneExpiryNeedsVerification(t *testing.T) {
	client := &testScopedClient{verificationError: &campus.Error{Code: "SERVICE_AUTH_REQUIRED", ConfirmedServiceExpiry: true}}
	runtime := &Runtime{Context: context.Background(), Client: &serviceOnlyClient{candidate: client}}
	_, err := runtime.RequestService(runtime.Context, campus.ServiceRequest{Service: "jwxk", Mode: "webvpn", ReadOnly: true})
	if failure, ok := err.(*campus.Error); !ok || failure.Code != "JWXK_CREDENTIALS_REQUIRED" || client.requests != 0 || client.verifications != 1 {
		t.Fatal(err, client.requests, client.verifications)
	}
}

func TestRuntimeDirectRecoveryBoundaries(t *testing.T) {
	for _, scenario := range []struct {
		name, service                      string
		read, remember, confirmed, recover bool
	}{
		{"selection", "jwxk", true, true, true, true},
		{"festival", "cxcy", true, true, true, true},
		{"certificate", "cxcy", true, true, true, true},
		{"write", "jwxk", false, true, true, false},
		{"without remembered credentials", "cxcy", true, false, true, false},
		{"ambiguous expiry", "jwxk", true, true, false, false},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			ctx := context.Background()
			api, _ := testApplication(t, "remote-multi")
			client := &countedServiceClient{confirmed: scenario.confirmed}
			client.account = "student"
			client.active.Store(true)
			if err := api.database.AddAccount(ctx, client.account); err != nil {
				t.Fatal(err)
			}
			generation, err := api.database.Generation(ctx, client.account)
			if err != nil {
				t.Fatal(err)
			}
			if err := api.accounts.installClient(ctx, client, "test-only", scenario.remember, generation); err != nil {
				t.Fatal(err)
			}
			runtime := api.accounts.Runtime(store.Session{Account: client.account, Generation: generation})
			input := campus.ServiceRequest{Service: scenario.service, Mode: "direct", ReadOnly: scenario.read}
			read := func() ([]byte, error) {
				if scenario.name == "certificate" {
					file, err := runtime.DownloadService(ctx, "direct", "/static/uploads/test.png", func(path string) string { return path })
					return file.Body, err
				}
				return runtime.RequestService(ctx, input)
			}
			payload, err := read()
			if !scenario.recover {
				if err == nil || client.requests != 1 || client.recoveries != 0 {
					t.Fatal("unexpected retry", err, client.requests, client.recoveries)
				}
				return
			}
			if err != nil || string(payload) != "records" || client.requests != 2 || client.recoveries != 1 {
				t.Fatal("read did not recover exactly once", err, client.requests, client.recoveries)
			}
			client.ready = false
			if _, err := read(); err == nil || client.requests != 3 || client.recoveries != 1 {
				t.Fatal("recovered again during cooldown", err, client.requests, client.recoveries)
			}
		})
	}
}
