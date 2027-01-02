package campus

import (
	"errors"
	"net/http"
	"net/url"
	"strings"
	"testing"
)

func sampleRead() JSONRead {
	return JSONRead{
		Host: "library.neu.edu.cn", Login: "/sso/login", Path: "/api/seats", Referer: "/home/",
		LoginComplete: "/account/start",
		Fields:        map[string]string{"free": "rooms.0.available", "optional": "rooms.1.available"},
	}
}

func TestPortableCASChallenge(t *testing.T) {
	for _, test := range []struct {
		name, mode, body, redirect string
		status                     int
		confirmed                  bool
	}{
		{"form", "direct", `<input type="hidden" name="lt" value="test">`, "", 200, true},
		{"gateway", "webvpn", "", "/login", 302, true},
		{"unknown", "direct", "maintenance", "", 200, false},
		{"forbidden", "direct", "", "", 403, false},
		{"rate-limited", "webvpn", "", "", 429, false},
		{"untrusted", "direct", "", "https://other.neu.edu.cn/login", 302, false},
	} {
		t.Run(test.name, func(t *testing.T) {
			client, _ := NewClient("student")
			client.setStatus(true, test.mode)
			client.http.Transport = transportFunc(func(r *http.Request) (*http.Response, error) {
				response := mockResponse(r, test.status, test.body)
				response.Header.Set("Location", test.redirect)
				return response, nil
			})
			_, err := client.ReadJSON(t.Context(), new(JSONSession), sampleRead())
			var failure *Error
			confirmed := errors.As(err, &failure) && failure.ConfirmedServiceExpiry
			if err == nil || confirmed != test.confirmed || test.status == 403 && !errors.Is(err, ErrReadForbidden) {
				t.Fatal("incorrect authentication decision", err)
			}
		})
	}
}

func TestCASRecoveryAdoptsOnlyVerifiedSSO(t *testing.T) {
	for _, account := range []string{"student", "other"} {
		t.Run(account, func(t *testing.T) {
			client, _ := NewClient("student")
			client.setStatus(true, "direct")
			primary, _ := url.Parse(primaryService)
			client.jar.SetCookies(primary, []*http.Cookie{{Name: "primary", Value: "original", Path: "/"}})
			posts := 0
			client.http.Transport = transportFunc(func(r *http.Request) (*http.Response, error) {
				switch r.URL.Host + r.URL.Path {
				case "jwxt.neu.edu.cn/jwapp/sys/homeapp/index.do":
					response := mockResponse(r, 200, "home")
					response.Header.Set("Set-Cookie", "primary=candidate; Path=/")
					return response, nil
				case "pass.neu.edu.cn/tpass/login":
					if r.URL.Query().Get("service") != primaryService {
						t.Fatal("password exchange left host login")
					}
					if r.Method == "GET" {
						return mockResponse(r, 200, `<input type="hidden" name="lt" value="test">`), nil
					}
					posts++
					response := mockResponse(r, 302, "")
					response.Header.Set("Set-Cookie", "CASTGC=renewed; Path=/tpass; Secure")
					response.Header.Set("Location", primaryService)
					return response, nil
				case "jwxt.neu.edu.cn/jwapp/sys/homeapp/api/home/currentUser.do":
					return mockResponse(r, 200, `{"code":0,"datas":{"userId":"`+account+`"}}`), nil
				default:
					t.Fatal("unexpected destination")
					return nil, nil
				}
			})
			err := client.RecoverDirectService(t.Context(), CASService, "test-only")
			cas, _ := url.Parse(casLogin)
			verified := account == client.account
			if posts != 1 || (err == nil) != verified || (len(client.jar.Cookies(cas)) == 1) != verified || client.jar.Cookies(primary)[0].Value != "original" {
				t.Fatal("incorrect login or cookie adoption", err)
			}
		})
	}
}

func TestPortableReadSession(t *testing.T) {
	for _, mode := range []string{"direct", "webvpn"} {
		t.Run(mode, func(t *testing.T) {
			source := sampleRead()
			expectedPath := source.Path
			client, _ := NewClient("sample")
			client.setStatus(true, mode)
			entry, _ := routeServiceURL(casLogin, mode)
			cas, _ := url.Parse(entry)
			client.jar.SetCookies(cas, []*http.Cookie{{Name: "session", Value: "example", Path: "/"}})
			logins, readCount := 0, 0
			client.http.Transport = transportFunc(func(r *http.Request) (*http.Response, error) {
				if r.Method != "GET" || r.URL.Scheme != "https" {
					t.Fatal("unexpected request")
				}
				if r.URL.Path == cas.Path && r.URL.Host == cas.Host {
					if r.URL.Query().Get("service") != "https://library.neu.edu.cn/sso/login" {
						t.Fatal("undeclared callback")
					}
					if _, err := r.Cookie("session"); err != nil {
						t.Fatal("CAS cookie missing")
					}
					logins++
					response := mockResponse(r, 302, "")
					next, _ := routeServiceURL("https://library.neu.edu.cn/sso/login?ticket=ST-fixture", mode)
					response.Header.Set("Location", next)
					return response, nil
				}
				if mode == "direct" && r.Header.Get("Cookie") != "" && strings.Contains(r.Header.Get("Cookie"), "session=") {
					t.Fatal("CAS cookie sent to service")
				}
				if mode == "webvpn" && r.URL.Host != vpnHost {
					t.Fatal("left gateway")
				}
				switch {
				case strings.HasSuffix(r.URL.Path, source.Login):
					response := mockResponse(r, 302, "")
					if r.URL.Query().Has("ticket") {
						clean, _ := routeServiceURL("https://"+source.Host+source.Login, mode)
						response.Header.Set("Location", clean)
						return response, nil
					}
					response.Header.Set("Location", source.LoginComplete)
					if mode == "direct" {
						response.Header.Set("Location", "/home/#/welcome")
						response.Header.Set("Set-Cookie", "XSRF-TOKEN=sample; Path=/; Secure")
					}
					return response, nil
				case strings.HasSuffix(r.URL.Path, "/home/"):
					return mockResponse(r, 200, "landing"), nil
				case mode == "webvpn" && r.URL.Path == "/wengine-vpn/cookie":
					if r.URL.Query().Get("host") != source.Host || r.URL.Query().Get("path") != expectedPath {
						t.Fatal("unscoped cookie read")
					}
					return mockResponse(r, 200, "XSRF-TOKEN=sample"), nil
				case strings.HasSuffix(r.URL.Path, "/api/hours"):
					return mockResponse(r, 200, `{"open":true,"other":"private"}`), nil
				case strings.HasSuffix(r.URL.Path, source.Path):
					if r.Header.Get("X-XSRF-TOKEN") != "sample" || r.URL.RawQuery != "" {
						t.Fatal("invalid service request")
					}
					readCount++
					if readCount == 2 {
						return mockResponse(r, 401, ""), nil
					}
					if readCount == 4 {
						return mockResponse(r, 503, ""), nil
					}
					return mockResponse(r, 200, `{"rooms":[{"available":7,"other":"private"}],"student":"private"}`), nil
				default:
					t.Fatal("unexpected destination")
					return nil, nil
				}
			})
			session := new(JSONSession)
			for i := 0; i < 2; i++ {
				result, err := client.ReadJSON(t.Context(), session, source)
				if err != nil || len(result) != 1 || result["free"] != float64(7) {
					t.Fatal("expected only projected seat count", err)
				}
			}
			if _, err := client.ReadJSON(t.Context(), session, source); !errors.Is(err, errReadFailed) || logins != 2 || readCount != 4 {
				t.Fatalf("unexpected retry count %d/%d: %v", logins, readCount, err)
			}
			hours := sampleRead()
			hours.Path = "/api/hours"
			expectedPath = hours.Path
			hours.Fields = map[string]string{"today": "open"}
			result, err := client.ReadJSON(t.Context(), session, hours)
			if err != nil || logins != 2 || len(result) != 1 || result["today"] != true {
				t.Fatal("shared login did not respect the second read's projection", err)
			}
			if len(client.jar.Snapshot()) != 1 {
				t.Fatal("service leaked into persistent cookies")
			}
			client.Close()
			if _, err := client.ReadJSON(t.Context(), session, source); !errors.Is(err, ErrReadLogin) {
				t.Fatal("read after logout")
			}
		})
	}
}

func TestPortableReadRejectsUnexpectedInputs(t *testing.T) {
	for _, host := range []string{"localhost", "pass.neu.edu.cn", "example.neu.edu.cn:9000", "example.neu.edu.cn.evil.test", "example.neu.edu.cn@other.test", vpnHost} {
		s := sampleRead()
		s.Host = host
		if s.Valid() {
			t.Fatal("invalid host accepted")
		}
	}
	for _, path := range []string{"//example.test", "/../foo", "/%2f", "/a?target=bad", "https://example.test", "/a#x"} {
		s := sampleRead()
		s.Path = path
		if s.Valid() {
			t.Fatal("invalid path accepted")
		}
		s = sampleRead()
		s.LoginComplete = path
		if s.Valid() {
			t.Fatal("invalid login completion path accepted")
		}
	}
	for _, location := range []string{"https://other.neu.edu.cn/sso/login?ticket=ST-fixture", "https://library.neu.edu.cn/sso/other?ticket=ST-fixture", "http://library.neu.edu.cn/sso/login?ticket=ST-fixture", "/sso/login"} {
		client, _ := NewClient("sample")
		client.setStatus(true, "direct")
		calls := 0
		client.http.Transport = transportFunc(func(r *http.Request) (*http.Response, error) {
			calls++
			response := mockResponse(r, 302, "")
			response.Header.Set("Location", location)
			return response, nil
		})
		if _, err := client.ReadJSON(t.Context(), new(JSONSession), sampleRead()); !errors.Is(err, ErrReadLogin) || calls != 1 {
			t.Fatal("followed invalid callback")
		}
	}
}
