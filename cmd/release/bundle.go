package main

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/distribution"
)

func installer(stage, dest string) error {
	program := stage + "/installer"
	if err := compile("linux", "amd64", program, "./cmd/installer"); err != nil {
		return err
	}
	defer os.Remove(program)
	raw, err := os.ReadFile(program)
	if err != nil {
		return err
	}
	var compressed bytes.Buffer
	gz := gzip.NewWriter(&compressed)
	if _, err = gz.Write(raw); err != nil {
		return err
	}
	if err = gz.Close(); err != nil {
		return err
	}
	encoded := base64.StdEncoding.EncodeToString(compressed.Bytes())
	var payload strings.Builder
	for len(encoded) > 0 {
		n := min(len(encoded), 100)
		payload.WriteString(encoded[:n])
		payload.WriteByte('\n')
		encoded = encoded[n:]
	}
	template, err := os.ReadFile("packaging/go/install.sh.in")
	if err != nil {
		return err
	}
	if bytes.Count(template, []byte("@INSTALLER_SOURCE@")) != 1 {
		return errors.New("bad bootstrap template")
	}
	result := strings.ReplaceAll(string(template), "\r\n", "\n")
	result = strings.Replace(result, "@INSTALLER_SOURCE@", strings.TrimSpace(payload.String()), 1)
	return os.WriteFile(dest, []byte(result), 0755)
}

func bundle(stage, system, version string) (string, error) {
	name := distribution.Prefix(version, system)
	dir := stage + "/" + name
	if err := os.Mkdir(dir, 0755); err != nil {
		return "", err
	}
	for source, target := range map[string]string{stage + "/common": "licenses", "frontend/src/theme/templates": "themes", "frontend/build": "frontend/build"} {
		if err := os.CopyFS(dir+"/"+target, os.DirFS(source)); err != nil {
			return "", err
		}
	}
	for _, file := range []string{"LICENSE", "THIRD_PARTY_NOTICE.md"} {
		if err := copyText(file, dir+"/"+file); err != nil {
			return "", err
		}
	}
	guides := map[string]string{"Go运行包.md": "README.md", "Go备份与恢复.md": "BACKUP.md", "旧版资料导入.md": "IMPORT.md"}
	for src, dst := range guides {
		raw, err := os.ReadFile("docs/部署/" + src)
		if err != nil {
			return "", err
		}
		content := string(raw)
		for source, target := range guides {
			content = strings.ReplaceAll(content, "]("+source, "]("+target)
		}
		if err = os.WriteFile(dir+"/"+dst, []byte(content), 0644); err != nil {
			return "", err
		}
	}
	if err := os.WriteFile(dir+"/VERSION", []byte(version+"\n"), 0644); err != nil {
		return "", err
	}
	if system == "windows" {
		if err := compile(system, "amd64", dir+"/toolbox.exe", "./cmd/toolbox"); err != nil {
			return "", err
		}
		if err := compile(system, "amd64", dir+"/启动工具箱.exe", "./cmd/desktop-launcher"); err != nil {
			return "", err
		}
		icon, err := os.ReadFile("packaging/windows/app.ico")
		if err != nil {
			return "", err
		}
		if err = os.WriteFile(dir+"/app.ico", icon, 0644); err != nil {
			return "", err
		}
		if err = os.WriteFile(dir+"/启动工具箱.cmd", []byte("@echo off\r\n\"%~dp0toolbox.exe\" launch %*\r\nif errorlevel 1 pause\r\n"), 0644); err != nil {
			return "", err
		}
	} else {
		if err := compile(system, "amd64", dir+"/toolbox", "./cmd/toolbox"); err != nil {
			return "", err
		}
		if err := installer(stage, dir+"/install.sh"); err != nil {
			return "", err
		}
		if err := copyText("packaging/go/neu-toolbox.service", dir+"/neu-toolbox.service"); err != nil {
			return "", err
		}
	}
	return pack(dir, name, system)
}

func pack(dir, prefix, system string) (string, error) {
	file := dir + map[string]string{"linux": ".tar.gz", "windows": ".zip"}[system]
	f, err := os.Create(file)
	if err != nil {
		return "", err
	}
	var add func(string, int64) (io.Writer, error)
	var finish func() error
	if system == "linux" {
		gz := gzip.NewWriter(f)
		tw := tar.NewWriter(gz)
		finish = func() error { return errors.Join(tw.Close(), gz.Close()) }
		add = func(name string, size int64) (io.Writer, error) {
			mode := int64(0644)
			if name == "toolbox" || name == "install.sh" {
				mode = 0755
			}
			return tw, tw.WriteHeader(&tar.Header{Name: prefix + "/" + name, Mode: mode, Size: size, Typeflag: tar.TypeReg})
		}
	} else {
		z := zip.NewWriter(f)
		finish = z.Close
		add = func(name string, size int64) (io.Writer, error) { return z.Create(prefix + "/" + name) }
	}
	err = fs.WalkDir(os.DirFS(dir), ".", func(name string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		if !distribution.SafeName(name) || !d.Type().IsRegular() {
			return fmt.Errorf("unexpected input %q", name)
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		dst, err := add(name, info.Size())
		if err != nil {
			return err
		}
		return stream(filepath.Join(dir, name), dst)
	})
	return file, errors.Join(err, finish(), f.Close())
}

func stream(path string, dst io.Writer) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	_, err = io.Copy(dst, f)
	return err
}

func dockerSource(output string) error {
	files := strings.Fields(`go.Dockerfile go.Dockerfile.dockerignore go.mod go.sum VERSION LICENSE THIRD_PARTY_NOTICE.md
frontend/index.html frontend/package.json frontend/package-lock.json frontend/tsconfig.json frontend/vite.config.ts
 internal/application/research_template.docx internal/application/research_summary.docx
 plugins/festival_activities/festivalgo/archive.go
 tools/prepare_frontend_assets.mjs tools/check_performance_budget.mjs tools/frontend_performance_budget.json
 packaging/go/compose.yaml packaging/go/licenses/toggle-selection-1.0.6.txt docs/部署/Go运行包.md docs/部署/Go备份与恢复.md docs/部署/旧版资料导入.md`)
	for _, dir := range []string{"cmd", "internal", "frontend/src", "frontend/public"} {
		err := fs.WalkDir(os.DirFS("."), dir, func(name string, d fs.DirEntry, err error) error {
			if err != nil || d.IsDir() || strings.HasSuffix(name, "_test.go") || strings.HasSuffix(name, ".test.js") {
				return err
			}
			switch filepath.Ext(name) {
			case ".go", ".c", ".sh", ".socket", ".service", ".js", ".mjs", ".ts", ".tsx", ".css", ".json", ".png", ".ico", ".webmanifest":
				files = append(files, name)
			}
			return nil
		})
		if err != nil {
			return err
		}
	}
	f, err := os.OpenFile(output, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0644)
	if err != nil {
		return err
	}
	defer f.Close()
	z := zip.NewWriter(f)
	for _, name := range files {
		info, err := os.Lstat(name)
		if err != nil || !info.Mode().IsRegular() || !distribution.SafeName(name) {
			return fmt.Errorf("unexpected input %s", name)
		}
		dst, err := z.Create(name)
		if err != nil {
			return err
		}
		if err = stream(name, dst); err != nil {
			return err
		}
	}
	return z.Close()
}
