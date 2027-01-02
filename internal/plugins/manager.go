package plugins

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/campus"
)

const HostAPI = 1
const PortableAPI = 2
const maxBundle = 48 << 20
const maxCatalog = 256 << 10
const releaseBase = "https://github.com/RekaYOO/NEU-JWXT-Toolkit/releases/download/"

var identifier = regexp.MustCompile(`^[a-z][a-z0-9-]{0,62}$`)
var versionPattern = regexp.MustCompile(`^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}$`)
var filePattern = regexp.MustCompile(`^[a-zA-Z0-9._/-]+$`)

type Tool struct {
	Title       string `json:"title"`
	Description string `json:"description"`
	Offline     string `json:"offline_resource,omitempty"`
}

type Manifest struct {
	ID                string                     `json:"id"`
	Version           string                     `json:"version"`
	HostAPI           int                        `json:"host_api"`
	Tool              Tool                       `json:"export_tool"`
	Frontend          string                     `json:"frontend"`
	Stylesheet        string                     `json:"stylesheet,omitempty"`
	ScopedFrontend    bool                       `json:"scoped_frontend,omitempty"`
	Shortcut          bool                       `json:"shortcut,omitempty"`
	ShortcutPage      bool                       `json:"shortcut_page,omitempty"`
	Reads             map[string]campus.JSONRead `json:"reads,omitempty"`
	Backends          map[string]string          `json:"backends"`
	Capabilities      []string                   `json:"capabilities"`
	Operations        []string                   `json:"operations,omitempty"`
	OfflineOperations []string                   `json:"offline_operations,omitempty"`
	Files             map[string]string          `json:"files"`
}

type Release struct {
	ID      string `json:"id"`
	Version string `json:"version"`
	HostAPI int    `json:"host_api"`
	Tool    Tool   `json:"export_tool"`
	SHA256  string `json:"sha256"`
}

type installed struct {
	Release Release `json:"release"`
	Enabled bool    `json:"enabled"`
}

type Package struct {
	Manifest
	Root    string `json:"-"`
	bundle  string
	Enabled bool `json:"enabled"`
	ctx     context.Context
	cancel  context.CancelFunc
	commit  *sync.RWMutex
}

type Manager struct {
	root         string
	mu           sync.RWMutex
	change       sync.Mutex
	items        map[string]*Package
	client       *http.Client
	check        func(context.Context, *Package) error
	portableOnly bool
}

func New(root string, check func(context.Context, *Package) error) *Manager {
	return newManager(root, check, false)
}

func NewPortable(root string) *Manager {
	return newManager(root, nil, true)
}

func newManager(root string, check func(context.Context, *Package) error, portableOnly bool) *Manager {
	manager := &Manager{root: root, items: map[string]*Package{}, check: check, portableOnly: portableOnly}
	manager.client = &http.Client{Timeout: 45 * time.Second, CheckRedirect: func(request *http.Request, previous []*http.Request) error {
		if len(previous) >= 4 || !releaseURL(request.URL) {
			return errors.New("插件下载重定向无效")
		}
		return nil
	}}
	manager.restore()
	return manager
}

func releaseURL(target *url.URL) bool {
	if target.Scheme != "https" || target.User != nil || target.Port() != "" {
		return false
	}
	switch target.Hostname() {
	case "github.com":
		return strings.HasPrefix(target.Path, "/RekaYOO/NEU-JWXT-Toolkit/releases/download/")
	case "release-assets.githubusercontent.com", "objects.githubusercontent.com":
		return true
	}
	return false
}

func (manager *Manager) fetch(ctx context.Context, address string, limit int64) ([]byte, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, address, nil)
	if err != nil {
		return nil, err
	}
	response, err := manager.client.Do(request)
	if err != nil {
		return nil, errors.New("无法连接官方插件目录")
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK || response.ContentLength > limit {
		return nil, errors.New("官方插件下载失败")
	}
	payload, err := io.ReadAll(io.LimitReader(response.Body, limit+1))
	if err != nil || int64(len(payload)) > limit {
		return nil, errors.New("官方插件文件读取失败或超出大小限制")
	}
	return payload, nil
}

// ParseCatalog applies the same limits to published catalogs and installer input.
func ParseCatalog(payload []byte) ([]Release, error) {
	var releases []Release
	if len(payload) > maxCatalog || json.Unmarshal(payload, &releases) != nil || releases == nil {
		return nil, errors.New("官方插件目录格式无效")
	}
	seen := map[string]bool{}
	for _, release := range releases {
		key := release.ID + "@" + release.Version
		if !validRelease(release) || seen[key] {
			return nil, errors.New("官方插件目录内容无效")
		}
		seen[key] = true
	}
	return releases, nil
}

func ValidID(id string) bool {
	return identifier.MatchString(id) && id != "academic-documents"
}

func validRelease(release Release) bool {
	return ValidID(release.ID) && versionPattern.MatchString(release.Version) &&
		validDigest(release.SHA256) && release.HostAPI >= 1 && release.Tool.Title != ""
}

func (manager *Manager) Catalog(ctx context.Context) ([]Release, error) {
	payload, err := manager.fetch(ctx, releaseBase+"plugins-v1/plugin-catalog-v1.json", maxCatalog)
	if err != nil {
		return nil, err
	}
	releases, err := ParseCatalog(payload)
	if err != nil {
		return nil, err
	}
	supported := releases[:0]
	for _, release := range releases {
		if manager.supports(release) {
			supported = append(supported, release)
		}
	}
	return supported, nil
}

func (manager *Manager) supports(release Release) bool {
	return release.HostAPI == PortableAPI || (!manager.portableOnly && release.HostAPI == HostAPI)
}

func validOperations(manifest Manifest) bool {
	if manifest.ShortcutPage && !manifest.Shortcut {
		return false
	}
	if manifest.HostAPI == PortableAPI {
		if manifest.ID == "festival-activities" || len(manifest.Backends) > 0 || len(manifest.Capabilities) > 0 || manifest.Tool.Offline != "" || len(manifest.Reads) != len(manifest.Operations) {
			return false
		}
	} else if manifest.HostAPI != HostAPI || manifest.Shortcut || len(manifest.Reads) > 0 {
		return false
	}
	online := map[string]bool{}
	for _, operation := range manifest.Operations {
		if !identifier.MatchString(operation) || operation == "describe" || operation == "refresh" || online[operation] {
			return false
		}
		if manifest.HostAPI == PortableAPI && !manifest.Reads[operation].Valid() {
			return false
		}
		online[operation] = true
	}
	offline := map[string]bool{}
	for _, operation := range manifest.OfflineOperations {
		if manifest.Tool.Offline != manifest.ID || !online[operation] || offline[operation] {
			return false
		}
		offline[operation] = true
	}
	return true
}

func validDigest(value string) bool {
	decoded, err := hex.DecodeString(value)
	return err == nil && len(decoded) == sha256.Size && strings.ToLower(value) == value
}

func digest(payload []byte) string {
	return fmt.Sprintf("%x", sha256.Sum256(payload))
}

func validFile(name string) bool {
	if !filePattern.MatchString(name) || path.Clean(name) != name {
		return false
	}
	for _, element := range strings.Split(name, "/") {
		if element == "" || strings.HasPrefix(element, ".") || strings.HasSuffix(element, ".") {
			return false
		}
		base := strings.ToUpper(strings.SplitN(element, ".", 2)[0])
		if base == "CON" || base == "AUX" || base == "PRN" || base == "NUL" ||
			(len(base) == 4 && (strings.HasPrefix(base, "COM") || strings.HasPrefix(base, "LPT")) && base[3] >= '0' && base[3] <= '9') {
			return false
		}
	}
	return true
}

// VerifyBundle checks packages at build time with the same rules as installation.
func VerifyBundle(payload []byte, release Release) error {
	if !validRelease(release) || len(payload) > maxBundle {
		return errors.New("插件目录信息或包大小无效")
	}
	_, _, err := unpack(payload, release)
	return err
}

func unpack(payload []byte, release Release) (Manifest, map[string][]byte, error) {
	var manifest Manifest
	if digest(payload) != release.SHA256 {
		return manifest, nil, errors.New("插件包摘要无效")
	}
	archive, err := zip.NewReader(bytes.NewReader(payload), int64(len(payload)))
	if err != nil || len(archive.File) > 40 {
		return manifest, nil, errors.New("插件包格式无效")
	}
	files := map[string][]byte{}
	seen := map[string]bool{}
	remaining := uint64(96 << 20)
	for _, file := range archive.File {
		key := strings.ToLower(file.Name)
		if !validFile(file.Name) || seen[key] || !file.Mode().IsRegular() || file.UncompressedSize64 > remaining {
			return manifest, nil, errors.New("插件包文件清单无效")
		}
		seen[key] = true
		remaining -= file.UncompressedSize64
		reader, err := file.Open()
		if err != nil {
			return manifest, nil, err
		}
		data, err := io.ReadAll(io.LimitReader(reader, int64(file.UncompressedSize64)+1))
		reader.Close()
		if err != nil || uint64(len(data)) != file.UncompressedSize64 {
			return manifest, nil, errors.New("插件包文件读取失败")
		}
		files[file.Name] = data
	}
	if len(files["manifest.json"]) > 32<<10 || json.Unmarshal(files["manifest.json"], &manifest) != nil || manifest.ID != release.ID ||
		manifest.Version != release.Version || manifest.HostAPI != release.HostAPI || manifest.Tool != release.Tool ||
		(manifest.Tool.Offline != "" && manifest.Tool.Offline != manifest.ID) ||
		!validOperations(manifest) || !strings.HasSuffix(manifest.Frontend, ".js") || len(manifest.Files)+1 != len(files) {
		return manifest, nil, errors.New("插件清单与官方目录不匹配")
	}
	delete(files, "manifest.json")
	for name, data := range files {
		if digest(data) != manifest.Files[name] {
			return manifest, nil, errors.New("插件文件摘要无效")
		}
	}
	entry := manifest.Backends[runtime.GOOS+"-"+runtime.GOARCH]
	if len(files[manifest.Frontend]) == 0 || (manifest.HostAPI == HostAPI && len(files[entry]) == 0) ||
		(manifest.Stylesheet != "" && (!strings.HasSuffix(manifest.Stylesheet, ".css") || len(files[manifest.Stylesheet]) == 0)) {
		return manifest, nil, errors.New("插件缺少此平台的入口")
	}
	return manifest, files, nil
}

func (manager *Manager) prepare(ctx context.Context, payload []byte, release Release) (*Package, error) {
	manifest, files, err := unpack(payload, release)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(manager.root, 0700); err != nil {
		return nil, err
	}
	stage, err := os.MkdirTemp(manager.root, ".plugin-")
	if err != nil {
		return nil, err
	}
	complete := false
	defer func() {
		if !complete {
			os.RemoveAll(stage)
		}
	}()
	for name, data := range files {
		if name != manifest.Frontend && name != manifest.Stylesheet && name != manifest.Backends[runtime.GOOS+"-"+runtime.GOARCH] {
			continue
		}
		destination := filepath.Join(stage, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(destination), 0700); err != nil {
			return nil, err
		}
		if err := os.WriteFile(destination, data, 0700); err != nil {
			return nil, err
		}
	}
	lease, cancel := context.WithCancel(context.Background())
	plugin := &Package{Manifest: manifest, Root: stage, bundle: release.SHA256, Enabled: true, ctx: lease, cancel: cancel, commit: &sync.RWMutex{}}
	if manifest.HostAPI == HostAPI && manager.check != nil {
		if err := manager.check(ctx, plugin); err != nil {
			cancel()
			return nil, err
		}
	}
	complete = true
	return plugin, nil
}

func replaceFile(destination string, value []byte) error {
	file, err := os.CreateTemp(filepath.Dir(destination), ".state-")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	_, writeErr := file.Write(value)
	syncErr := file.Sync()
	if err := errors.Join(writeErr, syncErr, file.Close()); err != nil {
		return err
	}
	return os.Rename(file.Name(), destination)
}

func (manager *Manager) restore() {
	entries, _ := os.ReadDir(manager.root)
	for _, entry := range entries {
		if entry.IsDir() && strings.HasPrefix(entry.Name(), ".plugin-") {
			os.RemoveAll(filepath.Join(manager.root, entry.Name()))
			continue
		}
		id := strings.TrimSuffix(entry.Name(), ".json")
		if id == entry.Name() || !identifier.MatchString(id) {
			continue
		}
		payload, err := os.ReadFile(filepath.Join(manager.root, entry.Name()))
		var state installed
		if err != nil || json.Unmarshal(payload, &state) != nil || state.Release.ID != id || !validRelease(state.Release) || !manager.supports(state.Release) {
			continue
		}
		bundle, err := os.ReadFile(filepath.Join(manager.root, state.Release.SHA256+".zip"))
		if err != nil || len(bundle) > maxBundle {
			continue
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		plugin, err := manager.prepare(ctx, bundle, state.Release)
		cancel()
		if err == nil {
			plugin.Enabled = state.Enabled
			manager.items[id] = plugin
		}
	}
}

func (manager *Manager) List() []Package {
	manager.mu.RLock()
	defer manager.mu.RUnlock()
	result := make([]Package, 0, len(manager.items))
	for _, plugin := range manager.items {
		result = append(result, *plugin)
	}
	return result
}

func (manager *Manager) Active(id string) *Package {
	manager.mu.RLock()
	defer manager.mu.RUnlock()
	if plugin := manager.items[id]; plugin != nil && plugin.Enabled {
		return plugin
	}
	return nil
}

func (plugin *Package) Context(parent context.Context) (context.Context, func()) {
	ctx, cancel := context.WithCancel(parent)
	stop := context.AfterFunc(plugin.ctx, cancel)
	if plugin.ctx.Err() != nil {
		cancel()
	}
	return ctx, func() { stop(); cancel() }
}

func (plugin *Package) WhileActive(work func() error) error {
	plugin.commit.RLock()
	defer plugin.commit.RUnlock()
	if err := plugin.ctx.Err(); err != nil {
		return err
	}
	return work()
}

func (manager *Manager) Change(ctx context.Context, id, action, version string) error {
	if !identifier.MatchString(id) {
		return errors.New("插件 ID 无效")
	}
	manager.change.Lock()
	defer manager.change.Unlock()
	current := manager.items[id]
	destination := filepath.Join(manager.root, id+".json")
	var next *Package
	var state installed
	switch action {
	case "install", "update":
		if (action == "update") != (current != nil) || !versionPattern.MatchString(version) {
			return errors.New("插件状态已变化，请刷新后重试")
		}
		if current != nil && !newer(version, current.Version) {
			return errors.New("插件已是当前版本或更高版本")
		}
		releases, err := manager.Catalog(ctx)
		if err != nil {
			return err
		}
		for _, release := range releases {
			if release.ID == id && release.Version == version {
				state = installed{Release: release, Enabled: current == nil || current.Enabled}
				break
			}
		}
		if state.Release.ID == "" {
			return errors.New("没有兼容的官方插件版本")
		}
		bundle, err := manager.fetch(ctx, releaseBase+"plugin-"+id+"-v"+version+"/"+id+"-"+version+".zip", maxBundle)
		if err != nil {
			return err
		}
		next, err = manager.prepare(ctx, bundle, state.Release)
		if err != nil {
			return err
		}
		next.Enabled = state.Enabled
		if err := replaceFile(filepath.Join(manager.root, state.Release.SHA256+".zip"), bundle); err != nil {
			next.cancel()
			os.RemoveAll(next.Root)
			return err
		}
	case "enable", "disable":
		if current == nil {
			return errors.New("插件尚未安装")
		}
		payload, err := os.ReadFile(destination)
		if err != nil || json.Unmarshal(payload, &state) != nil {
			return errors.New("插件安装状态无法读取")
		}
		state.Enabled = action == "enable"
		lease, cancel := context.WithCancel(context.Background())
		next = &Package{Manifest: current.Manifest, Root: current.Root, bundle: current.bundle, Enabled: state.Enabled, ctx: lease, cancel: cancel, commit: &sync.RWMutex{}}
	case "uninstall":
		if current == nil {
			return errors.New("插件尚未安装")
		}
		if err := os.Remove(destination); err != nil {
			return err
		}
	default:
		return errors.New("未知的插件操作")
	}
	if next != nil {
		payload, _ := json.Marshal(state)
		if err := replaceFile(destination, payload); err != nil {
			next.cancel()
			if current == nil || current.Root != next.Root {
				os.RemoveAll(next.Root)
			}
			return err
		}
	}
	manager.mu.Lock()
	if current != nil {
		current.commit.Lock()
		current.cancel()
		current.commit.Unlock()
	}
	if next == nil {
		delete(manager.items, id)
	} else {
		manager.items[id] = next
	}
	manager.mu.Unlock()
	if current != nil && (next == nil || current.Root != next.Root) {
		os.RemoveAll(current.Root)
	}
	if current != nil && (next == nil || current.bundle != next.bundle) {
		os.Remove(filepath.Join(manager.root, current.bundle+".zip"))
	}
	return nil
}

func newer(first, second string) bool {
	previous := strings.Split(second, ".")
	for index, part := range strings.Split(first, ".") {
		currentNumber, _ := strconv.Atoi(part)
		previousNumber, _ := strconv.Atoi(previous[index])
		if currentNumber != previousNumber {
			return currentNumber > previousNumber
		}
	}
	return false
}
