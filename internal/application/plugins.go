package application

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/campus"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/plugins"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

const festivalPluginID = "festival-activities"

func (api *API) ConfigurePlugins(directory string) {
	api.plugins = plugins.New(directory, plugins.Check)
	api.resources.plugins = api.plugins
	api.resources.pluginCalls = api.pluginSettings
}

func (api *API) pluginManagementAllowed(request *http.Request) bool {
	if api.accounts.mode == "local-single" {
		_, err := api.session(request)
		return err == nil
	}
	return api.isDefaultAdministrator(request)
}

func (api *API) registerPlugins(router *http.ServeMux) {
	if api.plugins == nil {
		return
	}
	list := func(response http.ResponseWriter, request *http.Request) {
		response.Header().Set("Cache-Control", "no-store")
		items := api.plugins.List()
		version := plugins.HostAPI
		if request.URL.Query().Get("host_api") == "2" {
			version = plugins.PortableAPI
		} else {
			// An older remote client can still run its existing worker plugins.
			items = slices.DeleteFunc(items, func(item plugins.Package) bool { return item.HostAPI != plugins.HostAPI })
		}
		for i := range items {
			// Service configuration is only consumed by this process.
			items[i].Reads = nil
		}
		writeJSON(response, 200, map[string]any{
			"plugins": items, "can_manage": api.pluginManagementAllowed(request),
			"host_api": version, "portable_only": api.resources.plugins == nil,
		})
	}
	router.HandleFunc("GET /api/plugins", list)
	router.HandleFunc("GET /api/plugins/catalog", func(response http.ResponseWriter, request *http.Request) {
		if _, ok := api.requireSession(response, request); !ok {
			return
		}
		if !api.pluginManagementAllowed(request) {
			writeJSON(response, 403, map[string]string{"detail": "请联系站点管理员管理插件"})
			return
		}
		catalog, err := api.plugins.Catalog(request.Context())
		if err != nil {
			writeJSON(response, 503, map[string]string{"detail": err.Error()})
			return
		}
		writeJSON(response, 200, map[string]any{"releases": catalog})
	})
	router.HandleFunc("POST /api/plugins/{plugin}/{action}", func(response http.ResponseWriter, request *http.Request) {
		if _, ok := api.requireSession(response, request); !ok {
			return
		}
		if !api.pluginManagementAllowed(request) {
			writeJSON(response, 403, map[string]string{"detail": "请联系站点管理员管理插件"})
			return
		}
		var input struct {
			Version string `json:"version"`
		}
		if !decodeJSON(response, request, &input) {
			return
		}
		if err := api.plugins.Change(request.Context(), request.PathValue("plugin"), request.PathValue("action"), input.Version); err != nil {
			writeJSON(response, 409, map[string]string{"detail": "插件操作失败，请检查官方目录与当前安装状态后重试"})
			return
		}
		list(response, request)
	})
	router.HandleFunc("GET /api/plugins/{plugin}/assets/{version}/{asset}", api.servePluginAsset)
	router.HandleFunc("POST /api/plugins/{plugin}/business/{operation}", api.pluginBusiness(false))
	router.HandleFunc("POST /api/offline/plugins/{plugin}/business/{operation}", api.offlineHandler(api.pluginBusiness(true)))
}

func (api *API) pluginBusiness(offline bool) http.HandlerFunc {
	return func(response http.ResponseWriter, request *http.Request) {
		plugin := api.plugins.Active(request.PathValue("plugin"))
		operation := request.PathValue("operation")
		if plugin == nil || !slices.Contains(plugin.Operations, operation) || offline && !slices.Contains(plugin.OfflineOperations, operation) {
			writeJSON(response, 404, map[string]string{"detail": "插件操作不可用"})
			return
		}
		session, ok := api.requireSession(response, request)
		if !ok {
			return
		}
		var input map[string]json.RawMessage
		if !decodeJSON(response, request, &input) {
			return
		}
		if input == nil {
			writeJSON(response, 422, map[string]string{"detail": "请求内容必须为 JSON 对象"})
			return
		}
		ctx, cancel := plugin.Context(request.Context())
		defer cancel()
		ctx, stop := context.WithTimeout(ctx, 30*time.Second)
		defer stop()
		response.Header().Set("Cache-Control", "no-store")
		var output json.RawMessage
		if plugin.HostAPI == plugins.PortableAPI {
			if len(input) != 0 {
				writeJSON(response, 422, map[string]string{"detail": "此操作不接受参数"})
				return
			}
			var err error
			output, err = api.pluginRead(ctx, session, plugin, operation)
			// The site session, school login or installation may have changed
			// while waiting for the external service.
			if !api.requireSiteAccess(response, request) {
				return
			}
			current, ok := api.requireSession(response, request)
			if !ok {
				return
			}
			if current != session {
				api.documentError(response, store.ErrAccess)
				return
			}
			if api.plugins.Active(plugin.ID) != plugin {
				writeJSON(response, 404, map[string]string{"detail": "插件操作不可用"})
				return
			}
			if err != nil || ctx.Err() != nil {
				api.pluginReadError(response, request, session, err)
				return
			}
		} else {
			err := plugin.Invoke(ctx, operation, input, &output, api.pluginBusinessCalls(plugin, session, offline))
			if err != nil || ctx.Err() != nil {
				writeJSON(response, 503, map[string]string{"detail": "插件暂时无法处理请求"})
				return
			}
			if generation, err := api.database.Generation(ctx, session.Account); err != nil || generation != session.Generation {
				api.documentError(response, store.ErrAccess)
				return
			}
		}
		writeJSON(response, 200, output)
	}
}

func (api *API) pluginReadError(response http.ResponseWriter, request *http.Request, session store.Session, err error) {
	var failure *campus.Error
	if errors.As(err, &failure) {
		switch failure.Code {
		case "AUTH_REQUIRED", "AUTH_EXPIRED", "SERVICE_RATE_LIMIT":
			api.resourceError(response, err)
			return
		case "SERVICE_AUTH_REQUIRED", "SERVICE_INTERACTION_REQUIRED", "WRONG_PASSWORD", "INVALID_PASSWORD", "AUTH_ACCOUNT_MISMATCH", "WEBVPN_ACCOUNT_MISMATCH":
			err = campus.ErrReadLogin
		}
	}
	switch {
	case errors.Is(err, campus.ErrReadLogin):
		result := map[string]any{"detail": campus.ErrReadLogin.Error(), "error_code": "PLUGIN_AUTH_REQUIRED"}
		if pending := api.scopedVPNPendingSnapshot(request, session, campus.CASService); pending["required"] == true {
			result["pending_auth"] = pending
		}
		writeJSON(response, 403, result)
	case errors.Is(err, campus.ErrReadForbidden):
		writeJSON(response, 403, map[string]string{"detail": campus.ErrReadForbidden.Error(), "error_code": "PLUGIN_ACCESS_DENIED"})
	default:
		writeJSON(response, 503, map[string]string{"detail": "插件暂时无法处理请求"})
	}
}

func (runtime *Runtime) pluginReadSession(plugin *plugins.Package, source campus.JSONRead) *campus.JSONSession {
	// An installation and its login share a lease. Neither can retain the
	// other's cookies after disable, upgrade, removal or logout.
	key := struct {
		plugin                         *plugins.Package
		host, login, complete, referer string
	}{plugin, source.Host, source.Login, source.LoginComplete, source.Referer}
	item, loaded := runtime.pluginReads.LoadOrStore(key, new(campus.JSONSession))
	if !loaded {
		lease, release := plugin.Context(runtime.Context)
		context.AfterFunc(lease, func() {
			runtime.pluginReads.CompareAndDelete(key, item)
			release()
		})
	}
	return item.(*campus.JSONSession)
}

func (api *API) pluginRead(ctx context.Context, session store.Session, plugin *plugins.Package, operation string) (json.RawMessage, error) {
	runtime := api.accounts.Runtime(session)
	if runtime != nil {
		if active, _ := runtime.Client.Status(); !active {
			runtime = api.recoverPrimaryReadContext(ctx, session, runtime)
		}
	}
	if runtime == nil || runtime.Context.Err() != nil {
		return nil, &campus.Error{Code: "AUTH_REQUIRED", Message: "请先恢复学校登录"}
	}
	reader, ok := runtime.Client.(interface {
		ReadJSON(context.Context, *campus.JSONSession, campus.JSONRead) (map[string]any, error)
	})
	if !ok {
		return nil, errors.New("当前客户端不支持轻量插件读取")
	}
	ctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	stop := context.AfterFunc(runtime.Context, cancel)
	defer stop()
	source := plugin.Reads[operation]
	state := runtime.pluginReadSession(plugin, source)
	result, err := recoverServiceRead(ctx, runtime, campus.ServiceRequest{Service: campus.CASService, ReadOnly: true}, func() (map[string]any, error) {
		return reader.ReadJSON(ctx, state, source)
	})
	if ctx.Err() != nil || runtime.Context.Err() != nil || api.accounts.Runtime(session) != runtime {
		return nil, store.ErrAccess
	}
	if active, _ := runtime.Client.Status(); !active {
		return nil, &campus.Error{Code: "AUTH_REQUIRED", Message: "请先恢复学校登录"}
	}
	if err != nil {
		// A failed candidate identity check cannot invalidate the active login.
		var failure *campus.Error
		if errors.As(err, &failure) && primaryAuthFailure(failure.Code) {
			return nil, campus.ErrReadLogin
		}
		return nil, err
	}
	return json.Marshal(map[string]any{"fields": result, "read_at": time.Now().UnixMilli()})
}

func (api *API) pluginBusinessCalls(plugin *plugins.Package, session store.Session, offline bool) plugins.Call {
	settings := api.pluginSettings(plugin, session)
	return func(ctx context.Context, frame plugins.Frame) plugins.Frame {
		if frame.Name == "settings.read" || frame.Name == "settings.write" && !offline {
			return settings(ctx, frame)
		}
		if plugin.Tool.Offline != plugin.ID || plugin.ID == festivalPluginID {
			return plugins.Frame{Code: "CAPABILITY_DENIED"}
		}
		spec, active, exists := api.resources.spec(plugin.ID)
		if !exists || active != plugin || ctx.Err() != nil {
			return plugins.Frame{Code: "PLUGIN_INACTIVE"}
		}
		var result any
		switch {
		case frame.Name == "cache.read":
			entry, err := api.database.ReadCache(ctx, session, plugin.ID, "default")
			if err != nil {
				return plugins.Frame{Code: "CACHE_UNAVAILABLE"}
			}
			result = map[string]any{"payload": entry.Payload, "cache": entry.Metadata(spec.TTL)}
		case frame.Name == "cache.refresh" && !offline:
			var input struct {
				Force bool `json:"force"`
			}
			if json.Unmarshal(frame.Data, &input) != nil {
				return plugins.Frame{Code: "INVALID_REFRESH"}
			}
			submission, err := api.resources.submit(ctx, session, plugin.ID, "default", "manual", input.Force, plugin)
			if err != nil {
				return plugins.Frame{Code: "CACHE_UNAVAILABLE"}
			}
			result = submission
		default:
			return plugins.Frame{Code: "CAPABILITY_DENIED"}
		}
		data, _ := json.Marshal(result)
		return plugins.Frame{Data: data}
	}
}

func (api *API) pluginSettings(plugin *plugins.Package, session store.Session) plugins.Call {
	return func(ctx context.Context, frame plugins.Frame) plugins.Frame {
		const namespace = "plugin-settings"
		generation, err := api.database.Generation(ctx, session.Account)
		if err != nil || generation != session.Generation {
			return plugins.Frame{Code: "IDENTITY_CHANGED"}
		}
		var document store.Document
		switch frame.Name {
		case "settings.read":
			document, err = api.database.Read(ctx, session.Account, namespace, plugin.ID)
			if errors.Is(err, store.ErrMissing) {
				err = nil
				document.Payload = json.RawMessage(`null`)
			}
		case "settings.write":
			var input struct {
				Payload  json.RawMessage `json:"payload"`
				Revision int64           `json:"revision"`
			}
			if json.Unmarshal(frame.Data, &input) != nil || !json.Valid(input.Payload) || len(input.Payload) > 64<<10 || input.Revision < 0 {
				return plugins.Frame{Code: "INVALID_SETTINGS"}
			}
			err = plugin.WhileActive(func() error {
				var saveErr error
				document, saveErr = api.database.SaveForSession(ctx, session, namespace, plugin.ID, input.Payload, input.Revision, false)
				return saveErr
			})
		default:
			return plugins.Frame{Code: "CAPABILITY_DENIED"}
		}
		if errors.Is(err, store.ErrConflict) {
			return plugins.Frame{Code: "SETTINGS_CONFLICT"}
		}
		if err != nil {
			return plugins.Frame{Code: "SETTINGS_UNAVAILABLE"}
		}
		data, _ := json.Marshal(map[string]any{"payload": document.Payload, "revision": document.Revision})
		return plugins.Frame{Data: data}
	}
}

func (api *API) servePluginAsset(response http.ResponseWriter, request *http.Request) {
	plugin := api.plugins.Active(request.PathValue("plugin"))
	if plugin == nil || plugin.Version != request.PathValue("version") {
		http.NotFound(response, request)
		return
	}
	if plugin.HostAPI == plugins.PortableAPI {
		if _, ok := api.requireSession(response, request); !ok {
			return
		}
	}
	var file, contentType string
	switch request.PathValue("asset") {
	case "index.js":
		file, contentType = plugin.Frontend, "text/javascript; charset=utf-8"
	case "index.css":
		file, contentType = plugin.Stylesheet, "text/css; charset=utf-8"
	}
	if file == "" {
		http.NotFound(response, request)
		return
	}
	content, err := os.ReadFile(filepath.Join(plugin.Root, filepath.FromSlash(file)))
	if err != nil {
		http.NotFound(response, request)
		return
	}
	response.Header().Set("Content-Type", contentType)
	response.Header().Set("Cache-Control", "no-store")
	response.Header().Set("X-Content-Type-Options", "nosniff")
	response.Write(content)
}

func (api *API) pluginEnabled(id string) bool {
	return api.resources.plugins == nil || api.resources.plugins.Active(id) != nil
}

func (api *API) pluginRoute(id string, handler http.HandlerFunc) http.HandlerFunc {
	return func(response http.ResponseWriter, request *http.Request) {
		if api.resources.plugins == nil {
			handler(response, request)
			return
		}
		plugin := api.plugins.Active(id)
		if plugin == nil {
			writeJSON(response, 404, map[string]string{"detail": "请先安装并启用插件", "error_code": "PLUGIN_INACTIVE"})
			return
		}
		ctx, cancel := plugin.Context(request.Context())
		defer cancel()
		handler(response, request.WithContext(ctx))
	}
}
