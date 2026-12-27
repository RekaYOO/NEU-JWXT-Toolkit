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
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/campus"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

func jwxkDeselectionKey(batch, class string) string {
	encoded, _ := json.Marshal([]string{"deselect", batch, class})
	digest := sha256.Sum256(encoded)
	return hex.EncodeToString(digest[:])
}

func (api *API) rearmConfirmedSelectionOperation(ctx context.Context, session store.Session, key string) error {
	previous, err := api.database.SelectionAttempt(ctx, session, key)
	if errors.Is(err, store.ErrMissing) {
		return nil
	}
	if err != nil {
		return err
	}
	if previous.State != "confirmed" {
		return nil
	}
	return api.database.FinishSelection(ctx, session, key, previous, "not_sent")
}

// 新轮次允许撤回旧志愿时，已截止且没有未决写入的旧清单不再占用投权入口。
// 只记录本次核实的版本，学校确认撤回后才能结束它。
func (api *API) checkBidWithdrawal(ctx context.Context, runtime *Runtime, session store.Session, removal *store.SelectionAttempt) error {
	app, err := api.readWeightApplication(ctx, session, removal.Batch)
	if err != nil {
		return err
	}
	removal.WeightRevision = &app.Revision
	if app.Revision == 0 || app.Phase == "complete" || app.Phase == "cancelled" {
		return nil
	}
	schedule := runtime.jwxkSchedule.Load()
	blocked := &campus.Error{Code: "JWXK_PREFLIGHT_FAILED", Message: "请先核验原轮次未完成的投权方案"}
	if schedule == nil || removal.RequestBatch == "" || removal.RequestBatch == removal.Batch {
		return blocked
	}
	round := schedule.rounds[removal.Batch]
	if round.mode != "04" || round.term != removal.Term || app.Term != removal.Term || round.end.IsZero() || schedule.schoolTime.Before(round.end) {
		return blocked
	}
	pending, err := api.weightStepsPending(ctx, session, removal.Batch, app.Items)
	if err != nil {
		return err
	}
	if pending {
		return blocked
	}
	return nil
}

// 先完成本地联动，再确认退选。中断时保留待核验流水，刷新发起页可继续收尾。
func (api *API) completeJWXKDeselection(ctx context.Context, runtime *Runtime, session store.Session, key string, input academic.JWXKDeselect, attempt store.SelectionAttempt, term string) error {
	if attempt.State == "confirmed" {
		return nil
	}
	if attempt.Batch == "" {
		attempt.Batch = input.Batch
	}
	// 调权清单自己管理撤回阶段和固定点数，这里只处理单独确认的手动撤回。
	if input.ExpectedCourse == "" && input.Source != "yxkcyx" {
		app, err := api.readWeightApplication(ctx, session, attempt.Batch)
		if err != nil {
			return err
		}
		// 兼容旧流水。新流水只更新撤回前核准的版本，包含当时尚无清单的情况。
		matches := app.Phase == "complete" || app.Phase == "cancelled"
		if attempt.WeightRevision != nil {
			matches = app.Revision != 0 && app.Revision == *attempt.WeightRevision
		}
		if matches && (app.Phase != "cancelled" || app.Pinned[input.Class] > 0) {
			app.setPin(input.Class, 0)
			app.Phase = "cancelled"
			if err := api.saveWeightApplication(ctx, session, attempt.Batch, &app); err != nil {
				return err
			}
		}
	}
	if attempt.Course != "" {
		if err := api.rearmConfirmedSelectionOperation(ctx, session, jwxkSelectionKey(academic.JWXKSelect{Batch: attempt.Batch, Course: attempt.Course})); err != nil {
			return err
		}
	}
	if term == "" {
		term = attempt.Term
	}
	if term != "" {
		if err := api.database.InvalidateCache(ctx, session, "personal-timetable", "term:"+term); err != nil {
			return err
		}
		api.resources.Submit(runtime.Context, session, "personal-timetable", "term:"+term, "jwxk.deselect", true)
	}
	return api.database.FinishSelection(ctx, session, key, attempt, "confirmed")
}

func (api *API) deselectJWXKCourse(ctx context.Context, runtime *Runtime, session store.Session, mode string, input academic.JWXKDeselect) (academic.JWXKMutationResult, error) {
	return api.runJWXKDeselection(ctx, runtime, session, mode, input, nil)
}

func (api *API) runJWXKDeselection(ctx context.Context, runtime *Runtime, session store.Session, mode string, input academic.JWXKDeselect, review *manualTaskReview) (academic.JWXKMutationResult, error) {
	action := "退课"
	if input.Source == "fakcyx" || input.Source == "xgxkyx" {
		action = "撤回志愿"
	}
	owner := input.OwnerBatch()
	key := jwxkDeselectionKey(owner, input.Class)
	previous, err := api.database.SelectionAttempt(ctx, session, key)
	// 旧版在查看轮次记账。升级前未决的跨轮操作仍从原入口核验。
	if owner != input.Batch && errors.Is(err, store.ErrMissing) {
		legacyKey := jwxkDeselectionKey(input.Batch, input.Class)
		legacy, readErr := api.database.SelectionAttempt(ctx, session, legacyKey)
		if readErr != nil && !errors.Is(readErr, store.ErrMissing) {
			return jwxkSelectionUnknown(), readErr
		}
		if legacy.State == "unknown" || legacy.State == "pending" || legacy.State == "confirmed" && strings.EqualFold(legacy.Course, input.CourseCode) {
			key, previous, err = legacyKey, legacy, nil
		}
	}
	if err != nil && !errors.Is(err, store.ErrMissing) {
		return jwxkSelectionUnknown(), err
	}
	if err == nil && previous.State != "rejected" && previous.State != "not_sent" {
		if previous.Source != "" && previous.Source != input.Source || input.CourseCode != "" && previous.Course != "" && !strings.EqualFold(input.CourseCode, previous.Course) {
			return jwxkSelectionUnknown(), nil
		}
		// 核验必须回到发出操作的工作台，其他轮次的空名单不能证明已退。
		verify := input
		verify.ExpectedTerm = previous.Term
		if previous.RequestBatch != "" {
			verify.Batch = previous.RequestBatch
			verify.RecordBatch = &previous.Batch
		} else if previous.Batch != "" {
			verify.Batch = previous.Batch
		}
		verified, term, verifyErr := academic.VerifyJWXKDeselection(ctx, runtime, mode, verify)
		if verifyErr == nil && verified {
			if err := api.completeJWXKDeselection(ctx, runtime, session, key, input, previous, term); err != nil {
				return jwxkSelectionUnknown(), err
			}
			return academic.JWXKMutationResult{State: "confirmed", Success: true, Code: "already_removed", Message: "已核验官方结果，" + action + "成功"}, nil
		}
		return jwxkSelectionUnknown(), nil
	}
	prepared, err := academic.PrepareJWXKDeselection(ctx, runtime, mode, input)
	if err != nil {
		return academic.JWXKMutationResult{State: "not_sent"}, err
	}
	// 学校只给出无法映射的历史批号时，与旧抢选的成功核验共用发起轮次的账本。
	if prepared.LegacyGrab {
		owner, key = input.Batch, jwxkDeselectionKey(input.Batch, input.Class)
	}
	removal := store.SelectionAttempt{
		Course: prepared.Course(), Term: prepared.Term(), Batch: owner, Class: input.Class,
		Source: input.Source,
	}
	if input.ExpectedCourse == "" && input.RecordBatch != nil {
		removal.RequestBatch = input.Batch
	}
	if review != nil && prepared.IsBid() {
		if err := api.checkBidWithdrawal(ctx, runtime, session, &removal); err != nil {
			return jwxkSelectionUnknown(), err
		}
	}
	change := manualAction{Term: prepared.Term(), Batch: owner, Bid: prepared.IsBid(), Courses: []manualCourse{{Code: prepared.Course(), Class: input.Class, Withdraw: true}}}
	if err := api.pauseManualTasks(ctx, session, review, change); err != nil {
		return jwxkSelectionUnknown(), err
	}
	attempt, err := api.database.BeginSelectionAttempt(ctx, session, key, removal)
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
	result := academic.SendJWXKDeselection(ctx, runtime, mode, prepared, input.ConfirmRisk)
	state := result.State
	if state == "accepted" || state == "unknown" {
		input.ExpectedTerm = prepared.Term()
		verified, _, verifyErr := academic.VerifyJWXKDeselection(ctx, runtime, mode, input)
		if verifyErr == nil && verified {
			result = academic.JWXKMutationResult{State: "confirmed", Success: true, Code: "200", Message: "已核验官方结果，" + action + "成功"}
			state = "confirmed"
		} else {
			state = "unknown"
			result.State, result.Success, result.Failure = "unknown", false, "MUTATION_UNCERTAIN"
			result.Message = action + "结果尚未确认，请刷新本轮已选结果"
		}
	}
	persistCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
	defer cancel()
	if state == "confirmed" {
		if err := api.completeJWXKDeselection(persistCtx, runtime, session, key, input, attempt, prepared.Term()); err != nil {
			return jwxkSelectionUnknown(), err
		}
		return result, nil
	}
	if err := api.database.FinishSelection(persistCtx, session, key, attempt, state); err != nil {
		return jwxkSelectionUnknown(), nil
	}
	if state == "rejected" || state == "not_sent" {
		return result, api.restoreManualTasks(ctx, session, review)
	}
	if state == "unknown" && prepared.Term() != "" {
		if err := api.database.InvalidateCache(persistCtx, session, "personal-timetable", "term:"+prepared.Term()); err != nil {
			return result, err
		}
		api.resources.Submit(runtime.Context, session, "personal-timetable", "term:"+prepared.Term(), "jwxk.deselect.verify", true)
	}
	return result, nil
}

// 手动撤回后，刷新时课程可能已经消失，用户无法再点击原卡片核验。
// 只使用请求发出轮次的最新名单，自动任务和投权清单由各自的恢复流程推进。
func (api *API) reconcileManualRemovals(ctx context.Context, runtime *Runtime, session store.Session, batch string, result map[string]any) error {
	operations, err := api.database.ListDocuments(ctx, session, "selection-attempts")
	if err != nil {
		return err
	}
	for _, operation := range operations {
		var attempt store.SelectionAttempt
		if json.Unmarshal(operation.Payload, &attempt) != nil {
			return store.ErrConflict
		}
		if attempt.RequestBatch != batch || attempt.State != "pending" && attempt.State != "unknown" {
			continue
		}
		input := academic.JWXKDeselect{Batch: batch, RecordBatch: &attempt.Batch, Class: attempt.Class, Source: attempt.Source, ExpectedTerm: attempt.Term}
		if !input.VerifiedBy(result) {
			continue
		}
		attempt.Revision = operation.Revision
		if err := api.completeJWXKDeselection(ctx, runtime, session, operation.Key, input, attempt, attempt.Term); err != nil {
			return err
		}
	}
	return nil
}

func (api *API) jwxkDeselect(response http.ResponseWriter, request *http.Request) {
	response.Header().Set("Cache-Control", "no-store")
	session, ok := api.requireSession(response, request)
	if !ok {
		return
	}
	var body struct {
		academic.JWXKDeselect
		manualTaskReview
	}
	if !decodeJSON(response, request, &body) {
		return
	}
	input := body.JWXKDeselect
	if !input.Valid() {
		writeJSON(response, 422, map[string]string{"detail": "退课参数无效"})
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
	result, err := api.runJWXKDeselection(ctx, runtime, session, mode, input, &body.manualTaskReview)
	if err != nil {
		api.resourceError(response, err)
		return
	}
	result.Message += body.pauseNote()
	writeJSON(response, 200, result)
}
