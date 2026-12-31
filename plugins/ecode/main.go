package main

import (
	"encoding/json"
	"errors"
	"os"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/plugins"
)

type display struct {
	Status    string `json:"status"`
	Value     string `json:"value,omitempty"`
	RefreshMS int64  `json:"refresh_ms,omitempty"`
}

// 只向页面传剩余展示时间，避免客户端按错误时区解释学校时间戳。
func forDisplay(reply plugins.Frame, now time.Time) display {
	switch reply.Code {
	case "SERVICE_AUTH_REQUIRED":
		return display{Status: "login"}
	case "SERVICE_RATE_LIMIT":
		return display{Status: "limited"}
	case "CAPABILITY_DENIED":
		return display{Status: "unsupported"}
	case "":
	default:
		return display{Status: "unavailable"}
	}
	var current struct {
		Value   string      `json:"qrCode"`
		Expires json.Number `json:"qrInvalidTime"`
	}
	if json.Unmarshal(reply.Data, &current) != nil || current.Value == "" {
		return display{Status: "unavailable"}
	}
	// 学校缺省时短时展示，页面只提示距刷新时间。
	refresh := int64(10000)
	if current.Expires != "" {
		expiry, err := current.Expires.Int64()
		if err != nil || expiry < 0 {
			return display{Status: "unavailable"}
		}
		if expiry > 0 {
			if expiry <= 10_000_000_000 {
				expiry *= 1000
			}
			refresh = min(expiry-now.UnixMilli(), 120000)
			if refresh <= 0 {
				return display{Status: "expired"}
			}
		}
	}
	return display{Status: "ready", Value: current.Value, RefreshMS: refresh}
}

func run() error {
	request, err := plugins.ReadFrame(os.Stdin)
	if err != nil || request.Kind != "invoke" {
		return errors.New("插件请求无效")
	}
	var result any
	switch request.Name {
	case "describe":
		result = map[string]any{"id": "ecode", "host_api": plugins.HostAPI}
	case "current":
		var input map[string]json.RawMessage
		if json.Unmarshal(request.Data, &input) != nil || input == nil || len(input) != 0 {
			return errors.New("校园码请求不接受参数")
		}
		if err := plugins.WriteFrame(os.Stdout, plugins.Frame{Kind: "call", Name: "ecode.read"}); err != nil {
			return err
		}
		reply, err := plugins.ReadFrame(os.Stdin)
		if err != nil || reply.Kind != "return" {
			return errors.New("校园码服务响应无效")
		}
		result = forDisplay(reply, time.Now())
	default:
		return errors.New("未知操作")
	}
	data, err := json.Marshal(result)
	if err != nil {
		return err
	}
	return plugins.WriteFrame(os.Stdout, plugins.Frame{Kind: "result", Data: data})
}

func main() {
	if run() != nil {
		os.Exit(1)
	}
}
