package main

import (
	"encoding/json"
	"errors"
	"os"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/plugins"
)

func run() error {
	request, err := plugins.ReadFrame(os.Stdin)
	if err != nil || request.Kind != "invoke" {
		return errors.New("请求无效")
	}
	var result any
	switch request.Name {
	case "describe":
		result = map[string]any{"id": "example-export", "host_api": plugins.HostAPI}
	case "preview":
		var input map[string]any
		if json.Unmarshal(request.Data, &input) != nil || input == nil || len(input) != 0 {
			return errors.New("预览不需要参数")
		}
		result = map[string]string{"text": "姓名,记录\n虚构同学,示例"}
	default:
		return errors.New("操作无效")
	}
	payload, err := json.Marshal(result)
	if err != nil {
		return err
	}
	return plugins.WriteFrame(os.Stdout, plugins.Frame{Kind: "result", Data: payload})
}

func main() {
	if run() != nil {
		os.Exit(1)
	}
}
