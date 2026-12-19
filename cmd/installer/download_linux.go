package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/distribution"
)

const releases = "https://github.com/" + distribution.Repository + "/releases/"
const githubAPI = "https://api.github.com/repos/" + distribution.Repository + "/releases/"

func download(target, mirrorHost, accept string, dst io.Writer, limit int64) error {
	client := &http.Client{Timeout: 4 * time.Minute, CheckRedirect: func(req *http.Request, via []*http.Request) error {
		host := req.URL.Host
		allowed := host == "github.com" || host == "api.github.com" || host == "release-assets.githubusercontent.com" || host == "objects.githubusercontent.com" || (host != "" && host == mirrorHost)
		if len(via) > 6 || req.URL.Scheme != "https" || req.URL.User != nil || !allowed {
			return errors.New("发行下载跳转无效")
		}
		return nil
	}}
	req, err := http.NewRequest("GET", target, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", accept)
	response, err := client.Do(req)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != 200 || response.ContentLength > limit {
		return fmt.Errorf("下载失败 HTTP %d", response.StatusCode)
	}
	n, err := io.Copy(dst, io.LimitReader(response.Body, limit+1))
	if n > limit {
		return errors.New("下载超过大小限制")
	}
	return err
}

type githubAsset struct {
	ID           int64
	Name, Digest string
	Size         int64
	URL          string `json:"browser_download_url"`
}

func officialAsset(tag, name string) (githubAsset, error) {
	var body strings.Builder
	var result githubAsset
	if err := download(githubAPI+tag, "", "application/vnd.github+json", &body, 4<<20); err != nil {
		return result, err
	}
	var metadata struct {
		Draft, Prerelease *bool
		Tag               string `json:"tag_name"`
		Assets            []githubAsset
	}
	if json.Unmarshal([]byte(body.String()), &metadata) != nil || metadata.Draft == nil || *metadata.Draft || metadata.Prerelease == nil || *metadata.Prerelease ||
		!strings.HasPrefix(metadata.Tag, "v") || !distribution.Version(metadata.Tag[1:]) || tag != "latest" && tag != "tags/"+metadata.Tag {
		return result, errors.New("发行元数据无效")
	}
	for _, a := range metadata.Assets {
		if a.Name == name && a.URL == releases+"download/"+metadata.Tag+"/"+name && a.ID > 0 {
			if result.ID != 0 {
				return result, errors.New("发行附件重复")
			}
			result = a
		}
	}
	if result.ID == 0 {
		return result, errors.New("缺少官方附件")
	}
	return result, nil
}

func mirrorURL(base string) (*url.URL, error) {
	u, err := url.Parse(base)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || u.Port() != "" || strings.ContainsAny(base, "?# \\\t\n\r") {
		return nil, errors.New("发行镜像地址无效")
	}
	return u, nil
}

func fetch(destination, version string, limit int64, check func() error) error {
	name := filepath.Base(destination)
	tag, route := "latest", "latest/download/"
	if version != "" {
		tag, route = "tags/v"+version, "download/v"+version+"/"
	}
	official := releases + route + name
	attempt := func(target, host string, proof *distribution.Asset) error {
		out, err := os.OpenFile(destination, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0600)
		if err != nil {
			return err
		}
		err = download(target, host, "application/octet-stream", out, limit)
		if err = errors.Join(err, out.Close()); err != nil {
			return err
		}
		if proof != nil {
			a, err := distribution.Describe(destination)
			if err != nil || a != *proof {
				return errors.New("镜像清单摘要不匹配")
			}
		}
		return check()
	}
	if err := attempt(official, "", nil); err == nil {
		return nil
	}
	mirror, err := os.ReadFile("/etc/neu-toolbox-release-mirror")
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	base := strings.TrimRight(strings.TrimSpace(string(mirror)), "/")
	if base != "" {
		u, err := mirrorURL(base)
		if err != nil {
			return err
		}
		if name != distribution.ManifestName {
			if attempt(base+"/"+official, u.Host, nil) == nil {
				return nil
			}
		} else if info, err := officialAsset(tag, name); err == nil && strings.HasPrefix(info.Digest, "sha256:") {
			if attempt(base+"/"+info.URL, u.Host, &distribution.Asset{Name: name, Size: info.Size, SHA256: info.Digest[7:]}) == nil {
				return nil
			}
		}
	}
	info, err := officialAsset(tag, name)
	if err != nil {
		return err
	}
	return attempt(fmt.Sprintf("%sassets/%d?download=1", githubAPI, info.ID), "", nil)
}

func stageRelease(opts options, dir string) (string, string, error) {
	var manifest distribution.Manifest
	metadata := opts.manifest
	check := func() error {
		file, err := os.Open(metadata)
		if err != nil {
			return err
		}
		defer file.Close()
		raw, err := io.ReadAll(io.LimitReader(file, (256<<10)+1))
		if err != nil {
			return err
		}
		manifest, err = distribution.Parse(raw, opts.version, "linux")
		return err
	}
	if metadata == "" {
		metadata = filepath.Join(dir, distribution.ManifestName)
		pin := opts.version
		if opts.worker {
			pin = ""
		}
		if err := fetch(metadata, pin, 256<<10, check); err != nil {
			return "", "", err
		}
	} else if err := check(); err != nil {
		return "", "", err
	}
	expected := manifest.Assets["linux-amd64"]
	archive := filepath.Join(dir, expected.Name)
	verify := func() error {
		actual, err := distribution.Describe(archive)
		if err != nil || actual != expected {
			return errors.New("归档大小或 SHA-256 不匹配")
		}
		return nil
	}
	if opts.archive == "" {
		if err := fetch(archive, manifest.Version, expected.Size, verify); err != nil {
			return "", "", err
		}
	} else {
		if err := copyRegular(opts.archive, archive, expected.Size, 0600); err != nil {
			return "", "", err
		}
		if err := verify(); err != nil {
			return "", "", err
		}
	}
	program, err := distribution.Extract(archive, dir, "linux", manifest.Version)
	if err != nil {
		return "", "", err
	}
	return program, manifest.Version, prepareProgram(program)
}
