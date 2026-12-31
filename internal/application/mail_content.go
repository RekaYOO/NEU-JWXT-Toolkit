package application

import (
	"html/template"
	"strings"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/notifications"
)

// 通知、纯文本邮件和 HTML 共用同一份业务字段。链接只在实际投递前插入。
type mailContent notifications.MailContent
type mailRow = notifications.MailRow

const mailChecked = `<tr><td style="background:#f8fafd;padding:14px 6%;font-size:12px;color:#627187;border-radius:0 0 12px 12px">最近核验`
const mailEnd = "</table></div>"

func mailTime(value string) string {
	checked, err := time.Parse(time.RFC3339Nano, value)
	if err != nil {
		return ""
	}
	return checked.In(time.FixedZone("Asia/Shanghai", 8*3600)).Format("2006-01-02 15:04:05")
}

func (content mailContent) render(subject string, fields map[string]string) notifications.MailMessage {
	lines := []string{content.Title}
	if content.Subtitle != "" || content.Deadline != "" {
		lines = append(lines, mailCaption(content.Subtitle, content.Deadline))
	}
	if content.Summary != "" {
		lines = append(lines, content.Summary)
	}
	if content.Action != "" {
		lines = append(lines, "", content.Action)
	}
	for _, row := range content.Rows {
		lines = append(lines, "")
		if row.Status != "" {
			lines = append(lines, row.Status)
		}
		if row.Caption != "" {
			lines = append(lines, row.Caption)
		}
		if row.Heading != "" || row.Value != "" {
			lines = append(lines, strings.TrimSpace(row.Heading+"  "+row.Value))
		}
		if row.Compare != "" {
			lines = append(lines, row.Compare)
		}
		if row.Proposal != "" {
			lines = append(lines, row.Proposal+"（待核验）")
		}
		if row.Highlight != "" {
			lines = append(lines, row.Highlight)
		}
		for _, value := range row.Measures {
			lines = append(lines, value.Label+"："+value.Number)
		}
		if row.Market != nil {
			lines = append(lines, mailCaption(row.Market.Total, row.Market.Difference))
			if row.Market.Threshold != "" {
				lines = append(lines, row.Market.Threshold)
			}
		}
		lines = append(lines, row.Lines...)
	}
	if content.Note != "" {
		lines = append(lines, "", content.Note)
	}
	if content.Checked != "" {
		lines = append(lines, "最近核验 "+content.Checked+"（北京时间）")
	}
	subject = strings.Join(strings.Fields(subject), " ")
	if title := []rune(subject); len(title) > 110 {
		subject = string(title[:110]) + "…"
	}
	mail := notifications.MailMessage{Subject: subject, Body: strings.Join(lines, "\n"), Context: fields}
	var rich strings.Builder
	if err := mailTemplate.Execute(&rich, content); err == nil && rich.Len()+len(mail.Body) <= 1024*1024 {
		mail.HTML = rich.String()
	}
	if fields["observation"] != "" && len(mail.Body)+len(mail.HTML) < 300*1024 {
		mail.Selection = (*notifications.MailContent)(&content)
	}
	return mail
}

func systemTestMail() notifications.MailMessage {
	content := mailContent{Category: "系统设置", Title: "邮件通道测试成功", Subtitle: "收件地址已通过本次发送测试", Note: "可以在成绩追踪或选课轮次中开启通知。启用后，提醒会发到这个邮箱。"}
	return content.render("[NEU 教务工具箱] 系统邮件配置测试", nil)
}

var recoveryAction = template.Must(template.New("recovery").Parse(`<tr><td style="padding:2px 6% 24px">
<a style="display:inline-block;background:#245bce;color:#fff;font-size:15px;font-weight:600;text-decoration:none;padding:10px 24px;border-radius:7px" href="{{.Link}}">{{.Label}}</a>
<div style="margin-top:16px;color:#60728a;font-size:13px;line-height:1.75">一次性链接，请勿转发。<br>有效期至北京时间 {{.Expiry}}</div></td></tr>`))

func insertRecoveryButton(message *notifications.MailMessage, link, expiry, label string) bool {
	content, ok := strings.CutSuffix(message.HTML, mailEnd)
	if !ok {
		return false
	}
	var action strings.Builder
	if err := recoveryAction.Execute(&action, struct{ Link, Expiry, Label string }{link, expiry, label}); err != nil {
		return false
	}
	// 旧队列中的模板没有分段，仍可在表尾插入恢复入口。
	index := strings.Index(content, mailDetails)
	if index < 0 {
		index = len(content)
	}
	message.HTML = content[:index] + action.String() + content[index:] + mailEnd
	return true
}
