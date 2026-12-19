package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

type dependency struct{ ecosystem, name, version, dir string }

func licenses(dest string) error {
	modules := map[string]dependency{}
	for _, system := range []string{"windows", "linux"} {
		args := []string{"list", "-deps", "-f", "{{if .Module}}{{.Module.Path}}|{{.Module.Version}}|{{.Module.Dir}}{{end}}", "./cmd/toolbox"}
		if system == "linux" {
			args = append(args, "./cmd/installer")
		} else {
			args = append(args, "./cmd/desktop-launcher")
		}
		cmd := exec.Command("go", args...)
		cmd.Env = append(os.Environ(), target(system, "amd64")...)
		cmd.Stderr = os.Stderr
		out, err := cmd.Output()
		if err != nil {
			return err
		}
		for _, line := range strings.Split(string(out), "\n") {
			p := strings.Split(strings.TrimSpace(line), "|")
			if len(p) == 3 && p[1] != "" {
				modules[p[0]] = dependency{"go", p[0], p[1], p[2]}
			}
		}
	}
	var lock struct {
		Packages map[string]struct{ Dev, DevOptional, Optional bool }
	}
	if err := readJSON("frontend/package-lock.json", &lock); err != nil {
		return err
	}
	for location, p := range lock.Packages {
		if location == "" || p.Dev || p.DevOptional {
			continue
		}
		dir := "frontend/" + location
		var pkg struct{ Name, Version string }
		err := readJSON(dir+"/package.json", &pkg)
		if p.Optional && os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return err
		}
		modules[location] = dependency{"npm", pkg.Name, pkg.Version, dir}
	}
	keys := make([]string, 0, len(modules))
	for k := range modules {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	inventory := []map[string]any{}
	pattern := regexp.MustCompile(`(?i)^(licen[sc]e|copying|notice|copyright)`)
	sanitize := regexp.MustCompile(`[^a-zA-Z0-9._-]`)
	for _, key := range keys {
		dep := modules[key]
		folder := "third-party/" + sanitize.ReplaceAllString(dep.ecosystem+"-"+dep.name+"-"+dep.version, "_")
		if err := os.MkdirAll(dest+"/"+folder, 0755); err != nil {
			return err
		}
		entries, err := os.ReadDir(dep.dir)
		if err != nil {
			return err
		}
		var files, names []string
		for _, e := range entries {
			if e.Type().IsRegular() && pattern.MatchString(e.Name()) {
				files = append(files, filepath.Join(dep.dir, e.Name()))
			}
		}
		origin := "package license files"
		if len(files) == 0 {
			switch dep.name + "@" + dep.version {
			case "@ant-design/icons-svg@4.4.2":
				files = []string{"frontend/node_modules/@ant-design/icons/LICENSE", dep.dir + "/package.json"}
				origin = "MIT license from sibling @ant-design/icons in the same repository"
			case "toggle-selection@1.0.6":
				files = []string{"packaging/go/licenses/toggle-selection-1.0.6.txt", dep.dir + "/package.json", dep.dir + "/README.md"}
				origin = "MIT declaration with upstream metadata and license terms"
			default:
				return fmt.Errorf("missing license for %s", key)
			}
		}
		for _, file := range files {
			name := folder + "/" + filepath.Base(file)
			if err := copyText(file, dest+"/"+name); err != nil {
				return err
			}
			names = append(names, name)
		}
		inventory = append(inventory, map[string]any{"name": dep.name, "version": dep.version, "ecosystem": dep.ecosystem, "provenance": origin, "license_files": names})
	}
	return writeJSON(dest+"/dependencies.json", inventory)
}
