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

// 首次核验用当前时间区分重启前后的连接。同一时钟刻度内的后续核验也必须推进版本。
func (runtime *Runtime) recordJWXKLogin() int64 {
	runtime.jwxkLoginRevision.CompareAndSwap(0, time.Now().UnixNano())
	return runtime.jwxkLoginRevision.Add(1)
}

func (accounts *Accounts) savedServicePassword(ctx context.Context, session store.Session) (string, error) {
	secret, err := accounts.database.ReadSecret(ctx, session.Account, "campus-session")
	if errors.Is(err, store.ErrMissing) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	var saved savedCampusSession
	if json.Unmarshal(secret, &saved) != nil || saved.Account != session.Account {
		return "", store.ErrConflict
	}
	return saved.Password, nil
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
	if !input.ReadOnly || ctx.Err() != nil || !errors.As(err, &failure) {
		return payload, err
	}
	if scoped, ok := runtime.Client.(*serviceOnlyClient); ok && scoped.TaskServiceAvailable(input.Service) && failure.ConfirmedServiceExpiry {
		return empty, &campus.Error{Code: "JWXK_CREDENTIALS_REQUIRED", Message: "独立选课会话已过期，请恢复选课登录"}
	}
	if runtime.accounts == nil {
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
	if !active {
		return empty, err
	}
	if !runtime.recoveryMutex.TryLock() {
		if input.Service == "jwxk" {
			return empty, &campus.Error{Code: "SERVICE_RECOVERY_PENDING", Message: "正在恢复学校连接", RetryAfterSeconds: 2}
		}
		return empty, err
	}
	defer runtime.recoveryMutex.Unlock()
	session := store.Session{Account: runtime.Client.Account(), Generation: runtime.Generation}
	retryKey := input.Service
	if input.Service == "jwxk" {
		retryKey += ":" + mode
	}
	if runtime.accounts.Runtime(session) != runtime {
		return empty, err
	}
	remaining := time.Until(runtime.serviceRetryAfter[retryKey])
	if input.Service == "jwxk" && runtime.jwxkPasswordRejected && (!manual || remaining > 0) {
		return empty, &campus.Error{Code: "WRONG_PASSWORD", Message: "学校已拒绝保存的密码，请更新登录信息"}
	}
	if remaining > 0 {
		if input.Service == "jwxk" {
			return empty, &campus.Error{Code: "SERVICE_RECOVERY_PENDING", Message: "选课连接正在恢复", RetryAfterSeconds: int(remaining/time.Second) + 1}
		}
		return empty, err
	}
	password, readErr := runtime.accounts.savedServicePassword(ctx, session)
	if ctx.Err() != nil || runtime.accounts.Runtime(session) != runtime {
		return empty, store.ErrAccess
	}
	if readErr != nil {
		if input.Service != "jwxk" {
			return empty, err
		}
		return empty, &campus.Error{Code: "SERVICE_UNAVAILABLE", Message: "暂时无法读取本机保存的登录信息"}
	}
	if password == "" && input.Service == "jwxk" && failure.ConfirmedServiceExpiry {
		return empty, &campus.Error{Code: "JWXK_CREDENTIALS_REQUIRED", Message: "选课会话已过期，当前账号没有保存可用于恢复的密码"}
	}
	if password == "" || !(mode == "direct" && supported || mode == "webvpn" && runtime.accounts.recoverVPNService != nil) {
		return empty, err
	}
	if runtime.serviceRetryAfter == nil {
		runtime.serviceRetryAfter = map[string]time.Time{}
	}
	if input.Service != "jwxk" {
		runtime.serviceRetryAfter[retryKey] = time.Now().Add(time.Minute)
	}
	var recoveryErr error
	if mode == "webvpn" {
		recoveryErr = runtime.accounts.recoverVPNService(ctx, session, runtime, input.Service, password)
	} else {
		recoveryErr = recoverer.RecoverDirectService(ctx, input.Service, password)
	}
	if recoveryErr != nil {
		if input.Service == "jwxk" {
			runtime.recordJWXKRecovery(retryKey, recoveryErr)
		}
		return empty, recoveryErr
	}
	if runtime.accounts.Runtime(session) != runtime || ctx.Err() != nil {
		return empty, store.ErrAccess
	}
	payload, err = read()
	if input.Service == "jwxk" {
		runtime.jwxkPasswordRejected = false
		runtime.recordJWXKRecovery(retryKey, err)
	}
	return payload, err
}

// 由 recoveryMutex 保护。免密核验不受限制，同线路自动、手动和任务恢复共享密码提交间隔。
func (runtime *Runtime) recordJWXKRecovery(key string, err error) {
	now := time.Now()
	delay := 5 * time.Second
	// 允许一次快速补救，持续失败时避免多个页面和后台任务接力提交。
	if err != nil && now.Sub(runtime.serviceRetryAfter[key]) < time.Minute {
		delay = time.Minute
	}
	var failure *campus.Error
	if errors.As(err, &failure) {
		switch failure.Code {
		case "WRONG_PASSWORD", "INVALID_PASSWORD":
			runtime.jwxkPasswordRejected = true
			delay = time.Minute
		case "SERVICE_RECOVERY_PENDING", "SERVICE_INTERACTION_REQUIRED":
			return
		case "SERVICE_RATE_LIMIT":
			delay = max(delay, time.Duration(failure.RetryAfterSeconds)*time.Second)
		}
	}
	runtime.serviceRetryAfter[key] = now.Add(delay)
}

func (api *API) registerJWXK(router *http.ServeMux) {
	router.HandleFunc("GET /api/course-selection/jwxk/automation/tasks", api.jwxkAutomationTasks)
	router.HandleFunc("POST /api/course-selection/jwxk/automation/tasks", api.jwxkAutomationTasks)
	router.HandleFunc("POST /api/course-selection/jwxk/automation/impact", api.jwxkManualTaskImpact)
	router.HandleFunc("POST /api/course-selection/jwxk/automation/tasks/sync-batch-times", api.jwxkSyncTaskTimes)
	router.HandleFunc("POST /api/course-selection/jwxk/automation/tasks/{action}", api.jwxkTaskAction)
	router.HandleFunc("GET /api/course-selection/jwxk/automation-defaults/{profile}", api.jwxkAutomationSettings)
	router.HandleFunc("PUT /api/course-selection/jwxk/automation-defaults/{profile}", api.jwxkAutomationSettings)
	router.HandleFunc("DELETE /api/course-selection/jwxk/automation-defaults/{profile}", api.jwxkAutomationSettings)
	router.HandleFunc("DELETE /api/course-selection/jwxk/batches/{batch_code}/automation-settings", api.jwxkAutomationSettings)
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
	result["can_relogin"] = false
	if record, ok := response.(*diagnosticResponse); ok {
		defer func() {
			record.details["network_mode"] = effective
			record.details["service_auth_state"] = result["service_auth_state"]
			if code, ok := result["error_code"].(string); ok {
				record.details["error_kind"] = code
			}
		}()
	}
	if active {
		password, _ := api.accounts.savedServicePassword(request.Context(), session)
		result["can_relogin"] = password != ""
	}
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
		runtime.recordJWXKLogin()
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
					result["message"], result["retry_after_seconds"] = "选课登录未完成，请检查当前线路", 2
				}
			case "SERVICE_RECOVERY_PENDING":
				result["message"] = "选课连接尚未恢复，请重新检查"
				result["retry_after_seconds"] = max(2, failure.RetryAfterSeconds)
			case "WRONG_PASSWORD", "INVALID_PASSWORD", "JWXK_CREDENTIALS_REQUIRED":
				result["service_auth_state"], result["can_relogin"] = "login_required", false
			case "UPSTREAM_UNAVAILABLE", "DIRECT_ACCESS_FAILED", "WEBVPN_UPSTREAM_TIMEOUT":
				result["service_auth_state"], result["retry_after_seconds"] = "network_unreachable", 3
			case "UPSTREAM_HTTP_ERROR", "SERVICE_TEMPORARILY_UNAVAILABLE":
				result["retry_after_seconds"] = 3
			case "SERVICE_RATE_LIMIT":
				if failure.RetryAfterSeconds > 0 {
					result["retry_after_seconds"] = failure.RetryAfterSeconds
				}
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
