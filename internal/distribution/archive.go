// Package distribution defines the portable archive contract shared by the installer and release checks.
package distribution

import (
	"archive/tar"
	"archive/zip"
	"compress/gzip"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"

	"golang.org/x/mod/semver"
)

const Repository = "RekaYOO/NEU-JWXT-Toolkit"
const MaxSize = 512 << 20
const ManifestName = "go-release-manifest.json"

type Asset struct {
	Name   string `json:"name"`
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
}
type Manifest struct {
	Schema  int              `json:"schema_version"`
	Version string           `json:"version"`
	Runtime string           `json:"runtime"`
	Assets  map[string]Asset `json:"assets"`
}

func Prefix(version, system string) string {
	return "NEU-JWXT-Toolkit-" + version + "-" + system + "-amd64-go"
}

func Version(v string) bool {
	core, _, _ := strings.Cut(v, "-")
	core, _, _ = strings.Cut(core, "+")
	return len(v) <= 128 && semver.IsValid("v"+v) && strings.Count(core, ".") == 2
}

func Describe(file string) (Asset, error) {
	f, err := os.Open(file)
	if err != nil {
		return Asset{}, err
	}
	defer f.Close()
	h := sha256.New()
	size, err := io.Copy(h, io.LimitReader(f, MaxSize+1))
	if size > MaxSize {
		return Asset{}, errors.New("archive too large")
	}
	return Asset{filepath.Base(file), size, fmt.Sprintf("%x", h.Sum(nil))}, err
}

func Parse(raw []byte, version, system string) (Manifest, error) {
	var m Manifest
	if len(raw) > 256<<10 || json.Unmarshal(raw, &m) != nil || m.Schema != 1 || m.Runtime != "go-web" || !Version(m.Version) || version != "" && m.Version != version {
		return m, errors.New("发行清单或版本不匹配")
	}
	asset := m.Assets[system+"-amd64"]
	ext := map[string]string{"windows": ".zip", "linux": ".tar.gz"}[system]
	if ext == "" || asset.Name != Prefix(m.Version, system)+ext || asset.Size <= 0 || asset.Size > MaxSize || !regexp.MustCompile("^[a-f0-9]{64}$").MatchString(asset.SHA256) {
		return m, errors.New("发行清单的文件名、大小或摘要无效")
	}
	return m, nil
}

var forbidden = regexp.MustCompile(`(?i)(^|/)([.]git|[.]env[^/]*|node_modules|__pycache__|data|data-go|runtime[.]json|credentials[.]json|session[.]json|config[.]json|cache[.]db[^/]*|toolbox[.]db[^/]*|course_selection_catalog_history[.]json|research_training_favorites[.]json|course_selection_tasks[.]json|system_mail_config[.]json|grade_tracking_config[.]json|auth_recovery_config[.]json|mobile_notification_outbox[.]json|grade_tracking_snapshot[.]json|system_mail_outbox[.]json)(/|$)|[.](map|jks|keystore|key|pem|sqlite3?|pyc?|whl|imy|pfx|age|pkl|log)$`)

func SafeName(name string) bool {
	return fs.ValidPath(name) && name != "." && !strings.ContainsAny(name, "\\:\x00\r\n") && !forbidden.MatchString(name)
}

// Extract only regular files in an empty private staging directory. Never honor archive ownership or special modes.
func Extract(file, root, system, version string) (string, error) {
	if !Version(version) || (system != "windows" && system != "linux") {
		return "", errors.New("unsupported package version or system")
	}
	prefix := Prefix(version, system)
	if err := os.Mkdir(filepath.Join(root, prefix), 0755); err != nil {
		return "", err
	}
	seen := map[string]bool{}
	var total int64
	unpack := func(name string, size int64, mode fs.FileMode, source io.Reader) error {
		name = strings.TrimSuffix(name, "/")
		key := strings.ToLower(name)
		if !SafeName(name) || strings.SplitN(name, "/", 2)[0] != prefix || seen[key] || len(seen) >= 10000 || size < 0 || size > 1<<30-total || !mode.IsRegular() && !mode.IsDir() {
			return fmt.Errorf("invalid archive entry %q", name)
		}
		seen[key] = true
		total += size
		target := filepath.Join(root, filepath.FromSlash(name))
		if mode.IsDir() {
			return os.MkdirAll(target, 0755)
		}
		if err := os.MkdirAll(filepath.Dir(target), 0755); err != nil {
			return err
		}
		perm := fs.FileMode(0644)
		if name == prefix+"/toolbox" || name == prefix+"/install.sh" {
			perm = 0755
		}
		f, err := os.OpenFile(target, os.O_CREATE|os.O_EXCL|os.O_WRONLY, perm)
		if err != nil {
			return err
		}
		written, err := io.Copy(f, io.LimitReader(source, size+1))
		if err == nil && written != size {
			err = errors.New("archive member size mismatch")
		}
		return errors.Join(err, f.Close())
	}
	if system == "linux" {
		f, err := os.Open(file)
		if err != nil {
			return "", err
		}
		defer f.Close()
		gz, err := gzip.NewReader(f)
		if err != nil {
			return "", err
		}
		defer gz.Close()
		tr := tar.NewReader(gz)
		for {
			h, err := tr.Next()
			if err == io.EOF {
				break
			}
			if err != nil {
				return "", err
			}
			if h.Typeflag != tar.TypeDir && h.Typeflag != tar.TypeReg {
				return "", errors.New("unexpected tar member")
			}
			if err = unpack(h.Name, h.Size, h.FileInfo().Mode(), tr); err != nil {
				return "", err
			}
		}
	} else {
		z, err := zip.OpenReader(file)
		if err != nil {
			return "", err
		}
		defer z.Close()
		for _, entry := range z.File {
			r, err := entry.Open()
			if err != nil {
				return "", err
			}
			err = unpack(entry.Name, int64(entry.UncompressedSize64), entry.Mode(), r)
			r.Close()
			if err != nil {
				return "", err
			}
		}
	}
	dir := filepath.Join(root, prefix)
	metadata, err := os.ReadFile(filepath.Join(dir, "VERSION"))
	if err != nil || string(metadata) != version+"\n" {
		return "", errors.New("archive version mismatch")
	}
	for _, name := range []string{"frontend/build/index.html", "toolbox" + map[string]string{"windows": ".exe"}[system]} {
		info, err := os.Stat(filepath.Join(dir, name))
		if !seen[path.Join(strings.ToLower(prefix), name)] || err != nil || !info.Mode().IsRegular() || info.Size() == 0 {
			return "", fmt.Errorf("missing %s", name)
		}
	}
	return dir, nil
}
