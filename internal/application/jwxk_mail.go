package application

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/notifications"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

const grabOverdueTitle = "抢选已开始 3 分钟，仍有目标待完成"

func jwxkMailEnabled(settings academic.JWXKAutomationSettings, event string) bool {
	if !settings.MailEnabled {
		return false
	}
	switch event {
	case "auth":
		return true
	case "round_start":
		return settings.NotifyRoundStart
	case "round_end":
		return settings.NotifyRoundEnd
	case "round_report":
		return settings.NotifyRoundReport
	case "attention":
		return settings.NotifyGrabAttention
	case "overdue":
		return settings.NotifyGrabOverdue
	case "vacancy":
		return settings.NotifyVacancy
	case "result":
		return settings.NotifyGrabResult
	case "strategy":
		return settings.NotifyFinalRebalance
	case "weight_attention":
		return settings.NotifyWeightAttention
	case "pinned_weight":
		return settings.NotifyPinnedWeight
	case "capacity":
		return settings.NotifyCapacityTransition
	case "over_capacity":
		return settings.NotifyOverCapacity
	case "underfilled":
		return settings.NotifyUnderfilledWarning
	}
	return false
}

// 仅明确需要人工介入的状态可以创建恢复链接。
func jwxkLoginAction(task academic.JWXKAutomationTask) string {
	if task.Desired != "running" {
		return ""
	}
	switch task.Execution["last_error_type"] {
	case "SERVICE_INTERACTION_REQUIRED":
		return "请继续完成选课登录。若短信已验证，点“继续建立会话”即可。"
	case "WRONG_PASSWORD", "INVALID_PASSWORD":
		return "学校未接受已保存的密码，请更新登录信息。"
	case "JWXK_CREDENTIALS_REQUIRED":
		return "当前会话无法自动续接，请登录选课系统。"
	}
	return ""
}

func (api *API) mailEntryValid(ctx context.Context, entry store.MailEntry, message *notifications.MailMessage) (bool, error) {
	active, err := api.database.MailClaimActive(ctx, entry)
	if err != nil || !active {
		return false, err
	}
	if entry.Source == "grade_tracking" {
		config, _, err := api.readGradeTrackingConfig(ctx, entry.Session)
		if err != nil || !config.Enabled {
			return false, err
		}
		state, _, err := api.readTrackingState(ctx, entry.Session)
		if err != nil || message.Context["activation_id"] == "" || message.Context["activation_id"] != academic.Text(state["activation_id"]) {
			return false, err
		}
		if message.Context["event"] == "auth" {
			if state["stage"] != "waiting_login" {
				return false, nil
			}
			return api.database.MailEventCurrent(ctx, entry.Session, entry.Source, message.EventScope, message.EventRevision)
		}
		return true, nil
	}
	if entry.Source != "course_selection" {
		return true, nil
	}
	if message.EventScope != "" {
		current, err := api.database.MailEventCurrent(ctx, entry.Session, entry.Source, message.EventScope, message.EventRevision)
		if err != nil || !current {
			return false, err
		}
	}
	batch, taskID, event := message.Context["batch_code"], message.Context["task_id"], message.Context["event"]
	if event == "round_report" {
		return api.prepareRoundReport(ctx, entry, message)
	}
	if batch == "" {
		return false, nil
	}
	settings, _, err := api.readJWXKAutomationSettings(ctx, entry.Session, batch)
	if err != nil {
		return false, err
	}
	if !jwxkMailEnabled(settings, event) {
		return false, nil
	}
	if event == "round_start" && message.Context["term_code"] != "" {
		return api.currentRoundOpening(ctx, entry.Session, message)
	}
	if event == "pinned_weight" {
		if message.Repeated {
			message.Subject = strings.Replace(message.Subject, "固定课程 · ", "固定课程 · 人数反复跨线 · ", 1)
			message.Body = "人数反复跨线，以下为最近一次核验结果。\n" + message.Body
			message.HTML = strings.Replace(message.HTML, "固定权重提醒", "固定权重提醒 · 人数反复跨线", 1)
		}
		return api.pinnedMailValid(ctx, entry.Session, message.Context)
	}
	if taskID == "" {
		return false, nil
	}
	document, err := api.database.Read(ctx, entry.Session.Account, jwxkAutomationTaskNamespace, taskID)
	if errors.Is(err, store.ErrMissing) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	var task academic.JWXKAutomationTask
	if document.Deleted || json.Unmarshal(document.Payload, &task) != nil || task.Batch != batch || message.Context["term_code"] != "" && task.Term != message.Context["term_code"] {
		return false, nil
	}
	task.Revision = document.Revision
	if task.Status == "cancelled" || event == "cancelled" {
		return false, nil
	}
	if event == "strategy" {
		return task.Type == "weight_strategy" && message.Context["confirmed_at"] != "" &&
			message.Context["confirmed_at"] == task.WeightStatus["last_adjusted_at"], nil
	}
	if event == "weight_attention" {
		reason := weightAttention(task)
		if reason == "" || reason != message.Context["reason"] {
			return false, nil
		}
		if task.Status == "needs_review" {
			return true, nil
		}
	}
	if event == "result" {
		_, signature := grabMailResult(task)
		return signature != "" && signature == message.Context["result"], nil
	}
	if event == "attention" {
		return grabAttention(task) != "" && grabAttention(task) == message.Context["reason"], nil
	}
	if event == "round_end" {
		return taskSummaryReady(task), nil
	}
	// 结果与总结可以晚到。排队期间任务暂停或截止后，丢弃失去操作时机的提醒。
	if task.Desired != "running" && !(message.Context["during_review"] == "true" && weightApplicationReview(task, settings)) {
		return false, nil
	}
	round, now, err := api.taskRound(ctx, entry.Session, batch)
	if err != nil {
		return false, err
	}
	// 仅测算好、尚未执行的投权建议在截止后无需恢复登录。
	needsVerification := task.PendingSelection != nil || task.PendingDrop != nil || task.WeightScopeLocked()
	if round.closedFor(&task, now) && (event != "auth" || !needsVerification) {
		return false, nil
	}
	if event == "overdue" {
		if !grabOverdue(task) {
			return false, nil
		}
		updated := jwxkTaskMail(task, event, grabOverdueTitle)
		message.Body, message.HTML, message.Selection = updated.Body, updated.HTML, updated.Selection
		return true, nil
	}
	if event == "round_start" {
		return task.Execution["round_active"] == true, nil
	}
	if event == "auth" {
		return jwxkLoginAction(task) != "" && message.Context["reason"] == task.Execution["last_error_type"] && !api.jwxkLoginRestored(entry.Session, task), nil
	}
	if event == "vacancy" || event == "capacity" || event == "over_capacity" || event == "underfilled" {
		for _, row := range jwxkTaskMarkets(task) {
			if row.Class != message.Context["class_id"] {
				continue
			}
			if observe, active := row.condition(task, settings, event); !observe || !active && !message.Repeated {
				return false, nil
			}
			// 从测算到发送之间可能已经完成调点，或正处在撤回和重投之间。
			row.Repeated = message.Repeated
			latest := marketMail(task, settings, event, row)
			message.Context["signal"] = latest.Context["signal"]
			message.Context["recovered"] = latest.Context["recovered"]
			if latest.Context["calculation"] != message.Context["calculation"] {
				message.Context["new_calculation"] = latest.Context["calculation"]
			}
			message.Subject, message.Body, message.HTML, message.Selection = latest.Subject, latest.Body, latest.HTML, latest.Selection
			return message.Valid(), nil
		}
		return false, nil
	}
	return true, nil
}

func grabCourseLabel(task academic.JWXKAutomationTask, class, code string) string {
	for _, item := range task.Items {
		if academic.Text(item["class_id"]) != class {
			continue
		}
		parts := []string{academic.Text(item["course_name"])}
		if parts[0] == "" {
			parts[0] = code
		}
		for _, field := range []string{"class_number", "teacher"} {
			if text := academic.Text(item[field]); text != "" {
				parts = append(parts, text)
			}
		}
		return strings.Join(strings.Fields(strings.Join(parts, " · ")), " ")
	}
	for _, group := range task.SwapGroups {
		if group.Target.Class == class && group.Target.Name != "" {
			return strings.Join(strings.Fields(group.Target.Name+" "+group.Target.Teacher), " ")
		}
	}
	return strings.Join(strings.Fields(code), " ")
}

func grabConfirmedCourses(task academic.JWXKAutomationTask, id string) []mailRow {
	state := academic.Object(task.GroupResults[id])
	classes := jwxkMailStrings(state["confirmed_class_ids"])
	var rows []mailRow
	for _, code := range jwxkMailStrings(state["confirmed_course_codes"]) {
		row := mailRow{Role: "confirmed", Heading: code + "（教学班见已选结果）"}
		for _, item := range task.Items {
			class := academic.Text(item["class_id"])
			if item["plan_group_id"] != id || !strings.EqualFold(academic.Text(item["course_code"]), code) || !slices.Contains(classes, class) {
				continue
			}
			row.Class, row.Heading = class, grabCourseLabel(task, class, code)
			for _, meeting := range jwxkArchiveRows(item["schedules"]) {
				if line := grabMeetingLabel(meeting); line != "" && !slices.Contains(row.Lines, line) {
					row.Lines = append(row.Lines, line)
				}
			}
			break
		}
		rows = append(rows, row)
	}
	return rows
}

func grabMailResult(task academic.JWXKAutomationTask) (string, string) {
	if task.Type == "weight_strategy" {
		return "", ""
	}
	labels := []string{}
	var confirmed []string
	for _, group := range task.Groups {
		state := academic.Object(task.GroupResults[group.ID])
		for _, row := range grabConfirmedCourses(task, group.ID) {
			labels = append(labels, row.Heading)
		}
		confirmed = append(confirmed, jwxkMailStrings(state["confirmed_course_codes"])...)
		confirmed = append(confirmed, jwxkMailStrings(state["confirmed_class_ids"])...)
	}
	for _, group := range task.SwapGroups {
		if academic.Object(task.SwapResults[group.ID])["status"] == "success" {
			labels = append(labels, grabCourseLabel(task, group.Target.Class, group.Target.Course))
			confirmed = append(confirmed, group.Target.Class)
		}
	}
	if len(labels) == 0 {
		return "", ""
	}
	slices.Sort(confirmed)
	digest := sha256.Sum256([]byte(strings.Join(slices.Compact(confirmed), "\x00")))
	title := "已选中 · " + labels[0]
	if len(labels) > 1 {
		title = fmt.Sprintf("已确认选中 %d 门 · %s 等", len(labels), labels[0])
	}
	return title, hex.EncodeToString(digest[:])
}

func grabAttention(task academic.JWXKAutomationTask) string {
	if task.Type == "weight_strategy" || task.Status == "success" || task.Status == "draft" {
		return ""
	}
	if task.Status == "needs_review" {
		return "请核验选退课结果"
	}
	if task.Desired != "running" {
		return ""
	}
	if task.PendingSelection != nil || task.PendingDrop != nil {
		return "学校尚未确认提交结果"
	}
	if task.Execution["stage_code"] == "confirm_notice" {
		return "请先确认轮次须知"
	}
	if task.Execution["stage_code"] == "waiting_access" {
		return "请核对本轮选课资格"
	}
	for _, group := range task.Groups {
		if academic.Object(task.GroupResults[group.ID])["candidate_status"] == "module_limit" {
			return "模块门数或学分已达上限"
		}
	}
	return ""
}

func taskSummaryReady(task academic.JWXKAutomationTask) bool {
	return task.Status == "success" || task.Status == "failed" || task.Status == "needs_review" && task.Execution["round_ended"] == true
}

func weightAttention(task academic.JWXKAutomationTask) string {
	if task.Type != "weight_strategy" {
		return ""
	}
	if task.Status == "needs_review" {
		return "自动投权已暂停，请核验结果"
	}
	if task.Desired == "running" && task.Execution["stage_code"] == "confirm_notice" {
		return "请先确认投权轮次须知"
	}
	return ""
}

func grabOverdue(task academic.JWXKAutomationTask) bool {
	if task.Type == "weight_strategy" || task.Desired != "running" || task.Status == "success" || task.HasPendingOperation() || task.Execution["round_overdue"] != true || task.Execution["round_ended"] == true {
		return false
	}
	for _, group := range task.Groups {
		if int(academic.Number(academic.Object(task.GroupResults[group.ID])["success_count"])) < group.Target {
			return true
		}
	}
	for _, group := range task.SwapGroups {
		if academic.Object(task.SwapResults[group.ID])["status"] != "success" {
			return true
		}
	}
	return false
}

// 旧版完成记录已经按组通知过，升级后不要以新的事件名再次补发。
func legacyGrabCompleted(task academic.JWXKAutomationTask) bool {
	if task.Type != "selection" || task.Status != "success" {
		return false
	}
	for _, group := range task.Groups {
		if _, ok := academic.Object(task.GroupResults[group.ID])["confirmed_class_ids"]; ok {
			return false
		}
	}
	return true
}

// 一次任务观察会记录多个独立开关和去重状态。全部落盘后再唤醒投递器。
type selectionMailBatch struct {
	runtime *Runtime
	wake    chan struct{}
	queued  bool
}

func (api *API) beginSelectionMail(session store.Session) *selectionMailBatch {
	runtime := api.accounts.Runtime(session)
	if runtime != nil {
		runtime.selectionMail.Lock()
	}
	return &selectionMailBatch{runtime: runtime, wake: api.accounts.mailWake}
}

func (batch *selectionMailBatch) finish() {
	if batch.runtime != nil {
		batch.runtime.selectionMail.Unlock()
	}
	if batch.queued {
		select {
		case batch.wake <- struct{}{}:
		default:
		}
	}
}

func (api *API) notifyJWXKTask(ctx context.Context, session store.Session, task academic.JWXKAutomationTask) error {
	batch := api.beginSelectionMail(session)
	defer batch.finish()
	current, err := api.database.Read(ctx, session.Account, jwxkAutomationTaskNamespace, task.ID)
	if err != nil {
		return err
	}
	if current.Deleted || current.Revision != task.Revision || task.Execution["state"] == "running" || task.Status == "cancelled" || legacyGrabCompleted(task) {
		return nil
	}
	settings, _, err := api.readJWXKAutomationSettings(ctx, session, task.Batch)
	if err != nil {
		return err
	}
	if !settings.MailEnabled {
		return nil
	}
	config, err := api.readMailConfig(ctx, session)
	if err != nil {
		return err
	}
	if api.mobile == nil && !config.Valid(true) {
		return nil
	}
	type observation struct {
		scope, event, title, signature string
		active                         bool
	}
	resultTitle, resultSignature := grabMailResult(task)
	loginAction := jwxkLoginAction(task)
	reason := grabAttention(task)
	weightReason := weightAttention(task)
	summary := taskSummaryReady(task)
	if summary && settings.NotifyRoundReport && settings.NotifyRoundEnd {
		// 截止时一次汇报即可，提前完成的任务仍可及时收到任务总结。
		if round, now, key, err := api.roundReportWindow(ctx, session, task.Batch); err == nil && key != "" && round.matchesTask(task) && !now.Before(round.end) {
			summary = false
		}
	}
	if task.Status == "success" && settings.NotifyGrabResult && resultSignature != "" {
		resultTitle = strings.Replace(resultTitle, "已选中 · ", "选课成功 · ", 1)
		summary = false
	}
	// 开放属于轮次，暂停、重建、多个方案组及临时失去访问权限都不重置提醒。
	if settings.NotifyRoundStart && task.Execution["round_active"] == true && task.Desired == "running" && task.Term != "" {
		scope := "open/" + task.Term + "/" + task.Batch
		recorded, err := api.database.RoundOpeningRecorded(ctx, session, scope)
		if err != nil {
			return err
		}
		if !recorded {
			message := jwxkTaskMail(task, "round_start", "选课轮次已开放")
			payload, err := json.Marshal(message)
			if err != nil {
				return err
			}
			batch.queued, err = api.database.QueueMail(ctx, session, "course_selection", scope, payload)
			if err != nil {
				return err
			}
		}
	}
	observations := []observation{
		{"auth", "auth", "选课登录需要恢复", academic.Text(task.Execution["last_error_type"]), loginAction != "" && !api.jwxkLoginRestored(session, task)},
		{"round_end", "round_end", "选课任务结束总结", task.Status, summary},
		{"result", "result", resultTitle, resultSignature, resultSignature != ""},
		{"attention", "attention", "抢选需要关注 · " + reason, reason, reason != ""},
		{"overdue", "overdue", grabOverdueTitle, "overdue", grabOverdue(task)},
		{"weight_attention", "weight_attention", weightReason, weightReason, weightReason != ""},
	}
	// 计算、逐笔执行和核验完成分属不同轮询。无调整的下一次计算也不能冲掉在途回执。
	if task.Type == "weight_strategy" {
		confirmed := academic.Text(task.WeightStatus["last_adjusted_at"])
		calculation := academic.Text(task.WeightStatus["confirmed_calculation"])
		if confirmed != "" && calculation != "" && calculation == task.WeightStatus["last_calculated_at"] {
			observations = append(observations, observation{"strategy", "strategy", "自动投权已确认", confirmed, true})
		}
	}
	for _, observation := range observations {
		active := observation.active && jwxkMailEnabled(settings, observation.event)
		signature := "inactive"
		var payload json.RawMessage
		if active {
			digest := sha256.Sum256([]byte(observation.signature))
			signature = hex.EncodeToString(digest[:])
			message := jwxkTaskMail(task, observation.event, observation.title)
			if observation.event == "strategy" {
				message.Context["confirmed_at"] = observation.signature
			}
			if observation.event == "weight_attention" {
				message.Context["reason"] = weightReason
			}
			if observation.event == "result" {
				message.Context["result"] = resultSignature
			}
			if observation.event == "attention" {
				message.Context["reason"] = reason
			}
			if observation.event == "auth" {
				message.Context["reason"] = observation.signature
				identifier, err := api.attachRecoveryContext(ctx, session, "jwxk", "course_selection", task.ID+"/"+observation.scope, &message)
				if err != nil {
					return err
				}
				signature += identifier
			}
			payload, err = json.Marshal(message)
			if err != nil {
				return err
			}
		}
		queued, err := api.database.ObserveMailEvent(ctx, session, "course_selection", task.ID+"/"+observation.scope, signature, payload)
		if err != nil {
			return err
		}
		batch.queued = batch.queued || queued
	}
	return api.notifyJWXKMarket(ctx, session, task, settings, batch)
}

func jwxkMailStrings(value any) []string {
	if values, ok := value.([]string); ok {
		return values
	}
	result := []string{}
	if values, ok := value.([]any); ok {
		for _, value := range values {
			result = append(result, academic.Text(value))
		}
	}
	return result
}
