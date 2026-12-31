package campus

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"testing"
)

func ecodeTestClient() *Client {
	client, _ := NewClient("student-a")
	client.setStatus(true, "direct")
	login, _ := url.Parse(casLogin)
	client.jar.SetCookies(login, []*http.Cookie{{Name: "CAS", Value: "synthetic", Path: "/tpass/", Secure: true, HttpOnly: true}})
	return client
}

func TestEcodeDirectSessionAndSnapshot(t *testing.T) {
	client := ecodeTestClient()
	reads, renewals := 0, 0
	client.http.Transport = transportFunc(func(r *http.Request) (*http.Response, error) {
		if r.Method != http.MethodGet || r.URL.Scheme != "https" || r.Header.Get("Authorization") != "" {
			t.Fatal("unexpected method, scheme or authentication header")
		}
		if r.URL.Host == "ecode.neu.edu.cn" {
			if _, err := r.Cookie("CAS"); err == nil {
				t.Fatal("CAS cookie crossed service boundary")
			}
		}
		switch r.URL.Path {
		case "/ecode/api/qr-code":
			reads++
			if r.URL.Host != "ecode.neu.edu.cn" || r.Header.Get("Origin") != ecodeOrigin || r.Header.Get("Referer") != ecodeOrigin+"/ecode/" {
				t.Fatal("invalid read target or origin")
			}
			if reads == 1 {
				response := mockResponse(r, 401, "")
				response.Header.Set("Set-Cookie", "SESSION=demo; Path=/ecode; Secure; HttpOnly")
				return response, nil
			}
			if r.Header.Get("X-XSRF-TOKEN") != "test-token" {
				t.Fatal("missing current CSRF header")
			}
			return mockResponse(r, 200, `{"data":[{"attributes":{"qrCode":"example","qrInvalidTime":"1800000000","extra":"ignored"}}]}`), nil
		case "/tpass/login":
			renewals++
			if r.URL.Host != "pass.neu.edu.cn" || r.URL.Query().Get("service") != ecodeOrigin+"/ecode/api/sso/login" || r.Header.Get("Cookie") != "CAS=synthetic" {
				t.Fatal("invalid SSO handoff")
			}
			response := mockResponse(r, 302, "")
			response.Header.Set("Location", ecodeOrigin+"/ecode/api/sso/login?ticket=demo")
			return response, nil
		case "/ecode/api/sso/login":
			if r.Header.Get("Cookie") != "SESSION=demo" {
				t.Fatal("service session lost during login")
			}
			response := mockResponse(r, 302, "")
			response.Header.Set("Location", "/ecode/#/home")
			response.Header.Set("Set-Cookie", "XSRF-TOKEN=test-token; Path=/; Secure")
			return response, nil
		case "/ecode/":
			return mockResponse(r, 200, "home"), nil
		default:
			t.Fatal("unexpected path")
			return nil, nil
		}
	})
	for i := 0; i < 2; i++ {
		current, err := client.CurrentEcode(context.Background())
		if err != nil || current.Code != "example" || current.InvalidTime != "1800000000" {
			t.Fatal("read failed", err)
		}
	}
	saved, _ := client.Snapshot()
	if len(saved) != 1 || saved[0].Cookie.Name != "CAS" || reads != 3 || renewals != 1 {
		t.Fatal("unexpected snapshot or renewal count")
	}
	client.Close()
	if _, err := client.CurrentEcode(context.Background()); err == nil || client.ecode != nil {
		t.Fatal("logout retained access")
	}
}

func TestEcodeReadFailureBoundaries(t *testing.T) {
	for _, test := range []struct {
		code     int
		redirect string
		want     string
		requests int
	}{
		{503, "", "UPSTREAM_HTTP_ERROR", 1},
		{429, "", "SERVICE_RATE_LIMIT", 1},
		{200, "", "UPSTREAM_RESPONSE_INVALID", 1},
		{401, "", "SERVICE_AUTH_REQUIRED", 2},
		{403, "https://example.invalid/", "UNTRUSTED_REDIRECT", 2},
		{302, ecodeOrigin + "/ecode/", "SERVICE_AUTH_REQUIRED", 4},
	} {
		client := ecodeTestClient()
		calls := 0
		client.http.Transport = transportFunc(func(r *http.Request) (*http.Response, error) {
			calls++
			switch r.URL.Path {
			case "/ecode/api/qr-code":
				return mockResponse(r, test.code, `{"data":[]}`), nil
			case "/tpass/login":
				if test.redirect == "" {
					return mockResponse(r, 200, "login"), nil
				}
				response := mockResponse(r, 302, "")
				response.Header.Set("Location", test.redirect)
				return response, nil
			case "/ecode/":
				return mockResponse(r, 200, "home"), nil
			default:
				t.Fatal("unexpected target")
				return nil, nil
			}
		})
		current, err := client.CurrentEcode(context.Background())
		var failure *Error
		if current.Code != "" || !errors.As(err, &failure) || failure.Code != test.want || calls != test.requests {
			t.Errorf("status %d: calls %d, error %v", test.code, calls, err)
		}
		if test.code == 429 {
			_, _ = client.CurrentEcode(context.Background())
		}
		client.setStatus(true, "webvpn")
		_, _ = client.CurrentEcode(context.Background())
		if calls != test.requests {
			t.Error("blocked request sent")
		}
	}
}

func TestEcodeDropsResultWhenLoginChanges(t *testing.T) {
	client := ecodeTestClient()
	client.http.Transport = transportFunc(func(r *http.Request) (*http.Response, error) {
		client.Close()
		return mockResponse(r, 200, `{"data":[{"attributes":{"qrCode":"old"}}]}`), nil
	})
	current, err := client.CurrentEcode(context.Background())
	if current.Code != "" || err == nil {
		t.Fatal("late response crossed logins")
	}
}
