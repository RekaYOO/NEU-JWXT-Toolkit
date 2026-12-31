package application

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/notifications"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

func (api *API) trackingDetails(ctx context.Context, session store.Session, courses []academic.Score) map[string][]string {
	lines := map[string][]string{}
	for _, score := range courses {
		if ctx.Err() != nil {
			break
		}
		variant := scoreDetailVariant(score.Code, score.Term)
		result, err := api.resources.Submit(ctx, session, "score-details", variant, "tracking", true)
		if err != nil {
			lines[variant] = append(lines[variant], "查询失败，总成绩不受影响")
			continue
		}
		job, exists := api.resources.Job(session, academic.Text(result["job_id"]))
		if !exists {
			lines[variant] = append(lines[variant], "查询暂不可用，总成绩不受影响")
			continue
		}
		select {
		case <-job.done:
		case <-ctx.Done():
			return lines
		}
		job, _ = api.resources.Job(session, job.ID)
		if job.Status != "completed" {
			lines[variant] = append(lines[variant], "查询失败，总成绩不受影响")
			continue
		}
		entry, err := api.database.ReadCache(ctx, session, "score-details", variant)
		var detail map[string]any
		if err != nil || json.Unmarshal(entry.Payload, &detail) != nil || detail["source_score"] != score.Score || academic.Number(detail["source_gpa"]) != score.GPA {
			lines[variant] = append(lines[variant], "暂无匹配当前成绩的分项")
			continue
		}
		items, _ := detail["item_scores"].([]any)
		if len(items) == 0 {
			lines[variant] = append(lines[variant], "暂无分项")
			continue
		}
		for _, item := range items {
			row := academic.Object(item)
			lines[variant] = append(lines[variant], academic.Text(row["name"])+"："+academic.Text(row["value"]))
		}
	}
	return lines
}

func trackingLoginMail(activation string) notifications.MailMessage {
	content := mailContent{Category: "成绩追踪", Title: "请恢复教务登录", Subtitle: "成绩追踪已暂停，上次同步的成绩已保留。", Action: "登录后，系统会自动继续检查新成绩。"}
	return content.render("成绩追踪：教务登录需要恢复", map[string]string{"activation_id": activation, "event": "auth"})
}

func (api *API) notifyTrackingAuth(ctx context.Context, session store.Session, state map[string]any) error {
	activation := academic.Text(state["activation_id"])
	if activation == "" {
		return nil
	}
	signature := "healthy"
	var payload json.RawMessage
	if state["stage"] == "waiting_login" {
		config, err := api.readMailConfig(ctx, session)
		if err != nil || (api.mobile == nil && !config.Valid(true)) {
			return err
		}
		signature = "waiting_login"
		message := trackingLoginMail(activation)
		identifier, err := api.attachRecoveryContext(ctx, session, "primary", "grade_tracking", activation+"/auth", &message)
		if err != nil {
			return err
		}
		signature += identifier
		payload, _ = json.Marshal(message)
	}
	queued, err := api.database.ObserveMailEvent(ctx, session, "grade_tracking", activation+"/auth", signature, payload)
	if err == nil && queued {
		select {
		case api.accounts.mailWake <- struct{}{}:
		default:
		}
	}
	return err
}

func trackingMail(current, previous academic.GradeTrackingSnapshot, change academic.GradeTrackingChange, policy map[string]any, activation string, initial bool, details map[string][]string) notifications.MailMessage {
	subject := "成绩追踪：成绩更新"
	content := mailContent{Category: "成绩追踪", Title: "总绩点已更新", Checked: mailTime(current.Updated)}
	course := func(caption string, score academic.Score) mailRow {
		row := mailRow{Role: "score", Caption: mailCaption(caption, mailCaption(score.Code, score.Term)), Heading: score.Name, Value: score.Score, Lines: []string{fmt.Sprintf("%.2f 学分 · 绩点 %.2f", score.Credit, score.GPA)}}
		row.Lines = append(row.Lines, details[scoreDetailVariant(score.Code, score.Term)]...)
		return row
	}
	if initial {
		subject = "成绩追踪：初始同步"
		content.Title = "成绩追踪已开启"
		content.Subtitle = fmt.Sprintf("已同步 %d 门课程", len(current.Scores.Scores))
		for _, score := range current.Scores.Scores {
			content.Rows = append(content.Rows, course("", score))
		}
	} else {
		count := len(change.Added) + len(change.Changed) + len(change.Removed)
		if count > 0 {
			content.Title = fmt.Sprintf("%d 门课程成绩有更新", count)
		}
		for _, score := range change.Added {
			content.Rows = append(content.Rows, course("新增成绩", score))
		}
		for _, item := range change.Changed {
			before, after := item["before"], item["after"]
			row := course("成绩变更", after)
			if before.Score != after.Score {
				row.Value = before.Score + " → " + after.Score
			}
			if before.Name != after.Name || before.Term != after.Term || before.Code != after.Code {
				row.Lines = append(row.Lines, fmt.Sprintf("原课程 · %s（%s，%s）", before.Name, before.Code, before.Term))
			}
			if before.GPA != after.GPA || before.Credit != after.Credit {
				row.Lines = append(row.Lines, fmt.Sprintf("变更前 · %.2f 学分 · 绩点 %.2f", before.Credit, before.GPA))
			}
			content.Rows = append(content.Rows, row)
		}
		for _, score := range change.Removed {
			content.Rows = append(content.Rows, course("已移除", score))
		}
	}
	official := func(value *float64) string {
		if value == nil {
			return "教务暂无数据"
		}
		return fmt.Sprintf("%.4f", *value)
	}
	average, _, _ := gpaSummary(current.Scores.Scores, policy)
	mode := "2025级以前策略"
	if policy["mode"] == "from_2025" {
		mode = "2025级及以后策略"
	}
	summary := mailRow{Heading: "绩点汇总", Caption: mode, Measures: []notifications.MailMeasure{
		{Label: "教务总 GPA", Number: official(current.Scores.OverallGPA)},
		{Label: "本地平均绩点", Number: fmt.Sprintf("%.4f", average)},
	}}
	if !initial {
		oldAverage, _, _ := gpaSummary(previous.Scores.Scores, policy)
		summary.Lines = append(summary.Lines, fmt.Sprintf("变更前 · 总 GPA %s · 本地 %.4f", official(previous.Scores.OverallGPA), oldAverage))
	}
	if policy["mode"] == "from_2025" && (policy["report_available"] != true || academic.Number(policy["missing_grading_scales"]) > 0) {
		summary.Lines = append(summary.Lines, "培养计划或课程分类缓存尚不完整，本地绩点暂供参考。")
	}
	if initial {
		content.Rows = append([]mailRow{summary}, content.Rows...)
	} else {
		content.Rows = append(content.Rows, summary)
	}
	return content.render(subject, map[string]string{"activation_id": activation})
}
