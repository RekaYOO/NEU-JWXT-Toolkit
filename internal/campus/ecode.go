package campus

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const ecodeOrigin = "https://ecode.neu.edu.cn"

// Ecode 仅包含展示本人动态码所需的字段。
type Ecode struct {
	Code        string      `json:"qrCode"`
	InvalidTime json.Number `json:"qrInvalidTime,omitempty"`
}

// 只复制适用于 CAS 地址的 Cookie。独立会话不会占用主教务请求锁等待出码，
// 也不会把校园码服务的 Cookie 写回主会话。
func (client *Client) ecodeSession() (*Client, []*http.Cookie, error) {
	client.mutex.Lock()
	defer client.mutex.Unlock()
	client.stateMutex.Lock()
	defer client.stateMutex.Unlock()
	if !client.loggedIn || client.mode != "direct" {
		return nil, nil, serviceFailure("SERVICE_AUTH_REQUIRED", "请使用直连方式登录后再打开 E 码通")
	}
	if client.ecode == nil {
		child, err := NewClient(client.account)
		if err != nil {
			return nil, nil, err
		}
		child.http.Transport = client.http.Transport
		client.ecode = child
	}
	login, _ := url.Parse(casLogin)
	return client.ecode, client.jar.Cookies(login), nil
}

func (client *Client) CurrentEcode(ctx context.Context) (Ecode, error) {
	session, cookies, err := client.ecodeSession()
	if err != nil {
		return Ecode{}, err
	}
	if !session.mutex.TryLock() {
		return Ecode{}, serviceFailure("SERVICE_BUSY", "正在获取校园码")
	}
	defer session.mutex.Unlock()
	if delay := time.Until(session.serviceCooldown["ecode"]); delay > 0 {
		return Ecode{}, serviceLimitError(delay)
	}
	current, err := session.fetchEcode(ctx, cookies)
	if err != nil {
		return Ecode{}, err
	}
	client.stateMutex.RLock()
	defer client.stateMutex.RUnlock()
	if ctx.Err() != nil || session != client.ecode {
		return Ecode{}, serviceFailure("SERVICE_AUTH_REQUIRED", "登录状态已变更")
	}
	return current, nil
}

func (session *Client) fetchEcode(ctx context.Context, cookies []*http.Cookie) (Ecode, error) {
	const endpoint = ecodeOrigin + "/ecode/api/qr-code"
	target, _ := url.Parse(endpoint)
	for attempt := 0; attempt < 2; attempt++ {
		headers := http.Header{"Accept": {"application/json"}, "Origin": {ecodeOrigin}, "Referer": {ecodeOrigin + "/ecode/"}}
		for _, cookie := range session.jar.Cookies(target) {
			if strings.EqualFold(cookie.Name, "XSRF-TOKEN") {
				headers.Set("X-XSRF-TOKEN", cookie.Value)
				break
			}
		}
		payload, response, status, err := session.serviceExchangeBounded(ctx, http.MethodGet, endpoint, nil, headers, 64<<10)
		if err != nil {
			return Ecode{}, err
		}
		if delay := serviceRateLimit(payload, response, status); delay > 0 {
			return Ecode{}, session.recordServiceLimit("ecode", delay)
		}
		if status == http.StatusUnauthorized || status == http.StatusForbidden || status >= 300 && status < 400 {
			if attempt > 0 || len(cookies) == 0 {
				return Ecode{}, serviceFailure("SERVICE_AUTH_REQUIRED", "请重新完成学校统一认证")
			}
			// 忽略取码接口的跳转位置，只从固定的 E 码通统一认证入口续接。
			login, _ := url.Parse(casLogin)
			session.jar.SetCookies(login, cookies)
			config := serviceConfig{host: target.Host, callback: "/ecode/api/sso/login"}
			entry := casLogin + "?service=" + url.QueryEscape(ecodeOrigin+config.callback)
			if err := session.followServiceLogin(ctx, "ecode", "direct", config, entry); err != nil {
				return Ecode{}, err
			}
			continue
		}
		if status != http.StatusOK {
			return Ecode{}, serviceFailure("UPSTREAM_HTTP_ERROR", "校园码服务暂时不可用")
		}
		var result struct {
			Data []struct {
				Attributes Ecode `json:"attributes"`
			} `json:"data"`
		}
		if json.Unmarshal(payload, &result) != nil || len(result.Data) != 1 {
			break
		}
		current := result.Data[0].Attributes
		if strings.TrimSpace(current.Code) == "" || len(current.Code) > 1024 {
			break
		}
		return current, nil
	}
	return Ecode{}, serviceFailure("UPSTREAM_RESPONSE_INVALID", "学校未返回有效校园码")
}
