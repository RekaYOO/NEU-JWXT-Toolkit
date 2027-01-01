package application

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/campus"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/plugins/festival_activities/festivalgo"
)

func (runtime *Runtime) DownloadService(ctx context.Context, mode, path string, normalize func(string) string) (campus.ServiceFile, error) {
	client, ok := runtime.Client.(interface {
		DownloadService(context.Context, string, string, func(string) string) (campus.ServiceFile, error)
	})
	if !ok {
		return campus.ServiceFile{}, store.ErrAccess
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	stop := context.AfterFunc(runtime.Context, cancel)
	defer stop()
	if runtime.Context.Err() != nil {
		return campus.ServiceFile{}, store.ErrAccess
	}
	return recoverServiceRead(ctx, runtime, campus.ServiceRequest{Service: "cxcy", Mode: mode, ReadOnly: true}, func() (campus.ServiceFile, error) {
		return client.DownloadService(ctx, mode, path, normalize)
	})
}

func festivalImageType(file campus.ServiceFile) (string, error) {
	return festivalgo.ImageType(file)
}

func festivalArchiveLabel(start, end time.Time) string {
	if start.Month() == 8 && start.Day() == 31 && end.Year() == start.Year()+1 && end.Month() == 8 && end.Day() == 30 {
		return fmt.Sprintf("%d-%d学年", start.Year(), end.Year())
	}
	if start.Month() == 3 && start.Day() == 1 && end.Year() == start.Year() && end.Month() == 8 && end.Day() == 31 {
		return fmt.Sprintf("%d-%d春季学期", start.Year()-1, start.Year())
	}
	if start.Month() == 9 && start.Day() == 1 && end.Year() == start.Year()+1 && end.Month() == 2 && end.AddDate(0, 0, 1).Month() == 3 {
		return fmt.Sprintf("%d-%d秋季学期", start.Year(), end.Year())
	}
	return start.Format("2006-01-02") + "_" + end.Format("2006-01-02")
}

func (api *API) festivalCertificate(response http.ResponseWriter, request *http.Request) {
	session, ok := api.requireSession(response, request)
	if !ok {
		return
	}
	var input struct {
		Section string `json:"section"`
		ID      string `json:"id"`
	}
	if !decodeJSON(response, request, &input) {
		return
	}
	section := academic.FestivalSectionKey(input.Section)
	if section == "" || strings.TrimSpace(input.ID) == "" || len(input.ID) > 128 {
		writeJSON(response, 422, map[string]string{"detail": "活动标识无效"})
		return
	}
	runtime := api.outlineRuntime(response, request)
	if runtime == nil {
		return
	}
	var file campus.ServiceFile
	var filename string
	normalize := func(value string) string { return academic.FestivalCertificateURL(value, section) }
	err := api.resources.documentWorkStep(request.Context(), session, func() error {
		preference, _, err := api.festivalPreference(request.Context(), session)
		if err != nil {
			return err
		}
		mode := festivalMode(preference, runtime)
		snapshot, err := api.fetchFestivalByMode(request.Context(), runtime, mode)
		if err != nil {
			return err
		}
		for _, activity := range snapshot.Activities {
			if activity.ID != input.ID || activity.Section != input.Section || !activity.CertificateAvailable {
				continue
			}
			path := normalize(activity.CertificateURL)
			if path == "" {
				break
			}
			filename = festivalgo.FilenameStem(activity.Section + "_" + activity.Name)
			file, err = runtime.DownloadService(request.Context(), mode, path, normalize)
			return err
		}
		return store.ErrMissing
	})
	if errors.Is(err, store.ErrMissing) {
		writeJSON(response, 404, map[string]string{"detail": "该活动暂无可下载的证书，请刷新活动列表"})
		return
	}
	if err != nil {
		api.festivalError(response, err)
		return
	}
	extension, err := festivalImageType(file)
	if err != nil || normalize(file.URL) == "" {
		writeJSON(response, 502, map[string]string{"detail": "证书图片校验失败"})
		return
	}
	current, err := api.session(request)
	if err != nil || request.Context().Err() != nil || current.Account != session.Account || current.Generation != session.Generation || api.accounts.Runtime(session) != runtime {
		api.resourceError(response, store.ErrAccess)
		return
	}
	response.Header().Set("Content-Type", http.DetectContentType(file.Body))
	response.Header().Set("Content-Disposition", "attachment; filename=certificate."+extension+"; filename*=UTF-8''"+url.PathEscape(filename+"."+extension))
	response.Header().Set("Cache-Control", "no-store")
	response.Header().Set("X-Content-Type-Options", "nosniff")
	response.Write(file.Body)
}

func (api *API) festivalArchive(response http.ResponseWriter, request *http.Request) {
	session, ok := api.requireSession(response, request)
	if !ok {
		return
	}
	var input struct {
		Start string `json:"start_date"`
		End   string `json:"end_date"`
	}
	if !decodeJSON(response, request, &input) {
		return
	}
	start, startErr := time.Parse("2006-01-02", input.Start)
	end, endErr := time.Parse("2006-01-02", input.End)
	if startErr != nil || endErr != nil || end.Before(start) || end.Sub(start) > 369*24*time.Hour {
		writeJSON(response, 422, map[string]string{"detail": "日期范围必须有效且不超过370天"})
		return
	}
	runtime := api.outlineRuntime(response, request)
	if runtime == nil {
		return
	}
	var buffer bytes.Buffer
	var output festivalgo.ArchiveResult
	err := api.resources.documentWorkStep(request.Context(), session, func() error {
		preference, _, err := api.festivalPreference(request.Context(), session)
		if err != nil {
			return err
		}
		mode := festivalMode(preference, runtime)
		archiveInput := festivalgo.ArchiveInput{Start: start, End: end, Mode: mode}
		if api.resources.plugins != nil {
			plugin := api.plugins.Active(festivalPluginID)
			if plugin == nil {
				return store.ErrMissing
			}
			return plugin.InvokeStream(request.Context(), "archive", archiveInput, &output, festivalCalls(runtime, mode, true), &buffer)
		}
		snapshot, err := api.fetchFestivalByMode(request.Context(), runtime, mode)
		if err != nil {
			return err
		}
		output, err = festivalgo.Archive(request.Context(), archiveInput, snapshot, func(ctx context.Context, image festivalgo.ImageRequest) (campus.ServiceFile, error) {
			file, err := runtime.DownloadService(ctx, mode, image.URL, func(value string) string {
				return academic.FestivalCertificateURL(value, image.Section)
			})
			if errors.Is(err, store.ErrAccess) {
				return campus.ServiceFile{}, &campus.Error{Code: "IDENTITY_CHANGED"}
			}
			return file, err
		}, &buffer)
		return err
	})
	if err != nil {
		api.festivalError(response, err)
		return
	}
	switch output.Code {
	case "EMPTY":
		writeJSON(response, 404, map[string]string{"detail": "所选范围内没有可下载的证书"})
		return
	case "TOO_MANY":
		writeJSON(response, 413, map[string]string{"detail": "证书数量超过安全限制"})
		return
	case "ARCHIVE_TOO_LARGE":
		writeJSON(response, 413, map[string]string{"detail": "证书包超过总大小限制"})
		return
	case "ALL_FAILED":
		writeJSON(response, 502, map[string]string{"detail": "证书下载全部失败"})
		return
	case "":
	default:
		api.festivalError(response, &campus.Error{Code: output.Code})
		return
	}
	current, err := api.session(request)
	if err != nil || request.Context().Err() != nil || current.Account != session.Account || current.Generation != session.Generation {
		api.resourceError(response, store.ErrAccess)
		return
	}
	filename := "四节活动证书_" + festivalArchiveLabel(start, end) + ".zip"
	response.Header().Set("Content-Type", "application/zip")
	response.Header().Set("Content-Disposition", "attachment; filename=festival-certificates.zip; filename*=UTF-8''"+strings.ReplaceAll(url.QueryEscape(filename), "+", "%20"))
	response.Header().Set("Cache-Control", "no-store")
	response.Header().Set("X-Content-Type-Options", "nosniff")
	response.Header().Set("X-Certificate-Succeeded", strconv.Itoa(output.Succeeded))
	response.Header().Set("X-Certificate-Failed", strconv.Itoa(output.Failed))
	response.WriteHeader(200)
	response.Write(buffer.Bytes())
}
