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
	weight := academic.Text(rec["weight"])
	switch {
	case rec["selected_elsewhere"] == true:
		row.Value = "同课号已选"
	case rec["already_selected"] == true:
		row.Value = "已选中"
	case rec["verified_weight"] != nil:
		row.Value = "已投 " + academic.Text(rec["verified_weight"]) + " 点"
		if academic.Number(rec["verified_weight"]) == 0 {
			row.Value = "已撤回"
		}
	case rec["withdraw_only"] == true:
		row.Value = "仅撤回"
	case rec["action"] == "switch":
		row.Value = "换班投 " + weight + " 点"
	case rec["action"] == "keep":
		row.Value = "保持 " + weight + " 点"
	case academic.Number(rec["weight"]) > 0:
		row.Value = "建议 " + weight + " 点"
	default:
		row.Value = "本次不投"
	}
	if rec["current_weight"] != nil && rec["action"] != "keep" {
		old := "计算时已投 " + academic.Text(rec["current_weight"]) + " 点"
		if rec["reapply_required"] == true && rec["verified_weight"] == nil {
			old += "，须先撤回原志愿"
		}
		row.Lines = append(row.Lines, old)
	}
	if rec["current_participant_count"] != nil && rec["current_capacity"] != nil {
		row.Lines = append(row.Lines, "已投注人数 "+academic.Text(rec["current_participant_count"])+" / 可选容量 "+academic.Text(rec["current_capacity"]))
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

func jwxkTaskMail(task academic.JWXKAutomationTask, event, subject string) notifications.MailMessage {
	if task.Type == "weight_strategy" {
		task.JWXKSavedPlan = task.WeightPlan()
	}
	content := newJWXKMailContent(task, subject)
	content.Note = task.Message
	switch event {
	case "strategy":
		content.Title = "投权建议已更新"
		if task.WeightStatus["budget"] != nil {
			content.Subtitle += fmt.Sprintf(" · 建议使用 %.0f / %.0f 点", academic.Number(task.WeightStatus["used"]), academic.Number(task.WeightStatus["budget"]))
		}
		content.Checked = mailTime(academic.Text(task.WeightStatus["last_calculated_at"]))
	case "round_start":
		content.Note = "可在「自动任务」查看本轮进度。"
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
		} else {
			for _, rec := range jwxkArchiveRows(task.WeightStatus["recommendation"]) {
				for _, item := range task.Items {
					if item["plan_group_id"] == group.ID && item["class_id"] == rec["class_id"] {
						course := weightMailRow(task, rec)
						course.Caption = row.Heading
						row.Heading = ""
						content.Rows = append(content.Rows, course)
						break
					}
				}
			}
		}
		if row.Heading != "" || len(row.Lines) > 0 {
			content.Rows = append(content.Rows, row)
		}
	}
	if event == "strategy" {
		content.Note = strings.TrimSpace(content.Note + " 投权建议仅供参考，最终录取以学校为准。")
	}
	return content.message(task, event, subject)
}
