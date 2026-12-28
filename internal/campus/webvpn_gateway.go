package campus

import (
	"net/http"
	"net/url"
	"strings"
	"time"
)

func (client *Client) AdoptVPNGateway(account string, cookies []SavedCookie) error {
	client.mutex.Lock()
	defer client.mutex.Unlock()
	return client.adoptVPNGateway(account, cookies)
}

// 新网关已在 completeVPNService 取得的选课令牌必须与对应网关一起转交。
func (client *Client) AdoptJWXKVPNGateway(account string, candidate *Client) error {
	if candidate == client {
		return vpnFailure("INVALID_REQUEST", "选课候选会话无效")
	}
	const key = "jwxk:webvpn"
	candidate.mutex.Lock()
	active, mode := candidate.Status()
	valid := active && mode == "webvpn" && candidate.account == account && candidate.vpnTarget == "jwxk"
	ready := candidate.serviceReady[key] && candidate.vpnServiceState == "authenticated"
	token := candidate.serviceTokens[key]
	cookies := candidate.jar.Snapshot()
	cooldown := candidate.serviceCooldown["jwxk"]
	candidate.mutex.Unlock()
	if !valid {
		return vpnFailure("WEBVPN_ACCOUNT_MISMATCH", "选课认证与当前账号不一致")
	}
	client.mutex.Lock()
	defer client.mutex.Unlock()
	if err := client.adoptVPNGateway(account, cookies); err != nil {
		return err
	}
	if cooldown.After(client.serviceCooldown["jwxk"]) && cooldown.After(time.Now()) {
		if client.serviceCooldown == nil {
			client.serviceCooldown = map[string]time.Time{}
		}
		client.serviceCooldown["jwxk"] = cooldown
	}
	if ready && token != "" {
		if client.serviceTokens == nil {
			client.serviceTokens = map[string]string{}
		}
		if client.serviceReady == nil {
			client.serviceReady = map[string]bool{}
		}
		client.serviceTokens[key], client.serviceReady[key] = token, true
	}
	return nil
}

func (client *Client) AdoptEvaluationVPNGateway(account string, candidate *Client) error {
	if candidate == client {
		return vpnFailure("INVALID_REQUEST", "评教候选会话无效")
	}
	candidate.mutex.Lock()
	active, mode := candidate.Status()
	valid := active && mode == "webvpn" && candidate.account == account && candidate.vpnTarget == EvaluationService
	token, expiry := candidate.evaluationToken, candidate.evaluationExpiry
	cookies := candidate.jar.Snapshot()
	candidate.mutex.Unlock()
	if !valid || token == "" || !expiry.After(time.Now()) {
		return evaluationAuthError()
	}
	client.mutex.Lock()
	defer client.mutex.Unlock()
	if client.mode != "webvpn" {
		return vpnFailure("INVALID_REQUEST", "当前评教访问线路已变化")
	}
	if err := client.adoptVPNGateway(account, cookies); err != nil {
		return err
	}
	client.evaluationToken, client.evaluationExpiry = token, expiry
	return nil
}

func (client *Client) adoptVPNGateway(account string, cookies []SavedCookie) error {
	if account == "" || client.account != account {
		return vpnFailure("WEBVPN_ACCOUNT_MISMATCH", "认证账号与当前账号不一致")
	}
	jar := NewCookieJar()
	for _, saved := range client.jar.Snapshot() {
		target, err := url.Parse(saved.URL)
		if err != nil {
			continue
		}
		_, primaryPath := RestoreServiceURL(saved.URL, "https://jwxt.neu.edu.cn")
		outsideGateway := target.Hostname() != vpnHost && strings.TrimPrefix(saved.Cookie.Domain, ".") != vpnHost
		if outsideGateway || primaryPath == nil {
			jar.SetCookies(target, []*http.Cookie{&saved.Cookie})
		}
	}
	for _, saved := range cookies {
		target, err := url.Parse(saved.URL)
		domain := strings.TrimPrefix(saved.Cookie.Domain, ".")
		if err == nil && target.Scheme == "https" && target.Hostname() == vpnHost && (domain == "" || domain == vpnHost) {
			jar.SetCookies(target, []*http.Cookie{&saved.Cookie})
		}
	}
	client.jar, client.http.Jar = jar, jar
	for key := range client.serviceTokens {
		if strings.HasSuffix(key, ":webvpn") {
			delete(client.serviceTokens, key)
		}
	}
	for key := range client.serviceReady {
		if strings.HasSuffix(key, ":webvpn") {
			delete(client.serviceReady, key)
		}
	}
	return nil
}
