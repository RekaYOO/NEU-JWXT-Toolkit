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
	client.serviceCooldown = nil
	return nil
}
