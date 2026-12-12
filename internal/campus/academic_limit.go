package campus

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

func academicURL(target *url.URL) bool {
	if target.Hostname() == "jwxt.neu.edu.cn" {
		return true
	}
	if target.Hostname() != vpnHost {
		return false
	}
	_, err := RestoreServiceURL(target.String(), "https://jwxt.neu.edu.cn")
	return err == nil
}

func (client *Client) academicCooldown() error {
	remaining := time.Until(client.serviceCooldown["jwxt"])
	if remaining <= 0 {
		return nil
	}
	seconds := int((remaining-1)/time.Second) + 1
	return &Error{Code: "SERVICE_RATE_LIMIT", RetryAfterSeconds: seconds, Message: fmt.Sprintf("教务系统限制了请求频率，请约%d秒后重试", seconds)}
}

func (client *Client) waitAcademicRequest(ctx context.Context) error {
	if err := client.academicCooldown(); err != nil {
		return err
	}
	if delay := time.Until(client.nextJWXTRequest); delay > 0 {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(delay):
		}
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	client.nextJWXTRequest = time.Now().Add(250 * time.Millisecond)
	return nil
}

func academicRetryDelay(value string) time.Duration {
	delay := time.Minute
	if seconds, err := strconv.ParseUint(strings.TrimSpace(value), 10, 32); err == nil {
		delay = time.Duration(seconds) * time.Second
	} else if until, err := http.ParseTime(value); err == nil {
		delay = time.Until(until)
	}
	return max(30*time.Second, delay)
}

func academicLimitMessage(payload []byte) bool {
	var result struct {
		Code    json.RawMessage `json:"code"`
		Message string          `json:"message"`
		Msg     string          `json:"msg"`
	}
	if json.Unmarshal(payload, &result) != nil {
		return false
	}
	code := strings.Trim(string(result.Code), `"`)
	if code == "429" {
		return true
	}
	if code == "0" || code == "200" {
		return false
	}
	for _, marker := range []string{"请求过快", "请求频繁", "访问频繁", "操作频繁", "请求过于频繁", "访问过于频繁", "操作过于频繁"} {
		if strings.Contains(result.Message, marker) || strings.Contains(result.Msg, marker) {
			return true
		}
	}
	return false
}

func (client *Client) academicLimit(response *http.Response, body []byte) error {
	if response.StatusCode != http.StatusTooManyRequests && (len(body) > 8192 || !academicLimitMessage(body)) {
		return nil
	}
	client.recordServiceLimit("jwxt", academicRetryDelay(response.Header.Get("Retry-After")))
	return client.academicCooldown()
}
