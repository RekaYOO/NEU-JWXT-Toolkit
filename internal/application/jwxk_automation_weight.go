package application

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/campus"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

// 两种模式各自只对应一个截止窗口。定时配置保存的加投偏好不影响临近截止模式。
func weightDeadline(settings academic.JWXKAutomationSettings, end time.Time) (string, time.Time) {
	notice, check, err := settings.FinalWindows(end)
	if err == nil {
		if settings.StrategyScheduleMode == "final_windows" {
			return "final_notice", notice
		}
		if settings.ForceFinalRebalance {
			return "final_check", check
		}
	}
	return "", time.Time{}
}

// 使用学校时钟选择下一次允许启动的策略。到期的截止窗口优先于普通重算。
func weightStrategySchedule(task *academic.JWXKAutomationTask, settings academic.JWXKAutomationSettings, now, end time.Time) (string, time.Time) {
	if !end.IsZero() && !now.Before(end) {
		return "", time.Time{}
	}
	state := task.WeightStatus
	window, at := weightDeadline(settings, end)
	due := window != "" && !now.Before(at)
	if window != "" && (state[window+"_executed"] == true || state["final_check_executed"] == true) {
		window, at = "", time.Time{}
	} else if due {
		return window, at
	}
	interval := settings.StrategyScheduleMode != "final_windows" && !due
	if !interval && task.ManualCheck == "" {
		return window, at
	}
	last, err := time.Parse(time.RFC3339Nano, academic.Text(state["last_strategy_at"]))
	if err != nil || (state["retry_strategy"] == true && settings.StrategyScheduleMode == "interval") {
		return "interval", now
	}
	next := last.Add(time.Duration(settings.RebalanceSeconds) * time.Second)
	if !next.After(now) {
		return "interval", next
	}
	// 手动检查不能在仅截止模式下额外预约一次定时重算。
	if interval && (at.IsZero() || next.Before(at)) && (end.IsZero() || next.Before(end)) {
		return "interval", next
	}
	return window, at
}

func weightStrategyTrigger(task *academic.JWXKAutomationTask, settings academic.JWXKAutomationSettings, now, end time.Time) string {
	kind, at := weightStrategySchedule(task, settings, now, end)
	if at.After(now) {
		return ""
	}
	return kind
}

func waitForWeightStrategy(task *academic.JWXKAutomationTask, kind string, at, now, sampledAt, end time.Time) {
	task.Status = "waiting"
	if !end.IsZero() {
		task.WeightStatus["round_end_at"] = end.UTC().Format(time.RFC3339Nano)
	}
	switch kind {
	case "interval":
		task.WeightStatus["next_rebalance_at"] = at.UTC().Format(time.RFC3339Nano)
		task.Message = "等待下一次策略计算"
	case "final_notice", "final_check":
		task.WeightStatus["scheduled_at"] = at.UTC().Format(time.RFC3339Nano)
		task.Message = "等待截止前调整"
	default:
		task.Message = "本轮已无后续重算，等待轮次结束"
		at = end
	}
	// 按学校时钟算剩余时长，空闲期间直接等到下一个业务时间点。
	task.NextAttempt = sampledAt.UTC().Add(at.Sub(now)).Format(time.RFC3339Nano)
}

func (api *API) finishWeightTask(ctx context.Context, runtime *Runtime, task *academic.JWXKAutomationTask, mode string) error {
	official, err := academic.FetchJWXKSelected(ctx, runtime, mode, task.Batch)
	if err != nil {
		return err
	}
	if official["complete"] != true || official["term_code"] != task.Term || official["selection_type_code"] != "04" {
		return &campus.Error{Code: "UPSTREAM_RESPONSE_INVALID", Message: "轮次结束结果尚未完整核验"}
	}
	confirmed := map[string]map[string]any{}
	for _, feed := range []string{"selected", "volunteered"} {
		for _, row := range jwxkArchiveRows(official[feed]) {
			admitted := feed == "selected" && row["record_batch_relation"] == "current" && row["confirmed_for_term"] == true
			code := strings.ToUpper(academic.Text(row["course_code"]))
			if code == "" || confirmed[code] != nil || !admitted && row["current_batch_record"] != true {
				continue
			}
			confirmed[code] = map[string]any{
				"course_code": code, "class_id": row["class_id"], "course_name": row["course_name"], "credits": row["credits"],
				"already_selected": admitted, "verified_weight": row["devoted_weight"],
				"current_capacity": row["capacity"], "current_participant_count": row["weight_participant_count"],
			}
		}
	}
	scope := task.WeightPlan()
	// 结果接口缺少 XF 时，只接受上一次市场测算中同一教学班的学分。
	for _, row := range jwxkArchiveRows(task.WeightStatus["recommendation"]) {
		match := confirmed[strings.ToUpper(academic.Text(row["course_code"]))]
		if match != nil && match["class_id"] == row["class_id"] && academic.Text(row["class_id"]) != "" && academic.Text(match["credits"]) == "" {
			match["credits"] = row["credits"]
		}
	}
	allDone := len(scope.Groups) > 0
	for _, group := range scope.Groups {
		codes := map[string]bool{}
		units, unknown := 0, false
		records := []map[string]any{}
		for _, row := range scope.Items {
			code := strings.ToUpper(academic.Text(row["course_code"]))
			if row["plan_group_id"] != group.ID || code == "" || codes[code] {
				continue
			}
			codes[code] = true
			if match := confirmed[code]; match != nil {
				records = append(records, match)
				value := academic.CreditUnits(academic.Number(match["credits"]))
				units += value
				unknown = unknown || value == 0
			}
		}
		result := map[string]any{"status": "success", "target_mode": group.TargetMode, "success_count": len(records), "confirmed_records": records}
		actual, target := len(records), group.Target
		if group.TargetMode == "credits" {
			actual, target = units, academic.CreditUnits(group.TargetCredits)
			result["target_credits"], result["selected_credits"], result["credits_unknown"] = group.TargetCredits, float64(units)/100, unknown
		} else {
			if group.TargetMode == "all" {
				target = len(codes)
			}
			result["target_count"] = target
		}
		if target <= 0 || actual < target {
			result["status"], allDone = "failed", false
		}
		if task.GroupResults == nil {
			task.GroupResults = map[string]any{}
		}
		task.GroupResults[group.ID] = result
	}
	task.Status, task.Desired, task.Message = "failed", "paused", "轮次已结束，官方结果尚未满足参与组目标"
	if allDone {
		task.Status, task.Message = "success", "轮次结束，已选课程和已投志愿已覆盖目标。投权结果以学校最终录取为准。"
	}
	return nil
}

func (api *API) tickJWXKWeightStep(ctx context.Context, runtime *Runtime, session store.Session, task *academic.JWXKAutomationTask, mode string, batch map[string]any, now, sampledAt, end time.Time, ended bool) error {
	if task.WeightStatus == nil {
		task.WeightStatus = map[string]any{}
	}
	state := task.WeightStatus
	settings, _, err := api.readJWXKAutomationSettings(ctx, session, task.Batch)
	if err != nil {
		return err
	}
	task.RebalanceSeconds = settings.RebalanceSeconds
	task.NextAttempt = time.Now().UTC().Add(15 * time.Second).Format(time.RFC3339Nano)
	start, _ := roundWindow(batch).forTask(task)
	canWrite := !ended && batch["can_enter"] == true && !now.Before(start) && (batch["need_confirm"] != true || batch["confirmed"] == true)
	if !ended && end.IsZero() && settings.StrategyScheduleMode == "final_windows" && !task.WeightScopeLocked() {
		task.Status, task.Message = "waiting", "缺少官方截止时间，正在重新核验"
		return nil
	}
	window, at := weightDeadline(settings, end)
	// 最后一轮只缩短已授权清单各核验步骤之间的空等。每步仍重新读校时、资格与原志愿。
	if canWrite && window != "" && !now.Before(at) {
		task.NextAttempt = sampledAt.Add(time.Second).Format(time.RFC3339Nano)
	}
	// 扫描与首次写入分属不同轮询。用户可能在间隙切换策略或修改截止窗口。
	if !ended && (task.WeightScanJob != "" || state["phase"] == "prepared") && state["active_window"] != "manual" {
		trigger := weightStrategyTrigger(task, settings, now, end)
		if trigger == "" {
			task.DiscardWeightProposal()
			state = task.WeightStatus
		} else {
			state["active_window"] = trigger
		}
	}
	if task.WeightApplication != nil {
		// 先持久化执行边界，方案同步只能撤销还未进入执行阶段的建议。
		if state["phase"] == "prepared" {
			if !canWrite {
				stopUnsentWeightSteps(task, ended)
				return nil
			}
			app, err := api.readWeightApplication(ctx, session, task.Batch)
			if err != nil {
				return err
			}
			if app.Revision != task.WeightApplication.Revision {
				task.DiscardWeightProposal()
				task.WeightStatus["retry_strategy"] = true
				task.Status, task.Message = "waiting", "已投志愿或固定点数已更新，重新测算"
				return nil
			}
			state["phase"] = "applying"
			if err := api.saveAutomationTask(ctx, session, task); err != nil {
				return err
			}
		}
		result, err := api.advanceJWXKWeights(ctx, runtime, session, mode, *task.WeightApplication, 1, !canWrite)
		if errors.Is(err, errNoWeightStepsToVerify) {
			stopUnsentWeightSteps(task, ended)
			return nil
		}
		if err != nil {
			var failure *campus.Error
			if errors.As(err, &failure) && failure.Code == "JWXK_WEIGHT_CHANGED" {
				task.WeightApplication = nil
				state["phase"], state["retry_strategy"] = "idle", true
				task.Status, task.Desired, task.Message = "needs_review", "paused", failure.Message
				return nil
			}
			return err
		}
		state["phase"], state["last_results"] = result["phase"], result["results"]
		if err := api.updateWeightTaskProgress(ctx, session, task, result); err != nil {
			return err
		}
		if result["completed"] == true {
			markWeightWindow(state)
			task.WeightApplication = nil
			state["retry_strategy"], state["phase"] = false, "idle"
			state["last_adjusted_at"] = time.Now().UTC().Format(time.RFC3339Nano)
			if jwxkMailEnabled(settings, "strategy") {
				state["confirmed_calculation"] = state["last_calculated_at"]
			}
			task.Status, task.Message = "waiting", "本次策略已由官方结果确认，等待下一次检查"
		} else if result["yielded"] == true {
			task.Status, task.Message = "waiting", "当前投权步骤已确认，下一次检查继续处理"
			return nil
		} else {
			task.Status, task.Desired, task.Message = "needs_review", "paused", "投权步骤未完成，请核验原方案后继续"
			if results, ok := result["results"].([]weightApplyResult); ok && len(results) > 0 {
				task.Message = results[len(results)-1].Message
			}
			if results, ok := result["results"].([]weightApplyResult); ended && ok && len(results) == 0 {
				stopUnsentWeightSteps(task, ended)
			}
			return nil
		}
	}
	if ended {
		return api.finishWeightTask(ctx, runtime, task, mode)
	}
	if !task.WeightScopeReady() {
		task.Desired, task.Status, task.Message = "paused", "paused", "请重新确认参与投权的方案组"
		return nil
	}
	if !canWrite {
		task.Status, task.Message = "waiting", "等待权重轮次开放与账号资格核验"
		if batch["need_confirm"] == true && batch["confirmed"] != true {
			task.Execution["stage_code"], task.Message = "confirm_notice", "请先进入选课轮次阅读并确认须知"
		}
		return nil
	}
	trigger, planned := weightStrategySchedule(task, settings, now, end)
	if task.WeightScanJob != "" && !planned.After(now) && (trigger == "final_notice" || trigger == "final_check") {
		// 任务可跨重启，扫描作业只在内存中。进入截止窗口后丢失作业就立刻补扫。
		if _, exists := api.resources.Job(session, task.WeightScanJob); !exists {
			task.WeightScanJob = ""
		}
	}
	if task.WeightScanJob == "" {
		if trigger == "" || planned.After(now) {
			waitForWeightStrategy(task, trigger, planned, now, sampledAt, end)
			return nil
		}
		if trigger == "interval" && task.ManualCheck != "" {
			trigger = "manual"
		}
		if err := api.ensureWeightArchive(ctx, session, task.Batch, task.Term); err != nil {
			return err
		}
		id, err := api.resources.startDocumentWork(session, "jwxk-catalog", task.Batch, func(ctx context.Context, runtime *Runtime) error {
			return api.scanJWXKCatalog(ctx, session, runtime, task.Batch, mode)
		})
		if err != nil {
			return err
		}
		task.WeightScanJob = id
		state["active_window"], state["last_strategy_at"], state["retry_strategy"] = trigger, now.UTC().Format(time.RFC3339Nano), true
		state["phase"], task.Status, task.Message = "market_refresh", "waiting", "正在刷新当前轮次完整市场，完成后计算投权策略"
		return nil
	}
	job, exists := api.resources.Job(session, task.WeightScanJob)
	if !exists || job.Status == "failed" || job.Status == "cancelled" {
		task.WeightScanJob = ""
		return &campus.Error{Code: "JWXK_CATALOG_INCOMPLETE", Message: "市场刷新尚未完成，将重新获取完整市场"}
	}
	if job.Status != "completed" {
		task.Status, task.Message = "waiting", "等待完整市场刷新完成"
		return nil
	}
	_, archive, err := api.readJWXKArchive(ctx, session, task.Batch)
	if err != nil {
		return err
	}
	scan := academic.Text(archive["completed_scan_id"])
	refreshed, refreshError := time.Parse(time.RFC3339, academic.Text(archive["last_sync_at"]))
	rows := completedWeightMarket(archive)
	if refreshError != nil || time.Since(refreshed) > time.Minute || archive["term_code"] != task.Term || archive["selection_type_code"] != "04" || len(rows) == 0 {
		task.WeightScanJob = ""
		return &campus.Error{Code: "JWXK_CATALOG_INCOMPLETE", Message: "市场快照已变化，将重新刷新"}
	}
	official, err := academic.FetchJWXKSelected(ctx, runtime, mode, task.Batch)
	if err != nil {
		return err
	}
	budget, err := academic.FetchJWXKWeightBudget(ctx, runtime, mode, task.Batch)
	defer func() { _ = api.observePinnedWeights(ctx, session, task.Batch, official) }()
	if err != nil {
		return err
	}
	select {
	case weightSolverSlots <- struct{}{}:
		defer func() { <-weightSolverSlots }()
	default:
		return &campus.Error{Code: "BUSY", Message: "策略计算繁忙，稍后继续"}
	}
	if task.GradeSize == nil {
		return store.ErrConflict
	}
	app, err := api.readWeightApplication(ctx, session, task.Batch)
	if err != nil {
		return err
	}
	if app.Revision != 0 && app.Phase != "complete" && app.Phase != "cancelled" {
		task.WeightScanJob = ""
		task.Status, task.Desired, task.Message = "needs_review", "paused", "请先核验未完成的投权方案，再继续自动投权"
		return nil
	}
	scope := task.WeightPlan()
	plan, err := academic.BuildJWXKWeightPlan(ctx, academic.JWXKWeightPlan{JWXKSavedPlan: scope, GradeSize: *task.GradeSize, WeightLimit: task.WeightLimit, Pinned: app.Pinned}, rows, official, budget)
	if err != nil {
		task.WeightScanJob = ""
		var failure *campus.Error
		if errors.As(err, &failure) && failure.Code == "WEIGHT_GOAL_UNAVAILABLE" {
			task.DiscardWeightProposal()
			task.Status, task.Desired, task.Message = "needs_review", "paused", failure.Message
			return nil
		}
		return err
	}
	task.WeightScanJob = ""
	state["recommendation"], state["warnings"], state["market_scan_id"] = plan["courses"], plan["warnings"], scan
	diagnostics := academic.Object(plan["diagnostics"])
	state["points_per_entry"] = diagnostics["points_per_entry"]
	state["estimate_rough"] = diagnostics["market_scope_mismatch"] == true || plan["usage_known"] != true
	runtime.weightMailModels.Store([2]string{task.Term, task.Batch}, weightMailModelFromTask(state))
	state["last_calculated_at"] = time.Now().UTC().Format(time.RFC3339Nano)
	for _, field := range []string{"budget", "used", "minimum", "step", "official_remaining", "reclaimable_weight", "pinned_weight", "groups", "approximate"} {
		state[field] = plan[field]
	}
	state["pending_add"], state["pending_drop"], state["inflight"], state["last_results"] = nil, nil, nil, nil
	items := []map[string]any{}
	changed := false
	for _, row := range jwxkArchiveRows(plan["items"]) {
		if row["pinned"] == true {
			continue
		}
		delete(row, "pinned")
		items = append(items, row)
		changed = changed || row["action"] != "keep"
		if old := academic.Text(row["current_class_id"]); old != "" && old != row["class_id"] {
			managed := false
			for _, item := range scope.Items {
				if item["class_id"] == old && strings.EqualFold(academic.Text(item["course_code"]), academic.Text(row["course_code"])) {
					managed = true
					break
				}
			}
			if !managed {
				task.Status, task.Desired, task.Message = "needs_review", "paused", "同课号已有组外志愿，保留原班。请核对参与策略的方案组。"
				state["phase"] = "idle"
				return nil
			}
		}
	}
	if !changed {
		state["retry_strategy"], state["phase"] = false, "idle"
		markWeightWindow(state)
		kind, next := weightStrategySchedule(task, settings, now, end)
		if next.After(now) || kind == "" {
			waitForWeightStrategy(task, kind, next, now, sampledAt, end)
		}
		task.Status, task.Message = "waiting", "本次计算无需调整投权"
		return nil
	}
	application := academic.JWXKSavedPlan{Batch: task.Batch, Term: task.Term, Items: items}
	if err := api.prepareWeightTaskCycle(ctx, session, application, &app, official); err != nil {
		task.Status, task.Desired, task.Message = "needs_review", "paused", "存在其他未完成投权方案，请先核验再继续策略任务"
		return nil
	}
	application.Revision = app.Revision
	task.WeightApplication = &application
	state["phase"], task.Status, task.Message = "prepared", "waiting", "最新策略已保存，下一次检查逐步撤回并投放"
	return nil
}

func stopUnsentWeightSteps(task *academic.JWXKAutomationTask, ended bool) {
	if ended {
		task.Status, task.Desired, task.Message = "failed", "paused", "轮次已结束，未发送的投权步骤已停止"
	} else {
		task.Status, task.Message = "waiting", "等待权重轮次开放与账号资格核验"
	}
}

func markWeightWindow(state map[string]any) {
	if window := academic.Text(state["active_window"]); window == "final_check" || window == "final_notice" {
		state[window+"_executed"] = true
	}
}

func (api *API) updateWeightTaskProgress(ctx context.Context, session store.Session, task *academic.JWXKAutomationTask, result map[string]any) error {
	encoded, err := json.Marshal(result["results"])
	if err != nil {
		return err
	}
	rows := []map[string]any{}
	if err := json.Unmarshal(encoded, &rows); err != nil {
		return err
	}
	for _, row := range rows {
		if row["code"] == "already_selected" {
			continue
		}
		row["at"] = time.Now().UTC().Format(time.RFC3339Nano)
		task.Results = append(task.Results, row)
	}
	if len(task.Results) > 80 {
		task.Results = task.Results[len(task.Results)-80:]
	}
	document, err := api.database.Read(ctx, session.Account, jwxkWeightApplicationNamespace, task.Batch)
	if err != nil {
		return err
	}
	var application weightApplication
	if document.Deleted || json.Unmarshal(document.Payload, &application) != nil {
		return store.ErrConflict
	}
	drops, additions := []map[string]any{}, []map[string]any{}
	task.WeightStatus["inflight"] = nil
	for _, item := range application.Items {
		for _, rec := range jwxkArchiveRows(task.WeightStatus["recommendation"]) {
			if rec["class_id"] == item.Selection.Class {
				if item.Withdrawn {
					rec["verified_weight"] = 0
				}
				if item.Done {
					rec["verified_weight"] = *item.Selection.Weight
				}
			}
		}
		key, action, class := "", "", ""
		if item.Removal != nil && !item.Withdrawn {
			key, action, class = jwxkDeselectionKey(task.Batch, item.Removal.Class), "drop", item.Removal.Class
			drops = append(drops, map[string]any{"class_id": class, "course_code": item.Selection.Course})
		} else if !item.Done && !item.WithdrawOnly {
			key, action, class = jwxkSelectionKey(item.Selection), "add", item.Selection.Class
			additions = append(additions, map[string]any{"class_id": class, "course_code": item.Selection.Course, "weight": item.Selection.Weight})
		}
		if key == "" {
			continue
		}
		attempt, err := api.database.SelectionAttempt(ctx, session, key)
		if err != nil && !errors.Is(err, store.ErrMissing) {
			return err
		}
		if err == nil && (attempt.State == "pending" || attempt.State == "unknown") {
			task.WeightStatus["inflight"] = map[string]any{"action": action, "class_id": class, "course_code": item.Selection.Course, "weight": item.Selection.Weight}
		}
	}
	task.WeightStatus["pending_drop"], task.WeightStatus["pending_add"] = drops, additions
	return nil
}

func (api *API) prepareWeightTaskCycle(ctx context.Context, session store.Session, input academic.JWXKSavedPlan, previous *weightApplication, official map[string]any) error {
	if official["complete"] != true || official["term_code"] != input.Term || official["selection_type_code"] != "04" {
		return store.ErrConflict
	}
	items, _, err := weightApplyInputs(input)
	if err != nil {
		return err
	}
	if previous.Phase == "complete" {
		previous.Phase = "cancelled"
		if err := api.saveWeightApplication(ctx, session, input.Batch, previous); err != nil {
			return err
		}
	}
	present := map[string]bool{}
	for _, feed := range []string{"volunteered", "selected"} {
		for _, row := range jwxkArchiveRows(official[feed]) {
			present[strings.ToUpper(academic.Text(row["course_code"]))] = true
		}
	}
	for _, item := range items {
		if !present[item.Course] {
			if err := api.rearmConfirmedSelectionOperation(ctx, session, jwxkSelectionKey(item)); err != nil {
				return err
			}
		}
	}
	return nil
}
