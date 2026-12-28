package application

import (
	"fmt"
	"slices"
	"strings"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/notifications"
)

func (content mailContent) message(task academic.JWXKAutomationTask, event, subject string) notifications.MailMessage {
	return content.render("[NEU 教务工具箱] "+subject, map[string]string{"batch_code": task.Batch, "task_id": task.ID, "event": event})
}

func newJWXKMailContent(task academic.JWXKAutomationTask, title string) mailContent {
	round := academic.Text(task.Execution["batch_name"])
	if round == "" {
		round = task.Term
	}
	return mailContent{Category: "选课提醒", Title: title, Subtitle: round, Checked: mailTime(academic.Text(task.Execution["last_completed_at"]))}
}

func weightMailRow(task academic.JWXKAutomationTask, rec map[string]any) mailRow {
	row := mailRow{Heading: grabCourseLabel(task, academic.Text(rec["class_id"]), academic.Text(rec["course_code"]))}
	switch {
	case rec["selected_elsewhere"] == true:
		row.Value = "同课号已选"
	case rec["already_selected"] == true:
		row.Value = "已选中"
	case rec["verified_weight"] != nil:
		points := academic.Number(rec["verified_weight"])
		row.Value = fmt.Sprintf("已投 %.0f 点", points)
		if points == 0 {
			row.Value = "已撤回"
			if rec["reapply_required"] == true && rec["withdraw_only"] != true {
				row.Value = "原志愿已撤回，重投待核验"
			}
		} else if rec["action"] == "switch" {
			row.Value = fmt.Sprintf("已换班投 %.0f 点", points)
		}
	case rec["action"] == "keep" && rec["current_weight"] != nil:
		row.Value = "已投 " + academic.Text(rec["current_weight"]) + " 点"
	default:
		row.Value = "待核验"
	}
	if rec["current_weight"] != nil && rec["action"] != "keep" && rec["verified_weight"] != nil {
		old := "原投 " + academic.Text(rec["current_weight"]) + " 点"
		if rec["action"] == "switch" {
			old += " · " + grabCourseLabel(task, academic.Text(rec["current_class_id"]), academic.Text(rec["course_code"]))
		}
		row.Lines = append(row.Lines, old)
	}
	if rec["current_participant_count"] != nil && rec["current_capacity"] != nil {
		row.Lines = append(row.Lines, "测算时投权 "+academic.Text(rec["current_participant_count"])+" 人 / 可选 "+academic.Text(rec["current_capacity"])+" 人")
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
		content.Checked = mailTime(academic.Text(task.WeightStatus["last_adjusted_at"]))
		content.Note = "学校已确认本次变动，无需重复投权。录取结果请在「已选结果」查看。"
	case "weight_attention":
		if task.Execution["stage_code"] == "confirm_notice" && task.Desired == "running" {
			content.Note = "请进入本轮阅读并确认须知，任务会在下次检查时继续。"
			return content.message(task, event, subject)
		}
		content.Rows = append(content.Rows, mailRow{Heading: task.Message})
		content.Note = "请在「已选结果」核对点数，再到「自动任务」处理未完成的投权。"
	case "round_end":
		content.Note = task.Message
	}
	seen := map[string]bool{}
	for _, group := range task.Groups {
		if event == "round_end" {
			result := academic.Object(task.GroupResults[group.ID])
			content.Rows = append(content.Rows, mailRow{Heading: group.Name})
			content.Rows = append(content.Rows, roundWeightCourses(task, group.ID, result)...)
			continue
		}
		caption := group.Name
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
					row.Caption = caption
					content.Rows = append(content.Rows, row)
					caption = ""
					seen[class] = true
					break
				}
			}
		}
	}
	if event == "strategy" {
		subject = fmt.Sprintf("自动投权已确认 · %d 门变动", len(seen))
		content.Title = subject
	}
	return content.message(task, event, subject)
}

func jwxkTaskMail(task academic.JWXKAutomationTask, event, subject string) notifications.MailMessage {
	if task.Type == "weight_strategy" && (event == "strategy" || event == "weight_attention" || event == "round_end") {
		task.JWXKSavedPlan = task.WeightPlan()
		return weightTaskMail(task, event, subject)
	}
	content := newJWXKMailContent(task, subject)
	content.Note = task.Message
	switch event {
	case "round_start":
		content.Note = "可在「自动任务」查看本轮进度。"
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
		content.Note = "请打开自动任务核对官方选退结果，再决定是否继续。"
	case "overdue":
		content.Note = "可以在本组增加备选班，或调整意愿顺序。"
	case "auth":
		content.Title = "请恢复选课系统登录"
		content.Note = jwxkLoginAction(task) + "恢复后会先核验已有操作。"
		if task.Name != "" {
			content.Rows = []mailRow{{Heading: task.Name}}
		}
		return content.message(task, event, subject)
	}
	if task.Message != "" && task.Message != content.Note && (event == "attention" || event == "overdue") {
		content.Rows = append(content.Rows, mailRow{Heading: task.Message})
	}
	for _, group := range task.SwapGroups {
		state := academic.Object(task.SwapResults[group.ID])
		row := mailRow{Heading: grabCourseLabel(task, group.Target.Class, group.Target.Course)}
		if text := academic.Text(state["message"]); text != "" && text != content.Note {
			row.Lines = append(row.Lines, text)
		}
		for _, drop := range group.Drop {
			row.Lines = append(row.Lines, "指定退课 · "+drop.Name+"（"+drop.Course+"）")
		}
		content.Rows = append(content.Rows, row)
	}
	for _, group := range task.Groups {
		state := academic.Object(task.GroupResults[group.ID])
		row := mailRow{Heading: group.Name}
		if task.Type == "selection" {
			count := int(academic.Number(state["success_count"]))
			row.Heading += fmt.Sprintf(" · 已确认 %d / %d 门", count, group.Target)
			if count < group.Target {
				row.Heading += fmt.Sprintf("，还差 %d 门", group.Target-count)
			}
			courses := grabConfirmedCourses(task, group.ID)
			if len(courses) > 0 {
				courses[0].Caption = row.Heading
				content.Rows = append(content.Rows, courses...)
				row = mailRow{}
			}
			if state["status"] != "success" {
				if class := academic.Text(state["current_class_id"]); class != "" && !slices.Contains(jwxkMailStrings(state["confirmed_class_ids"]), class) {
					row.Lines = append(row.Lines, "最近检查 · "+grabCourseLabel(task, class, academic.Text(state["current_course_code"])))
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
