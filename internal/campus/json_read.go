package campus

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"path"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// JSONRead describes a fixed CAS-protected resource. Its caller supplies no URL,
// headers or request parameters. Only the named scalar fields leave the host.
type JSONRead struct {
	Host          string            `json:"host"`
	Login         string            `json:"login"`
	Path          string            `json:"path"`
	Referer       string            `json:"referer"`
	LoginComplete string            `json:"login_complete,omitempty"`
	Fields        map[string]string `json:"fields"`
}

var readHost = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]\.neu\.edu\.cn$`)
var readPath = regexp.MustCompile(`^/[A-Za-z0-9_./-]*$`)
var readField = regexp.MustCompile(`^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$`)
var ErrReadLogin = errors.New("请重新登录学校统一认证后再试")
var ErrReadForbidden = errors.New("当前账号无权读取此资源")
var errReadFailed = errors.New("暂时无法读取学校数据")

func (s JSONRead) Valid() bool {
	if !readHost.MatchString(s.Host) || s.Host == "pass.neu.edu.cn" || s.Host == vpnHost || len(s.Fields) == 0 || len(s.Fields) > 16 {
		return false
	}
	paths := []string{s.Login, s.Path, s.Referer}
	if s.LoginComplete != "" {
		paths = append(paths, s.LoginComplete)
	}
	for _, p := range paths {
		if !readPath.MatchString(p) || strings.Contains(p, "//") || (p != "/" && path.Clean(p) != strings.TrimSuffix(p, "/")) {
			return false
		}
	}
	for key, field := range s.Fields {
		if !readField.MatchString(key) || !readField.MatchString(field) {
			return false
		}
	}
	return true
}

func (s JSONRead) project(payload []byte) (map[string]any, error) {
	var root any
	if json.Unmarshal(payload, &root) != nil {
		return nil, errReadFailed
	}
	fields := make(map[string]any)
	for key, field := range s.Fields {
		item := root
		for _, name := range strings.Split(field, ".") {
			switch current := item.(type) {
			case map[string]any:
				item = current[name]
			case []any:
				index, err := strconv.Atoi(name)
				if err != nil || index < 0 || index >= len(current) {
					item = nil
				} else {
					item = current[index]
				}
			default:
				item = nil
			}
		}
		switch item.(type) {
		case string, float64, bool:
			fields[key] = item
		}
	}
	if len(fields) == 0 {
		return nil, errReadFailed
	}
	return fields, nil
}

// JSONSession belongs to one login and one installed CAS entry. Service cookies
// stay in memory, separate from the academic client's saved cookie snapshot.
type JSONSession struct {
	mu      sync.Mutex
	owner   *Client
	host    string
	service *Client
}

func (c *Client) ReadJSON(ctx context.Context, session *JSONSession, source JSONRead) (map[string]any, error) {
	if !source.Valid() {
		return nil, errReadFailed
	}
	session.mu.Lock()
	defer session.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	active, mode := c.Status()
	if !active {
		return nil, ErrReadLogin
	}
	if session.owner == c && session.host == source.Host && session.service != nil && session.service.mode == mode {
		fields, err := session.service.fetchJSON(ctx, source)
		var failure *Error
		// A copied gateway may predate a host renewal. Try the current host
		// cookies before asking the shared recovery path for credentials.
		if !errors.Is(err, ErrReadLogin) && !(errors.As(err, &failure) && failure.ConfirmedServiceExpiry) {
			return fields, err
		}
	}
	session.service = nil
	service, err := c.connectJSON(ctx, mode, source)
	if err != nil {
		return nil, err
	}
	fields, err := service.fetchJSON(ctx, source)
	if err == nil {
		session.owner = c
		session.host = source.Host
		session.service = service
	}
	return fields, err
}

func (c *Client) connectJSON(ctx context.Context, mode string, source JSONRead) (*Client, error) {
	origin := "https://" + source.Host
	login := origin + source.Login
	entry, _ := routeServiceURL(casLogin+"?service="+url.QueryEscape(login), mode)
	endpoint, _ := url.Parse(entry)
	// Copy only cookies applicable to the CAS entry and bind them to its host.
	// Do not hold the main client's request lock during the service exchange.
	for !c.mutex.TryLock() {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(50 * time.Millisecond):
		}
	}
	transport := *c.http
	jar := NewCookieJar()
	if mode == "webvpn" {
		gateway := &url.URL{Scheme: "https", Host: vpnHost, Path: "/"}
		jar.SetCookies(gateway, c.jar.Cookies(gateway))
	}
	jar.SetCookies(endpoint, c.jar.Cookies(endpoint))
	c.mutex.Unlock()
	transport.Jar = jar
	service := &Client{http: &transport, jar: jar, mode: mode}
	body, headers, status, err := service.serviceExchangeBounded(ctx, http.MethodGet, entry, nil, http.Header{}, 1<<20)
	if err != nil || status >= 500 {
		return nil, errReadFailed
	}
	if delay := serviceRateLimit(body, headers, status); delay > 0 {
		return nil, serviceLimitError(delay)
	}
	location, parseErr := endpoint.Parse(headers.Get("Location"))
	loginRedirect := status >= 300 && status < 400 && headers.Get("Location") != "" && parseErr == nil && casLoginRedirect(location, mode)
	if loginRedirect || status == http.StatusOK && serviceCASChallenge(CASService, entry, body) {
		return nil, &Error{Code: "SERVICE_AUTH_REQUIRED", Message: ErrReadLogin.Error(), ConfirmedServiceExpiry: true}
	}
	if status == http.StatusForbidden {
		return nil, ErrReadForbidden
	}
	if status == http.StatusOK {
		return nil, errReadFailed
	}
	if status < 300 || status >= 400 {
		return nil, ErrReadLogin
	}
	target, err := RestoreServiceURL(headers.Get("Location"), origin)
	if err != nil || !strings.HasPrefix(target, login+"?") {
		return nil, ErrReadLogin
	}
	callback, err := url.Parse(target)
	if err != nil || len(callback.Query()["ticket"]) != 1 || !strings.HasPrefix(callback.Query().Get("ticket"), "ST-") {
		return nil, ErrReadLogin
	}
	// Only follow the declared callback and its landing page. Never forward a
	// ticket to a redirect target or replay a write.
	for hop := 0; hop < 8; hop++ {
		routed, _ := routeServiceURL(target, mode)
		_, headers, status, err = service.serviceExchangeBounded(ctx, http.MethodGet, routed, nil, http.Header{"Referer": {entry}}, 2<<20)
		if status == http.StatusTooManyRequests {
			return nil, serviceLimitError(serviceRateLimit(nil, headers, status))
		}
		if err != nil || status >= 500 {
			return nil, errReadFailed
		}
		if status >= 200 && status < 300 {
			return service, nil
		}
		if status == http.StatusForbidden {
			return nil, ErrReadForbidden
		}
		if status < 300 || status >= 400 || headers.Get("Location") == "" {
			return nil, ErrReadLogin
		}
		target, err = RestoreServiceURL(headers.Get("Location"), target)
		if err != nil {
			return nil, ErrReadLogin
		}
		landing, err := url.Parse(target)
		// Some CAS clients redirect back to the same callback without the ticket
		// before navigating to the application landing page.
		if err != nil || landing.Query().Has("ticket") {
			return nil, ErrReadLogin
		}
		// A service may redirect to a non-page API root after setting its
		// session cookie. Verify access with the declared JSON read itself.
		if source.LoginComplete != "" && landing.Path == source.LoginComplete {
			return service, nil
		}
		if landing.Path != source.Login && landing.Path != source.Referer && landing.Path != "/" {
			return nil, ErrReadLogin
		}
		landing.Fragment = ""
		target = landing.String()
	}
	return nil, errReadFailed
}

func (c *Client) fetchJSON(ctx context.Context, s JSONRead) (map[string]any, error) {
	origin := "https://" + s.Host
	target, _ := routeServiceURL(origin+s.Path, c.mode)
	endpoint, _ := url.Parse(target)
	headers := http.Header{"Accept": {"application/json, text/plain, */*"}, "Origin": {origin}, "Referer": {origin + s.Referer}}
	for _, cookie := range c.jar.Cookies(endpoint) {
		if cookie.Name == "XSRF-TOKEN" {
			headers.Set("X-XSRF-TOKEN", cookie.Value)
			break
		}
	}
	if c.mode == "webvpn" && headers.Get("X-XSRF-TOKEN") == "" {
		token, err := c.readVPNCookie(ctx, CASService, s.Host, s.Path, "XSRF-TOKEN", 32<<10)
		if err != nil {
			return nil, err
		}
		if token != "" {
			headers.Set("X-XSRF-TOKEN", token)
		}
	}
	payload, responseHeaders, status, err := c.serviceExchangeBounded(ctx, http.MethodGet, target, nil, headers, 256<<10)
	if err != nil {
		return nil, errReadFailed
	}
	if status == http.StatusOK {
		return s.project(payload)
	}
	if delay := serviceRateLimit(payload, responseHeaders, status); delay > 0 {
		return nil, serviceLimitError(delay)
	}
	if status == http.StatusForbidden {
		return nil, ErrReadForbidden
	}
	if status == http.StatusUnauthorized || status >= 300 && status < 400 {
		return nil, ErrReadLogin
	}
	return nil, errReadFailed
}
