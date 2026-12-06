package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"os"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/campus"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/plugins"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/plugins/festival_activities/festivalgo"
)

type service struct{}

func (service) RequestService(_ context.Context, request campus.ServiceRequest) ([]byte, error) {
	var body []byte
	err := callHost("cxcy.read", request, &body)
	return body, err
}

func callHost(name string, input, output any) error {
	payload, _ := json.Marshal(input)
	if err := plugins.WriteFrame(os.Stdout, plugins.Frame{Kind: "call", Name: name, Data: payload}); err != nil {
		return err
	}
	reply, err := plugins.ReadFrame(os.Stdin)
	if err != nil || reply.Kind != "return" {
		return errors.New("创院服务响应无效")
	}
	if reply.Code != "" {
		return &campus.Error{Code: reply.Code}
	}
	return json.Unmarshal(reply.Data, output)
}

type archiveWriter struct{}

func (archiveWriter) Write(data []byte) (int, error) {
	written := 0
	for len(data) > 0 {
		length := min(len(data), 1<<20)
		payload, _ := json.Marshal(data[:length])
		if err := plugins.WriteFrame(os.Stdout, plugins.Frame{Kind: "chunk", Data: payload}); err != nil {
			return written, err
		}
		written += length
		data = data[length:]
	}
	return written, nil
}

func failureCode(err error) string {
	var failure *campus.Error
	if errors.As(err, &failure) {
		return failure.Code
	}
	if err != nil {
		return "CXCY_SERVICE_UNAVAILABLE"
	}
	return ""
}

func run() error {
	request, err := plugins.ReadFrame(os.Stdin)
	if err != nil || request.Kind != "invoke" {
		return errors.New("请求无效")
	}
	var response any
	switch request.Name {
	case "describe":
		response = map[string]any{"id": "festival-activities", "host_api": plugins.HostAPI}
	case "fetch":
		var mode string
		if json.Unmarshal(request.Data, &mode) != nil || mode != "direct" && mode != "webvpn" {
			return errors.New("线路无效")
		}
		snapshot, err := academic.FetchFestivalActivities(context.Background(), service{}, mode)
		response = map[string]any{"snapshot": snapshot, "error_code": failureCode(err)}
	case "archive":
		var input festivalgo.ArchiveInput
		if json.Unmarshal(request.Data, &input) != nil || input.Mode != "direct" && input.Mode != "webvpn" {
			return errors.New("证书请求无效")
		}
		ctx := context.Background()
		snapshot, err := academic.FetchFestivalActivities(ctx, service{}, input.Mode)
		var archive festivalgo.ArchiveResult
		if err == nil {
			writer := bufio.NewWriterSize(archiveWriter{}, 1<<20)
			archive, err = festivalgo.Archive(ctx, input, snapshot, func(_ context.Context, image festivalgo.ImageRequest) (campus.ServiceFile, error) {
				var file campus.ServiceFile
				err := callHost("cxcy.image", image, &file)
				return file, err
			}, writer)
			if err == nil && archive.Code == "" {
				err = writer.Flush()
			}
		}
		if err != nil {
			archive.Code = failureCode(err)
		}
		response = archive
	default:
		return errors.New("未知操作")
	}
	payload, err := json.Marshal(response)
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
