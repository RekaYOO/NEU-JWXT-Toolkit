package application

import (
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/notifications"
)

func (content mailContent) message(task academic.JWXKAutomationTask, event, subject string) notifications.MailMessage {
	fields := map[string]string{"term_code": task.Term, "batch_code": task.Batch, "task_id": task.ID, "event": event}
	if event == "attention" || event == "weight_attention" || event == "auth" {
		content.Action, content.Note = content.Note, ""
	}
	if event != "auth" && event != "round_report" && task.ID != "" && task.Revision > 0 {
		fields["observation"] = fmt.Sprintf("task/%s/%d", task.ID, task.Revision)
		fields["stage"] = academic.Text(task.Execution["stage_code"])
		if task.Type == "weight_strategy" {
			fields["calculation"] = academic.Text(task.WeightStatus["last_calculated_at"])
		}
	}
	return content.render("[NEU 教务工具箱] "+subject, fields)
}

func mailCaption(label, detail string) string {
	if label == "" {
		return detail
	}
	if detail == "" {
		return label
	}
	return label + " · " + detail
}

func shortMailTime(t time.Time) string {
	return t.In(time.FixedZone("Asia/Shanghai", 8*3600)).Format("01-02 15:04")
}

func newJWXKMailContent(task academic.JWXKAutomationTask, title string) mailContent {
	round := academic.Text(task.Execution["batch_name"])
	if round == "" {
		round = task.Term
	}
	end, err := academic.ParseJWXKTaskTime(academic.Text(task.Execution["round_end_at"]))
	if err != nil {
		end, _ = academic.ParseJWXKTaskTime(task.End)
	}
	content := mailContent{Category: "选课提醒", Title: title, Subtitle: round, Checked: mailTime(academic.Text(task.Execution["last_completed_at"]))}
	if !end.IsZero() {
		content.Deadline = "任务截止 " + shortMailTime(end)
	}
	return content
}

func nextWeightMailTime(task academic.JWXKAutomationTask) string {
	if task.Type != "weight_strategy" || task.Desired != "running" || task.WeightApplication != nil {
		return ""
	}
	for _, key := range []string{"scheduled_at", "next_rebalance_at"} {
		at, err := time.Parse(time.RFC3339Nano, academic.Text(task.WeightStatus[key]))
		if err == nil && at.After(time.Now()) {
			return "\n下次重算 · " + shortMailTime(at)
		}
	}
	return ""
}

func taskScopeRows(task academic.JWXKAutomationTask) []mailRow {
	rows := []mailRow{}
	for _, group := range task.Groups {
		rows = append(rows, mailRow{Heading: group.Name, Value: weightGroupProgress(group, nil)})
	}
	for _, group := range task.SwapGroups {
		rows = append(rows, swapMailRow(task, group))
	}
	if task.Name != "" {
		if len(rows) == 0 {
			return []mailRow{{Heading: task.Name}}
		}
		if rows[0].Caption == "" && rows[0].Heading != task.Name {
			rows[0].Caption = task.Name
		}
	}
	return rows
}

func grabMailSummary(state map[string]any) *notifications.MailMarket {
	snapshot := academic.Object(state["last_participant_snapshot"])
	count, countOK := mailMarketNumber(snapshot["selected_count"])
	capacity, capacityOK := mailMarketNumber(snapshot["capacity"])
	if !countOK || !capacityOK || capacity == 0 {
		return nil
	}
	return mailMarketSummary(count, capacity, false)
}

func swapMailRow(task academic.JWXKAutomationTask, group academic.JWXKSwapGroup) mailRow {
	state := academic.Object(task.SwapResults[group.ID])
	row := mailRow{Class: group.Target.Class, Caption: group.Name, Heading: grabCourseLabel(task, group.Target.Class, group.Target.Course), Value: "未确认换入"}
	if state["status"] == "success" {
		row.Role = "confirmed"
		row.Value = "已换入"
	} else {
		row.Market = grabMailSummary(state)
	}
	for _, drop := range group.Drop {
		label := "指定退课"
		if academic.Object(state["drop_states"])[drop.Class] == "confirmed" {
			label = "已确认退课"
		} else if task.PendingDrop != nil && task.PendingDrop.Class == drop.Class {
			label = "退课待核验"
		}
		row.Lines = append(row.Lines, label+" · "+drop.Name+"（"+drop.Course+"）")
	}
	return row
}

func weightMailRow(task academic.JWXKAutomationTask, rec map[string]any) mailRow {
	class, code := academic.Text(rec["class_id"]), academic.Text(rec["course_code"])
	name, details, _ := strings.Cut(grabCourseLabel(task, class, code), " · ")
	row := mailRow{Class: class, Heading: name, Caption: details}
	oldClass := academic.Text(rec["current_class_id"])
	old, hadBid := mailMarketNumber(rec["current_weight"])
	points, verified := mailMarketNumber(rec["verified_weight"])
	pending := academic.Object(task.WeightStatus["inflight"])
	switch {
	case rec["selected_elsewhere"] == true:
		row.Value = "同课号已选"
	case rec["already_selected"] == true:
		row.Value = "已选中"
	case pending != nil && (pending["class_id"] == class || oldClass != "" && pending["class_id"] == oldClass):
		row.Value = "待核验"
		points = 0
	case verified && points == 0:
		row.Value = "已撤回"
		if rec["reapply_required"] == true && rec["withdraw_only"] != true {
			row.Value = "原志愿已撤回，重投待核验"
		}
	case verified && rec["action"] == "switch":
		row.Value = fmt.Sprintf("已换班投 %.0f 点", points)
	case verified:
		row.Value = fmt.Sprintf("已投 %.0f 点", points)
	case rec["action"] == "keep" && hadBid && (oldClass == "" || oldClass == class):
		points = old
		row.Value = fmt.Sprintf("已投 %.0f 点", points)
	case task.Status == "needs_review":
		row.Value = "待核验"
	case hadBid && (oldClass == class || oldClass == "" && rec["action"] != "switch"):
		points = old
		row.Value = fmt.Sprintf("测算时已投 %.0f 点", points)
	case rec["action"] == "add" || rec["action"] == "out" || rec["action"] == "switch" || rec["action"] == "alternative":
		row.Value = "测算时未投"
	default:
		row.Value = "待核验"
	}
	if hadBid && rec["action"] != "keep" && (verified || points == 0) {
		row.Compare = fmt.Sprintf("原投 %.0f 点", old)
		if oldClass != "" && oldClass != class {
			row.Lines = append(row.Lines, "原班 · "+grabCourseLabel(task, oldClass, code))
		}
	}
	if rec["already_selected"] == true || rec["selected_elsewhere"] == true {
		return row
	}
	count, countOK := mailMarketNumber(rec["current_participant_count"])
	capacity, capacityOK := mailMarketNumber(rec["current_capacity"])
	model := weightMailModelFromTask(task.WeightStatus)
	if countOK && capacityOK {
		row.Market = mailMarketSummary(count, capacity, true)
		row.Highlight = model.estimate(points, count, capacity, rec)
	}
	if !verified || points == 0 && rec["reapply_required"] == true {
		if target, valid := mailMarketNumber(rec["weight"]); valid && target > 0 && target != points {
			line := fmt.Sprintf("计划投 %.0f 点（待核验）", target)
			if countOK && capacityOK && count >= capacity && task.Status != "needs_review" && pending == nil {
				if estimate := model.estimate(target, count, capacity, rec); estimate != "" {
					line += " · 按计划" + estimate
				}
			}
			if task.Status == "needs_review" || pending != nil {
				row.Proposal = fmt.Sprintf("计划投 %.0f 点", target)
			} else {
				row.Lines = append(row.Lines, line)
			}
		} else if rec["withdraw_only"] == true && !verified {
			row.Lines = append(row.Lines, "本次计划撤回，结果待核验")
		}
	}
	return row
}

func grabMeetingLabel(meeting map[string]any) string {
	parts := []string{}
	if weeks := academic.Text(meeting["week_text"]); weeks != "" && meeting["parse_status"] != "mismatch" {
		parts = append(parts, weeks)
	}
	day := int(academic.Number(meeting["weekday"]))
	if day >= 1 && day <= 7 {
		parts = append(parts, []string{"周一", "周二", "周三", "周四", "周五", "周六", "周日"}[day-1])
	}
	start, end := int(academic.Number(meeting["start_section"])), int(academic.Number(meeting["end_section"]))
	if start > 0 && end > start {
		parts = append(parts, fmt.Sprintf("第 %d–%d 节", start, end))
	} else if start > 0 {
		parts = append(parts, fmt.Sprintf("第 %d 节", start))
	}
	if location := academic.Text(meeting["location"]); location != "" {
		parts = append(parts, location)
	}
	return strings.Join(parts, " · ")
}

func weightTaskMail(task academic.JWXKAutomationTask, event, subject string) notifications.MailMessage {
	content := newJWXKMailContent(task, subject)
	switch event {
	case "strategy":
		content.Category = "投权回执"
		content.Checked = mailTime(academic.Text(task.WeightStatus["last_adjusted_at"]))
		used, usedOK := mailMarketNumber(task.WeightStatus["used"])
		budget, budgetOK := mailMarketNumber(task.WeightStatus["budget"])
		if usedOK && budgetOK && budget >= used {
			content.Summary = fmt.Sprintf("参与组共投 %.0f / %.0f 点，剩余 %.0f 点", used, budget, budget-used)
			if budget > 0 {
				content.Progress = int(100 * used / budget)
			}
		}
		content.Note = "录取结果公布后，请查看「已选结果」。"
		if next := nextWeightMailTime(task); next != "" {
			content.Note += next
		}
	case "weight_attention":
		if task.Execution["stage_code"] == "confirm_notice" && task.Desired == "running" {
			content.Rows = taskScopeRows(task)
			content.Note = "请进入本轮阅读并确认须知，任务会在下次检查时继续。"
			return content.message(task, event, subject)
		}
		if task.Message != "" {
			content.Rows = append(content.Rows, mailRow{Role: "progress", Heading: task.Message})
		}
		content.Note = "先在「已选结果」核对点数，再到「自动任务」处理未完成的投权。"
	case "round_end":
		content.Note = task.Message
	}
	seen := map[string]bool{}
	for _, group := range task.Groups {
		if event == "round_end" {
			result := academic.Object(task.GroupResults[group.ID])
			content.Rows = append(content.Rows, mailRow{Heading: group.Name, Value: weightGroupProgress(group, result)})
			content.Rows = append(content.Rows, roundWeightCourses(task, group.ID, result)...)
			continue
		}
		for _, rec := range jwxkArchiveRows(task.WeightStatus["recommendation"]) {
			class := academic.Text(rec["class_id"])
			if seen[class] || event == "strategy" && rec["verified_weight"] == nil {
				continue
			}
			switch rec["action"] {
			case "add", "change", "switch", "drop":
			default:
				continue
			}
			for _, item := range task.Items {
				if item["plan_group_id"] == group.ID && item["class_id"] == class {
					row := weightMailRow(task, rec)
					row.Caption = mailCaption(group.Name, row.Caption)
					content.Rows = append(content.Rows, row)
					seen[class] = true
					break
				}
			}
		}
	}
	if event == "strategy" {
		subject = fmt.Sprintf("自动投权已确认 · %d 门变动", len(seen))
		content.Title = fmt.Sprintf("已确认 %d 门投权调整", len(seen))
	} else if event == "weight_attention" && len(seen) == 0 {
		content.Rows = append(content.Rows, taskScopeRows(task)...)
	}
	return content.message(task, event, subject)
}

func jwxkTaskMail(task academic.JWXKAutomationTask, event, subject string) notifications.MailMessage {
	if task.Type == "weight_strategy" {
		task.JWXKSavedPlan = task.WeightPlan()
		if event == "strategy" || event == "weight_attention" || event == "round_end" {
			return weightTaskMail(task, event, subject)
		}
	}
	content := newJWXKMailContent(task, subject)
	content.Note = task.Message
	switch event {
	case "round_start":
		content.Rows = taskScopeRows(task)
		content.Note = "可在「自动任务」查看本轮进度。" + nextWeightMailTime(task)
		if task.Message != "" {
			content.Note = strings.TrimRight(task.Message, "。") + "。" + content.Note
		}
		return content.message(task, event, subject)
	case "result":
		content.Title = "已确认选中课程"
		if task.Status == "success" {
			content.Title = "选课成功"
			content.Note = "在「已选结果」中查看完整名单和最新课表。"
		}
		if task.Execution["stage_code"] == "watching_upgrade" {
			content.Title = "已选中保底课"
			content.Note = "意愿更高的课有空位且核验可选后，任务才会先退保底课再尝试选入。换课可能失去原名额，想保留保底课请暂停本组任务。"
		}
	case "attention":
		switch {
		case task.Status == "needs_review":
			content.Note = "任务已暂停。请在「已选结果」核对选退记录，再到「自动任务」决定是否继续。"
		case task.PendingSelection != nil || task.PendingDrop != nil:
			content.Note = "工具箱会继续核验。请先查看「已选结果」，避免重复提交。"
		case task.Execution["stage_code"] == "confirm_notice":
			content.Note = "请进入本轮阅读并确认须知，任务会在下次检查时继续。"
		case task.Execution["stage_code"] == "waiting_access":
			content.Note = "请进入选课系统核对本轮开放范围和账号资格。"
		default:
			content.Note = "请核对本模块已选门数和学分，在「自动任务」调整本组目标或候选课程。"
		}
	case "overdue":
		content.Note = "任务仍在运行。可以在本组增加备选班，或调整意愿顺序。"
		if task.Type == "vacancy_swap" {
			content.Note = "任务仍在追踪目标班空位。想保留原课时，请在「自动任务」暂停换课。"
		}
	case "auth":
		content.Title = "请恢复选课系统登录"
		content.Note = jwxkLoginAction(task) + "恢复后会先核验已有操作。"
		content.Rows = taskScopeRows(task)
		if task.HasPendingOperation() {
			content.Note += "请先核对「已选结果」，避免重复提交。"
		}
		return content.message(task, event, subject)
	}
	if task.Message != "" && task.Message != content.Note && task.Execution["stage_code"] != "confirm_notice" && (event == "attention" || event == "overdue") {
		content.Rows = append(content.Rows, mailRow{Role: "progress", Heading: task.Message})
	}
	for _, group := range task.SwapGroups {
		state := academic.Object(task.SwapResults[group.ID])
		row := swapMailRow(task, group)
		if text := academic.Text(state["message"]); text != "" && text != content.Note {
			row.Lines = append(row.Lines, text)
		}
		content.Rows = append(content.Rows, row)
	}
	for _, group := range task.Groups {
		state := academic.Object(task.GroupResults[group.ID])
		row := mailRow{Heading: group.Name}
		if task.Type == "selection" {
			count := int(academic.Number(state["success_count"]))
			row.Role, row.Value = "group", fmt.Sprintf("已确认 %d / %d 门", count, group.Target)
			if group.Target > 0 {
				row.Progress = min(100, 100*count/group.Target)
			}
			if count < group.Target {
				row.Caption = fmt.Sprintf("还差 %d 门", group.Target-count)
			}
			content.Rows = append(content.Rows, row)
			content.Rows = append(content.Rows, grabConfirmedCourses(task, group.ID)...)
			row = mailRow{}
			if state["status"] != "success" {
				if class := academic.Text(state["current_class_id"]); class != "" && !slices.Contains(jwxkMailStrings(state["confirmed_class_ids"]), class) {
					row.Class, row.Role = class, "checking"
					row.Heading = grabCourseLabel(task, class, academic.Text(state["current_course_code"]))
					row.Market = grabMailSummary(state)
				}
				if note := academic.Text(state["message"]); note != "" && note != task.Message {
					row.Lines = append(row.Lines, note)
				}
			}
		}
		if row.Heading != "" || len(row.Lines) > 0 {
			content.Rows = append(content.Rows, row)
		}
	}
	return content.message(task, event, subject)
}
