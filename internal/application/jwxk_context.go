package application

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/campus"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

type jwxkReloginKey struct{}

func (accounts *Accounts) savedServicePassword(ctx context.Context, session store.Session) string {
	secret, err := accounts.database.ReadSecret(ctx, session.Account, "campus-session")
	var saved savedCampusSession
	if err != nil || json.Unmarshal(secret, &saved) != nil || saved.Account != session.Account {
		return ""
	}
	return saved.Password
}

func (runtime *Runtime) RequestService(ctx context.Context, input campus.ServiceRequest) ([]byte, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	stop := context.AfterFunc(runtime.Context, cancel)
	defer stop()
	if runtime.Context.Err() != nil {
		return nil, store.ErrAccess
	}
	client, ok := runtime.Client.(academic.ServiceRequester)
	if !ok {
		return nil, &campus.Error{Code: "SERVICE_UNAVAILABLE", Message: "子服务不可用"}
	}
	return recoverServiceRead(ctx, runtime, input, func() ([]byte, error) {
		if m, ok := ctx.Value(mobileTaskKey{}).(*mobileState); ok && !input.ReadOnly && !m.allowed() {
			return nil, store.ErrAccess
		}
		payload, err := client.RequestService(ctx, input)
		input.RefreshSession = false
		return payload, err
	})
}

func recoverServiceRead[T any](ctx context.Context, runtime *Runtime, input campus.ServiceRequest, read func() (T, error)) (T, error) {
	var empty T
	payload, err := read()
	var failure *campus.Error
	manual := input.Service == "jwxk" && ctx.Value(jwxkReloginKey{}) == true
	if !input.ReadOnly || runtime.accounts == nil || !errors.As(err, &failure) {
		return payload, err
	}
	if !failure.ConfirmedServiceExpiry && !(manual && (failure.Code == "SERVICE_AUTH_REQUIRED" || failure.Code == "SERVICE_NOT_SENT")) {
		return payload, err
	}
	active, primary := runtime.Client.Status()
	mode := input.Mode
	if mode == "" || mode == "inherit" {
		mode = primary
	}
	recoverer, supported := runtime.Client.(interface {
		RecoverDirectService(context.Context, string, string) error
	})
	if !active || !(mode == "direct" && supported || mode == "webvpn" && runtime.accounts.recoverVPNService != nil) || !runtime.recoveryMutex.TryLock() {
		return empty, err
	}
	defer runtime.recoveryMutex.Unlock()
	session := store.Session{Account: runtime.Client.Account(), Generation: runtime.Generation}
	retryKey := input.Service
	if manual {
		retryKey = "jwxk:manual"
	}
	if runtime.accounts.Runtime(session) != runtime {
		return empty, err
	}
	if time.Now().Before(runtime.serviceRetryAfter[retryKey]) {
		if manual {
			return empty, &campus.Error{Code: "SERVICE_RATE_LIMIT", Message: "刚刚已尝试重新登录，请稍后再试"}
		}
		return empty, err
	}
	password := runtime.accounts.savedServicePassword(ctx, session)
	if password == "" || ctx.Err() != nil || runtime.accounts.Runtime(session) != runtime {
		return empty, err
	}
	if runtime.serviceRetryAfter == nil {
		runtime.serviceRetryAfter = map[string]time.Time{}
	}
	retryAfter := time.Now().Add(time.Minute)
	runtime.serviceRetryAfter[retryKey] = retryAfter
	runtime.serviceRetryAfter[input.Service] = retryAfter
	var recoveryErr error
	if mode == "webvpn" {
		recoveryErr = runtime.accounts.recoverVPNService(ctx, session, runtime, input.Service, password)
	} else {
		recoveryErr = recoverer.RecoverDirectService(ctx, input.Service, password)
	}
	if recoveryErr != nil {
		return empty, recoveryErr
	}
	if runtime.accounts.Runtime(session) != runtime || ctx.Err() != nil {
		return empty, store.ErrAccess
	}
	return read()
}

func (api *API) registerJWXK(router *http.ServeMux) {
	router.HandleFunc("GET /api/course-selection/jwxk/automation/tasks", api.jwxkAutomationTasks)
	router.HandleFunc("POST /api/course-selection/jwxk/automation/tasks", api.jwxkAutomationTasks)
	router.HandleFunc("POST /api/course-selection/jwxk/automation/tasks/sync-batch-times", api.jwxkSyncTaskTimes)
	router.HandleFunc("POST /api/course-selection/jwxk/automation/tasks/{action}", api.jwxkTaskAction)
	router.HandleFunc("GET /api/course-selection/jwxk/batches/{batch_code}/automation-settings", api.jwxkAutomationSettings)
	router.HandleFunc("PUT /api/course-selection/jwxk/batches/{batch_code}/automation-settings", api.jwxkAutomationSettings)
	router.HandleFunc("GET /api/course-selection/jwxk/status", api.jwxkStatus)
	router.HandleFunc("POST /api/course-selection/jwxk/relogin", api.jwxkStatus)
	router.HandleFunc("PUT /api/course-selection/jwxk/settings", api.jwxkSettings)
	router.HandleFunc("POST /api/course-selection/jwxk/courses/search", api.jwxkSearch)
	router.HandleFunc("POST /api/course-selection/jwxk/selected", api.jwxkSelected)
	router.HandleFunc("POST /api/course-selection/jwxk/catalog/search", api.jwxkCatalogSearch)
	router.HandleFunc("GET /api/course-selection/jwxk/catalog/archives", api.jwxkArchives)
	router.HandleFunc("GET /api/course-selection/jwxk/catalog/archives/{archive_id}", api.jwxkArchives)
	router.HandleFunc("DELETE /api/course-selection/jwxk/catalog/archives/{archive_id}", api.jwxkArchives)
	router.HandleFunc("POST /api/course-selection/jwxk/catalog/eligibility", api.jwxkEligibility)
	router.HandleFunc("POST /api/course-selection/jwxk/catalog/detail", api.jwxkDetail)
	router.HandleFunc("POST /api/course-selection/jwxk/catalog/filter-options", api.jwxkFilters)
	router.HandleFunc("POST /api/course-selection/jwxk/batches/confirm", api.jwxkConfirm)
	router.HandleFunc("POST /api/course-selection/jwxk/weights/budget", api.jwxkWeightBudget)
	router.HandleFunc("GET /api/course-selection/jwxk/weights/config", api.jwxkWeightConfig)
	router.HandleFunc("POST /api/course-selection/jwxk/weights/plan", api.jwxkWeightPlan)
	router.HandleFunc("POST /api/course-selection/jwxk/weights/apply", api.jwxkWeightApply)
	router.HandleFunc("POST /api/course-selection/jwxk/weights/application/cancel", api.jwxkCancelWeightApplication)
	router.HandleFunc("POST /api/course-selection/jwxk/schedule", api.jwxkSelectionSchedule)
	router.HandleFunc("POST /api/course-selection/jwxk/plan/preview", api.jwxkPlanPreview)
	router.HandleFunc("POST /api/course-selection/jwxk/plan/read", api.jwxkPlanRead)
	router.HandleFunc("POST /api/course-selection/jwxk/plan/save", api.jwxkPlanSave)
	router.HandleFunc("POST /api/course-selection/jwxk/courses/select", api.jwxkSelect)
	router.HandleFunc("POST /api/course-selection/jwxk/courses/deselect", api.jwxkDeselect)
}

func jwxkProbe(response http.ResponseWriter, request *http.Request) (bool, bool) {
	value, exists := request.URL.Query()["probe"]
	if !exists {
		return true, true
	}
	if len(value) != 1 {
		writeJSON(response, 422, map[string]string{"detail": "探测参数无效"})
		return false, false
	}
	probe, err := strconv.ParseBool(value[0])
	if err != nil {
		writeJSON(response, 422, map[string]string{"detail": "探测参数无效"})
		return false, false
	}
	return probe, true
}

func (api *API) jwxkPreference(ctx context.Context, session store.Session) (string, int64, error) {
	document, err := api.database.Read(ctx, session.Account, "settings", "jwxk")
	if errors.Is(err, store.ErrMissing) {
		return "follow", 0, nil
	}
	if err != nil {
		return "", 0, err
	}
	if document.Deleted {
		return "follow", document.Revision, nil
	}
	var preference struct {
		Mode string `json:"network_mode"`
	}
	if json.Unmarshal(document.Payload, &preference) != nil || (preference.Mode != "follow" && preference.Mode != "direct" && preference.Mode != "webvpn") {
		return "", 0, &campus.Error{Code: "INVALID_SETTINGS", Message: "选课线路配置无效，请重新保存"}
	}
	return preference.Mode, document.Revision, nil
}

func (api *API) jwxkStatus(response http.ResponseWriter, request *http.Request) {
	response.Header().Set("Cache-Control", "no-store")
	probe, valid := jwxkProbe(response, request)
	if !valid {
		return
	}
	session, ok := api.requireSession(response, request)
	if !ok {
		return
	}
	preference, _, err := api.jwxkPreference(request.Context(), session)
	if err != nil {
		api.resourceError(response, err)
		return
	}
	runtime := api.accounts.Runtime(session)
	active, primary := false, "direct"
	if runtime != nil {
		active, primary = runtime.Client.Status()
	}
	effective := preference
	if effective == "follow" {
		effective = primary
	}
	result := map[string]any{"available": false, "network_mode": preference, "effective_network_mode": effective, "cas_service": "https://jwxk.neu.edu.cn/xsxk/auth/cas", "primary_authenticated": active, "current_user": session.Account, "service_authenticated": false, "authenticated": false, "service_auth_state": "checking", "official_time": "", "online_count": nil, "current_campus": "", "current_campus_name": "", "batches": []any{}, "message": "正在核验选课服务", "error_code": nil}
	result["can_relogin"] = active && api.accounts.savedServicePassword(request.Context(), session) != ""
	if !probe {
		writeJSON(response, 200, result)
		return
	}
	if !active {
		result["service_auth_state"], result["message"] = "login_required", "请先恢复学校登录"
		writeJSON(response, 200, result)
		return
	}
	if effective == "webvpn" && api.scopedVPNPendingSnapshot(request, session, "jwxk")["required"] == true {
		result["service_auth_state"], result["message"] = "interaction_required", "请继续当前选课系统验证"
		writeJSON(response, 200, result)
		return
	}
	release, err := api.resources.acquireAccount(request.Context(), session)
	if err != nil {
		api.resourceError(response, err)
		return
	}
	defer release()
	ctx := request.Context()
	if request.Method == http.MethodPost {
		ctx = context.WithValue(ctx, jwxkReloginKey{}, true)
	}
	payload, err := academic.FetchJWXKContext(ctx, runtime, effective)
	if err == nil {
		if err := api.saveJWXKRounds(request.Context(), session, payload); err != nil {
			api.documentError(response, err)
			return
		}
		for key, value := range payload {
			result[key] = value
		}
		result["available"], result["authenticated"], result["service_authenticated"], result["service_auth_state"], result["message"] = true, true, true, "authenticated", "选课服务已连接"
	} else {
		result["service_auth_state"], result["message"] = "service_unavailable", "选课服务暂时不可用"
		var failure *campus.Error
		if errors.As(err, &failure) {
			result["error_code"], result["message"] = failure.Code, failure.Message
			switch failure.Code {
			case "SERVICE_INTERACTION_REQUIRED":
				result["service_auth_state"] = "interaction_required"
			case "JWXK_NOT_IN_SELECTION_ROUND":
				result["service_auth_state"] = "not_in_selection_round"
			case "WEBVPN_CAMPUS_NETWORK":
				result["service_auth_state"] = "campus_network_blocked"
			case "SERVICE_AUTH_REQUIRED", "SERVICE_NOT_SENT":
				result["service_auth_state"] = "login_required"
				if result["can_relogin"] == true {
					result["message"] = "选课会话需要重新登录，可使用已保存的密码恢复"
				}
			case "WRONG_PASSWORD", "INVALID_PASSWORD":
				result["service_auth_state"], result["can_relogin"] = "login_required", false
			case "UPSTREAM_UNAVAILABLE":
				result["service_auth_state"] = "network_unreachable"
			}
		}
	}
	writeJSON(response, 200, result)
}

func (api *API) jwxkSettings(response http.ResponseWriter, request *http.Request) {
	if _, valid := jwxkProbe(response, request); !valid {
		return
	}
	session, ok := api.requireSession(response, request)
	if !ok {
		return
	}
	var input struct {
		Mode string `json:"network_mode"`
	}
	if !decodeJSON(response, request, &input) {
		return
	}
	if input.Mode != "follow" && input.Mode != "direct" && input.Mode != "webvpn" {
		writeJSON(response, 422, map[string]string{"detail": "选课线路无效"})
		return
	}
	document, err := api.database.Read(request.Context(), session.Account, "settings", "jwxk")
	revision := int64(0)
	if err == nil {
		revision = document.Revision
	} else if !errors.Is(err, store.ErrMissing) {
		api.documentError(response, err)
		return
	}
	encoded, _ := json.Marshal(map[string]string{"network_mode": input.Mode})
	if _, err := api.database.SaveForSession(request.Context(), session, "settings", "jwxk", encoded, revision, false); err != nil {
		api.documentError(response, err)
		return
	}
	api.jwxkStatus(response, request)
}
