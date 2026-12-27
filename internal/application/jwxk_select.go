package application

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

func jwxkSelectionKey(input academic.JWXKSelect) string {
	encoded, _ := json.Marshal([]string{"select", input.Batch, strings.ToUpper(input.Course)})
	digest := sha256.Sum256(encoded)
	return hex.EncodeToString(digest[:])
}

func jwxkSelectionUnknown() academic.JWXKMutationResult {
	return academic.JWXKMutationResult{State: "unknown", Code: "unknown", Message: "该课程已有待核验的提交记录，请刷新官方结果；不会重复提交", Failure: "MUTATION_UNCERTAIN"}
}

func (api *API) selectJWXKCourse(ctx context.Context, runtime *Runtime, session store.Session, mode string, input academic.JWXKSelect) (academic.JWXKMutationResult, error) {
	return api.runJWXKSelection(ctx, runtime, session, mode, input, nil)
}

// 抢选的名单、容量及提交材料只在本次检查内有效。恢复时没有预检，仅读取已有操作结果。
type grabAttempt struct {
	task      *academic.JWXKAutomationTask
	check     *academic.GrabCheck
	submitAt  time.Time
	verifyErr error // 独立于提交结果，供任务在保存待核验状态后处理登录和限流
}

func (api *API) hasPendingRemoval(ctx context.Context, session store.Session, input academic.JWXKSelect) (bool, error) {
	operations, err := api.database.ListDocuments(ctx, session, "selection-attempts")
	if err != nil {
		return false, err
	}
	for _, operation := range operations {
		var removal store.SelectionAttempt
		if json.Unmarshal(operation.Payload, &removal) != nil {
			return false, store.ErrConflict
		}
		if (removal.Batch == input.Batch || removal.RequestBatch == input.Batch) && strings.EqualFold(removal.Course, input.Course) && (removal.State == "pending" || removal.State == "unknown") {
			return true, nil
		}
	}
	return false, nil
}

func (api *API) runJWXKSelection(ctx context.Context, runtime *Runtime, session store.Session, mode string, input academic.JWXKSelect, grab *grabAttempt) (academic.JWXKMutationResult, error) {
	return api.executeJWXKSelection(ctx, runtime, session, mode, input, grab, nil)
}

func (api *API) executeJWXKSelection(ctx context.Context, runtime *Runtime, session store.Session, mode string, input academic.JWXKSelect, grab *grabAttempt, review *manualTaskReview) (academic.JWXKMutationResult, error) {
	refresh := func(term string) {
		if grab != nil && grab.task.PollingMode == "opening_burst" {
			grab.task.Execution["refresh_timetable"] = true
			return
		}
		api.resources.Submit(runtime.Context, session, "personal-timetable", "term:"+term, "jwxk.select", true)
	}
	pending, err := api.hasPendingRemoval(ctx, session, input)
	if err != nil {
		return jwxkSelectionUnknown(), err
	}
	if pending {
		result := jwxkSelectionUnknown()
		result.Message = "该课程的退课结果尚未确认，请先核验退课结果再重新选择"
		return result, nil
	}
	key := jwxkSelectionKey(input)
	previous, err := api.database.SelectionAttempt(ctx, session, key)
	if err != nil && !errors.Is(err, store.ErrMissing) {
		return jwxkSelectionUnknown(), err
	}
	if err == nil && previous.State != "rejected" && previous.State != "not_sent" {
		verified, term, verifyErr := academic.VerifyJWXKSelection(ctx, runtime, mode, input)
		if grab != nil {
			grab.verifyErr = verifyErr
		}
		if verifyErr == nil && verified {
			if err := api.database.FinishSelection(ctx, session, key, previous, "confirmed"); err != nil {
				return jwxkSelectionUnknown(), err
			}
			if err := api.rearmConfirmedSelectionOperation(ctx, session, jwxkDeselectionKey(input.Batch, input.Class)); err != nil {
				return jwxkSelectionUnknown(), err
			}
			if term != "" {
				if err := api.database.InvalidateCache(ctx, session, "personal-timetable", "term:"+term); err != nil {
					return jwxkSelectionUnknown(), err
				}
				refresh(term)
			}
			return academic.JWXKMutationResult{State: "confirmed", Success: true, Code: "already_selected", Message: "已核验官方结果，该教学班已选中，未重复提交"}, nil
		}
		return jwxkSelectionUnknown(), nil
	}
	var prepared academic.PreparedJWXKSelection
	if grab == nil {
		prepared, err = academic.PrepareJWXKSelection(ctx, runtime, mode, input)
	} else {
		if grab.check == nil {
			return jwxkSelectionUnknown(), nil
		}
		prepared, err = grab.check.Prepare(ctx, runtime, mode, input)
		if err == nil {
			task := grab.task
			state := academic.Object(task.GroupResults[task.PendingGroup])
			state["last_participant_snapshot"] = map[string]any{"capacity": grab.check.Capacity, "selected_count": grab.check.Count}
			state["data_updated_at"] = time.Now().UTC().Format(time.RFC3339Nano)
			if grab.check.Blocked != nil {
				return *grab.check.Blocked, nil
			}
			state["candidate_status"], state["pending_since"] = "submitting", time.Now().UTC().Format(time.RFC3339Nano)
			task.Execution["stage"], task.Execution["stage_code"] = "核验并提交当前候选", "selection_submit"
			err = api.saveAutomationTask(ctx, session, task)
		}
	}
	if err != nil {
		return jwxkSelectionUnknown(), err
	}
	// 开场即开始预检，预检和落盘已耗去的时间抵扣 50ms。等待期间取消时不登记已发操作。
	if grab != nil && time.Now().Before(grab.submitAt) {
		select {
		case <-ctx.Done():
			return jwxkSelectionUnknown(), ctx.Err()
		case <-time.After(time.Until(grab.submitAt)):
		}
	}
	if review != nil {
		change := manualAction{Term: prepared.Term(), Batch: input.Batch, Bid: input.Weight != nil, Courses: []manualCourse{{Code: input.Course, Class: input.Class}}}
		if err := api.pauseManualTasks(ctx, session, review, change); err != nil {
			return jwxkSelectionUnknown(), err
		}
	}
	attempt, err := api.database.BeginSelection(ctx, session, key)
	if err != nil {
		if restoreErr := api.restoreManualTasks(ctx, session, review); restoreErr != nil {
			return jwxkSelectionUnknown(), restoreErr
		}
	}
	if errors.Is(err, store.ErrConflict) {
		return jwxkSelectionUnknown(), nil
	}
	if err != nil {
		return jwxkSelectionUnknown(), err
	}
	result := academic.SendJWXKSelection(ctx, runtime, mode, prepared, input.ConfirmRisk)
	state := result.State
	accepted := state == "accepted" && result.Success
	if state == "accepted" || state == "unknown" {
		verified, _, verifyErr := academic.VerifyJWXKSelection(ctx, runtime, mode, input)
		if grab != nil {
			grab.verifyErr = verifyErr
		}
		if verifyErr == nil && verified {
			result = academic.JWXKMutationResult{State: "confirmed", Success: true, Code: "200", Message: "已核验官方结果，选课成功"}
			state = "confirmed"
		} else {
			state = "unknown"
			result.State, result.Success, result.Failure = "unknown", false, "MUTATION_UNCERTAIN"
			result.Message = "学校操作结果尚未确认，请刷新官方结果；不会自动重复提交"
		}
	}
	persistCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
	defer cancel()
	if err := api.database.FinishSelection(persistCtx, session, key, attempt, state); err != nil {
		return jwxkSelectionUnknown(), nil
	}
	if state == "rejected" || state == "not_sent" {
		return result, api.restoreManualTasks(ctx, session, review)
	}
	if state == "confirmed" {
		// 仅登记本任务亲自发送且学校已确认的选课。查到既有结果不能授予退课权限。
		if grab != nil && grab.task.Policy == "upgrade" && accepted {
			if grab.task.OwnedClasses == nil {
				grab.task.OwnedClasses = map[string]academic.JWXKOwnedClass{}
			}
			grab.task.OwnedClasses[input.Class] = academic.JWXKOwnedClass{Course: strings.ToUpper(input.Course), Attempt: attempt.Number}
		}
		if err := api.rearmConfirmedSelectionOperation(persistCtx, session, jwxkDeselectionKey(input.Batch, input.Class)); err != nil {
			return result, err
		}
	}
	if state == "confirmed" || state == "unknown" {
		if term := prepared.Term(); term != "" {
			if err := api.database.InvalidateCache(persistCtx, session, "personal-timetable", "term:"+term); err != nil {
				return result, err
			}
			refresh(term)
		}
	}
	return result, nil
}

func (api *API) jwxkSelect(response http.ResponseWriter, request *http.Request) {
	response.Header().Set("Cache-Control", "no-store")
	session, ok := api.requireSession(response, request)
	if !ok {
		return
	}
	var body struct {
		academic.JWXKSelect
		manualTaskReview
	}
	if !decodeJSON(response, request, &body) {
		return
	}
	input := body.JWXKSelect
	if !input.Valid() {
		writeJSON(response, 422, map[string]string{"detail": "选课参数无效"})
		return
	}
	runtime := api.outlineRuntime(response, request)
	if runtime == nil {
		return
	}
	mode, _, err := api.jwxkPreference(request.Context(), session)
	if err != nil {
		api.resourceError(response, err)
		return
	}
	if mode == "follow" {
		_, mode = runtime.Client.Status()
	}
	ctx, cancel := context.WithCancel(request.Context())
	defer cancel()
	stop := context.AfterFunc(runtime.Context, cancel)
	defer stop()
	release, err := api.resources.acquireAccount(ctx, session)
	if err != nil {
		api.resourceError(response, err)
		return
	}
	defer release()
	var app weightApplication
	if input.Weight != nil {
		app, err = api.readWeightApplication(ctx, session, input.Batch)
		if err != nil {
			api.documentError(response, err)
			return
		}
		if app.Revision != 0 && app.Phase != "complete" && app.Phase != "cancelled" {
			writeJSON(response, 409, map[string]string{"detail": "请先核验未完成的投权方案"})
			return
		}
	}
	result, err := api.executeJWXKSelection(ctx, runtime, session, mode, input, nil, &body.manualTaskReview)
	if input.Weight != nil && err == nil && (result.Success || result.State == "unknown") {
		app.setPin(input.Class, *input.Weight)
		app.Phase = "cancelled"
		persist, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
		defer cancel()
		err = api.saveWeightApplication(persist, session, input.Batch, &app)
	}
	if err != nil {
		api.resourceError(response, err)
		return
	}
	result.Message += body.pauseNote()
	writeJSON(response, 200, result)
}
