package main

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/distribution"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/plugins"
)

// Inline explicit, local stylesheet assets so portable plugins can also run on
// clients whose asset bridge only serves index.js and index.css.
func inlinePluginAssets(directory string, css []byte) ([]byte, error) {
	pattern := regexp.MustCompile(`url\(asset:([A-Za-z0-9_-]+\.(?:png|webp|ttf|woff2))\)`)
	media := map[string]string{".png": "image/png", ".webp": "image/webp", ".ttf": "font/ttf", ".woff2": "font/woff2"}
	var output bytes.Buffer
	start := 0
	for _, match := range pattern.FindAllSubmatchIndex(css, -1) {
		name := string(css[match[2]:match[3]])
		file := filepath.Join(directory, name)
		info, err := os.Lstat(file)
		if err != nil || !info.Mode().IsRegular() || info.Size() > 1<<20 {
			return nil, fmt.Errorf("invalid plugin stylesheet asset %q", name)
		}
		content, err := os.ReadFile(file)
		if err != nil {
			return nil, err
		}
		output.Write(css[start:match[0]])
		fmt.Fprintf(&output, "url(data:%s;base64,%s)", media[filepath.Ext(name)], base64.StdEncoding.EncodeToString(content))
		start = match[1]
	}
	output.Write(css[start:])
	if bytes.Contains(output.Bytes(), []byte("url(asset:")) {
		return nil, errors.New("invalid plugin stylesheet asset reference")
	}
	return output.Bytes(), nil
}

// Resolve by manifest ID. Directory names are a source layout detail and
// workflow inputs must never be treated as filesystem paths or commands.
func pluginSource(root, id string) (string, error) {
	if !plugins.ValidID(id) {
		return "", errors.New("invalid plugin id")
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		return "", err
	}
	var source string
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		dir := filepath.Join(root, entry.Name())
		var manifest struct{ ID string }
		if err := readJSON(filepath.Join(dir, "manifest.json"), &manifest); errors.Is(err, os.ErrNotExist) {
			continue
		} else if err != nil {
			return "", err
		}
		if manifest.ID == id {
			if source != "" {
				return "", fmt.Errorf("duplicate plugin id %q", id)
			}
			source = dir
		}
	}
	if source == "" {
		return "", fmt.Errorf("unknown plugin id %q", id)
	}
	return source, nil
}

type pluginBuild struct {
	UIBuilder string `json:"ui_builder"`
	Worker    string `json:"worker"`
}

func plugin(args []string) error {
	f := flag.NewFlagSet("plugin", flag.ContinueOnError)
	version := f.String("version", "", "plugin version")
	output := f.String("output", "", "output directory")
	previous := f.String("previous", "", "published catalog")
	selected := f.String("id", "", "plugin ID from a repository manifest")
	source := f.String("source", "", "manifest directory for a local build")
	ui := f.String("ui", "", "built frontend directory")
	worker := f.String("worker", "", "Go worker package")
	if err := f.Parse(args); err != nil {
		return err
	}
	if !distribution.Version(*version) || !regexp.MustCompile(`^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}$`).MatchString(*version) || *output == "" {
		return errors.New("invalid plugin version or destination")
	}
	if (*selected == "") == (*source == "") || f.NArg() != 0 {
		return errors.New("specify either --id or --source")
	}
	if *selected != "" {
		dir, err := pluginSource("plugins", *selected)
		if err != nil {
			return err
		}
		*source = dir
	}
	var releases []json.RawMessage
	if *previous != "" {
		raw, err := os.ReadFile(*previous)
		if err != nil {
			return err
		}
		var signed struct{ Payload string }
		if json.Unmarshal(raw, &signed) == nil && signed.Payload != "" {
			raw, err = base64.StdEncoding.DecodeString(signed.Payload)
			if err != nil {
				return err
			}
		}
		if err = json.Unmarshal(raw, &releases); err != nil || releases == nil {
			return errors.New("invalid catalog")
		}
	}
	var manifest map[string]any
	if err := readJSON(filepath.Join(*source, "manifest.json"), &manifest); err != nil {
		return err
	}
	id, _ := manifest["id"].(string)
	portable := manifest["host_api"] == float64(plugins.PortableAPI)
	if !plugins.ValidID(id) || (*selected != "" && *selected != id) {
		return errors.New("invalid plugin id")
	}
	var build pluginBuild
	if err := readJSON(filepath.Join(*source, "build.json"), &build); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if build.Worker != "" && !distribution.SafeName(build.Worker) {
		return errors.New("invalid plugin worker path")
	}
	if build.UIBuilder != "" && (!distribution.SafeName(build.UIBuilder) || !strings.HasSuffix(build.UIBuilder, ".mjs")) {
		return errors.New("invalid plugin UI builder path")
	}
	if portable && (build.Worker != "" || *worker != "") {
		return errors.New("portable plugins cannot declare a worker")
	}
	if !portable && *worker == "" {
		if build.Worker != "" {
			*worker = "./" + build.Worker
		} else if filepath.IsAbs(*source) {
			*worker = *source
		} else {
			*worker = "./" + filepath.ToSlash(*source)
		}
	}
	stage, err := os.MkdirTemp("", "neu-plugin-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stage)
	if *ui == "" && build.UIBuilder != "" {
		*ui = filepath.Join(stage, "ui")
		if err = command("", nil, "node", "./"+build.UIBuilder, *ui); err != nil {
			return err
		}
	} else if *ui == "" {
		*ui = *source
	}
	files := map[string]string{}
	for field, file := range map[string]string{"frontend": "index.js", "stylesheet": "index.css"} {
		if name, ok := manifest[field].(string); ok {
			files[name] = filepath.Join(*ui, file)
		}
	}
	workers, _ := manifest["backends"].(map[string]any)
	if portable != (len(workers) == 0) {
		return errors.New("plugin worker targets do not match host API")
	}
	for platform, path := range workers {
		system, arch, ok := strings.Cut(platform, "-")
		name, _ := path.(string)
		if !ok || !strings.HasPrefix(name, "bin/") || !distribution.SafeName(name) {
			return errors.New("invalid Go target")
		}
		files[name] = filepath.Join(stage, name)
		if err = compile(system, arch, files[name], *worker); err != nil {
			return err
		}
	}
	names := []string{}
	hashes := map[string]string{}
	for name := range files {
		if !distribution.SafeName(name) {
			return errors.New("invalid plugin path")
		}
		names = append(names, name)
	}
	sort.Strings(names)
	bundle := id + "-" + *version + ".zip"
	file, err := os.Create(filepath.Join(stage, bundle))
	if err != nil {
		return err
	}
	defer file.Close()
	z := zip.NewWriter(file)
	for _, name := range names {
		raw, err := os.ReadFile(files[name])
		if err != nil {
			return err
		}
		if portable && name == manifest["stylesheet"] {
			raw, err = inlinePluginAssets(*ui, raw)
			if err != nil {
				return err
			}
		}
		hashes[name] = fmt.Sprintf("%x", sha256.Sum256(raw))
		entry, err := z.Create(name)
		if err != nil {
			return err
		}
		if _, err = entry.Write(raw); err != nil {
			return err
		}
	}
	manifest["files"], manifest["version"] = hashes, *version
	entry, err := z.Create("manifest.json")
	if err != nil {
		return err
	}
	if err = json.NewEncoder(entry).Encode(manifest); err != nil {
		return err
	}
	if err = errors.Join(z.Close(), file.Close()); err != nil {
		return err
	}
	if err = os.MkdirAll(*output, 0755); err != nil {
		return err
	}
	raw, err := os.ReadFile(filepath.Join(stage, bundle))
	if err != nil {
		return err
	}
	item := map[string]any{"sha256": fmt.Sprintf("%x", sha256.Sum256(raw))}
	for _, key := range []string{"id", "version", "host_api", "export_tool"} {
		item[key] = manifest[key]
	}
	encoded, err := json.Marshal(item)
	if err != nil {
		return err
	}
	releases = append(releases, encoded)
	catalog, err := json.MarshalIndent(releases, "", "  ")
	if err != nil {
		return err
	}
	// Validate the exact catalog users will download, including all previous
	// entries, the immutable ID/version pair and the host's size limit.
	verified, err := plugins.ParseCatalog(append(catalog, '\n'))
	if err != nil {
		return fmt.Errorf("invalid plugin catalog or duplicate version: %w", err)
	}
	if err = plugins.VerifyBundle(raw, verified[len(verified)-1]); err != nil {
		return err
	}
	if err = os.WriteFile(filepath.Join(*output, bundle), raw, 0644); err != nil {
		return err
	}
	return writeJSON(filepath.Join(*output, "plugin-catalog-v1.json"), releases)
}
