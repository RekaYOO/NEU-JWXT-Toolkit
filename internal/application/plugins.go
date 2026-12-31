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
	return api.accounts.mode == "local-single" || api.isDefaultAdministrator(request)
}

func (api *API) registerPlugins(router *http.ServeMux) {
	if api.plugins == nil {
		return
	}
	router.HandleFunc("GET /api/plugins", func(response http.ResponseWriter, request *http.Request) {
		writeJSON(response, 200, map[string]any{"plugins": api.plugins.List(), "can_manage": api.pluginManagementAllowed(request), "host_api": plugins.HostAPI})
	})
	router.HandleFunc("GET /api/plugins/catalog", func(response http.ResponseWriter, request *http.Request) {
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
		writeJSON(response, 200, map[string]any{"plugins": api.plugins.List(), "can_manage": true, "host_api": plugins.HostAPI})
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
		var output json.RawMessage
		call := api.pluginBusinessCalls(plugin, session, offline)
		if err := plugin.Invoke(ctx, operation, input, &output, call); err != nil || ctx.Err() != nil {
			writeJSON(response, 503, map[string]string{"detail": "插件暂时无法处理请求"})
			return
		}
		if generation, err := api.database.Generation(ctx, session.Account); err != nil || generation != session.Generation {
			api.documentError(response, store.ErrAccess)
			return
		}
		response.Header().Set("Cache-Control", "no-store")
		writeJSON(response, 200, output)
	}
}

func (api *API) pluginBusinessCalls(plugin *plugins.Package, session store.Session, offline bool) plugins.Call {
	settings := api.pluginSettings(plugin, session)
	return func(ctx context.Context, frame plugins.Frame) plugins.Frame {
		if frame.Name == "ecode.read" {
			if plugin.ID != "ecode" || offline || len(frame.Data) != 0 || api.accounts.mode != "local-single" {
				return plugins.Frame{Code: "CAPABILITY_DENIED"}
			}
			return api.pluginEcode(ctx, session)
		}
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

func (api *API) pluginEcode(ctx context.Context, session store.Session) plugins.Frame {
	runtime := api.accounts.Runtime(session)
	if runtime == nil || runtime.Context.Err() != nil {
		return plugins.Frame{Code: "SERVICE_AUTH_REQUIRED"}
	}
	reader, ok := runtime.Client.(interface {
		CurrentEcode(context.Context) (campus.Ecode, error)
	})
	if !ok {
		return plugins.Frame{Code: "CAPABILITY_DENIED"}
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	stop := context.AfterFunc(runtime.Context, cancel)
	defer stop()
	current, err := reader.CurrentEcode(ctx)
	if ctx.Err() != nil || runtime.Context.Err() != nil {
		return plugins.Frame{Code: "UNAVAILABLE"}
	}
	if err != nil {
		var failure *campus.Error
		if errors.As(err, &failure) {
			return plugins.Frame{Code: failure.Code}
		}
		return plugins.Frame{Code: "UNAVAILABLE"}
	}
	data, err := json.Marshal(current)
	if err != nil {
		return plugins.Frame{Code: "UNAVAILABLE"}
	}
	return plugins.Frame{Data: data}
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
	return api.plugins == nil || api.plugins.Active(id) != nil
}

func (api *API) pluginRoute(id string, handler http.HandlerFunc) http.HandlerFunc {
	return func(response http.ResponseWriter, request *http.Request) {
		if api.plugins == nil {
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
