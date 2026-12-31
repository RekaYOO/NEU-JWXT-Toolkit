package application

import (
	"context"
	"encoding/json"
	"errors"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/campus"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

func (api *API) tickJWXKSelectionTask(ctx context.Context, runtime *Runtime, session store.Session, id string) (tickError error) {
	if api.mobile != nil {
		if !api.backgroundAllowed() {
			return store.ErrAccess
		}
		ctx = context.WithValue(ctx, mobileTaskKey{}, api.mobile)
	}
	if runtime == nil || api.accounts.Runtime(session) != runtime || runtime.Context.Err() != nil {
		return store.ErrAccess
	}
	document, err := api.database.Read(ctx, session.Account, jwxkAutomationTaskNamespace, id)
	if err != nil {
		return err
	}
	var task academic.JWXKAutomationTask
	if document.Deleted || json.Unmarshal(document.Payload, &task) != nil {
		return store.ErrConflict
	}
	if task.Desired != "running" || task.Status != "running" && task.Status != "waiting" {
		return nil
	}
	now := time.Now().UTC()
	if !api.jwxkTaskDue(session, task, now) {
		return nil
	}
	task.Revision = document.Revision
	// 仅在本次核验确认仍有后续投权时公布新的计划时间。
	task.ClearWeightSchedule()
	// 兼容更新前已启动的任务。学校已确认开放后，本机时钟偏慢也不能将其重新预约。
	if task.Execution["round_active"] != true && task.SchedulePreparation(now) {
		return api.saveAutomationTask(ctx, session, &task)
	}
	if task.Execution == nil {
		task.Execution = map[string]any{}
	}
	if task.Type != "weight_strategy" {
		settings, doc, err := api.readJWXKAutomationSettings(ctx, session, task.Batch)
		if err != nil {
			return err
		}
		task.Execution["fallback_seconds"] = settings.FallbackSeconds
		// 保留旧客户端显式选择的长间隔，直至用户保存新的轮次配置。
		if doc.Revision != 0 || task.PollSeconds <= 15 {
			task.PollSeconds = settings.VacancySeconds
		}
	}
	previousAttempt, _ := time.Parse(time.RFC3339Nano, task.LastAttempt)
	task.Attempts++
	task.LastAttempt = now.Format(time.RFC3339Nano)
	task.NextAttempt = now.Add(task.PollInterval()).Format(time.RFC3339Nano)
	task.Execution["state"], task.Execution["stage"], task.Execution["stage_code"] = "running", "读取官方轮次与结果", "official_state"
	task.Execution["check_started_at"] = task.LastAttempt
	if err := api.saveAutomationTask(ctx, session, &task); err != nil {
		return err
	}
	previousError := academic.Text(task.Execution["last_error_type"])
	loginRevision := runtime.jwxkLoginRevision.Load()
	delete(task.Execution, "login_revision")
	task.Execution["last_error_type"], task.Execution["last_error_message"] = "", ""
	verifiedMode := ""
	defer func() {
		task.ManualCheck = ""
		if tickError == nil && task.Execution["last_error_type"] == "AUTH_REQUIRED" {
			tickError = &campus.Error{Code: "AUTH_REQUIRED", Message: task.Message}
		}
		if tickError != nil {
			if task.PendingSelection != nil {
				if may, err := selectionTaskMayReconcile(ctx, api, session, *task.PendingSelection); err == nil && !may {
					task.PendingSelection = nil
					task.PendingGroup = ""
				}
			}
			tickError = checkJWXKTaskSession(ctx, runtime, verifiedMode, tickError)
			waitForJWXKRetry(&task, previousError, tickError)
			if task.Upgrade != nil {
				pauseUpgrade(&task, "换课中断，请核对已选结果后继续")
			}
			delete(task.Execution, "opens_at")
			if jwxkLoginAction(task) != "" {
				task.Execution["login_revision"] = strconv.FormatInt(loginRevision, 10)
			}
		}
		task.Execution["state"], task.Execution["last_completed_at"], task.Execution["last_duration_ms"] = "idle", time.Now().UTC().Format(time.RFC3339Nano), time.Since(now).Milliseconds()
		if tickError != nil {
			task.Execution["state"] = "error"
		} else if task.Status == "success" || task.Status == "failed" {
			task.NextAttempt = ""
			task.Execution["stage_code"], task.Execution["stage"] = task.Status, task.Message
			task.Execution["round_overdue"] = false
		}
		if task.Type != "weight_strategy" {
			recordGrabTiming(&task, previousAttempt, now, tickError)
		}
		persist, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
		defer cancel()
		// 首轮每门选中后都立即失效缓存，等本轮候选处理完再统一拉取，避免课表占用下一个抢选时隙。
		next, _ := time.Parse(time.RFC3339Nano, task.NextAttempt)
		continuingBurst := task.Type == "selection" && task.Desired == "running" && !next.After(time.Now().Add(time.Second))
		if task.Execution["refresh_timetable"] == true && !continuingBurst {
			if _, err := api.resources.Submit(runtime.Context, session, "personal-timetable", "term:"+task.Term, "jwxk.select", true); err == nil {
				delete(task.Execution, "refresh_timetable")
			}
		}
		if err := api.saveAutomationTask(persist, session, &task); err != nil {
			if tickError == nil {
				tickError = err
			}
		} else {
			api.notifyJWXKTask(persist, session, task)
			if continuingBurst && task.PollingMode == "opening_burst" && (task.Execution["opens_at"] != nil || tickError != nil) {
				api.wakeAutomationScheduler()
			}
		}
	}()
	mode, _, err := api.jwxkPreference(ctx, session)
	if err != nil {
		return err
	}
	if mode == "follow" {
		_, mode = runtime.Client.Status()
	}
	if mode == "webvpn" {
		if err := api.pendingJWXKVerification(session, runtime); err != nil {
			return err
		}
	}
	clockStart := time.Now()
	contextData, sampledAt, err := academic.FetchJWXKTimedContext(ctx, runtime, mode)
	if err != nil {
		return err
	}
	verifiedMode = mode
	delete(task.Execution, "opens_at")
	loginRevision = runtime.recordJWXKLogin()
	var batch map[string]any
	for _, candidate := range jwxkArchiveRows(contextData["batches"]) {
		if academic.Text(candidate["code"]) == task.Batch {
			batch = candidate
			break
		}
	}
	expectedMode := taskSelectionMode(task.Type)
	if batch != nil && (batch["selection_type_code"] != expectedMode || batch["term_code"] != task.Term) {
		task.Status, task.Desired, task.Message = "paused", "paused", "轮次类型或学期发生变化，请核验任务配置"
		return nil
	}
	officialMillis, err := strconv.ParseInt(academic.Text(contextData["official_time"]), 10, 64)
	if err != nil || officialMillis <= 0 {
		return &campus.Error{Code: "UPSTREAM_RESPONSE_INVALID", Message: "学校时钟暂不可核验"}
	}
	officialNow := time.UnixMilli(officialMillis)
	start, end := roundWindow(batch).forTask(&task)
	if !end.IsZero() {
		task.Execution["round_end_at"] = end.UTC().Format(time.RFC3339Nano)
	}
	ended := batch["state"] == "ended" || !end.IsZero() && !officialNow.Before(end)
	waitingStart := !ended && officialNow.Before(start)
	if !waitingStart {
		delete(task.Execution, "preopen_clock_ms")
	}
	if waitingStart && !task.HasPendingOperation() {
		task.WaitForOpening(start, officialNow, sampledAt)
		if task.Execution["stage_code"] == "waiting_start" && batch["need_confirm"] == true && batch["confirmed"] != true {
			task.Message = "请先进入选课轮次阅读并确认须知"
			task.Execution["stage_code"], task.Execution["stage"] = "confirm_notice", task.Message
		}
		return nil
	}
	if batch == nil {
		task.Execution["round_active"] = false
		task.Execution["stage_code"] = "waiting_access"
		if task.Type != "selection" || end.IsZero() || ended {
			task.Status, task.Desired, task.Message = "needs_review", "paused", "账号轮次不可见，请核验学校结果"
			return nil
		}
		task.Status, task.Message = "waiting", "学校暂未返回本轮，等待账号资格核验"
		delay := 15 * time.Second
		if waitingStart {
			delay = min(delay, max(time.Second, start.Sub(officialNow)))
		}
		task.NextAttempt = clockStart.UTC().Add(delay).Format(time.RFC3339Nano)
		return nil
	}
	task.Execution["round_active"], task.Execution["round_ended"] = batch["can_enter"] == true && !ended, ended
	task.Execution["batch_name"] = batch["name"]
	task.Execution["round_overdue"] = !ended && !start.IsZero() && officialNow.Sub(start) >= 3*time.Minute
	if len(task.ImportedOperations) > 0 {
		return api.verifyImportedTaskOperation(ctx, runtime, session, &task, mode)
	}
	deadline := clockStart.Add(end.Sub(officialNow))
	if task.Type == "vacancy_swap" {
		return api.tickJWXKSwapStep(ctx, runtime, session, &task, mode, batch, start, officialNow, clockStart, deadline, ended)
	}
	if task.Type == "weight_strategy" {
		return api.tickJWXKWeightStep(ctx, runtime, session, &task, mode, batch, officialNow, sampledAt, end, ended)
	}
	if task.Upgrade != nil {
		return api.reconcileUpgrade(ctx, runtime, session, &task, mode)
	}
	if task.PendingSelection != nil {
		may, err := selectionTaskMayReconcile(ctx, api, session, *task.PendingSelection)
		if err != nil {
			return err
		}
		if may {
			attempt := &grabAttempt{task: &task}
			result, err := api.runJWXKSelection(ctx, runtime, session, mode, *task.PendingSelection, attempt)
			if err != nil {
				return err
			}
			applySelectionTaskResult(&task, result)
			if task.PendingSelection != nil {
				if ended {
					task.Status, task.Desired, task.Message = "needs_review", "paused", "轮次已结束，仍有提交结果待核验"
					return nil
				}
				return attempt.verifyErr
			}
		} else {
			// 重启前只写了意图。按当前方案和时间重新选择候选。
			task.PendingSelection, task.PendingGroup = nil, ""
		}
	}
	if waitingStart {
		task.WaitForOpening(start, officialNow, sampledAt)
		return nil
	}
	if !ended && (batch["can_enter"] != true || batch["need_confirm"] == true && batch["confirmed"] != true) {
		task.Status = "waiting"
		delay := 15 * time.Second
		task.Execution["stage_code"] = "waiting_access"
		switch {
		case batch["need_confirm"] == true && batch["confirmed"] != true:
			task.Message = "请先进入选课轮次阅读并确认须知"
			task.Execution["stage_code"] = "confirm_notice"
		default:
			task.Message = "学校尚未允许本账号选课，等待资格核验"
		}
		task.Execution["stage"] = task.Message
		task.NextAttempt = clockStart.UTC().Add(delay).Format(time.RFC3339Nano)
		return nil
	}
	grab := academic.GrabCheck{Batch: batch, Deadline: deadline}
	if err := grab.LoadSelected(ctx, runtime, mode); err != nil {
		return err
	}
	official := grab.Selected
	if official["selection_type_code"] != "02" || official["term_code"] != task.Term {
		return &campus.Error{Code: "JWXK_PREFLIGHT_FAILED", Message: "本轮官方结果类型或学期变化"}
	}
	selected := selectionClasses(official)
	if updateGrabProgress(&task, selected) {
		if task.Desired == "running" {
			check := academic.GrabCheck{Batch: batch, Selected: official, Deadline: deadline}
			return api.checkGrabUpgrade(ctx, runtime, session, &task, mode, selected, check)
		}
		return nil
	}
	if ended {
		task.Status, task.Desired, task.Message = "failed", "paused", "轮次已结束，尚未满足全部方案组目标"
		return nil
	}
	if len(task.Groups) == 0 || len(task.Items) == 0 {
		task.Status, task.Desired, task.Message = "paused", "paused", "方案没有可执行候选，任务已暂停"
		return nil
	}
	if task.RejectedClasses == nil {
		task.RejectedClasses = map[string]string{}
	}
	for offset := range task.Groups {
		index := (task.NextGroupIndex + offset) % len(task.Groups)
		group := task.Groups[index]
		if academic.Object(task.GroupResults[group.ID])["status"] == "success" {
			continue
		}
		for _, candidate := range rankedGrabItems(&task, group) {
			if _, done := selected[strings.ToUpper(academic.Text(candidate["course_code"]))]; done {
				continue
			}
			class := academic.Text(candidate["class_id"])
			if task.RejectedClasses[class] != "" {
				continue
			}
			task.NextGroupIndex = (index + 1) % len(task.Groups)
			state := academic.Object(task.GroupResults[group.ID])
			state["current_class_id"], state["current_course_code"], state["current_course_name"], state["current_utility"] = class, candidate["course_code"], candidate["course_name"], candidate["utility"]
			state["candidate_status"], state["fallback_reason"] = "data_unknown", ""
			input := academic.JWXKSelect{Batch: task.Batch, Class: class, Course: academic.Text(candidate["course_code"]), Scope: academic.Text(candidate["teaching_class_type"]), ConfirmRisk: true}
			state["current_candidate"], state["message"] = candidate, ""
			delete(state, "last_participant_snapshot")
			delete(state, "data_updated_at")
			task.PendingSelection, task.PendingGroup = &input, group.ID
			attempt := &grabAttempt{task: &task, check: &grab}
			if !start.IsZero() {
				attempt.submitAt = sampledAt.Add(start.Sub(officialNow) + 50*time.Millisecond)
			}
			result, err := api.runJWXKSelection(ctx, runtime, session, mode, input, attempt)
			if err != nil {
				return err
			}
			applySelectionTaskResult(&task, result)
			if result.Success {
				selected[strings.ToUpper(input.Course)] = class
				updateGrabProgress(&task, selected)
			}
			finishGrabPass(&task, selected, result.Success || definiteGrabFailure(result.Failure))
			return attempt.verifyErr
		}
	}
	finishGrabPass(&task, selected, false)
	task.Status, task.Message = "waiting", "当前候选均未成功，等待下一轮空位检查"
	return nil
}

// 轮次激活、结果源和选前检查都可能单独拒绝访问。仅核验账号，下一轮重新取得轮次和提交材料。
func checkJWXKTaskSession(ctx context.Context, runtime *Runtime, verifiedMode string, err error) error {
	var failure *campus.Error
	if !errors.As(err, &failure) || ctx.Err() != nil {
		return err
	}
	switch failure.Code {
	case "SERVICE_AUTH_REQUIRED", "SERVICE_NOT_SENT", "AUTH_REQUIRED":
		if verifiedMode != "" {
			if _, probeErr := academic.FetchJWXKStudent(ctx, runtime, verifiedMode); probeErr != nil {
				return probeErr
			}
			runtime.recordJWXKLogin()
			return &campus.Error{Code: "JWXK_READ_PENDING", Message: "选课账号已连接，稍后重新核验本轮结果和资格"}
		}
		return &campus.Error{Code: "SERVICE_RECOVERY_PENDING", Message: "选课会话暂时无法核验，稍后自动重试"}
	}
	return err
}

func waitForJWXKRetry(task *academic.JWXKAutomationTask, previous string, err error) {
	task.Status, task.Message = "waiting", "学校状态暂时无法核验，将稍后重试"
	kind, retryAfter := "UNKNOWN", time.Duration(0)
	var failure *campus.Error
	if errors.As(err, &failure) {
		kind, retryAfter = failure.Code, time.Duration(failure.RetryAfterSeconds)*time.Second
		if failure.Message != "" {
			task.Message = failure.Message
		}
	}
	task.Execution["last_error_type"], task.Execution["last_error_message"] = kind, task.Message
	var delay time.Duration
	switch {
	case kind == "SERVICE_RATE_LIMIT" || jwxkLoginAction(*task) != "":
		delay = time.Minute
	case task.PendingSelection != nil:
		delay = max(15*time.Second, task.PollInterval())
	case kind == "UPSTREAM_UNAVAILABLE" || kind == "UPSTREAM_HTTP_ERROR" || kind == "JWXK_NOT_IN_SELECTION_ROUND":
		delay = time.Minute
		// 临开前的只读检查暂时失败，保留开场检查。学校指定的退避时间仍优先。
		if task.PollingMode == "opening_burst" && !task.HasPendingOperation() {
			opening := academic.Text(task.Execution["opens_at"])
			if opening == "" {
				opening = task.Start
			}
			if start, err := academic.ParseJWXKTaskTime(opening); err == nil {
				if until := time.Until(start); until > 0 {
					delay = min(delay, until)
				}
			}
		}
	case kind == "JWXK_READ_PENDING" || kind == "SERVICE_RECOVERY_PENDING":
		delay = jwxkCheckInterval(*task)
		if previous != "" || task.Type != "selection" {
			delay = max(delay, 15*time.Second)
		}
	default:
		delay = time.Minute
	}
	task.NextAttempt = time.Now().UTC().Add(max(delay, retryAfter)).Format(time.RFC3339Nano)
}

// 目标按课程号计数，教学班只标记学校实际确认的那一个。
func updateGrabProgress(task *academic.JWXKAutomationTask, selected map[string]string) bool {
	if task.GroupResults == nil {
		task.GroupResults = map[string]any{}
	}
	done := len(task.Groups) > 0
	atTarget := len(task.Groups) == 1
	for _, group := range task.Groups {
		state := academic.Object(task.GroupResults[group.ID])
		if state == nil {
			state = map[string]any{}
		}
		seen := map[string]bool{}
		codes, classes := []string{}, []string{}
		for _, item := range rankedGrabItems(task, group) {
			code := strings.ToUpper(academic.Text(item["course_code"]))
			class, ok := selected[code]
			if !ok || seen[code] {
				continue
			}
			seen[code] = true
			codes = append(codes, code)
			if class != "" {
				classes = append(classes, class)
			}
		}
		sort.Strings(codes)
		sort.Strings(classes)
		state["group_id"], state["name"], state["target_count"] = group.ID, group.Name, group.Target
		state["selected_count"], state["success_count"] = len(codes), len(codes)
		state["confirmed_course_codes"], state["confirmed_class_ids"] = codes, classes
		state["status"] = "waiting"
		atTarget = atTarget && len(codes) == group.Target
		if len(codes) >= group.Target {
			state["status"], state["candidate_status"] = "success", "complete"
		} else {
			done = false
		}
		task.GroupResults[group.ID] = state
	}
	if task.Policy == "upgrade" {
		for class, owned := range task.OwnedClasses {
			if selected[owned.Course] != class {
				delete(task.OwnedClasses, class)
			}
		}
		if atTarget && task.Execution["round_ended"] != true && nextUpgrade(task, selected, nil) != nil {
			waitForUpgrade(task)
			return true
		}
	}
	if done {
		task.Status, task.Desired, task.Message = "success", "paused", "已选结果已由学校确认，任务完成"
	}
	return done
}

// 只记录本任务实际发生的检查。连续限流延长冷却，学校给出的更晚重试时间优先。
func recordGrabTiming(task *academic.JWXKAutomationTask, previous, now time.Time, err error) {
	state := task.Execution
	code := academic.Text(state["last_error_type"])
	if code == "RATE_LIMITED" || code == "SERVICE_RATE_LIMIT" {
		level := min(4, int(academic.Number(state["rate_limit_streak"]))+1)
		state["rate_limit_streak"] = level
		until := time.Now().UTC().Add(time.Minute << (level - 1))
		if next, _ := time.Parse(time.RFC3339Nano, task.NextAttempt); next.Before(until) {
			task.NextAttempt = until.Format(time.RFC3339Nano)
		}
		state["last_limited_at"] = task.LastAttempt
		return
	}
	if err != nil || code != "" || state["round_active"] != true || task.HasPendingOperation() {
		return
	}
	delete(state, "rate_limit_streak")
	if !previous.IsZero() && now.After(previous) {
		state["last_ok_interval_ms"] = now.Sub(previous).Milliseconds()
	}
}

func definiteGrabFailure(failure string) bool {
	return failure == "FULL" || failure == "UNAVAILABLE" || failure == "TIME_CONFLICT" || failure == "RACE_LOST"
}

func finishGrabPass(task *academic.JWXKAutomationTask, selected map[string]string, advance bool) {
	if task.PendingSelection != nil || task.Status == "success" || task.Execution["stage_code"] == "watching_upgrade" {
		return
	}
	for _, group := range task.Groups {
		if academic.Object(task.GroupResults[group.ID])["status"] == "success" {
			continue
		}
		for _, item := range rankedGrabItems(task, group) {
			_, done := selected[strings.ToUpper(academic.Text(item["course_code"]))]
			if !done && task.RejectedClasses[academic.Text(item["class_id"])] == "" {
				// 仍在同一次递补中。只在已确认选中或明确失败后提前尝试下一个候选。
				if advance {
					delay := max(1, int(academic.Number(task.Execution["fallback_seconds"])))
					// 从上次检查开始计时，避免把已经等待的接口耗时再算一次。
					start, err := time.Parse(time.RFC3339Nano, task.LastAttempt)
					if err != nil {
						start = time.Now().UTC()
					}
					task.NextAttempt = start.Add(time.Duration(delay) * time.Second).Format(time.RFC3339Nano)
				}
				return
			}
		}
	}
	task.RejectedClasses = nil
	task.PollingMode = "vacancy_watch"
	task.NextAttempt = time.Now().UTC().Add(task.PollInterval()).Format(time.RFC3339Nano)
}

func applySelectionTaskResult(task *academic.JWXKAutomationTask, result academic.JWXKMutationResult) {
	if task.PendingSelection == nil {
		return
	}
	input := *task.PendingSelection
	if task.RejectedClasses == nil {
		task.RejectedClasses = map[string]string{}
	}
	encoded, _ := json.Marshal(result)
	var row map[string]any
	json.Unmarshal(encoded, &row)
	row["class_id"], row["course_code"], row["group_id"], row["at"] = input.Class, input.Course, task.PendingGroup, time.Now().UTC().Format(time.RFC3339Nano)
	task.Results = append(task.Results, row)
	if len(task.Results) > 80 {
		task.Results = task.Results[len(task.Results)-80:]
	}
	task.Status, task.Message = "waiting", result.Message
	state := academic.Object(task.GroupResults[task.PendingGroup])
	if state != nil {
		state["message"] = result.Message
		state["candidate_status"] = strings.ToLower(result.Failure)
		if result.Failure == "AUTH_REQUIRED" {
			state["candidate_status"] = "data_unknown"
		}
		if result.State == "unknown" || result.State == "pending" {
			state["status"], state["candidate_status"] = "verifying", "mutation_uncertain"
		}
		if result.Success {
			state["candidate_status"] = "complete"
			delete(state, "pending_since")
		}
	}
	if result.Success {
		task.PendingSelection = nil
		task.PendingGroup = ""
		return
	}
	advance := definiteGrabFailure(result.Failure)
	if !advance {
		task.NextAttempt = time.Now().UTC().Add(max(15*time.Second, task.PollInterval())).Format(time.RFC3339Nano)
	}
	if result.Failure == "AUTH_REQUIRED" || result.Failure == "RATE_LIMITED" {
		task.NextAttempt = time.Now().UTC().Add(time.Minute).Format(time.RFC3339Nano)
		task.Execution["last_error_type"], task.Execution["last_error_message"] = result.Failure, result.Message
	}
	if result.State == "rejected" || result.State == "not_sent" {
		if state != nil {
			delete(state, "pending_since")
		}
		if advance {
			task.RejectedClasses[input.Class] = result.Failure
			if state != nil {
				state["fallback_reason"] = result.Message
			}
		}
		task.PendingSelection = nil
		task.PendingGroup = ""
	}
}
