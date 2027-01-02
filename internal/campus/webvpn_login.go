package campus

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"golang.org/x/net/html"
)

const vpnEntry = "https://webvpn.neu.edu.cn/login?cas_login=true"
const appQREndpoint = "https://pass.neu.edu.cn/tpass/qrLogin"

const (
	QRWeChat   = "wechat"
	QRSmartNEU = "smart_neu"
)

type vpnLoginFlow struct {
	id, kind, uuid, page, action, captcha string
	fields                                url.Values
	expires                               time.Time
	verified                              bool
	lastPoll                              time.Time
	qrProvider                            string
}

func NewLoginClient(hint string) (*Client, error) {
	if strings.TrimSpace(hint) != "" {
		return NewClient(hint)
	}
	client, err := NewClient("pending")
	if err == nil {
		client.account = ""
	}
	return client, err
}

func IsServiceAuthTarget(target string) bool {
	_, exists := campusServices[target]
	return exists || target == EvaluationService || target == CASService
}

func (client *Client) SetVPNTarget(target string) error {
	client.mutex.Lock()
	defer client.mutex.Unlock()
	if target != "primary" && !IsServiceAuthTarget(target) {
		return vpnFailure("INVALID_REQUEST", "认证目标无效")
	}
	if target != "primary" && client.account == "" {
		return vpnFailure("WEBVPN_ACCOUNT_UNVERIFIED", "子服务恢复必须绑定当前账号")
	}
	if client.authFlow != nil {
		return vpnFailure("WEBVPN_FLOW_REPLACED", "不能修改进行中的认证目标")
	}
	client.vpnTarget = target
	return nil
}

func vpnCompletedPage(page *url.URL) bool {
	if page == nil {
		return false
	}
	if page.Hostname() == "jwxt.neu.edu.cn" {
		return true
	}
	if page.Hostname() != vpnHost {
		return false
	}
	if page.Path == "/" || page.Path == "/portal" {
		return true
	}
	_, err := RestoreServiceURL(page.String(), "https://jwxt.neu.edu.cn")
	return err == nil
}

func loginID() (string, error) {
	identifier := make([]byte, 16)
	if _, err := rand.Read(identifier); err != nil {
		return "", err
	}
	identifier[6] = (identifier[6] & 15) | 64
	identifier[8] = (identifier[8] & 63) | 128
	encoded := hex.EncodeToString(identifier)
	return encoded[:8] + "-" + encoded[8:12] + "-" + encoded[12:16] + "-" + encoded[16:20] + "-" + encoded[20:], nil
}

func vpnAuthURL(target *url.URL) bool {
	if target == nil || target.Scheme != "https" || !trustedURL(target) || strings.Contains(target.Path, "\\") {
		return false
	}
	if target.Hostname() != vpnHost {
		return target.Hostname() == "pass.neu.edu.cn" || target.Hostname() == "jwxt.neu.edu.cn"
	}
	if strings.HasPrefix(target.Path, "/https/") || strings.HasPrefix(target.Path, "/https-443/") || strings.HasPrefix(target.Path, "/http/") {
		for _, origin := range []string{"https://pass.neu.edu.cn", "https://jwxt.neu.edu.cn"} {
			if _, err := RestoreServiceURL(target.String(), origin); err == nil {
				return true
			}
		}
		return false
	}
	return target.Path == "/" || target.Path == "/login" || target.Path == "/login/cas" || target.Path == "/wengine-vpn/cookie" || target.Path == "/portal"
}

func vpnUnwrapGatewayURL(target *url.URL) *url.URL {
	if target.Scheme != "https" || target.Hostname() != vpnHost || target.User != nil || (target.Port() != "" && target.Port() != "443") || target.EscapedPath() != target.Path {
		return nil
	}
	if !strings.HasPrefix(target.Path, "/https/") && !strings.HasPrefix(target.Path, "/https-443/") {
		return nil
	}
	restored, err := RestoreServiceURL(target.String(), "https://"+vpnHost)
	if err != nil {
		return nil
	}
	result, _ := url.Parse(restored)
	return result
}

func vpnWrappedGatewayCallback(target *url.URL) bool {
	callback := vpnUnwrapGatewayURL(target)
	if callback == nil || callback.Path != "/login" {
		return false
	}
	query, err := url.ParseQuery(callback.RawQuery)
	return err == nil && len(query["cas_login"]) == 1 && query.Get("cas_login") == "true" && len(query["ticket"]) == 1 && query.Get("ticket") != ""
}

func vpnGatewayTokenRedirect(previous, next *url.URL) bool {
	wrappedCallback := vpnWrappedGatewayCallback(previous)
	if unwrapped := vpnUnwrapGatewayURL(previous); unwrapped != nil {
		previous = unwrapped
	}
	if unwrapped := vpnUnwrapGatewayURL(next); unwrapped != nil {
		next = unwrapped
	}
	if next.Scheme != "https" || next.Hostname() != vpnHost || next.User != nil || (next.Port() != "" && next.Port() != "443") {
		return false
	}
	switch next.EscapedPath() {
	case "/wengine-vpn-token-login":
		return wrappedCallback
	case "/token-login":
		return previous.Hostname() == vpnHost && previous.EscapedPath() == "/wengine-vpn-token-login"
	}
	return false
}

func vpnFailure(code, message string) error { return &Error{Code: code, Message: message} }

func (client *Client) vpnSend(ctx context.Context, method, raw string, form url.Values, referer string) ([]byte, *url.URL, error) {
	return client.sendAuth(ctx, method, raw, form, referer, "webvpn")
}

func directAuthURL(target *url.URL) bool {
	return vpnAuthURL(target) && (target.Hostname() == "pass.neu.edu.cn" && strings.HasPrefix(target.EscapedPath(), "/tpass/") ||
		target.Hostname() == "jwxt.neu.edu.cn" && strings.HasPrefix(target.EscapedPath(), "/jwapp/"))
}

func (client *Client) sendAuth(ctx context.Context, method, raw string, form url.Values, referer, mode string) ([]byte, *url.URL, error) {
	target, err := url.Parse(raw)
	allowed := vpnAuthURL
	if mode == "direct" {
		allowed = directAuthURL
	}
	if err != nil || !allowed(target) {
		return nil, nil, vpnFailure("WEBVPN_UPSTREAM_REDIRECT", "认证地址不受信任，请重新登录")
	}
	var body io.Reader
	if form != nil {
		body = strings.NewReader(form.Encode())
	}
	request, err := http.NewRequestWithContext(ctx, method, raw, body)
	if err != nil {
		return nil, nil, vpnFailure("WEBVPN_UNKNOWN_ERROR", "无法创建认证请求")
	}
	request.Header.Set("User-Agent", "Mozilla/5.0 NEU-JWXT-Toolkit")
	request.Header.Set("Referer", referer)
	if target.Path == "/wengine-vpn/cookie" || target.Path == "/tpass/qrLogin" || strings.HasSuffix(target.Path, "/tpass/checkQRCodeScan") ||
		strings.HasSuffix(target.Path, "/tpass/secondAuthCode") || strings.HasSuffix(target.Path, "/currentUser.do") {
		request.Header.Set("X-Requested-With", "XMLHttpRequest")
	}
	if form != nil {
		request.Header.Set("Content-Type", "application/x-www-form-urlencoded; charset=UTF-8")
	}
	transport := *client.http
	transport.CheckRedirect = func(next *http.Request, previous []*http.Request) error {
		if len(previous) == 0 || len(previous) >= 10 || (next.Method != "GET" && next.Method != "HEAD") {
			return vpnFailure("WEBVPN_UPSTREAM_REDIRECT", "认证跳转被拒绝；已发送表单不会重放")
		}
		last := previous[len(previous)-1].URL
		if next.Method == "GET" && next.URL.Scheme == "http" && next.URL.Hostname() == "pass.neu.edu.cn" && (next.URL.Port() == "" || next.URL.Port() == "80") && next.URL.Path == "/tpass/login" {
			next.URL.Scheme, next.URL.Host = "https", "pass.neu.edu.cn"
		}
		if mode == "direct" {
			if allowed(next.URL) {
				return nil
			}
			return vpnFailure("WEBVPN_UPSTREAM_REDIRECT", "校内认证跳转被拒绝，请检查所选网络线路")
		}
		if last.Hostname() == vpnHost && next.URL.Hostname() != vpnHost && vpnAuthURL(next.URL) {
			converted, err := WebVPNURL(next.URL.String())
			if err != nil {
				return vpnFailure("WEBVPN_UPSTREAM_REDIRECT", "认证跳转地址无效")
			}
			next.URL, _ = url.Parse(converted)
			next.Host = next.URL.Host
		}
		if vpnAuthURL(next.URL) || (next.Method == "GET" && (vpnWrappedGatewayCallback(next.URL) || vpnGatewayTokenRedirect(last, next.URL))) {
			return nil
		}
		return vpnFailure("WEBVPN_UPSTREAM_REDIRECT", "认证跳转被拒绝；已发送表单不会重放")
	}
	response, err := transport.Do(request)
	if err != nil {
		var failure *Error
		if errors.As(err, &failure) {
			return nil, nil, failure
		}
		return nil, nil, vpnFailure("WEBVPN_UPSTREAM_TIMEOUT", "学校认证请求失败或超时；已发送表单不会自动重试")
	}
	defer response.Body.Close()
	payload, err := io.ReadAll(io.LimitReader(response.Body, 2*1024*1024+1))
	if academicURL(target) {
		if err := client.academicLimit(response, payload); err != nil {
			return nil, response.Request.URL, err
		}
	}
	if err != nil || len(payload) > 2*1024*1024 {
		return nil, response.Request.URL, vpnFailure("WEBVPN_UNKNOWN_ERROR", "认证响应未完整接收")
	}
	if response.StatusCode == 403 && response.Request.URL.Hostname() == vpnHost {
		for _, marker := range []string{"WebVPN仅用于我校师生在校外登录", "校园网用户无需使用WebVPN"} {
			if strings.Contains(string(payload), marker) {
				return nil, response.Request.URL, vpnFailure("WEBVPN_CAMPUS_NETWORK", "校园网无法使用WebVPN，请切换校内直连")
			}
		}
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		if academicURL(target) {
			return nil, response.Request.URL, &Error{Code: "UPSTREAM_HTTP_ERROR", Message: "学校认证接口暂不可用", upstreamStatus: response.StatusCode, loginRequired: expiredAcademicResponse(payload)}
		}
		return nil, response.Request.URL, vpnFailure("WEBVPN_UNKNOWN_ERROR", "学校认证接口暂不可用")
	}
	return payload, response.Request.URL, nil
}

func authForm(payload []byte, page *url.URL, identifier string) (url.Values, string, bool) {
	document, err := html.Parse(strings.NewReader(string(payload)))
	if err != nil {
		return nil, "", false
	}
	var selected *html.Node
	attr := func(node *html.Node, key string) string {
		for _, attribute := range node.Attr {
			if attribute.Key == key {
				return attribute.Val
			}
		}
		return ""
	}
	var find func(*html.Node)
	find = func(node *html.Node) {
		if selected != nil {
			return
		}
		if node.Type == html.ElementNode && node.Data == "form" && (attr(node, "id") == identifier || attr(node, "name") == identifier) {
			selected = node
			return
		}
		for child := node.FirstChild; child != nil; child = child.NextSibling {
			find(child)
		}
	}
	find(document)
	if selected == nil {
		return nil, "", false
	}
	action, err := page.Parse(attr(selected, "action"))
	if err != nil || !vpnAuthURL(action) {
		return nil, "", false
	}
	fields := url.Values{}
	var collect func(*html.Node)
	collect = func(node *html.Node) {
		if node.Type == html.ElementNode && node.Data == "input" && attr(node, "name") != "" {
			fields.Set(attr(node, "name"), attr(node, "value"))
		}
		for child := node.FirstChild; child != nil; child = child.NextSibling {
			collect(child)
		}
	}
	collect(selected)
	return fields, action.String(), true
}

func casPasswordForm(payload []byte, page *url.URL) bool {
	fields, _, present := authForm(payload, page, "loginForm")
	return present && fields.Get("execution") != ""
}

func casLoginChallenge(payload []byte, page *url.URL) bool {
	if casPasswordForm(payload, page) {
		return true
	}
	_, _, present := authForm(payload, page, "second_auth_form")
	return present
}

func (client *Client) StartVPNQR(ctx context.Context, provider string) (map[string]any, error) {
	return client.StartQR(ctx, provider, "webvpn")
}

func (client *Client) StartQR(ctx context.Context, provider, mode string) (map[string]any, error) {
	if provider == "" {
		provider = QRWeChat
	}
	if provider != QRWeChat && provider != QRSmartNEU {
		return nil, vpnFailure("INVALID_REQUEST", "扫码方式无效")
	}
	client.mutex.Lock()
	defer client.mutex.Unlock()
	service := vpnEntry
	switch mode {
	case "direct":
		if client.vpnTarget != "" && client.vpnTarget != "primary" {
			return nil, vpnFailure("INVALID_REQUEST", "校内扫码仅用于主账号登录")
		}
		service = primaryService
	case "webvpn":
	default:
		return nil, vpnFailure("INVALID_REQUEST", "访问线路无效")
	}
	client.authFlow = nil
	client.vpnSource, client.vpnServiceState, client.vpnGatewayVerified = "qr", "", false
	client.setStatus(false, mode)
	login := casLogin + "?" + url.Values{"service": {service}}.Encode()
	_, page, err := client.sendAuth(ctx, "GET", login, nil, "", mode)
	if err != nil {
		return nil, err
	}
	if page.Hostname() != "pass.neu.edu.cn" || page.Path != "/tpass/login" {
		return nil, vpnFailure("WEBVPN_UPSTREAM_REDIRECT", "统一认证未进入扫码页面")
	}
	identifier, err := loginID()
	if err != nil {
		return nil, err
	}
	var token, content string
	lifetime, interval := 180, 3
	if provider == QRSmartNEU {
		params := url.Values{"action": {"create"}, "service": {service}}
		body, _, err := client.sendAuth(ctx, "GET", appQREndpoint+"?"+params.Encode(), nil, page.String(), mode)
		if err != nil {
			return nil, err
		}
		var result struct {
			Status  string `json:"status"`
			Token   string `json:"token"`
			URL     string `json:"qrUrl"`
			Expires int    `json:"expiresIn"`
		}
		if json.Unmarshal(body, &result) != nil || result.Status != "ok" || result.Token == "" || len(result.Token) > 512 || result.Expires <= 0 {
			return nil, vpnFailure("WEBVPN_UNKNOWN_ERROR", "学校未提供可用的智慧东大二维码")
		}
		qr, err := url.Parse(result.URL)
		if err != nil || !vpnAuthURL(qr) || qr.Hostname() != "pass.neu.edu.cn" || qr.EscapedPath() != "/tpass/qrAuth" || qr.Fragment != "" {
			return nil, vpnFailure("WEBVPN_UPSTREAM_REDIRECT", "学校二维码地址不受信任")
		}
		query, err := url.ParseQuery(qr.RawQuery)
		if err != nil || len(query) != 1 || len(query["t"]) != 1 || query.Get("t") != result.Token {
			return nil, vpnFailure("WEBVPN_UNKNOWN_ERROR", "学校二维码与本次登录不匹配")
		}
		token, content, lifetime, interval = result.Token, qr.String(), min(result.Expires, 180), 2
	} else {
		token, err = loginID()
		if err != nil {
			return nil, err
		}
		content = "https://pass.neu.edu.cn/tpass/qyQrLogin?uuid=" + token + "&service=" + service
	}
	client.authFlow = &vpnLoginFlow{id: identifier, kind: "qr", uuid: token, page: page.String(), qrProvider: provider, expires: time.Now().Add(time.Duration(lifetime) * time.Second)}
	return map[string]any{"status": "pending", "flow_id": identifier, "qr_provider": provider, "qr_content": content, "expires_in": lifetime, "poll_interval": interval, "network_mode": mode}, nil
}

func (client *Client) vpnFlow(identifier, kind string) (*vpnLoginFlow, error) {
	flow := client.authFlow
	if flow == nil || flow.id != identifier || flow.kind != kind {
		return nil, vpnFailure("WEBVPN_FLOW_REPLACED", "登录流程不存在或已被替换")
	}
	if !time.Now().Before(flow.expires) {
		client.authFlow = nil
		return nil, vpnFailure("WEBVPN_FLOW_EXPIRED", "登录流程已过期，请重新开始")
	}
	return flow, nil
}

func (client *Client) PollVPNQR(ctx context.Context, identifier string) (map[string]any, error) {
	client.mutex.Lock()
	defer client.mutex.Unlock()
	flow, err := client.vpnFlow(identifier, "qr")
	if err != nil {
		return nil, err
	}
	interval := 3 * time.Second
	if flow.qrProvider == QRSmartNEU {
		interval = 2 * time.Second
	}
	if time.Since(flow.lastPoll) < interval {
		return map[string]any{"status": "pending"}, nil
	}
	flow.lastPoll = time.Now()
	endpoint := "https://pass.neu.edu.cn/tpass/checkQRCodeScan?" + url.Values{"uuid": {flow.uuid}, "random": {fmt.Sprint(time.Now().UnixNano())}}.Encode()
	if flow.qrProvider == QRSmartNEU {
		endpoint = appQREndpoint + "?" + url.Values{"action": {"check"}, "t": {flow.uuid}}.Encode()
	}
	payload, _, err := client.sendAuth(ctx, "GET", endpoint, nil, flow.page, client.mode)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(string(payload)) == "" {
		return map[string]any{"status": "pending"}, nil
	}
	var result map[string]any
	if json.Unmarshal(payload, &result) != nil || result == nil {
		return nil, vpnFailure("WEBVPN_UPSTREAM_NON_JSON", "扫码状态响应无法识别")
	}
	redirect, _ := result["redirect_url"].(string)
	if flow.qrProvider == QRSmartNEU {
		switch result["status"] {
		case "wait":
			return map[string]any{"status": "pending"}, nil
		case "scanned":
			return map[string]any{"status": "scanned", "message": "已扫码，请在智慧东大 App 中确认登录"}, nil
		case "cancel", "expired", "invalid":
			client.authFlow = nil
			status, message := "expired", "二维码已失效，请重新获取"
			if result["status"] == "cancel" {
				status, message = "cancelled", "已在手机上取消登录，请重新获取二维码"
			}
			return map[string]any{"status": status, "message": message}, nil
		case "ok":
			if redirect == "" {
				return nil, vpnFailure("WEBVPN_UPSTREAM_NON_JSON", "学校未返回扫码登录回调")
			}
		default:
			return nil, vpnFailure("WEBVPN_UPSTREAM_NON_JSON", "扫码状态响应无法识别")
		}
	}
	if redirect == "" {
		return map[string]any{"status": "pending"}, nil
	}
	base, _ := url.Parse(flow.page)
	callback, err := base.Parse(redirect)
	if err != nil || (client.mode == "direct" && !directAuthURL(callback)) ||
		(client.mode == "webvpn" && (!vpnAuthURL(callback) || (callback.Hostname() != "pass.neu.edu.cn" && callback.Hostname() != vpnHost))) {
		return nil, vpnFailure("WEBVPN_UPSTREAM_REDIRECT", "扫码回调地址不受信任")
	}
	client.authFlow = nil
	payload, page, err := client.sendAuth(ctx, "GET", callback.String(), nil, flow.page, client.mode)
	if err != nil {
		return nil, err
	}
	if fields, action, ok := authForm(payload, page, "second_auth_form"); ok {
		return client.beginVPNSMS(ctx, flow.id, page, action, fields)
	}
	if err := client.completeQRSession(ctx); err != nil {
		return nil, err
	}
	client.authFlow = nil
	return client.vpnAuthenticated(), nil
}

func (client *Client) completeQRSession(ctx context.Context) error {
	if client.mode != "direct" {
		return client.completeVPN(ctx)
	}
	const currentUser = "https://jwxt.neu.edu.cn/jwapp/sys/homeapp/api/home/currentUser.do"
	payload, page, err := client.sendAuth(ctx, "POST", currentUser, url.Values{}, primaryService, "direct")
	if err != nil {
		return err
	}
	account, err := campusIdentity(payload)
	if !directCASResource(page, currentUser) || err != nil {
		return vpnFailure("WEBVPN_SESSION_ESTABLISH_FAILED", "校内教务身份尚未核验，请检查校园网络后重试")
	}
	if client.account != "" && client.account != account {
		return vpnFailure("WEBVPN_ACCOUNT_MISMATCH", "扫码账号与当前账号不一致，请重新登录")
	}
	client.account = account
	client.setStatus(true, "direct")
	return nil
}

func (client *Client) StartVPNPassword(ctx context.Context, password string) (map[string]any, error) {
	client.mutex.Lock()
	defer client.mutex.Unlock()
	if client.account == "" || password == "" || len(password) > 1024 {
		return nil, vpnFailure("INVALID_PASSWORD", "请输入有效账号和密码")
	}
	client.authFlow = nil
	client.vpnSource, client.vpnServiceState, client.vpnGatewayVerified = "password", "", false
	client.setStatus(false, "webvpn")
	payload, page, err := client.vpnSend(ctx, "GET", vpnEntry, nil, "")
	if err != nil {
		return nil, err
	}
	if page.Hostname() != vpnHost || !strings.HasSuffix(page.Path, "/tpass/login") {
		return nil, vpnFailure("WEBVPN_UPSTREAM_REDIRECT", "未能打开WebVPN统一认证页面")
	}
	hidden, key, _ := loginFields(payload)
	if key == "" {
		key = defaultPublicKey
	}
	form, err := credentialForm(client.account, password, key, hidden)
	if err != nil {
		return nil, vpnFailure("BAD_KEY", "学校登录加密参数不可用")
	}
	action := page.String()
	if _, resolved, ok := authForm(payload, page, "loginForm"); ok {
		action = resolved
	}
	actionURL, _ := url.Parse(action)
	if actionURL.Hostname() != vpnHost || !strings.HasSuffix(actionURL.Path, "/tpass/login") {
		return nil, vpnFailure("WEBVPN_UPSTREAM_REDIRECT", "登录表单地址不受信任")
	}
	payload, page, err = client.vpnSend(ctx, "POST", action, form, page.String())
	if err != nil {
		return nil, err
	}
	if fields, action, ok := authForm(payload, page, "second_auth_form"); ok {
		identifier, err := loginID()
		if err != nil {
			return nil, err
		}
		return client.beginVPNSMS(ctx, identifier, page, action, fields)
	}
	_, _, message := loginFields(payload)
	if passwordRejected(message) {
		return nil, vpnFailure("WRONG_PASSWORD", "账号或密码错误")
	}
	if strings.HasSuffix(page.Path, "/tpass/login") {
		return nil, vpnFailure("LOGIN_REJECTED", "学校认证尚未完成，请重新登录")
	}
	client.vpnGatewayVerified = vpnCompletedPage(page)
	if err := client.completeVPN(ctx); err != nil {
		return nil, err
	}
	return client.vpnAuthenticated(), nil
}

func (client *Client) beginVPNSMS(ctx context.Context, identifier string, page *url.URL, action string, fields url.Values) (map[string]any, error) {
	valid := false
	if client.mode == "direct" {
		endpoint, err := url.Parse(action)
		valid = err == nil && directAuthURL(endpoint) && endpoint.Hostname() == "pass.neu.edu.cn" &&
			directAuthURL(page) && page.Hostname() == "pass.neu.edu.cn"
	} else {
		resolved, err := RestoreServiceURL(action, "https://pass.neu.edu.cn")
		valid = page.Hostname() == vpnHost && strings.Contains(page.Path, "/tpass/") && err == nil && strings.HasPrefix(resolved, "https://pass.neu.edu.cn/tpass/")
	}
	if !valid {
		return nil, vpnFailure("WEBVPN_UPSTREAM_REDIRECT", "二次认证地址不受信任")
	}
	client.authFlow = &vpnLoginFlow{id: identifier, kind: "sms", page: page.String(), action: action, fields: fields, expires: time.Now().Add(6 * time.Minute)}
	result, err := client.vpnCaptcha(ctx, client.authFlow)
	if result == nil {
		result = map[string]any{}
	}
	result["status"], result["flow_id"], result["expires_in"] = "sms_required", identifier, 300
	return result, err
}

func (client *Client) vpnCaptcha(ctx context.Context, flow *vpnLoginFlow) (map[string]any, error) {
	flow.captcha = ""
	page, _ := url.Parse(flow.page)
	query := fmt.Sprint(time.Now().UnixNano())
	if client.mode == "webvpn" {
		query = "vpn-1&" + query
	}
	endpoint := page.ResolveReference(&url.URL{Path: "code", RawQuery: query})
	payload, final, err := client.sendAuth(ctx, "GET", endpoint.String(), nil, flow.page, client.mode)
	if err != nil {
		return nil, err
	}
	if final.Host != endpoint.Host || final.EscapedPath() != endpoint.EscapedPath() {
		return nil, vpnFailure("WEBVPN_UPSTREAM_REDIRECT", "验证码请求被重定向，请重新登录")
	}
	media := ""
	switch {
	case len(payload) >= 6 && (string(payload[:6]) == "GIF87a" || string(payload[:6]) == "GIF89a"):
		media = "image/gif"
	case len(payload) >= 8 && string(payload[:8]) == "\x89PNG\r\n\x1a\n":
		media = "image/png"
	case len(payload) >= 3 && string(payload[:3]) == "\xff\xd8\xff":
		media = "image/jpeg"
	case len(payload) >= 12 && string(payload[:4]) == "RIFF" && string(payload[8:12]) == "WEBP":
		media = "image/webp"
	}
	if media == "" {
		return nil, vpnFailure("WEBVPN_CAPTCHA_FETCH_FAILED", "学校未返回有效验证码图片，请刷新重试")
	}
	flow.captcha = ""
	return map[string]any{"captcha_image": "data:" + media + ";base64," + base64.StdEncoding.EncodeToString(payload)}, nil
}

func (client *Client) RefreshVPNCaptcha(ctx context.Context, identifier string) (map[string]any, error) {
	client.mutex.Lock()
	defer client.mutex.Unlock()
	flow, err := client.vpnFlow(identifier, "sms")
	if err != nil {
		return nil, err
	}
	if flow.verified {
		return vpnSessionPending(flow), nil
	}
	result, err := client.vpnCaptcha(ctx, flow)
	if err != nil {
		return nil, err
	}
	flow.expires = time.Now().Add(6 * time.Minute)
	result["status"], result["expires_in"] = "captcha_refreshed", 300
	return result, nil
}

func (client *Client) SendVPNSMS(ctx context.Context, identifier, captcha string) (map[string]any, error) {
	client.mutex.Lock()
	defer client.mutex.Unlock()
	flow, err := client.vpnFlow(identifier, "sms")
	if err != nil {
		return nil, err
	}
	if flow.verified {
		return vpnSessionPending(flow), nil
	}
	captcha = strings.TrimSpace(captcha)
	if captcha == "" || len(captcha) > 32 {
		return nil, vpnFailure("WEBVPN_CAPTCHA_INVALID", "请输入图形验证码")
	}
	flow.captcha = captcha
	page, _ := url.Parse(flow.page)
	endpoint := page.ResolveReference(&url.URL{Path: "secondAuthCode"})
	if client.mode == "webvpn" {
		endpoint.RawQuery = "vpn-12-o2-pass.neu.edu.cn"
	}
	payload, _, err := client.sendAuth(ctx, "POST", endpoint.String(), url.Values{"code": {captcha}, "method": {"mobile"}}, flow.page, client.mode)
	if err != nil {
		return nil, err
	}
	var result map[string]any
	if json.Unmarshal(payload, &result) != nil || result == nil {
		return nil, vpnFailure("WEBVPN_UPSTREAM_NON_JSON", "短信接口返回了无法识别的响应")
	}
	code, message := vpnResponseCode(result)
	if graphicCaptchaRejected(code, message) {
		return client.vpnCaptchaRejected(ctx, flow)
	}
	if code == "send" || code == "success" || code == "ok" || code == "0" || result["success"] == true {
		flow.expires = time.Now().Add(6 * time.Minute)
		return map[string]any{"status": "sent", "expires_in": 300}, nil
	}
	if code == "max" || strings.Contains(message, "频繁") {
		return nil, vpnFailure("WEBVPN_SMS_RATE_LIMITED", "发送过于频繁，请稍后重试")
	}
	if code == "unknow" {
		return nil, vpnFailure("WEBVPN_SMS_PHONE_UNBOUND", "统一认证未绑定手机号")
	}
	return nil, vpnFailure("WEBVPN_SMS_INVALID", "短信验证码发送失败，请核对后重试")
}

func vpnResponseCode(result map[string]any) (string, string) {
	code := ""
	for _, key := range []string{"info", "code", "status"} {
		if value, ok := result[key]; ok && value != nil {
			code = strings.ToLower(fmt.Sprint(value))
			break
		}
	}
	message, _ := result["message"].(string)
	if message == "" {
		message, _ = result["msg"].(string)
	}
	return code, message
}

func graphicCaptchaRejected(code, message string) bool {
	if code == "codeerr" || code == "captcha_error" || code == "captcha_invalid" {
		return true
	}
	if strings.Contains(message, "短信") {
		return false
	}
	for _, kind := range []string{"图形验证码", "图片验证码", "验证码错误", "验证码不正确", "校验码"} {
		for _, failure := range []string{"错误", "不正确", "失败", "失效", "过期", "不匹配", "为空"} {
			if strings.Contains(message, kind) && strings.Contains(message, failure) {
				return true
			}
		}
	}
	return false
}

func (client *Client) vpnCaptchaRejected(ctx context.Context, flow *vpnLoginFlow) (map[string]any, error) {
	result, _ := client.vpnCaptcha(ctx, flow)
	if result == nil {
		result = map[string]any{}
	}
	result["status"], result["flow_id"], result["expires_in"] = "sms_required", flow.id, max(0, int(time.Until(flow.expires).Seconds())-60)
	return result, vpnFailure("WEBVPN_CAPTCHA_INVALID", "图形验证码错误，请重新填写")
}

func (client *Client) VerifyVPNSMS(ctx context.Context, identifier, code string) (map[string]any, error) {
	client.mutex.Lock()
	defer client.mutex.Unlock()
	flow, err := client.vpnFlow(identifier, "sms")
	if err != nil {
		return nil, err
	}
	if !flow.verified {
		code = strings.TrimSpace(code)
		if code == "" || len(code) > 32 {
			return nil, vpnFailure("WEBVPN_SMS_INVALID", "请输入有效短信验证码")
		}
		form := url.Values{}
		for key, values := range flow.fields {
			form[key] = append([]string{}, values...)
		}
		form.Set("imgCode", flow.captcha)
		form.Set("scendAuthCode", code)
		if form.Get("method") == "" {
			form.Set("method", "mobile")
		}
		if form.Get("_eventId") == "" {
			form.Set("_eventId", "submit")
		}
		payload, page, err := client.sendAuth(ctx, "POST", flow.action, form, flow.page, client.mode)
		if err != nil {
			return nil, err
		}
		var result map[string]any
		json.Unmarshal(payload, &result)
		status, message := vpnResponseCode(result)
		if graphicCaptchaRejected(status, message) {
			return client.vpnCaptchaRejected(ctx, flow)
		}
		_, _, challenge := authForm(payload, page, "second_auth_form")
		if challenge || strings.HasSuffix(page.Path, "/tpass/login") || status == "timeout" || status == "codeerror" || status == "sms_error" || status == "invalid" || result["success"] == false {
			return nil, vpnFailure("WEBVPN_SMS_INVALID", "短信验证码错误或过期，请核对后重试")
		}
		flow.verified = true
		client.vpnGatewayVerified = vpnCompletedPage(page)
		flow.expires = time.Now().Add(5 * time.Minute)
		flow.fields = nil
		flow.captcha = ""
	}
	if err := client.completeQRSession(ctx); err != nil {
		if failure, ok := err.(*Error); ok && (failure.Code == "WEBVPN_ACCOUNT_MISMATCH" || failure.Code == "WEBVPN_ACCOUNT_UNVERIFIED" || failure.Code == "WEBVPN_CAMPUS_NETWORK") {
			client.authFlow = nil
			return nil, err
		}
		return vpnSessionPending(flow), nil
	}
	client.authFlow = nil
	return client.vpnAuthenticated(), nil
}

func vpnSessionPending(flow *vpnLoginFlow) map[string]any {
	return map[string]any{"status": "session_pending", "sms_verified": true, "flow_id": flow.id, "expires_in": max(0, int(time.Until(flow.expires).Seconds())), "error_code": "WEBVPN_SESSION_ESTABLISH_FAILED", "message": "短信已验证，请继续建立会话，无需再次提交短信验证码"}
}
func (client *Client) vpnAuthenticated() map[string]any {
	target := client.vpnTarget
	if target == "" {
		target = "primary"
	}
	state := client.vpnServiceState
	if state == "" {
		state = "authenticated"
	}
	return map[string]any{"status": "authenticated", "username": client.account, "network_mode": client.mode, "target_service": target, "service_auth_state": state}
}

func (client *Client) completeVPNService(ctx context.Context) error {
	client.vpnServiceState = "authenticated"
	if client.vpnTarget == EvaluationService {
		if err := client.ensureEvaluationToken(ctx); err != nil {
			return err
		}
		client.setStatus(true, "webvpn")
		return nil
	}
	if err := client.ensureService(ctx, client.vpnTarget, "webvpn", false); err != nil {
		client.vpnServiceState = "service_unavailable"
		var failure *Error
		if errors.As(err, &failure) {
			if failure.Code == "WEBVPN_CAMPUS_NETWORK" {
				return err
			}
			if failure.Code == "JWXK_NOT_IN_SELECTION_ROUND" {
				client.vpnServiceState = "not_in_selection_round"
			}
			if failure.Code == "SERVICE_AUTH_REQUIRED" {
				client.vpnServiceState = "login_required"
			}
		}
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	client.setStatus(true, "webvpn")
	return nil
}

func campusIdentity(payload []byte) (string, error) {
	var result struct {
		Code json.RawMessage `json:"code"`
		Data struct {
			Account string `json:"userId"`
		} `json:"datas"`
	}
	if json.Unmarshal(payload, &result) != nil || (string(result.Code) != "0" && string(result.Code) != `"0"`) {
		return "", vpnFailure("WEBVPN_SESSION_ESTABLISH_FAILED", "学校身份尚未核验")
	}
	return NormalizeAccount(result.Data.Account)
}

func (client *Client) completeVPN(ctx context.Context) error {
	cas, _ := url.Parse(casLogin)
	for _, cookie := range client.jar.Cookies(cas) {
		if cookie.Name != "CASTGC" {
			continue
		}
		endpoint := "https://" + vpnHost + "/wengine-vpn/cookie?" + url.Values{"method": {"set"}, "host": {"pass.neu.edu.cn"}, "scheme": {"https"}, "path": {"/tpass/login"}, "ck_data": {"CASTGC=" + cookie.Value}}.Encode()
		if _, _, err := client.vpnSend(ctx, "POST", endpoint, url.Values{}, vpnEntry); err != nil {
			return err
		}
		break
	}
	// A shared CAS gateway must pass the same account check as a primary login.
	serviceLogin := client.vpnTarget != CASService && IsServiceAuthTarget(client.vpnTarget)
	if serviceLogin && client.vpnSource == "password" && client.vpnGatewayVerified && client.account != "" {
		return client.completeVPNService(ctx)
	}
	var lastFailure error
	hadResponse := false
	for attempt := 0; attempt < 2; attempt++ {
		if attempt == 1 {
			endpoint, _ := WebVPNURL(primaryService)
			if _, _, err := client.vpnSend(ctx, "GET", endpoint, nil, vpnEntry); err != nil {
				if failure, ok := err.(*Error); ok && failure.Code == "SERVICE_RATE_LIMIT" {
					return err
				}
			}
		}
		endpoint, _ := WebVPNURL("https://jwxt.neu.edu.cn/jwapp/sys/homeapp/api/home/currentUser.do")
		payload, final, err := client.vpnSend(ctx, "POST", endpoint, url.Values{}, vpnEntry)
		if err != nil {
			lastFailure = identityRequestError(err, final, endpoint)
			if failure, ok := err.(*Error); ok && (failure.Code == "WEBVPN_CAMPUS_NETWORK" || failure.Code == "SERVICE_RATE_LIMIT") {
				return err
			}
			continue
		}
		hadResponse = true
		account, err := campusIdentity(payload)
		if err != nil {
			continue
		}
		if client.account != "" && client.account != account {
			return vpnFailure("WEBVPN_ACCOUNT_MISMATCH", "扫码或认证账号与当前账号不一致，请重新登录")
		}
		client.account = account
		if serviceLogin {
			return client.completeVPNService(ctx)
		}
		client.setStatus(true, "webvpn")
		return nil
	}
	if IsServiceAuthTarget(client.vpnTarget) && client.vpnSource == "qr" {
		return vpnFailure("WEBVPN_ACCOUNT_UNVERIFIED", "暂时无法核验扫码账号归属，请改用同账号密码恢复；当前主会话未改变")
	}
	if !hadResponse && lastFailure != nil {
		return lastFailure
	}
	return vpnFailure("WEBVPN_SESSION_ESTABLISH_FAILED", "学校身份尚未核验，请继续建立会话")
}

func (client *Client) VerifyVPN(ctx context.Context) error {
	client.mutex.Lock()
	defer client.mutex.Unlock()
	client.vpnTarget, client.vpnSource = "primary", ""
	client.vpnGatewayVerified = false
	client.setStatus(false, "webvpn")
	return client.completeVPN(ctx)
}
