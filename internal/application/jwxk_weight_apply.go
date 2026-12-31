package application

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/campus"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

const jwxkWeightApplicationNamespace = "weight-applications"

// 自动任务逐步执行时仍需独占账号。手动入口只限制排队时间，已发出的步骤继续按清单核验。
func (api *API) acquireManualWeight(ctx context.Context, session store.Session) (func(), error) {
	wait, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	release, err := api.resources.acquireAccount(wait, session)
	if errors.Is(err, context.DeadlineExceeded) && ctx.Err() == nil {
		return nil, &campus.Error{Code: "BUSY", Message: "当前账号正在核验其他操作，请稍后再调整权重。本次请求尚未提交。"}
	}
	return release, err
}

var errNoWeightStepsToVerify = errors.New("没有可核验的原投权清单")

type weightApplyItem struct {
	Selection      academic.JWXKSelect    `json:"selection"`
	Removal        *academic.JWXKDeselect `json:"removal,omitempty"`
	OriginalWeight *int                   `json:"original_weight,omitempty"`
	Withdrawn      bool                   `json:"withdrawn"`
	Done           bool                   `json:"done"`
	Pin            *bool                  `json:"pinned,omitempty"`
	WithdrawOnly   bool                   `json:"withdraw_only"`
}

type weightApplyResult struct {
	Action string `json:"action"`
	Course string `json:"course_code"`
	Class  string `json:"class_id"`
	academic.JWXKMutationResult
}

type weightApplication struct {
	Pinned   map[string]int    `json:"pinned,omitempty"`
	Hash     string            `json:"hash"`
	Term     string            `json:"term_code"`
	Phase    string            `json:"phase"`
	Items    []weightApplyItem `json:"items"`
	Revision int64             `json:"-"`
	Minimum  int               `json:"minimum"`
	Step     int               `json:"step"`
	Budget   int               `json:"budget"`
}

func weightApplyInputs(input academic.JWXKSavedPlan) ([]academic.JWXKSelect, string, error) {
	if !input.Valid() || len(input.Items) == 0 {
		return nil, "", &campus.Error{Code: "WEIGHT_PLAN_INVALID", Message: "投权方案参数无效"}
	}
	items, seen := []academic.JWXKSelect{}, map[string]bool{}
	pins := map[string]bool{}
	for _, raw := range input.Items {
		weight, err := strconv.Atoi(academic.Text(raw["weight"]))
		item := academic.JWXKSelect{Batch: input.Batch, Class: academic.Text(raw["class_id"]), Course: strings.ToUpper(strings.TrimSpace(academic.Text(raw["course_code"]))), Scope: academic.Text(raw["teaching_class_type"]), Weight: &weight, ConfirmRisk: true}
		validated := item
		if weight == 0 && raw["withdraw_only"] == true {
			validated.Weight = nil
		}
		if err != nil || !validated.Valid() || seen[item.Course] || raw["withdraw_only"] == true && weight != 0 {
			return nil, "", &campus.Error{Code: "WEIGHT_PLAN_INVALID", Message: "课程、真实提交类型或权重无效，同一课程只能投放一次"}
		}
		if rawPin, present := raw["pinned"]; present {
			pin, ok := rawPin.(bool)
			if !ok || pin && weight == 0 {
				return nil, "", &campus.Error{Code: "WEIGHT_PLAN_INVALID", Message: "固定点数设置无效"}
			}
			pins[item.Class] = pin
		}
		seen[item.Course] = true
		items = append(items, item)
	}
	identity := []any{input.Term, items}
	if len(pins) > 0 {
		identity = append(identity, pins)
	}
	encoded, _ := json.Marshal(identity)
	digest := sha256.Sum256(encoded)
	return items, hex.EncodeToString(digest[:]), nil
}

func (api *API) readWeightApplication(ctx context.Context, session store.Session, batch string) (weightApplication, error) {
	document, err := api.database.Read(ctx, session.Account, jwxkWeightApplicationNamespace, batch)
	var app weightApplication
	if errors.Is(err, store.ErrMissing) {
		return app, nil
	}
	if err != nil {
		return app, err
	}
	if document.Deleted || json.Unmarshal(document.Payload, &app) != nil {
		return app, store.ErrConflict
	}
	app.Revision = document.Revision
	return app, nil
}

func (app *weightApplication) setPin(class string, points int) {
	if points == 0 {
		delete(app.Pinned, class)
		return
	}
	if app.Pinned == nil {
		app.Pinned = map[string]int{}
	}
	app.Pinned[class] = points
}

func (api *API) saveWeightApplication(ctx context.Context, session store.Session, batch string, application *weightApplication) error {
	payload, err := json.Marshal(application)
	if err != nil {
		return err
	}
	document, err := api.database.SaveForSession(ctx, session, jwxkWeightApplicationNamespace, batch, payload, application.Revision, false)
	if err == nil {
		application.Revision = document.Revision
	}
	return err
}

func (api *API) prepareWeightApplication(ctx context.Context, runtime *Runtime, session store.Session, mode string, input academic.JWXKSavedPlan, items []academic.JWXKSelect, hash string, official map[string]any, readOnly bool) (weightApplication, error) {
	application := weightApplication{Hash: hash, Term: input.Term, Phase: "prepared", Items: []weightApplyItem{}}
	if official["complete"] != true || official["selection_type_code"] != "04" || official["term_code"] != input.Term {
		return application, &campus.Error{Code: "JWXK_PREFLIGHT_FAILED", Message: "当前权重轮次与学期或官方结果尚未完整核验"}
	}
	previous, err := api.readWeightApplication(ctx, session, input.Batch)
	if err != nil {
		return application, err
	}
	if previous.Hash == hash && previous.Phase != "cancelled" {
		return previous, nil
	}
	// 只读收尾不能重新创建已结束的清单，也不能接管后来手动保存的其他清单。
	if readOnly {
		return application, errNoWeightStepsToVerify
	}
	if previous.Revision != 0 {
		if previous.Phase != "complete" && previous.Phase != "cancelled" {
			return application, &campus.Error{Code: "JWXK_PREFLIGHT_FAILED", Message: "上一份投权方案尚未完成，请先继续核验原方案，不能替换正在执行的目标"}
		}
		application.Revision, application.Pinned = previous.Revision, previous.Pinned
	}
	budget, err := academic.FetchJWXKWeightBudget(ctx, runtime, mode, input.Batch)
	if err != nil {
		return application, err
	}
	minimum, step := int(academic.Number(budget["minimum"])), int(academic.Number(budget["step"]))
	if minimum <= 0 || step <= 0 {
		return application, &campus.Error{Code: "JWXK_PREFLIGHT_FAILED", Message: "官方最低投权或步长无效"}
	}
	current := map[string]map[string]any{}
	for _, course := range jwxkArchiveRows(official["volunteered"]) {
		if course["current_batch_record"] != true {
			continue
		}
		code := strings.ToUpper(academic.Text(course["course_code"]))
		if current[code] != nil {
			return application, &campus.Error{Code: "JWXK_PREFLIGHT_FAILED", Message: "官方存在同课程重复志愿，请先核验"}
		}
		current[code] = course
	}
	total, available := 0, int(academic.Number(budget["remaining"]))
	operations, err := api.database.ListDocuments(ctx, session, "selection-attempts")
	if err != nil {
		return application, err
	}
	for index, item := range items {
		// 对照生成建议时用户看到的班号和投入，避免把期间新投或更改的志愿当作原计划撤回。
		expected := input.Items[index]
		if _, known := expected["current_class_id"]; known {
			row := current[item.Course]
			if academic.Text(row["class_id"]) != academic.Text(expected["current_class_id"]) || academic.Number(row["devoted_weight"]) != academic.Number(expected["current_weight"]) {
				return application, &campus.Error{Code: "JWXK_WEIGHT_CHANGED", Message: "官方志愿已变化，请重新计算投权方案"}
			}
		}
		for _, operation := range operations {
			var removal store.SelectionAttempt
			if json.Unmarshal(operation.Payload, &removal) != nil {
				return application, store.ErrConflict
			}
			if (removal.Batch == input.Batch || removal.RequestBatch == input.Batch) && strings.EqualFold(removal.Course, item.Course) && (removal.State == "pending" || removal.State == "unknown") {
				return application, &campus.Error{Code: "JWXK_PREFLIGHT_FAILED", Message: "目标课程存在待核验退课，请先核验原操作"}
			}
		}
		for _, row := range jwxkArchiveRows(official["selected"]) {
			term := academic.Text(row["record_term_code"])
			if strings.EqualFold(academic.Text(row["course_code"]), item.Course) && current[item.Course] == nil && (term == "" || term == input.Term) {
				return application, &campus.Error{Code: "JWXK_PREFLIGHT_FAILED", Message: "目标课程已形成选课结果，不应重新投权"}
			}
		}
		if *item.Weight != 0 && (*item.Weight < minimum || *item.Weight%step != 0) {
			return application, &campus.Error{Code: "WEIGHT_PLAN_INVALID", Message: "投权金额不符合官方最低值或步长"}
		}
		total += *item.Weight
		attempt, err := api.database.SelectionAttempt(ctx, session, jwxkSelectionKey(item))
		if err != nil && !errors.Is(err, store.ErrMissing) {
			return application, err
		}
		if err == nil && (attempt.State == "pending" || attempt.State == "unknown") {
			return application, &campus.Error{Code: "JWXK_PREFLIGHT_FAILED", Message: "目标课程存在待核验提交，请先核验原操作"}
		}
		target := weightApplyItem{Selection: item, WithdrawOnly: *item.Weight == 0}
		if pin, ok := expected["pinned"].(bool); ok {
			target.Pin = &pin
		}
		if row := current[item.Course]; row != nil {
			weight, err := strconv.Atoi(academic.Text(row["devoted_weight"]))
			if err != nil || weight < 0 || weight > 150 {
				return application, &campus.Error{Code: "JWXK_PREFLIGHT_FAILED", Message: "已有志愿权重无法核验"}
			}
			wasPinned := application.Pinned[academic.Text(row["class_id"])] > 0
			if (wasPinned && target.Pin == nil) || (expected["was_pinned"] != nil && expected["was_pinned"] != wasPinned) {
				return application, &campus.Error{Code: "JWXK_WEIGHT_CHANGED", Message: "固定点数已变化，请重新核对投权方案"}
			}
			available += weight
			if academic.Text(row["class_id"]) == item.Class && weight == *item.Weight {
				target.Done = true
			} else {
				if row["operation_allowed"] == false {
					return application, &campus.Error{Code: "JWXK_PREFLIGHT_FAILED", Message: "当前志愿不可撤回，请重新核对已选结果"}
				}
				removal := academic.JWXKDeselect{Batch: input.Batch, Class: academic.Text(row["class_id"]), Source: academic.Text(row["selection_source"]), ConfirmRisk: true}
				if !removal.Valid() || removal.Source == "" || removal.Source == "yxkcyx" {
					return application, &campus.Error{Code: "JWXK_PREFLIGHT_FAILED", Message: "已有志愿缺少可靠撤回来源"}
				}
				target.Removal, target.OriginalWeight = &removal, &weight
			}
		}
		application.Items = append(application.Items, target)
	}
	if total > available || total > 150 {
		return application, &campus.Error{Code: "WEIGHT_PLAN_INVALID", Message: "投放总额超过目标志愿撤回后的可用权重"}
	}
	application.Minimum, application.Step, application.Budget = minimum, step, available
	return application, nil
}

func (application weightApplication) pending(term string) (map[string]any, error) {
	if application.Revision == 0 || application.Phase == "complete" || application.Phase == "cancelled" || application.Term != term {
		return nil, nil
	}
	items, used := []map[string]any{}, 0
	for _, item := range application.Items {
		if item.Selection.Weight == nil {
			return nil, store.ErrConflict
		}
		used += *item.Selection.Weight
		items = append(items, map[string]any{"class_id": item.Selection.Class, "course_code": item.Selection.Course, "course_name": item.Selection.Course, "teaching_class_type": item.Selection.Scope, "weight": *item.Selection.Weight, "withdraw_only": item.WithdrawOnly, "reapply_required": item.Removal != nil, "classification": "待核验", "recommendation_reason": "恢复已确认提交的方案，已发送步骤只核验，不重复发送"})
		if item.Pin != nil {
			items[len(items)-1]["pinned"] = *item.Pin
		}
	}
	return map[string]any{"recovery": true, "budget": application.Budget, "used": used, "minimum": application.Minimum, "step": application.Step, "items": items, "courses": items, "groups": []any{}, "warnings": []string{"上一份投权方案尚未完成。继续后先核验已发送步骤，再执行未发送步骤；本次不重新生成建议。"}}, nil
}

func (api *API) jwxkCancelWeightApplication(response http.ResponseWriter, request *http.Request) {
	session, ok := api.requireSession(response, request)
	if !ok {
		return
	}
	var input struct {
		Batch string `json:"batch_code"`
	}
	if !decodeJSON(response, request, &input) {
		return
	}
	if !(academic.JWXKSearch{Batch: input.Batch, Scope: "FANKC", Page: 1, Size: 20}).Valid() {
		writeJSON(response, 422, map[string]string{"detail": "轮次参数无效"})
		return
	}
	release, err := api.acquireManualWeight(request.Context(), session)
	if err != nil {
		api.resourceError(response, err)
		return
	}
	defer release()
	document, err := api.database.Read(request.Context(), session.Account, jwxkWeightApplicationNamespace, input.Batch)
	if err != nil {
		api.documentError(response, err)
		return
	}
	var application weightApplication
	if document.Deleted || json.Unmarshal(document.Payload, &application) != nil {
		api.documentError(response, store.ErrConflict)
		return
	}
	pending, err := api.weightStepsPending(request.Context(), session, input.Batch, application.Items)
	if err != nil {
		api.documentError(response, err)
		return
	}
	if pending {
		writeJSON(response, 409, map[string]string{"detail": "仍有结果未知的学校操作，请先继续核验，不能结束此方案"})
		return
	}
	application.Revision, application.Phase = document.Revision, "cancelled"
	if err := api.saveWeightApplication(request.Context(), session, input.Batch, &application); err != nil {
		api.documentError(response, err)
		return
	}
	writeJSON(response, 200, map[string]bool{"success": true})
}

func (api *API) weightStepsPending(ctx context.Context, session store.Session, batch string, items []weightApplyItem) (bool, error) {
	for _, item := range items {
		keys := []string{jwxkSelectionKey(item.Selection)}
		if item.Removal != nil {
			keys = append(keys, jwxkDeselectionKey(batch, item.Removal.Class))
		}
		for _, key := range keys {
			attempt, err := api.database.SelectionAttempt(ctx, session, key)
			if errors.Is(err, store.ErrMissing) {
				continue
			}
			if err != nil {
				return false, err
			}
			if attempt.State == "pending" || attempt.State == "unknown" {
				return true, nil
			}
		}
	}
	return false, nil
}

func (api *API) applyJWXKWeights(ctx context.Context, runtime *Runtime, session store.Session, mode string, input academic.JWXKSavedPlan) (map[string]any, error) {
	return api.advanceJWXKWeights(ctx, runtime, session, mode, input, 0, false)
}

func (api *API) advanceJWXKWeights(ctx context.Context, runtime *Runtime, session store.Session, mode string, input academic.JWXKSavedPlan, limit int, readOnly bool) (map[string]any, error) {
	return api.executeJWXKWeights(ctx, runtime, session, mode, input, limit, readOnly, nil)
}

func (api *API) executeJWXKWeights(ctx context.Context, runtime *Runtime, session store.Session, mode string, input academic.JWXKSavedPlan, limit int, readOnly bool, review *manualTaskReview) (map[string]any, error) {
	items, hash, err := weightApplyInputs(input)
	if err != nil {
		return nil, err
	}
	official, err := academic.FetchJWXKSelected(ctx, runtime, mode, input.Batch)
	if err != nil {
		return nil, err
	}
	application, err := api.prepareWeightApplication(ctx, runtime, session, mode, input, items, hash, official, readOnly)
	if err != nil {
		return nil, err
	}
	// 调权必须回到仍开放的原轮次。已有清单仍可核验已发送步骤。
	if review != nil && application.Phase == "prepared" {
		if err := academic.CheckJWXKWeightWindow(ctx, runtime, mode, input.Batch, input.Term); err != nil {
			return nil, err
		}
	}
	// 仅手动清单需要确认。先核对关联任务再保存新清单，避免过期确认留下无法替换的待办。
	if review != nil && application.Phase != "complete" {
		change := manualAction{Term: input.Term, Batch: input.Batch, Bid: true}
		for _, item := range application.Items {
			change.Courses = append(change.Courses, manualCourse{Code: item.Selection.Course, Class: item.Selection.Class, Withdraw: item.WithdrawOnly})
		}
		if err := api.pauseManualTasks(ctx, session, review, change); err != nil {
			return nil, err
		}
	}
	newPlan := application.Phase == "prepared"
	if newPlan {
		application.Phase = "withdraw"
		if err := api.saveWeightApplication(ctx, session, input.Batch, &application); err != nil {
			return nil, errors.Join(err, api.restoreManualTasks(ctx, session, review))
		}
	}
	results := []weightApplyResult{}
	steps := 0
	output := func(completed bool) map[string]any {
		return map[string]any{"results": results, "completed": completed, "phase": application.Phase, "yielded": !completed && limit > 0 && steps >= limit}
	}
	stopped := func(action string, item academic.JWXKSelect, class string, result academic.JWXKMutationResult, err error) bool {
		if err != nil {
			result.Success = false
			result.Message, result.Code = "当前步骤未完成，请继续核验原方案", "stopped"
			var failure *campus.Error
			if errors.As(err, &failure) {
				result.Message, result.Code = failure.Message, failure.Code
			}
		}
		results = append(results, weightApplyResult{Action: action, Course: item.Course, Class: class, JWXKMutationResult: result})
		return err != nil || !result.Success
	}
	if application.Phase == "withdraw" {
		for index := range application.Items {
			item := &application.Items[index]
			if item.Removal == nil || item.Withdrawn {
				continue
			}
			if readOnly {
				may, err := api.weightStepMayReconcile(ctx, session, jwxkDeselectionKey(input.Batch, item.Removal.Class))
				if err != nil || !may {
					return output(false), err
				}
			}
			drop := *item.Removal
			drop.ExpectedWeight, drop.ExpectedCourse, drop.ExpectedTerm = item.OriginalWeight, item.Selection.Course, input.Term
			result, err := api.deselectJWXKCourse(ctx, runtime, session, mode, drop)
			if stopped("weight_withdraw", item.Selection, item.Removal.Class, result, err) {
				// 暂停只关联“仅撤回”的清单。新清单首笔撤回被明确拒绝时，解除清单占用再恢复原任务。
				if newPlan && steps == 0 && review != nil && len(review.restore) > 0 && (result.State == "rejected" || result.State == "not_sent") {
					application.Phase = "cancelled"
					if err := api.saveWeightApplication(ctx, session, input.Batch, &application); err != nil {
						return output(false), err
					}
					return output(false), api.restoreManualTasks(ctx, session, review)
				}
				return output(false), nil
			}
			official = nil
			item.Withdrawn = true
			application.setPin(item.Removal.Class, 0)
			if err := api.saveWeightApplication(ctx, session, input.Batch, &application); err != nil {
				return output(false), err
			}
			steps++
			if limit > 0 && steps >= limit {
				return output(false), nil
			}
		}
		application.Phase = "select"
		if err := api.saveWeightApplication(ctx, session, input.Batch, &application); err != nil {
			return output(false), err
		}
	}
	for index := range application.Items {
		item := &application.Items[index]
		action := "weight_add"
		if item.Removal != nil {
			action = "weight_reapply"
		}
		if item.WithdrawOnly || item.Done {
			// 同一步只读取一次完整结果。新写入使快照失效，下一步仍会重新核验。
			if official == nil {
				official, err = academic.FetchJWXKSelected(ctx, runtime, mode, input.Batch)
			}
			if item.WithdrawOnly {
				action = "weight_withdraw"
			}
			result := verifyExistingWeight(official, input.Term, *item)
			if stopped(action, item.Selection, item.Selection.Class, result, err) {
				return output(false), nil
			}
			item.Done = true
			continue
		}
		if readOnly {
			may, err := api.weightStepMayReconcile(ctx, session, jwxkSelectionKey(item.Selection))
			if err != nil || !may {
				return output(false), err
			}
		}
		result, err := api.selectJWXKCourse(ctx, runtime, session, mode, item.Selection)
		if stopped(action, item.Selection, item.Selection.Class, result, err) {
			return output(false), nil
		}
		official = nil
		item.Done = true
		if item.Pin != nil && *item.Pin {
			application.setPin(item.Selection.Class, *item.Selection.Weight)
		}
		if err := api.saveWeightApplication(ctx, session, input.Batch, &application); err != nil {
			return output(false), err
		}
		steps++
		if limit > 0 && steps >= limit {
			return output(false), nil
		}
	}
	// 仅切换固定状态时也先核验原志愿，随后与完成标记一起持久化。
	for _, item := range application.Items {
		if item.Pin != nil {
			points := 0
			if *item.Pin {
				points = *item.Selection.Weight
			}
			application.setPin(item.Selection.Class, points)
		}
	}
	application.Phase = "complete"
	if err := api.saveWeightApplication(ctx, session, input.Batch, &application); err != nil {
		return output(false), err
	}
	return output(true), nil
}

func verifyExistingWeight(official map[string]any, term string, item weightApplyItem) academic.JWXKMutationResult {
	if official["complete"] != true || official["selection_type_code"] != "04" || official["term_code"] != term {
		return jwxkSelectionUnknown()
	}
	for _, row := range jwxkArchiveRows(official["volunteered"]) {
		if row["current_batch_record"] != true || !strings.EqualFold(academic.Text(row["course_code"]), item.Selection.Course) {
			continue
		}
		if item.WithdrawOnly || row["class_id"] != item.Selection.Class || academic.Number(row["devoted_weight"]) != float64(*item.Selection.Weight) {
			return jwxkSelectionUnknown()
		}
		return academic.JWXKMutationResult{State: "confirmed", Success: true, Code: "already_selected", Message: "已核验现有投权，未重复提交"}
	}
	if item.WithdrawOnly {
		return academic.JWXKMutationResult{State: "confirmed", Success: true, Message: "已核验原志愿撤回，本次不再投放"}
	}
	return jwxkSelectionUnknown()
}

func (api *API) weightStepMayReconcile(ctx context.Context, session store.Session, key string) (bool, error) {
	attempt, err := api.database.SelectionAttempt(ctx, session, key)
	if errors.Is(err, store.ErrMissing) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return attempt.State == "pending" || attempt.State == "unknown" || attempt.State == "confirmed", nil
}

func (api *API) jwxkWeightApply(response http.ResponseWriter, request *http.Request) {
	session, ok := api.requireSession(response, request)
	if !ok {
		return
	}
	var body struct {
		academic.JWXKSavedPlan
		manualTaskReview
	}
	if !decodeJSON(response, request, &body) {
		return
	}
	input := body.JWXKSavedPlan
	if _, _, err := weightApplyInputs(input); err != nil {
		api.resourceError(response, err)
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
	release, err := api.acquireManualWeight(ctx, session)
	if err != nil {
		api.resourceError(response, err)
		return
	}
	defer release()
	result, err := api.executeJWXKWeights(ctx, runtime, session, mode, input, 0, false, &body.manualTaskReview)
	if err != nil {
		api.resourceError(response, err)
		return
	}
	if note := body.pauseNote(); note != "" {
		result["pause_note"] = note
	}
	writeJSON(response, 200, result)
}
