package application

import (
	"html/template"
	"strings"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/notifications"
)

// 成绩、登录恢复、选课和系统邮件共用信头、内容行与页脚。
// 所有布局均使用内联样式，无外部图片、脚本或追踪资源。
func mailMeasures(row mailRow) []notifications.MailMeasure {
	if len(row.Measures) > 0 {
		return row.Measures
	}
	if row.Role == "score" {
		return nil
	}
	var values []notifications.MailMeasure
	for _, text := range []string{row.Compare, row.Value, row.Proposal, row.Highlight} {
		label, number, found := strings.Cut(text, " ")
		if found && (strings.HasSuffix(number, " 点") || strings.HasSuffix(number, "%")) {
			values = append(values, notifications.MailMeasure{Label: label, Number: number})
		}
	}
	return values
}

// 第一段承载标题与操作，第二段承载业务明细。投递时把一次性登录入口插入第一段末尾。
const mailDetails = "</tbody><tbody>"

const mailMasthead = `<div lang="zh-CN" style="background:#f3f5f8;padding:18px 8px;color:#192637;font:15px/1.6 -apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;word-break:break-word;overflow-wrap:anywhere">
<table role="presentation" align="center" width="100%" cellpadding="0" cellspacing="0" style="max-width:592px;table-layout:fixed;margin:auto;background:#fff;border-radius:12px;overflow:hidden;border:1px solid #e5e9f0">
<tbody>
<tr><td style="padding:22px 6% 24px;border-radius:12px 12px 0 0;background-color:#f8fbff;background-image:radial-gradient(ellipse 195px 210px at 101% -22%,transparent 51%,#e0eafa 51.4%,transparent 52%,transparent 57%,#dce8fa 57.4%,transparent 58%,transparent 63%,#dce8fa 63.4%,transparent 64%,transparent 69%,#e0eafa 69.4%,transparent 70%,transparent 75%,#e3ecfa 75.4%,transparent 76%,transparent 81%,#e8effb 81.4%,transparent 82%,transparent 87%,#edf3fc 87.4%,transparent 88%),linear-gradient(112deg,#ffffff 12%,#f0f6ff 100%)">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
<td style="width:48px"><span style="display:inline-block;font:800 12px/20px Arial,sans-serif;letter-spacing:.3px;border:1px solid #3263db;border-bottom:3px solid #efae36;border-radius:5px;padding:0 4px;color:#275aca;background:#fff">NEU</span></td>
<td style="font-size:14px;font-weight:650;letter-spacing:.4px;white-space:nowrap">教务工具箱</td>
<td align="right" style="padding-left:6px;font-size:13px;font-weight:500;letter-spacing:.4px;color:#415b81;text-wrap:balance">{{.Category}}</td>
</tr></table>
<h1 style="margin:25px 0 0;font-size:24px;line-height:1.35;font-weight:700;letter-spacing:-.4px;color:#10243e;text-wrap:balance">{{.Title}}</h1>
{{if or .Subtitle .Deadline}}<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:9px;font-size:13px;color:#566b83"><tr>
<td style="text-wrap:balance">{{.Subtitle}}</td>{{if .Deadline}}<td align="right" style="padding-left:8px;white-space:nowrap;font-variant-numeric:tabular-nums">{{.Deadline}}</td>{{end}}
</tr></table>{{end}}
</td></tr>
{{if .Action}}<tr><td style="padding:21px 6% 18px;font-size:15px;line-height:1.75"><div style="border-left:3px solid #e4a241;padding-left:13px">{{.Action}}</div></td></tr>{{end}}
` + mailDetails + `
{{if .Summary}}<tr><td style="padding:18px 6%;font-size:14px;font-weight:600;color:#304563">
{{.Summary}}{{if and (gt .Progress 0) (lt .Progress 100)}}{{template "meter" .Progress}}{{end}}
</td></tr>{{end}}`

const mailFigure = `{{define "meter"}}<div style="margin-top:11px;height:4px;background:#e8edf5;border-radius:4px;overflow:hidden"><div style="background:#366ae4;height:4px;width:{{.}}%;border-radius:4px"></div></div>{{end}}
{{define "figures"}}<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:19px 0 3px;table-layout:fixed"><tr>
{{range $i, $v := .}}<td align="{{if not $i}}left{{else if eq $i (last $)}}right{{else}}center{{end}}" style="{{if $i}}border-left:1px solid #e5eaf2;{{end}}padding:0 2px" aria-label="{{.Label}} {{.Number}}">
<div style="font:650 {{if gt (len .Number) 9}}16{{else}}23{{end}}px/1.25 -apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;font-variant-numeric:tabular-nums;color:{{if eq $i (last $)}}#1857c7{{else}}#182d47{{end}}">{{number .Number}}{{if points .Number}}<span style="font-size:13px;font-weight:500"> 点</span>{{end}}</div>
<div style="margin-top:4px;font-size:13px;color:#5a6c84">{{.Label}}</div></td>{{end}}</tr></table>{{end}}`

const mailRows = `{{range .Rows}}
{{if eq .Role "progress"}}<tr><td style="padding:0 6% 18px;font-size:14px;color:#566981">{{.Heading}}</td></tr>
{{else if eq .Role "group"}}<tr><td style="padding:21px 6% 22px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
<td style="font-size:16px;font-weight:650">{{.Heading}}</td>
<td align="right" style="padding-left:8px;font-size:14px;color:#204e99;font-weight:600;text-wrap:balance">{{.Value}}{{if .Caption}}<span style="display:inline-block;font-weight:400;color:#586e88"> · {{.Caption}}</span>{{end}}</td>
</tr></table>{{if .Progress}}{{template "meter" .Progress}}{{end}}</td></tr>
{{else}}<tr><td style="padding:0 6%"><div style="padding:20px 0;border-top:1px solid #e6eaf0">
{{$data := measures .}}{{$course := or (eq .Role "checking") (eq .Role "confirmed")}}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
<td style="font-weight:650;font-size:17px;line-height:1.5;color:#142941">{{if $course}}{{splitName .Heading}}{{else}}{{.Heading}}{{end}}</td>
{{if .Status}}<td align="right" style="width:35%;padding-left:4px;font-weight:500;font-size:13px;line-height:1.4;color:{{if .Warning}}#ac530d{{else}}#03765b{{end}}"><span style="font-size:10px;vertical-align:1px">●</span> {{.Status}}</td>
{{else if eq .Role "confirmed"}}<td align="right" style="width:78px;color:#0b7766;font-size:14px;font-weight:600">{{if .Value}}{{.Value}}{{else}}已选中{{end}}</td>
{{else if eq .Role "score"}}<td align="right" style="width:38%;padding-left:8px;font-size:21px;font-weight:650;line-height:1.3;color:#1857c7">{{.Value}}</td>
{{else if and .Value (not (points .Value))}}<td align="right" style="color:#2859a3;font-weight:600;font-size:14px;padding-left:8px;width:42%">{{.Value}}</td>
{{else if eq .Role "checking"}}<td align="right" style="width:80px;color:#586e8b;font-size:13px">最近检查</td>{{end}}
</tr></table>
{{if .Caption}}<div style="font-size:13px;color:#617389;margin-top:3px">{{.Caption}}</div>{{end}}
{{if $course}}{{with splitTeacher .Heading}}<div style="font-size:13px;color:#617389;margin-top:3px">{{.}}</div>{{end}}{{end}}
{{if and .Status .Value (not (points .Value))}}<div style="margin-top:6px;font-size:14px;font-weight:600">{{.Value}}</div>{{end}}
{{if eq (len $data) 1}}{{with index $data 0}}<div style="font-size:14px;margin-top:7px;color:#425b79">{{.Label}} {{.Number}}</div>{{end}}
{{else if $data}}{{template "figures" $data}}{{end}}
{{if and .Highlight (not (percent .Highlight))}}<div style="margin-top:8px;font-size:14px;color:#526682">{{.Highlight}}</div>{{end}}
{{with .Market}}<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:13px;color:#566980;margin-top:16px;line-height:1.6;border-top:1px dashed #e2e8f0">
<tr aria-label="{{.Total}}"><td style="padding-top:12px">{{.Label}}</td><td align="right" style="padding-top:12px;color:#1c3656;font-size:14px;font-weight:600">{{.Counts}}</td></tr>
{{if and .Difference (ne .Difference "刚好满额")}}<tr><td style="padding-top:6px">{{.Difference}}</td><td align="right" style="padding-top:6px">{{.Threshold}}</td></tr>{{end}}
</table>{{end}}
{{range .Lines}}<div style="margin-top:7px;line-height:1.65;font-size:14px;color:#475f78">{{.}}</div>{{end}}
</div></td></tr>{{end}}{{end}}`

const mailFooter = `{{if .Note}}<tr><td style="padding:0 6%"><div style="padding:17px 0;border-top:1px solid #e6eaf0;font-size:14px;line-height:1.7;color:#415a76;white-space:pre-line">{{.Note}}</div></td></tr>{{end}}
{{if .Checked}}` + mailChecked + `　{{.Checked}}（北京时间）</td></tr>{{end}}
</tbody>` + mailEnd

var mailTemplate = template.Must(template.New("mail").Funcs(template.FuncMap{
	"measures":     mailMeasures,
	"last":         func(values []notifications.MailMeasure) int { return len(values) - 1 },
	"points":       func(text string) bool { return strings.HasSuffix(text, " 点") },
	"number":       func(text string) string { return strings.TrimSuffix(text, " 点") },
	"percent":      func(text string) bool { return strings.HasSuffix(text, "%") },
	"splitName":    func(text string) string { name, _, _ := strings.Cut(text, " · "); return name },
	"splitTeacher": func(text string) string { _, detail, _ := strings.Cut(text, " · "); return detail },
}).Parse(mailFigure + mailMasthead + mailRows + mailFooter))
