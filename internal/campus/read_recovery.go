package campus

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"time"
)

func loginDestination(target *url.URL) bool {
	if target == nil {
		return false
	}
	if target.Hostname() == "pass.neu.edu.cn" {
		return true
	}
	if target.Hostname() == vpnHost {
		if strings.HasPrefix(target.Path, "/login") {
			return true
		}
		restored, err := RestoreServiceURL(target.String(), "https://pass.neu.edu.cn")
		if err != nil {
			return false
		}
		target, err = url.Parse(restored)
		if err != nil {
			return false
		}
	}
	return target.Hostname() == "pass.neu.edu.cn" && strings.HasPrefix(target.Path, "/tpass/")
}

func expiredResponse(failure *Error, final *url.URL, target string) bool {
	if failure.Code != "UPSTREAM_HTTP_ERROR" || final == nil {
		return false
	}
	return loginDestination(final) || (final.String() == target && (failure.upstreamStatus == 401 || failure.loginRequired))
}

// A burst of failing reads shares one identity check per client. Re-enter the
// academic homepage only if another endpoint fails despite a valid identity.
type academicReadCheck struct {
	until          time.Time
	firstPath      string
	canRefresh     bool
	identityFailed bool
}

func ambiguousReadFailure(err error) bool {
	var failure *Error
	return errors.As(err, &failure) && failure.Code == "UPSTREAM_HTTP_ERROR" && (failure.upstreamStatus == 403 || failure.upstreamStatus >= 500)
}

func (client *Client) CheckReadFailure(ctx context.Context, target string, original error) (bool, error) {
	var failure *Error
	if !ambiguousReadFailure(original) || !primaryReadURL(target) {
		return false, original
	}
	client.mutex.Lock()
	defer client.mutex.Unlock()
	if !client.loggedIn {
		return false, &Error{Code: "AUTH_EXPIRED", Message: "教务登录需要恢复"}
	}
	endpoint, _ := url.Parse(target)
	check := &client.readCheck
	refresh := time.Now().Before(check.until)
	if refresh && (!check.canRefresh || check.firstPath == endpoint.Path) {
		return false, original
	}
	if err := client.waitAcademicRequest(ctx); err != nil {
		return false, err
	}
	identityFailed := refresh && check.identityFailed
	*check = academicReadCheck{until: time.Now().Add(30 * time.Second), firstPath: endpoint.Path}
	if refresh {
		entry := primaryService
		if client.mode == "webvpn" {
			entry, _ = WebVPNURL(entry)
		}
		_, final, err := client.send(ctx, http.MethodGet, entry, nil)
		if loginDestination(final) || errors.As(err, &failure) && expiredResponse(failure, final, entry) {
			client.setStatus(false, client.mode)
			return false, &Error{Code: "AUTH_EXPIRED", Message: "教务登录需要恢复"}
		}
		if err != nil {
			if identityFailed && ambiguousReadFailure(err) {
				return client.requireReadRecovery()
			}
			return false, err
		}
		if err := client.waitAcademicRequest(ctx); err != nil {
			return false, err
		}
	}
	if err := client.probeCurrentIdentity(ctx); err != nil {
		if errors.As(err, &failure) {
			switch failure.Code {
			case "AUTH_REQUIRED", "AUTH_ACCOUNT_MISMATCH", "WEBVPN_CAMPUS_NETWORK":
				client.setStatus(false, client.mode)
				return false, err
			case "SERVICE_RATE_LIMIT":
				return false, err
			}
		}
		if ambiguousReadFailure(err) {
			if identityFailed {
				return client.requireReadRecovery()
			}
			check.identityFailed = true
			check.canRefresh = !refresh
		}
		return false, original
	}
	check.canRefresh = !refresh
	return refresh, original
}

// A fresh client can revalidate the saved session. The recovery manager
// backs off if the school is down and the fresh probe also fails.
func (client *Client) requireReadRecovery() (bool, error) {
	client.setStatus(false, client.mode)
	return false, &Error{Code: "AUTH_REQUIRED", Message: "多个教务接口和身份核验连续失败，正在恢复连接"}
}
