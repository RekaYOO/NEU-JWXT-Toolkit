// Command release packages and checks the public distributions from a repository root.
package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/distribution"
)

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "release build|inspect|licenses|manifest|android|plugin|docker-source")
		os.Exit(2)
	}
	var err error
	switch os.Args[1] {
	case "build", "licenses":
		err = build(os.Args[1], os.Args[2:])
	case "manifest":
		err = manifest(os.Args[2:])
	case "plugin":
		err = plugin(os.Args[2:])
	case "android":
		err = android(os.Args[2:])
	case "inspect":
		err = inspect(os.Args[2:])
	case "docker-source":
		if len(os.Args) != 3 {
			err = errors.New("specify output zip")
		} else {
			err = dockerSource(os.Args[2])
		}
	default:
		err = errors.New("unknown release command")
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func command(dir string, env []string, name string, args ...string) error {
	cmd := exec.Command(name, args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), env...)
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	return cmd.Run()
}

func writeJSON(name string, v any) error {
	raw, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	tmp := name + ".tmp"
	if err = os.WriteFile(tmp, append(raw, '\n'), 0644); err != nil {
		return err
	}
	return os.Rename(tmp, name)
}

func readJSON(name string, v any) error {
	raw, err := os.ReadFile(name)
	if err != nil {
		return err
	}
	return json.Unmarshal(raw, v)
}

func copyText(from, to string) error {
	raw, err := os.ReadFile(from)
	if err != nil {
		return err
	}
	return os.WriteFile(to, []byte(strings.ReplaceAll(string(raw), "\r\n", "\n")), 0644)
}

func target(system, arch string) []string {
	return []string{"GOOS=" + system, "GOARCH=" + arch, "CGO_ENABLED=0"}
}

func compile(system, arch, out, pkg string) error {
	flags := "-s -w"
	if pkg == "./cmd/desktop-launcher" {
		flags += " -H=windowsgui"
	}
	return command("", target(system, arch), "go", "build", "-trimpath", "-buildvcs=false", "-ldflags="+flags, "-o", out, pkg)
}

func build(action string, args []string) error {
	flags := flag.NewFlagSet(action, flag.ContinueOnError)
	output := flags.String("output", "dist/go-release", "output directory")
	reuse := flags.Bool("use-built-frontend", false, "reuse production assets")
	if err := flags.Parse(args); err != nil {
		return err
	}
	raw, err := os.ReadFile("VERSION")
	version := strings.TrimSpace(string(raw))
	if action != "licenses" && (err != nil || !distribution.Version(version)) {
		return errors.New("invalid VERSION")
	}
	parent := filepath.Dir(*output)
	if err = os.MkdirAll(parent, 0755); err != nil {
		return err
	}
	if _, err = os.Lstat(*output); !os.IsNotExist(err) {
		return errors.New("output already exists")
	}
	stage, err := os.MkdirTemp(parent, ".release-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stage)
	if action == "licenses" {
		if err = licenses(stage); err != nil {
			return err
		}
		return os.Rename(stage, *output)
	}
	npm := "npm"
	if runtime.GOOS == "windows" {
		npm = "npm.cmd"
	}
	if !*reuse {
		if err = command("frontend", nil, npm, "run", "build"); err != nil {
			return err
		}
	}
	if err = command("frontend", nil, npm, "run", "test:performance"); err != nil {
		return err
	}
	for _, action := range []string{"test", "vet"} {
		if err = command("", nil, "go", action, "./internal/...", "./cmd/..."); err != nil {
			return err
		}
	}
	if err = licenses(stage + "/common"); err != nil {
		return err
	}
	m := distribution.Manifest{Schema: 1, Version: version, Runtime: "go-web", Assets: map[string]distribution.Asset{}}
	var sums strings.Builder
	for _, system := range []string{"windows", "linux"} {
		file, err := bundle(stage, system, version)
		if err != nil {
			return err
		}
		a, err := distribution.Describe(file)
		if err != nil {
			return err
		}
		m.Assets[system+"-amd64"] = a
		fmt.Fprintf(&sums, "%s  %s\n", a.SHA256, a.Name)
	}
	if err = writeJSON(stage+"/"+distribution.ManifestName, m); err != nil {
		return err
	}
	if err = os.WriteFile(stage+"/SHA256SUMS", []byte(sums.String()), 0644); err != nil {
		return err
	}
	return os.Rename(stage, *output)
}

func manifest(args []string) error {
	f := flag.NewFlagSet("manifest", flag.ContinueOnError)
	dir := f.String("root", "release", "asset directory")
	v := f.String("version", "", "release version")
	code := f.Int("android-version-code", 0, "version code")
	if err := f.Parse(args); err != nil {
		return err
	}
	if !distribution.Version(*v) || *code < 1 {
		return errors.New("invalid release version or Android code")
	}
	raw, err := os.ReadFile(filepath.Join(*dir, distribution.ManifestName))
	if err != nil {
		return err
	}
	assets := map[string]distribution.Asset{}
	for system, key := range map[string]string{"windows": "windows-desktop", "linux": "linux-server"} {
		m, err := distribution.Parse(raw, *v, system)
		if err != nil {
			return err
		}
		a := m.Assets[system+"-amd64"]
		actual, err := distribution.Describe(filepath.Join(*dir, a.Name))
		if err != nil || actual != a {
			return errors.New("archive does not match verified manifest")
		}
		assets[key] = a
	}
	for _, key := range []string{"android-client", "android-local"} {
		a, err := distribution.Describe(filepath.Join(*dir, "NEU-JWXT-Toolkit-"+*v+"-"+key+"-arm64.apk"))
		if err != nil {
			return err
		}
		assets[key] = a
	}
	return writeJSON(filepath.Join(*dir, "release-manifest.json"), map[string]any{
		"schema_version":       1,
		"repository":           distribution.Repository,
		"version":              *v,
		"tag":                  "v" + *v,
		"release_url":          "https://github.com/" + distribution.Repository + "/releases/tag/v" + *v,
		"android_version_code": *code,
		"assets":               assets,
	})
}
