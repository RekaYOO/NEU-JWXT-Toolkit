package application

import (
	"html/template"
	"strings"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/notifications"
)

// 通知、纯文本邮件和 HTML 共用同一份业务字段。链接只在实际投递前插入。
type mailContent struct {
	Category, Title, Subtitle, Checked, Note string
	Rows                                     []mailRow
}

type mailRow struct {
	Caption, Heading, Value string
	Lines                   []string
}

const mailChecked = `<tr><td style="border-top:1px solid #e4eaf2;padding:13px 6%;color:#60738d;font-size:13px">最近核验`
const mailEnd = "</table></div>"

var mailTemplate = template.Must(template.New("mail").Parse(`<div lang="zh-CN" style="background:#f1f4f8;padding:18px 8px;color:#192941;font:15px/1.6 -apple-system,'Segoe UI','Microsoft YaHei',sans-serif;word-break:break-word;overflow-wrap:anywhere">
<table role="presentation" align="center" width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;max-width:580px;table-layout:fixed;border-radius:14px;border:1px solid #dfe6ef;margin:auto">
<tr><td style="padding:22px 6% 20px">
<div style="font-size:13px;font-weight:600;color:#466180"><span style="color:#2058c7;font-weight:800;letter-spacing:1px">NEU</span> 教务工具箱<span style="color:#8696ac">　/　</span>{{.Category}}</div>
<h1 style="font-size:23px;line-height:1.4;margin:18px 0 0">{{.Title}}</h1>
{{if .Subtitle}}<div style="font-size:14px;color:#536783;margin-top:6px">{{.Subtitle}}</div>{{end}}</td></tr>
{{range .Rows}}<tr><td style="padding:0 6%"><div style="border-top:1px solid #e4eaf2;padding:15px 0">
{{if .Caption}}<div style="color:#2357b7;font-size:13px;font-weight:600;margin-bottom:5px">{{.Caption}}</div>{{end}}
{{if .Value}}<strong style="float:right;padding-left:10px;font-size:17px;color:#194fad">{{.Value}}</strong>{{end}}
{{if .Heading}}<div style="font-size:16px;line-height:1.55;font-weight:650">{{.Heading}}</div>{{end}}
{{range .Lines}}<div style="clear:both;font-size:14px;color:#475d78;margin-top:4px">{{.}}</div>{{end}}
</div></td></tr>{{end}}
{{if .Note}}<tr><td style="padding:4px 6% 20px"><div style="border-left:3px solid #8eafe9;padding:10px 14px;background:#f2f6fe;color:#334f78;font-size:14px">{{.Note}}</div></td></tr>{{end}}
{{if .Checked}}` + mailChecked + `　{{.Checked}}（北京时间）</td></tr>{{end}}
` + mailEnd))

func mailTime(value string) string {
	checked, err := time.Parse(time.RFC3339Nano, value)
	if err != nil {
		return ""
	}
	return checked.In(time.FixedZone("Asia/Shanghai", 8*3600)).Format("2006-01-02 15:04:05")
}

func (content mailContent) render(subject string, fields map[string]string) notifications.MailMessage {
	lines := []string{content.Title}
	if content.Subtitle != "" {
		lines = append(lines, content.Subtitle)
	}
	for _, row := range content.Rows {
		lines = append(lines, "")
		if row.Caption != "" {
			lines = append(lines, row.Caption)
		}
		if row.Heading != "" || row.Value != "" {
			lines = append(lines, strings.TrimSpace(row.Heading+"  "+row.Value))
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
	return mail
}

func systemTestMail() notifications.MailMessage {
	content := mailContent{Category: "系统设置", Title: "邮件通道测试成功", Subtitle: "这封测试邮件由你在工具箱中手动发起。", Rows: []mailRow{{Heading: "收发配置可用", Lines: []string{"在成绩追踪或选课轮次中开启通知后，提醒会发到这个邮箱。"}}}}
	return content.render("[NEU 教务工具箱] 系统邮件配置测试", nil)
}

var recoveryAction = template.Must(template.New("recovery").Parse(`<tr><td style="padding:4px 6% 24px">
<a style="display:block;background:#2059ca;text-align:center;color:#fff;font-size:16px;font-weight:600;text-decoration:none;padding:11px 8px;border-radius:8px" href="{{.Link}}">{{.Label}}</a>
<div style="margin-top:12px;color:#536783;font-size:13px;text-align:center">一次性链接 · 请勿转发<br>北京时间 {{.Expiry}} 前有效</div></td></tr>`))

func insertRecoveryButton(message *notifications.MailMessage, link, expiry, label string) bool {
	content, ok := strings.CutSuffix(message.HTML, mailEnd)
	if !ok {
		return false
	}
	var action strings.Builder
	if err := recoveryAction.Execute(&action, struct{ Link, Expiry, Label string }{link, expiry, label}); err != nil {
		return false
	}
	// 新邮件在核验时间上方显示操作，已入队的旧模板也可追加到表尾。
	if index := strings.LastIndex(content, mailChecked); index >= 0 {
		content = content[:index] + action.String() + content[index:]
	} else {
		content += action.String()
	}
	message.HTML = content + mailEnd
	return true
}
