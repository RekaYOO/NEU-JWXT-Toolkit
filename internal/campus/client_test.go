package campus

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/base64"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"
)

type transportFunc func(*http.Request) (*http.Response, error)

func TestAcademicCooldownSharedAcrossReadsAndProbes(t *testing.T) {
	for _, mode := range []string{"direct", "webvpn"} {
		for _, scenario := range []struct {
			status int
			body   string
		}{
			{429, ""},
			{401, `{"message":"访问过于频繁"}`},
			{403, `{"code":403,"msg":"请求频繁"}`},
			{200, `{"code":"429"}`},
		} {
			client, _ := NewClient("student-a")
			client.setStatus(true, mode)
			calls := 0
			client.http.Transport = transportFunc(func(request *http.Request) (*http.Response, error) {
				calls++
				response := mockResponse(request, scenario.status, scenario.body)
				response.Header.Set("Retry-After", "600")
				return response, nil
			})
			ctx := context.Background()
			_, first := client.Request(ctx, http.MethodPost, "https://jwxt.neu.edu.cn/jwapp/sys/kbapp/api/wdkbcx/getMyScheduleDetail.do", url.Values{})
			_, next := client.Request(ctx, http.MethodGet, "https://jwxt.neu.edu.cn/jwapp/sys/cjzhcxapp/modules/wdcj/cxwdcjxnxq.do", nil)
			for _, err := range []error{first, next, client.ProbeSession(ctx)} {
				var failure *Error
				if !errors.As(err, &failure) || failure.Code != "SERVICE_RATE_LIMIT" || failure.RetryAfterSeconds < 599 {
					t.Fatalf("mode=%s status=%d err=%v", mode, scenario.status, err)
				}
			}
			if active, _ := client.Status(); !active || calls != 1 {
				t.Fatal("cooldown lost session or sent extra requests", calls)
			}
			client.serviceCooldown["jwxt"] = time.Now().Add(-time.Second)
			client.http.Transport = transportFunc(func(request *http.Request) (*http.Response, error) {
				return mockResponse(request, 200, `{"code":0,"message":"请求频繁","datas":{}}`), nil
			})
			if _, err := client.Request(ctx, http.MethodGet, primaryService, nil); err != nil {
				t.Fatal("normal read after expiry", err)
			}
		}
	}
}

func TestAcademicRequestPacingAndRetryAfter(t *testing.T) {
	until := time.Now().Add(10 * time.Minute).UTC().Format(http.TimeFormat)
	if academicRetryDelay(until) < 599*time.Second || academicRetryDelay("invalid") != time.Minute || academicRetryDelay("2") != 30*time.Second {
		t.Fatal("unexpected Retry-After handling")
	}
	client, _ := NewClient("student-a")
	client.setStatus(true, "direct")
	client.nextJWXTRequest = time.Now().Add(time.Minute)
	client.http.Transport = transportFunc(func(*http.Request) (*http.Response, error) {
		t.Fatal("canceled request was dispatched")
		return nil, nil
	})
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Millisecond)
	defer cancel()
	if _, err := client.Request(ctx, http.MethodGet, primaryService, nil); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err)
	}
}

func TestScoreSessionResponses(t *testing.T) {
	for _, mode := range []string{"direct", "webvpn"} {
		for _, sample := range []struct {
			status int
			body   string
			want   string
		}{
			{401, "", "AUTH_EXPIRED"},
			{200, `{"code":401}`, "AUTH_EXPIRED"},
			{200, `{"code":-1,"msg":"请重新登录"}`, "AUTH_EXPIRED"},
			{401, `{"message":"访问过于频繁"}`, "SERVICE_RATE_LIMIT"},
			{403, "", "UPSTREAM_HTTP_ERROR"},
			{200, `{"code":0,"message":"未登录"}`, ""},
		} {
			client, _ := NewClient("20250001")
			client.setStatus(true, mode)
			client.http.Transport = transportFunc(func(request *http.Request) (*http.Response, error) {
				return mockResponse(request, sample.status, sample.body), nil
			})
			_, err := client.Request(context.Background(), http.MethodPost, "https://jwxt.neu.edu.cn/jwapp/sys/cjzhcxapp/modules/wdcj/cxwdcj.do", url.Values{})
			var failure *Error
			active, _ := client.Status()
			if active != (sample.want != "AUTH_EXPIRED") || (err == nil) != (sample.want == "") || err != nil && (!errors.As(err, &failure) || failure.Code != sample.want) {
				t.Fatalf("mode=%s sample=%v active=%v err=%v", mode, sample, active, err)
			}
		}
	}
}

func TestTimetableUnauthorizedExpiresPrimarySession(t *testing.T) {
	for _, mode := range []string{"direct", "webvpn"} {
		for _, status := range []int{401, 403, 429, 503} {
			client, err := NewClient("20250001")
			if err != nil {
				t.Fatal(err)
			}
			client.setStatus(true, mode)
			calls := 0
			client.http.Transport = transportFunc(func(request *http.Request) (*http.Response, error) {
				calls++
				return mockResponse(request, status, ""), nil
			})
			_, err = client.Request(context.Background(), http.MethodPost, "https://jwxt.neu.edu.cn/jwapp/sys/kbapp/api/wdkbcx/getMyScheduleDetail.do", url.Values{})
			var failure *Error
			active, _ := client.Status()
			if !errors.As(err, &failure) || (failure.Code == "AUTH_EXPIRED") != (status == 401) || active != (status != 401) || calls != 1 {
				t.Fatalf("mode=%s status=%d active=%v calls=%d err=%v", mode, status, active, calls, err)
			}
		}
	}
}

func TestPostRedirectCannotReplayWrite(t *testing.T) {
	for _, status := range []int{307, 308} {
		client, err := NewClient("20250001")
		if err != nil {
			t.Fatal(err)
		}
		calls := 0
		client.http.Transport = transportFunc(func(request *http.Request) (*http.Response, error) {
			calls++
			response := mockResponse(request, status, "")
			response.Header.Set("Location", "https://jwxt.neu.edu.cn/redirected")
			return response, nil
		})
		_, _, err = client.send(context.Background(), http.MethodPost, "https://jwxt.neu.edu.cn/write", url.Values{"WID": {"test"}})
		if err == nil || calls != 1 {
			t.Fatalf("write replayed: status=%d calls=%d err=%v", status, calls, err)
		}
	}
}

func (transport transportFunc) RoundTrip(request *http.Request) (*http.Response, error) {
	return transport(request)
}

func mockResponse(request *http.Request, status int, body string) *http.Response {
	return &http.Response{Request: request, StatusCode: status, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(body))}
}

func TestDirectLoginOfficialFormAndCookieContinuity(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	der, _ := x509.MarshalPKIXPublicKey(&key.PublicKey)
	publicKey := base64.StdEncoding.EncodeToString(der)
	client, err := NewClient(" ２０２５０００１ ")
	if err != nil {
		t.Fatal(err)
	}
	posts := 0
	client.http.Transport = transportFunc(func(request *http.Request) (*http.Response, error) {
		if request.URL.Hostname() == "jwxt.neu.edu.cn" {
			return mockResponse(request, 200, "school home"), nil
		}
		if request.Method == "GET" {
			response := mockResponse(request, 200, `<input type="hidden" name="lt" value="one-use"><input type="hidden" name="execution" value="e2s1"><script>const publicKeyStr = "`+publicKey+`";</script>`)
			response.Header.Set("Set-Cookie", "SESSION=login-candidate; Path=/; Secure; HttpOnly")
			return response, nil
		}
		posts++
		if cookie, err := request.Cookie("SESSION"); err != nil || cookie.Value != "login-candidate" {
			t.Fatal("lost CAS candidate cookie")
		}
		if err := request.ParseForm(); err != nil {
			t.Fatal(err)
		}
		if request.Form.Get("un") != "20250001" || request.Form.Get("pd") != "test-password" || request.Form.Get("lt") != "one-use" || request.Form.Get("execution") != "e2s1" {
			t.Fatal("official form mismatch")
		}
		ciphertext, _ := base64.StdEncoding.DecodeString(request.Form.Get("rsa"))
		plaintext, err := rsa.DecryptPKCS1v15(rand.Reader, key, ciphertext)
		if err != nil || string(plaintext) != "20250001test-password" {
			t.Fatal("RSA payload differs from official protocol")
		}
		response := mockResponse(request, 302, "")
		response.Header.Set("Location", primaryService)
		return response, nil
	})
	if err := client.LoginDirect(context.Background(), "test-password"); err != nil {
		t.Fatal(err)
	}
	if loggedIn, mode := client.Status(); !loggedIn || mode != "direct" || posts != 1 {
		t.Fatal("login not confirmed")
	}
}

func TestDirectLoginDoesNotReplayLostResponseOrWrongPassword(t *testing.T) {
	for _, lost := range []bool{false, true} {
		client, _ := NewClient("student")
		posts, requests := 0, 0
		client.http.Transport = transportFunc(func(request *http.Request) (*http.Response, error) {
			if request.URL.String() == primaryService {
				return mockResponse(request, 200, "school home"), nil
			}
			requests++
			if request.Method == "GET" {
				return mockResponse(request, 200, `<input type="hidden" name="lt" value="token">`), nil
			}
			posts++
			if lost {
				return nil, errors.New("connection lost with private details")
			}
			return mockResponse(request, 200, `<div id="errormsg">用户名或密码错误</div>`), nil
		})
		err := client.LoginDirect(context.Background(), "private-password")
		if err == nil || posts != 1 || requests != 2 {
			t.Fatalf("login replayed or accepted: %d %d %v", posts, requests, err)
		}
		if strings.Contains(err.Error(), "private") {
			t.Fatal("sensitive error escaped")
		}
	}
}

func TestCookieSnapshotPreservesPathAndDeletion(t *testing.T) {
	jar := NewCookieJar()
	target, _ := url.Parse("https://pass.neu.edu.cn/tpass/login")
	jar.SetCookies(target, []*http.Cookie{{Name: "one", Value: "session", Secure: true}, {Name: "two", Value: "persistent", MaxAge: 60}})
	snapshot := jar.Snapshot()
	if len(snapshot) != 2 {
		t.Fatal("missing cookies")
	}
	client, _ := NewClient("student")
	client.Restore(snapshot, "direct")
	if len(client.jar.Cookies(target)) != 2 {
		t.Fatal("cookie restore failed")
	}
	if loggedIn, _ := client.Status(); loggedIn {
		t.Fatal("stored cookie was treated as verified identity")
	}
	jar.SetCookies(target, []*http.Cookie{{Name: "one", MaxAge: -1}})
	if len(jar.Snapshot()) != 1 {
		t.Fatal("deleted cookie persisted")
	}
}
