package campus

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const evaluationHost = "zljk.neu.edu.cn"
const evaluationOrigin = "http://" + evaluationHost
const evaluationCallback = evaluationOrigin + "/caslogin"
const EvaluationService = "evaluation"
const EvaluationSavePath = "/api/TSysDdEvalResultJdpController/tSysDdEvalResultJdp/saveJdp"

func evaluationAuthError() *Error {
	return &Error{Code: "EVALUATION_AUTH_REQUIRED", Message: "评教系统暂未接受当前认证，刷新评教任务可重新连接"}
}

func evaluationCASChallenge(location *url.URL, mode string) bool {
	if location == nil || location.User != nil || location.Fragment != "" {
		return false
	}
	if directCASResource(location, casLogin) {
		return true
	}
	if mode != "webvpn" || location.Scheme != "https" || location.Host != vpnHost {
		return false
	}
	proxy, _ := WebVPNURL(casLogin)
	return location.Path == "/login" || directCASResource(location, proxy)
}

func IsEvaluationRead(path string) bool {
	reference, err := url.Parse(path)
	if err != nil {
		return false
	}
	path = reference.Path
	switch path {
	case "/api/qsmart/datacenter/TSysCycleController/tSysCycle/findCycle",
		"/api/TSysDdJxapController/tSysDdJxap/findJdpXqByTaskidHZ",
		"/api/TSysDdJxapController/tSysDdJxap/findJdpXqByTaskid",
		"/api/TSysDdEvalTargetController/queryEvalTargetTreeForEval":
		return true
	}
	task, found := strings.CutPrefix(path, "/api/TSysDdKbxxController/getTasklib/")
	return found && task != "" && !strings.Contains(task, "/")
}

func (client *Client) evaluationExchange(ctx context.Context, method, target string, body []byte, token string) ([]byte, http.Header, int, error) {
	if client.mode == "webvpn" {
		var err error
		target, err = WebVPNURL(target)
		if err != nil {
			return nil, nil, 0, err
		}
	}
	request, err := http.NewRequestWithContext(ctx, method, target, bytes.NewReader(body))
	if err != nil {
		return nil, nil, 0, &Error{Code: "INVALID_REQUEST", Message: "无法创建评教请求"}
	}
	request.Header.Set("User-Agent", "Mozilla/5.0 NEU-JWXT-Toolkit")
	request.Header.Set("Accept", "application/json, text/plain, */*")
	if token != "" {
		request.Header.Set("Authorization", "Bearer "+token)
		request.Header.Set("X-Tenant-ID", "default")
		request.Header.Set("Content-Type", "application/json; charset=UTF-8")
		request.Header.Set("Origin", evaluationOrigin)
		request.Header.Set("Referer", evaluationOrigin+"/evaluate/studentEvaluate/student-jdp/index")
	}
	transport := *client.http
	transport.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	response, err := transport.Do(request)
	if err != nil {
		return nil, nil, 0, &Error{Code: "UPSTREAM_UNAVAILABLE", Message: "评教请求失败或超时，已发送操作不会自动重试"}
	}
	defer response.Body.Close()
	payload, err := io.ReadAll(io.LimitReader(response.Body, 16*1024*1024+1))
	if err != nil || len(payload) > 16*1024*1024 {
		return nil, nil, response.StatusCode, &Error{Code: "UPSTREAM_RESPONSE_INVALID", Message: "评教响应过大或未完整接收", upstreamStatus: response.StatusCode}
	}
	return payload, response.Header, response.StatusCode, nil
}

func (client *Client) ensureEvaluationToken(ctx context.Context) error {
	if time.Now().Before(client.serviceCooldown[EvaluationService]) {
		return serviceFailure("SERVICE_RATE_LIMIT", "学校限制了评教请求频率，请稍后重试")
	}
	if client.evaluationToken != "" && time.Until(client.evaluationExpiry) > time.Minute {
		return nil
	}
	client.evaluationToken = ""
	entry := casLogin + "?" + url.Values{"service": {evaluationCallback}}.Encode()
	payload, headers, status, err := client.evaluationExchange(ctx, http.MethodGet, entry, nil, "")
	if err != nil {
		return err
	}
	if delay := serviceRateLimit(payload, headers, status); delay > 0 {
		return client.recordServiceLimit(EvaluationService, delay)
	}
	if status >= 500 {
		return serviceFailure("SERVICE_TEMPORARILY_UNAVAILABLE", "学校统一认证暂时不可用，请稍后重试")
	}
	if err := serviceAccess(payload); err != nil {
		return err
	}
	routed, _ := routeServiceURL(entry, client.mode)
	page, _ := url.Parse(routed)
	location, parseErr := page.Parse(headers.Get("Location"))
	loginForm := status == http.StatusOK && casLoginChallenge(payload, page)
	loginRedirect := (status == http.StatusFound || status == http.StatusSeeOther) && headers.Get("Location") != "" && parseErr == nil && evaluationCASChallenge(location, client.mode)
	if loginForm || loginRedirect {
		return &Error{Code: "EVALUATION_AUTH_REQUIRED", Message: "评教系统需要续接学校统一认证，请刷新任务重试", ConfirmedServiceExpiry: true}
	}
	if status != 302 && status != 303 {
		return serviceFailure("UPSTREAM_RESPONSE_INVALID", "学校没有返回可用的评教登录票据")
	}
	if parseErr != nil {
		return serviceFailure("UPSTREAM_REDIRECT", "评教登录跳转地址无效")
	}
	return client.exchangeEvaluationTicket(ctx, location)
}

func (client *Client) exchangeEvaluationTicket(ctx context.Context, location *url.URL) error {
	expected, _ := routeServiceURL(evaluationCallback, client.mode)
	if !(directCASResource(location, expected) || directCASResource(location, evaluationCallback)) || location.Fragment != "" {
		return serviceFailure("UPSTREAM_REDIRECT", "评教登录未返回登记的回调地址")
	}
	ticket := location.Query().Get("ticket")
	if ticket == "" || len(ticket) > 4096 || strings.ContainsAny(ticket, "\r\n\x00") {
		return serviceFailure("UPSTREAM_RESPONSE_INVALID", "评教登录票据无效")
	}
	payload, headers, status, err := client.evaluationExchange(ctx, http.MethodGet, evaluationOrigin+"/api/cas_ticket_verify?"+url.Values{"ticket": {ticket}}.Encode(), nil, "")
	if err != nil {
		return err
	}
	if delay := serviceRateLimit(payload, headers, status); delay > 0 {
		return client.recordServiceLimit(EvaluationService, delay)
	}
	var response struct {
		Token string `json:"accessToken"`
	}
	if status != 200 || json.Unmarshal(payload, &response) != nil || response.Token == "" || len(response.Token) > 16384 || strings.ContainsAny(response.Token, "\r\n\x00") {
		return serviceFailure("UPSTREAM_RESPONSE_INVALID", "评教系统没有签发可用的令牌")
	}
	expires := time.Now().Add(time.Hour)
	parts := strings.Split(response.Token, ".")
	if len(parts) == 3 {
		claims, decodeErr := base64.RawURLEncoding.DecodeString(parts[1])
		var metadata struct {
			Expiry int64 `json:"exp"`
		}
		if decodeErr == nil && json.Unmarshal(claims, &metadata) == nil && metadata.Expiry > 0 {
			expires = time.Unix(metadata.Expiry, 0)
		}
	}
	if !expires.After(time.Now()) {
		return serviceFailure("UPSTREAM_RESPONSE_INVALID", "评教系统签发的令牌已过期")
	}
	client.evaluationToken, client.evaluationExpiry = response.Token, expires
	return nil
}

func (client *Client) recoverDirectEvaluation(ctx context.Context, password string) error {
	candidate, err := NewClient(client.account)
	if err != nil {
		return err
	}
	candidate.http.Transport = client.http.Transport
	err = candidate.loginDirectService(ctx, password, evaluationCallback, evaluationHost, func(location *url.URL) error {
		return candidate.exchangeEvaluationTicket(ctx, location)
	})
	if err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	client.evaluationToken, client.evaluationExpiry = candidate.evaluationToken, candidate.evaluationExpiry
	return nil
}

func (client *Client) EvaluationRequest(ctx context.Context, path string, body json.RawMessage) ([]byte, error) {
	client.mutex.Lock()
	defer client.mutex.Unlock()
	if active, _ := client.Status(); !active {
		return nil, &Error{Code: "AUTH_REQUIRED", Message: "教务连接正在恢复，请稍后重试"}
	}
	reference, err := url.Parse(path)
	if err != nil || reference.IsAbs() || reference.Host != "" || reference.Fragment != "" || !strings.HasPrefix(reference.Path, "/api/") || strings.Contains(reference.Path, "..") || strings.ContainsAny(reference.Path, "\\%\r\n\x00") {
		return nil, &Error{Code: "UNTRUSTED_URL", Message: "评教接口地址无效"}
	}
	if body != nil && !json.Valid(body) {
		return nil, &Error{Code: "INVALID_REQUEST", Message: "评教请求格式无效"}
	}
	read := IsEvaluationRead(path)
	if err := client.ensureEvaluationToken(ctx); err != nil {
		if read {
			return nil, err
		}
		return nil, &Error{Code: "EVALUATION_NOT_SENT", Message: "评教服务连接尚未建立，未发送评价，请恢复连接后重试"}
	}
	payload, status, err := client.sendEvaluation(ctx, path, body, read)
	if read && err == nil && (status == http.StatusUnauthorized || status == http.StatusForbidden) {
		if err := client.ensureEvaluationToken(ctx); err != nil {
			return nil, err
		}
		payload, status, err = client.sendEvaluation(ctx, path, body, read)
	}
	if err != nil {
		return nil, err
	}
	if status == 401 || status == 403 || (status >= 300 && status < 400) {
		failure := evaluationAuthError()
		failure.upstreamStatus = status
		return nil, failure
	}
	if status < 200 || status >= 300 {
		failure := &Error{Code: "UPSTREAM_HTTP_ERROR", Message: "评教服务返回异常，请核对操作结果", upstreamStatus: status}
		if path == EvaluationSavePath && (status == http.StatusBadRequest || status == http.StatusUnprocessableEntity) {
			return payload, failure
		}
		return nil, failure
	}
	return payload, nil
}

func (client *Client) sendEvaluation(ctx context.Context, path string, body json.RawMessage, read bool) ([]byte, int, error) {
	payload, headers, status, err := client.evaluationExchange(ctx, http.MethodPost, evaluationOrigin+path, body, client.evaluationToken)
	if read && err == nil {
		if delay := serviceRateLimit(payload, headers, status); delay > 0 {
			return nil, status, client.recordServiceLimit(EvaluationService, delay)
		}
	}
	if status == http.StatusUnauthorized || status == http.StatusForbidden || (status >= 300 && status < 400) {
		client.evaluationToken = ""
	}
	return payload, status, err
}
