package application

import (
	"fmt"
	"html/template"
	"slices"
	"strings"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/notifications"
)

// 同一份内容生成纯文本、移动端通知和邮件。HTML 使用邮件客户端支持的表格和内联样式。
type jwxkMailContent struct {
	Title, Round, Checked, Note string
	Rows                        []jwxkMailRow
}
type jwxkMailRow struct {
	Caption, Heading string
	Lines            []string
}

const jwxkMailEnd = "</table></div>"

var jwxkMailTemplate = template.Must(template.New("selection").Parse(`<div lang="zh-CN" style="background:#f3f6fa;padding:24px 12px;color:#1b2b44;font:15px/1.65 -apple-system,'Segoe UI','Microsoft YaHei',sans-serif;word-break:break-word">
<table role="presentation" align="center" width="100%" cellpadding="0" cellspacing="0" style="background:#fff;max-width:560px;border:1px solid #dfe6f0;border-radius:12px;margin:0 auto">
<tr><td style="padding:24px 24px 18px"><div style="font-size:13px;font-weight:600;color:#285ad4">NEU 教务工具箱</div>
<div style="font-size:24px;line-height:1.35;font-weight:700;margin:10px 0 6px">{{.Title}}</div>
<div style="font-size:14px;color:#536783">{{.Round}}</div></td></tr>
{{range .Rows}}<tr><td style="padding:0 24px"><div style="border-top:1px solid #e6ebf2;padding:16px 0">
{{if .Caption}}<div style="font-size:13px;color:#536783;margin-bottom:8px">{{.Caption}}</div>{{end}}
{{if .Heading}}<div style="font-size:17px;font-weight:600;margin-bottom:4px">{{.Heading}}</div>{{end}}
{{range .Lines}}<div style="color:#415670;margin-top:3px">{{.}}</div>{{end}}</div></td></tr>{{end}}
{{if .Note}}<tr><td style="padding:0 24px 22px;color:#335687;font-size:14px">{{.Note}}</td></tr>{{end}}
{{if .Checked}}<tr><td style="border-top:1px solid #e6ebf2;padding:13px 24px;color:#64758d;font-size:13px">最近核验　{{.Checked}}（北京时间）</td></tr>{{end}}
` + jwxkMailEnd))

// 恢复地址只在投递前可用，不能把带令牌的链接存进邮件队列。
func insertJWXKRecoveryButton(message *notifications.MailMessage, link, expiry string) bool {
	content, ok := strings.CutSuffix(message.HTML, jwxkMailEnd)
	if !ok {
		return false
	}
	message.HTML = content + `<tr><td style="padding:0 24px 24px">
<a style="display:inline-block;background:#285ad4;color:white;font-weight:600;text-decoration:none;padding:10px 20px;border-radius:6px" href="` + template.HTMLEscapeString(link) + `">恢复选课系统登录</a>
<div style="margin-top:12px;color:#536783;font-size:13px">一次性链接，有效期至北京时间 ` + template.HTMLEscapeString(expiry) + `。仅用于恢复登录，请勿转发。</div></td></tr>` + jwxkMailEnd
	return true
}

func (content jwxkMailContent) message(task academic.JWXKAutomationTask, event, subject string) notifications.MailMessage {
	lines := []string{content.Title, content.Round}
	for _, row := range content.Rows {
		lines = append(lines, "")
		if row.Caption != "" {
			lines = append(lines, row.Caption)
		}
		lines = append(lines, row.Heading)
		lines = append(lines, row.Lines...)
	}
	if content.Note != "" {
		lines = append(lines, "", content.Note)
	}
	if content.Checked != "" {
		lines = append(lines, "最近核验 "+content.Checked+"（北京时间）")
	}
	// 主题有 500 字节上限，完整的课程和教师名单保留在正文。
	if title := []rune(subject); len(title) > 110 {
		subject = string(title[:110]) + "…"
	}
	mail := notifications.MailMessage{Subject: "[NEU 教务工具箱] " + subject, Body: strings.Join(lines, "\n"), Context: map[string]string{"batch_code": task.Batch, "task_id": task.ID, "event": event}}
	var html strings.Builder
	if err := jwxkMailTemplate.Execute(&html, content); err == nil {
		mail.HTML = html.String()
	}
	return mail
}

func newJWXKMailContent(task academic.JWXKAutomationTask, title string) jwxkMailContent {
	content := jwxkMailContent{Title: title, Round: academic.Text(task.Execution["batch_name"])}
	if content.Round == "" {
		content.Round = task.Term
	}
	if checked, err := time.Parse(time.RFC3339Nano, academic.Text(task.Execution["last_completed_at"])); err == nil {
		content.Checked = checked.In(time.FixedZone("CST", 8*3600)).Format("2006-01-02 15:04:05")
	}
	return content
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
	content := newJWXKMailContent(task, subject)
	content.Note = task.Message
	switch event {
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
			content.Rows = []jwxkMailRow{{Heading: task.Name}}
		}
		return content.message(task, event, subject)
	}
	if task.Message != "" && task.Message != content.Note && (event == "attention" || event == "overdue") {
		content.Rows = append(content.Rows, jwxkMailRow{Heading: task.Message})
	}
	for _, group := range task.SwapGroups {
		state := academic.Object(task.SwapResults[group.ID])
		row := jwxkMailRow{Heading: grabCourseLabel(task, group.Target.Class, group.Target.Course)}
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
		row := jwxkMailRow{Heading: group.Name}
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
				row = jwxkMailRow{}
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
						row.Lines = append(row.Lines, fmt.Sprintf("%s · 建议 %.0f 点 · 已投注 %.0f / 可选容量 %.0f", grabCourseLabel(task, academic.Text(item["class_id"]), academic.Text(item["course_code"])), academic.Number(rec["weight"]), academic.Number(rec["current_participant_count"]), academic.Number(rec["current_capacity"])))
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
		content.Note += " 模型仅供参考，最终录取以学校为准。"
	}
	return content.message(task, event, subject)
}
