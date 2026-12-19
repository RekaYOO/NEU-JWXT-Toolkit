package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/distribution"
)

func inspect(args []string) error {
	f := flag.NewFlagSet("inspect", flag.ContinueOnError)
	dir := f.String("root", "dist/go-release", "release directory")
	report := f.String("report", "", "verification report")
	smoke := f.Bool("smoke", false, "run packaged service")
	if err := f.Parse(args); err != nil {
		return err
	}
	if *report == "" {
		*report = filepath.Join(*dir, "verification.json")
	}
	raw, err := os.ReadFile(filepath.Join(*dir, distribution.ManifestName))
	if err != nil {
		return err
	}
	temp, err := os.MkdirTemp("", "neu-check-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(temp)
	evidence := map[string]any{}
	archives := map[string]distribution.Asset{}
	for _, system := range []string{"linux", "windows"} {
		m, err := distribution.Parse(raw, "", system)
		if err != nil {
			return err
		}
		a := m.Assets[system+"-amd64"]
		file, err := filepath.Abs(filepath.Join(*dir, a.Name))
		if err != nil {
			return err
		}
		if actual, err := distribution.Describe(file); err != nil || actual != a {
			return errors.New("archive checksum mismatch")
		}
		path, err := distribution.Extract(file, temp, system, m.Version)
		if err != nil {
			return err
		}
		if err = checkBundle(path, system); err != nil {
			return err
		}
		archives[system] = a
		evidence["version"] = m.Version
		if *smoke && runtime.GOOS == system {
			if err = smokeBundle(path, temp, m.Version); err != nil {
				return err
			}
			if system == "windows" {
				if err = checkWindowsUpgrade(a, file, m.Version); err != nil {
					return err
				}
			}
			evidence["smoke"] = map[string]any{"platform": system, "version": m.Version, "synthetic_data": true, "health": "passed", "backup_restore": "passed", "remote_admission_restart": "passed"}
		}
	}
	if *smoke && evidence["smoke"] == nil {
		return errors.New("no native package for this platform")
	}
	evidence["archives"] = archives
	return writeJSON(*report, evidence)
}

func checkWindowsUpgrade(a distribution.Asset, file, version string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Minute)
	defer cancel()
	test := "TestWindowsReleaseSwitchFromArchive"
	cmd := exec.CommandContext(ctx, "go", "test", "-json", "-count=1", "-run", "^"+test+"$", "./cmd/toolbox")
	cmd.Env = append(os.Environ(), "TOOLBOX_TEST_RELEASE_ZIP="+file, "TOOLBOX_TEST_RELEASE_SHA256="+a.SHA256, "TOOLBOX_TEST_RELEASE_VERSION="+version)
	cmd.Stderr = os.Stderr
	raw, err := cmd.Output()
	if err != nil {
		return fmt.Errorf("upgrade test: %w %s", err, raw)
	}
	for _, line := range bytes.Split(raw, []byte("\n")) {
		var event struct{ Test, Action string }
		if json.Unmarshal(line, &event) == nil && event.Test == test && event.Action == "pass" {
			return nil
		}
	}
	return errors.New("archive upgrade test skipped")
}

func checkBundle(dir, system string) error {
	required := strings.Fields("LICENSE THIRD_PARTY_NOTICE.md README.md BACKUP.md IMPORT.md frontend/build/asset-manifest.json licenses/dependencies.json")
	if system == "windows" {
		required = append(required, "app.ico", "启动工具箱.exe", "启动工具箱.cmd", "toolbox.exe")
	} else {
		required = append(required, "toolbox", "install.sh", "neu-toolbox.service")
	}
	var deps []struct {
		Files []string `json:"license_files"`
	}
	if err := readJSON(dir+"/licenses/dependencies.json", &deps); err != nil || len(deps) == 0 {
		return errors.New("invalid dependency inventory")
	}
	for _, dep := range deps {
		if len(dep.Files) == 0 {
			return errors.New("missing dependency licenses")
		}
		for _, name := range dep.Files {
			if !distribution.SafeName(name) {
				return errors.New("invalid license file")
			}
			required = append(required, "licenses/"+name)
		}
	}
	for _, name := range required {
		raw, err := os.ReadFile(dir + "/" + name)
		if err != nil || len(raw) == 0 {
			return fmt.Errorf("missing bundle file %s", name)
		}
		switch name {
		case "toolbox":
			if !bytes.HasPrefix(raw, []byte("\x7fELF")) {
				return errors.New("bad ELF")
			}
		case "toolbox.exe", "启动工具箱.exe":
			if !bytes.HasPrefix(raw, []byte("MZ")) {
				return errors.New("bad PE")
			}
		case "启动工具箱.cmd":
			if strings.ContainsAny(strings.ReplaceAll(string(raw), "\r\n", ""), "\r\n") {
				return errors.New("invalid launcher line endings")
			}
		case "install.sh", "neu-toolbox.service":
			if bytes.Contains(raw, []byte("\r")) || bytes.Contains(raw, []byte("@INSTALLER_SOURCE@")) {
				return errors.New("invalid Linux installer")
			}
		}
	}
	for _, theme := range []string{"sakura", "blue", "garden"} {
		expected, err := os.ReadFile("frontend/src/theme/templates/" + theme + ".json")
		if err != nil {
			return err
		}
		actual, err := os.ReadFile(dir + "/themes/" + theme + ".json")
		if err != nil || !bytes.Equal(bytes.ReplaceAll(actual, []byte("\r\n"), []byte("\n")), bytes.ReplaceAll(expected, []byte("\r\n"), []byte("\n"))) {
			return fmt.Errorf("theme mismatch %s", theme)
		}
	}
	return nil
}
