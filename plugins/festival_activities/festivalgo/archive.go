package festivalgo

import (
	"archive/zip"
	"bytes"
	"context"
	"errors"
	"io"
	"mime"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/campus"
)

type ArchiveInput struct {
	Start time.Time `json:"start"`
	End   time.Time `json:"end"`
	Mode  string    `json:"mode"`
}

type ArchiveResult struct {
	Succeeded int    `json:"succeeded"`
	Failed    int    `json:"failed"`
	Code      string `json:"code,omitempty"`
}

type ImageRequest struct {
	Section string `json:"section"`
	URL     string `json:"url"`
}

type Download func(context.Context, ImageRequest) (campus.ServiceFile, error)

func ImageType(file campus.ServiceFile) (string, error) {
	body := file.Body
	extension, expected := "", ""
	switch {
	case bytes.HasPrefix(body, []byte("\x89PNG\r\n\x1a\n")):
		extension, expected = "png", "image/png"
	case bytes.HasPrefix(body, []byte("\xff\xd8\xff")):
		extension, expected = "jpg", "image/jpeg"
	case bytes.HasPrefix(body, []byte("GIF87a")), bytes.HasPrefix(body, []byte("GIF89a")):
		extension, expected = "gif", "image/gif"
	case len(body) >= 12 && string(body[:4]) == "RIFF" && string(body[8:12]) == "WEBP":
		extension, expected = "webp", "image/webp"
	}
	contentType, _, err := mime.ParseMediaType(file.ContentType)
	if err != nil || expected == "" || contentType != expected || len(body) > 10<<20 {
		return "", errors.New("证书图片格式或大小校验失败")
	}
	return extension, nil
}

func filenameStem(value string) string {
	safe := strings.Map(func(character rune) rune {
		if unicode.IsControl(character) || strings.ContainsRune(`\/:*?"<>|`, character) {
			return '_'
		}
		return character
	}, value)
	if characters := []rune(safe); len(characters) > 100 {
		safe = string(characters[:100])
	}
	return strings.Trim(safe, " ._")
}

func terminalDownloadError(err error) bool {
	var failure *campus.Error
	if !errors.As(err, &failure) {
		return false
	}
	switch failure.Code {
	case "AUTH_REQUIRED", "AUTH_EXPIRED", "SERVICE_AUTH_REQUIRED", "SERVICE_NOT_SENT", "CXCY_LOGIN_REQUIRED", "WEBVPN_CAMPUS_NETWORK", "WEBVPN_CAMPUS_NETWORK_BLOCKED", "IDENTITY_CHANGED":
		return true
	}
	return false
}

func Archive(ctx context.Context, input ArchiveInput, snapshot academic.FestivalSnapshot, download Download, destination io.Writer) (ArchiveResult, error) {
	var output ArchiveResult
	var candidates []academic.FestivalActivity
	for _, activity := range snapshot.Activities {
		if !activity.CertificateAvailable || activity.CertificateURL == "" || activity.StartTime == nil || len(*activity.StartTime) < 10 {
			continue
		}
		date, err := time.Parse("2006-01-02", (*activity.StartTime)[:10])
		if err == nil && !date.Before(input.Start) && !date.After(input.End) {
			candidates = append(candidates, activity)
		}
	}
	if len(candidates) == 0 {
		return ArchiveResult{Code: "EMPTY"}, nil
	}
	if len(candidates) > 200 {
		return ArchiveResult{Code: "TOO_MANY"}, nil
	}
	archive := zip.NewWriter(destination)
	failures := []string{}
	names := map[string]bool{}
	sections := map[string]string{"创意节": "originality", "科普节": "popscience", "科技节": "technical", "创业节": "business"}
	total := 0
	for _, activity := range candidates {
		if err := ctx.Err(); err != nil {
			return output, err
		}
		section := sections[activity.Section]
		canonical := academic.FestivalCertificateURL(activity.CertificateURL, section)
		if canonical == "" {
			failures = append(failures, activity.Name+"：证书地址校验失败")
			continue
		}
		file, err := download(ctx, ImageRequest{URL: canonical, Section: section})
		if err != nil {
			if terminalDownloadError(err) || ctx.Err() != nil {
				return output, err
			}
			failures = append(failures, activity.Name+"：证书下载失败")
			continue
		}
		extension, err := ImageType(file)
		if err != nil || academic.FestivalCertificateURL(file.URL, section) == "" {
			failures = append(failures, activity.Name+"：图片或最终地址校验失败")
			continue
		}
		total += len(file.Body)
		if total > 100<<20 {
			return ArchiveResult{Code: "ARCHIVE_TOO_LARGE"}, nil
		}
		stem := filenameStem((*activity.StartTime)[:10] + "_" + activity.Section + "_" + activity.Name)
		name := stem + "." + extension
		for suffix := 2; names[name]; suffix++ {
			name = stem + "_" + strconv.Itoa(suffix) + "." + extension
		}
		names[name] = true
		entry, err := archive.Create(name)
		if err != nil {
			return output, err
		}
		if _, err := entry.Write(file.Body); err != nil {
			return output, err
		}
		output.Succeeded++
	}
	output.Failed = len(failures)
	if output.Succeeded == 0 {
		return ArchiveResult{Code: "ALL_FAILED"}, nil
	}
	if output.Failed > 0 {
		entry, err := archive.Create("下载说明.txt")
		if err != nil {
			return output, err
		}
		if _, err := io.WriteString(entry, "以下证书下载失败：\n"+strings.Join(failures, "\n")); err != nil {
			return output, err
		}
	}
	return output, archive.Close()
}
