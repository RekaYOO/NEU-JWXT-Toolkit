package application

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/notifications"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

func roundReportParticipant(task academic.JWXKAutomationTask) bool {
	switch task.Status {
	case "draft", "cancelled":
		return false
	case "paused":
		return task.Attempts > 0 || task.LastAttempt != "" || task.HasPendingOperation()
	}
	return task.Batch != "" && (task.Desired == "running" || taskSummaryReady(task) || task.Status == "needs_review")
}

// 报告跟随学校截止时间。任务自定的提前停止时间、提前达标和暂停都不能让轮次提前结束。
func (api *API) roundReportWindow(ctx context.Context, session store.Session, batch string) (jwxkRoundWindow, time.Time, string, error) {
	settings, document, err := api.readJWXKAutomationSettings(ctx, session, batch)
	if err != nil || !jwxkMailEnabled(settings, "round_report") {
		return jwxkRoundWindow{}, time.Time{}, "", err
	}
	round, now, err := api.taskRound(ctx, session, batch)
	if err != nil || round.end.IsZero() {
		return round, now, "", err
	}
	// 打开模板时，避免把以前已经结束的轮次一起补发。
	enabled := settings.RoundReportEnabledAt
	if enabled == "" {
		enabled = document.Updated
	}
	since, err := time.Parse(time.RFC3339Nano, enabled)
	if err != nil || since.After(round.end) {
		return round, now, "", err
	}
	return round, now, fmt.Sprintf("round_report/%s/%d", batch, round.end.Unix()), nil
}

func (api *API) pendingRoundReport(ctx context.Context, session store.Session, batch string) (jwxkRoundWindow, time.Time, string, error) {
	round, now, key, err := api.roundReportWindow(ctx, session, batch)
	if err != nil || key == "" {
		return round, now, "", err
	}
	if recorded, err := api.database.MailRecorded(ctx, session, "course_selection", key); err != nil || recorded {
		return round, now, "", err
	}
	return round, now, key, nil
}

func (api *API) notifyRoundReport(ctx context.Context, session store.Session, batch string, tasks []academic.JWXKAutomationTask) error {
	round, now, key, err := api.pendingRoundReport(ctx, session, batch)
	if err != nil || key == "" || now.Before(round.end) {
		return err
	}
	// 给正在收尾的任务一次核验机会。学校暂不可达时仍按已有记录汇报，标明待核验。
	if now.Sub(round.end) < time.Minute {
		for _, task := range tasks {
			if round.matchesTask(task) && (task.Desired == "running" && task.Execution["round_ended"] != true || task.Execution["state"] == "running") {
				return nil
			}
		}
	}
	message, err := api.jwxkRoundReport(ctx, session, round, batch, tasks)
	if err != nil || len(message.Context) == 0 {
		return err
	}
	_, err = api.queueMail(ctx, session, "course_selection", key, message)
	return err
}

// 队列可能跨越重启、改期或任务撤销。发送前按最新任务重建内容，不请求学校接口。
func (api *API) prepareRoundReport(ctx context.Context, entry store.MailEntry, message *notifications.MailMessage) (bool, error) {
	batch := message.Context["batch_code"]
	round, now, key, err := api.roundReportWindow(ctx, entry.Session, batch)
	if err != nil || key == "" || key != entry.Dedupe || now.Before(round.end) {
		return false, err
	}
	documents, err := api.database.ListDocuments(ctx, entry.Session, jwxkAutomationTaskNamespace)
	if err != nil {
		return false, err
	}
	var tasks []academic.JWXKAutomationTask
	for _, doc := range documents {
		var task academic.JWXKAutomationTask
		if json.Unmarshal(doc.Payload, &task) == nil && task.Batch == batch && roundReportParticipant(task) {
			tasks = append(tasks, task)
		}
	}
	*message, err = api.jwxkRoundReport(ctx, entry.Session, round, batch, tasks)
	return message.Valid(), err
}

func weightGroupProgress(group academic.JWXKPlanGroup, result map[string]any) string {
	if group.TargetMode == "credits" {
		if result["credits_unknown"] == true {
			return fmt.Sprintf("已核实 %g / %g 学分，部分学分待核验", academic.Number(result["selected_credits"]), group.TargetCredits)
		}
		if result["selected_credits"] != nil {
			return fmt.Sprintf("已选或已投 %g / %g 学分", academic.Number(result["selected_credits"]), group.TargetCredits)
		}
		return fmt.Sprintf("目标 %g 学分", group.TargetCredits)
	}
	target := group.Target
	if group.TargetMode == "all" {
		target = int(academic.Number(result["target_count"]))
		if target <= 0 {
			return "全选"
		}
	}
	if result["success_count"] == nil {
		return fmt.Sprintf("目标 %d 门", target)
	}
	return fmt.Sprintf("已选或已投 %.0f / %d 门", academic.Number(result["success_count"]), target)
}

// 收尾名单优先。提前暂停或暂时无法收尾时，只展示本组实际核验过的结果。
func roundWeightCourses(task academic.JWXKAutomationTask, group string, result map[string]any) []mailRow {
	var rows []mailRow
	if result["confirmed_records"] != nil {
		for _, rec := range jwxkArchiveRows(result["confirmed_records"]) {
			row := weightMailRow(task, rec)
			if name := academic.Text(rec["course_name"]); name != "" && row.Heading == academic.Text(rec["course_code"]) {
				row.Heading = name
			}
			if rec["already_selected"] != true && academic.Number(rec["verified_weight"]) <= 0 {
				row.Value = "已投志愿"
			}
			rows = append(rows, row)
		}
		return rows
	}
	for _, rec := range jwxkArchiveRows(task.WeightStatus["recommendation"]) {
		if rec["verified_weight"] == nil && rec["already_selected"] != true && !(rec["action"] == "keep" && rec["current_weight"] != nil) {
			continue
		}
		for _, item := range task.Items {
			if item["plan_group_id"] == group && item["class_id"] == rec["class_id"] {
				rows = append(rows, weightMailRow(task, rec))
				break
			}
		}
	}
	return rows
}

func (api *API) jwxkRoundReport(ctx context.Context, session store.Session, round jwxkRoundWindow, batch string, tasks []academic.JWXKAutomationTask) (notifications.MailMessage, error) {
	content := mailContent{Category: "选课提醒", Title: "轮次结束信息汇报", Note: "按各任务最近核验的结果汇总，手动变更请以学校已选名单为准。"}
	var pinned map[string]int
	if round.mode == "04" {
		app, err := api.readWeightApplication(ctx, session, batch)
		if err != nil {
			return notifications.MailMessage{}, err
		}
		if app.Term == "" || app.Term == round.term {
			pinned = app.Pinned
		}
	}
	name := round.name
	if name == "" {
		name = round.term + " 选课"
	}
	count, completed, pending := 0, 0, 0
	for _, task := range tasks {
		if !round.matchesTask(task) {
			continue
		}
		count++
		state := "未达标"
		switch {
		case task.HasPendingOperation() || task.Status == "needs_review" || task.Desired == "running" || task.Execution["state"] == "running":
			state = "待核验"
			pending++
		case task.Status == "success":
			state = "已达标"
			completed++
		case task.Status == "paused":
			state = "已暂停"
		}
		row := mailRow{Heading: task.Name, Value: state, Caption: mailTime(academic.Text(task.Execution["last_completed_at"]))}
		if row.Caption != "" {
			row.Caption = "最近核验 · " + row.Caption
		}
		content.Rows = append(content.Rows, row)
		if task.Type == "weight_strategy" {
			content.Note = "已投志愿仍需等待学校录取，最终结果请查看学校已选名单。"
			task.JWXKSavedPlan = task.WeightPlan()
		}
		for _, group := range task.Groups {
			result := academic.Object(task.GroupResults[group.ID])
			progress := mailRow{Role: "group", Heading: group.Name}
			if task.Type == "weight_strategy" {
				for _, record := range jwxkArchiveRows(result["confirmed_records"]) {
					delete(pinned, academic.Text(record["class_id"]))
				}
				progress.Value = weightGroupProgress(group, result)
				content.Rows = append(content.Rows, progress)
				content.Rows = append(content.Rows, roundWeightCourses(task, group.ID, result)...)
			} else {
				progress.Value = fmt.Sprintf("已确认 %.0f / %d 门", academic.Number(result["success_count"]), group.Target)
				if group.Target > 0 {
					progress.Progress = min(100, 100*int(academic.Number(result["success_count"]))/group.Target)
				}
				content.Rows = append(content.Rows, progress)
				content.Rows = append(content.Rows, grabConfirmedCourses(task, group.ID)...)
			}
		}
		for _, group := range task.SwapGroups {
			content.Rows = append(content.Rows, swapMailRow(task, group))
		}
	}
	if count == 0 && len(pinned) == 0 {
		return notifications.MailMessage{}, nil
	}
	content.Subtitle = name
	content.Deadline = "轮次截止 " + shortMailTime(round.end)
	if count > 0 {
		content.Summary = fmt.Sprintf("%d 个任务，%d 个达标", count, completed)
	}
	if pending > 0 {
		content.Summary += fmt.Sprintf(" · %d 个待核验", pending)
		content.Note = "请在「已选结果」核对待核验项。"
		if round.mode == "04" {
			content.Note += "已投志愿还需等待学校录取。"
		}
	}
	if len(pinned) > 0 {
		labels := api.pinnedLabels(ctx, session, batch)
		var classes []string
		for class := range pinned {
			classes = append(classes, class)
		}
		sort.Strings(classes)
		for _, class := range classes {
			label := labels[class]
			if label == "" {
				label = "教学班 " + class
			}
			content.Rows = append(content.Rows, mailRow{Heading: label, Value: fmt.Sprintf("本地固定 %d 点", pinned[class])})
		}
		content.Note = "固定值来自你的设置。请在「已选结果」核对实际投点和录取情况。"
	}
	return content.render("[NEU 教务工具箱] 轮次结束 · "+name, map[string]string{"batch_code": batch, "event": "round_report"}), nil
}
