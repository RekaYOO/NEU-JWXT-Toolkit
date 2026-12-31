package application

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/notifications"
)

func TestRoundReportAfterEarlySuccess(t *testing.T) {
	api, session, task := setupJWXKMail(t)
	ctx := context.Background()
	settings, doc, err := api.readJWXKAutomationSettings(ctx, session, task.Batch)
	if err != nil || settings.NotifyRoundReport {
		t.Fatal(settings, err)
	}
	settings.NotifyRoundReport = true
	settings.NotifyRoundEnd = true
	data, _ := json.Marshal(settings)
	if _, err := api.database.SaveForSession(ctx, session, jwxkAutomationSettingsNamespace, task.Batch, data, doc.Revision, false); err != nil {
		t.Fatal(err)
	}
	end := time.Now().Add(time.Hour).Truncate(time.Second)
	batch := map[string]any{"code": task.Batch, "term_code": task.Term, "name": "必修课抢选", "selection_type_code": "02", "end_time": end.Format(time.RFC3339)}
	schedule := map[string]any{"batches": []map[string]any{batch}}
	if err := api.saveJWXKRounds(ctx, session, schedule); err != nil {
		t.Fatal(err)
	}
	task.Name, task.End = "提前达标", time.Now().Add(-time.Hour).Format(time.RFC3339)
	task.Items[0]["course_name"] = "测试<课程>"
	updateGrabProgress(&task, map[string]string{"C1": "class"})
	if err := api.saveAutomationTask(ctx, session, &task); err != nil || task.Status != "success" {
		t.Fatal(task, err)
	}
	var events []string
	api.sendMail = func(_ context.Context, _ notifications.MailConfig, msg notifications.MailMessage) error {
		events = append(events, msg.Context["event"])
		if msg.Context["event"] == "round_report" {
			for _, s := range []string{"必修课抢选", "2 个任务，1 个达标", "提前达标", "测试<课程>", "最新进度", "待核验"} {
				if !strings.Contains(msg.Body, s) {
					t.Fatal(s, msg.Body)
				}
			}
			if !strings.Contains(msg.HTML, "测试&lt;课程&gt;") || strings.Contains(msg.Body, "草稿") {
				t.Fatal(msg.Body)
			}
		}
		return nil
	}
	scan := func(want int) {
		t.Helper()
		api.mailScanTimes.Delete(session.Account)
		api.scheduleAutomationTasks()
		if n, err := api.database.PendingMailCount(ctx, session, "course_selection"); err != nil || n != want {
			t.Fatal(n, want, err)
		}
	}
	scan(1)
	if err := api.deliverOneMail(ctx, session); err != nil {
		t.Fatal(err)
	}
	scan(0)
	other := readSelectionTask(t, api, session, task.ID)
	other.ID, other.Revision, other.Name, other.Status = "second", 0, "待处理", "needs_review"
	other.GroupResults = nil
	if err := api.saveAutomationTask(ctx, session, &other); err != nil {
		t.Fatal(err)
	}
	for _, status := range []string{"draft", "cancelled"} {
		skip := other
		skip.ID, skip.Revision, skip.Name, skip.Status = status, 0, "草稿", status
		if err := api.saveAutomationTask(ctx, session, &skip); err != nil {
			t.Fatal(err)
		}
	}
	schedule["official_time"] = end.Add(time.Second).UnixMilli()
	api.accounts.Runtime(session).RecordJWXKSchedule(schedule, time.Now())
	scan(1)
	scan(1)
	other.Name = "最新进度"
	if err := api.saveAutomationTask(ctx, session, &other); err != nil {
		t.Fatal(err)
	}
	if err := api.deliverOneMail(ctx, session); err != nil {
		t.Fatal(err)
	}
	scan(0)
	if strings.Join(events, ",") != "result,round_report" {
		t.Fatal(events)
	}
}

func TestRoundReportWaitsForFinalCheckAndRechecksSettings(t *testing.T) {
	api, session, task := setupJWXKMail(t)
	ctx := context.Background()
	set := func(on bool) {
		t.Helper()
		settings, doc, _ := api.readJWXKAutomationSettings(ctx, session, task.Batch)
		settings.NotifyRoundReport = on
		data, _ := json.Marshal(settings)
		if _, err := api.database.SaveForSession(ctx, session, jwxkAutomationSettingsNamespace, task.Batch, data, doc.Revision, false); err != nil {
			t.Fatal(err)
		}
	}
	set(true)
	end := time.Now().Add(time.Hour)
	check := func(deadline, now time.Time, want int) {
		t.Helper()
		api.accounts.Runtime(session).RecordJWXKSchedule(map[string]any{"official_time": now.UnixMilli(), "batches": []map[string]any{{"code": task.Batch, "end_time": deadline.Format(time.RFC3339)}}}, time.Now())
		if err := api.notifyRoundReport(ctx, session, task.Batch, []academic.JWXKAutomationTask{task}); err != nil {
			t.Fatal(err)
		}
		if n, err := api.database.PendingMailCount(ctx, session, "course_selection"); err != nil || n != want {
			t.Fatal(n, want, err)
		}
	}
	check(end.Add(-2*time.Hour), end, 0)
	check(end, end.Add(5*time.Second), 0)
	check(end, end.Add(65*time.Second), 1)
	set(false)
	api.sendMail = func(context.Context, notifications.MailConfig, notifications.MailMessage) error {
		t.Fatal("sent after opt-out")
		return nil
	}
	if err := api.deliverOneMail(ctx, session); err != nil {
		t.Fatal(err)
	}
	set(true)
	if _, _, key, err := api.pendingRoundReport(ctx, session, task.Batch); err != nil || key != "" {
		t.Fatal("cancelled report should not keep the mobile service alive", key, err)
	}
}

func TestRoundReportUsesSavedSchoolDeadlineAndRejectsRescheduledMail(t *testing.T) {
	api, session, task := setupJWXKMail(t)
	ctx := context.Background()
	settings, doc, _ := api.readJWXKAutomationSettings(ctx, session, task.Batch)
	settings.NotifyRoundReport = true
	settings.RoundReportEnabledAt = time.Now().Add(-time.Hour).Format(time.RFC3339)
	data, _ := json.Marshal(settings)
	if _, err := api.database.SaveForSession(ctx, session, jwxkAutomationSettingsNamespace, task.Batch, data, doc.Revision, false); err != nil {
		t.Fatal(err)
	}
	task.Status, task.Desired, task.Attempts = "paused", "paused", 1
	if err := api.saveAutomationTask(ctx, session, &task); err != nil {
		t.Fatal(err)
	}
	setDeadline := func(when time.Time) {
		t.Helper()
		if err := api.saveJWXKRounds(ctx, session, map[string]any{"batches": []map[string]any{{"code": task.Batch, "term_code": task.Term, "end_time": when.Format(time.RFC3339)}}}); err != nil {
			t.Fatal(err)
		}
	}
	setDeadline(time.Now().Add(-time.Minute))
	api.scheduleAutomationTasks()
	if n, err := api.database.PendingMailCount(ctx, session, "course_selection"); err != nil || n != 1 {
		t.Fatal(n, err)
	}
	setDeadline(time.Now().Add(time.Hour))
	api.sendMail = func(context.Context, notifications.MailConfig, notifications.MailMessage) error {
		t.Fatal("premature report after extension")
		return nil
	}
	if err := api.deliverOneMail(ctx, session); err != nil {
		t.Fatal(err)
	}
	if _, _, key, err := api.pendingRoundReport(ctx, session, task.Batch); err != nil || key == "" {
		t.Fatal("new deadline lost", key, err)
	}
}

func TestWeightRoundReportUsesVerifiedRecordsInActiveGroups(t *testing.T) {
	client := &weightTaskClient{weightApplyClient: weightApplyClient{weights: map[string]int{"A": 12}}}
	api, _, _, session, id := weightTaskSetup(t, client)
	task := readSelectionTask(t, api, session, id)
	task.ActiveWeightGroups = []string{"g"}
	task.Groups = append(task.Groups, academic.JWXKPlanGroup{ID: "skip", Name: "未启动"})
	task.Items = append(task.Items, map[string]any{"class_id": "C", "plan_group_id": "skip", "course_name": "跳过"})
	task.WeightStatus["recommendation"] = []map[string]any{{"class_id": "A", "verified_weight": 5}, {"class_id": "B", "weight": 25}, {"class_id": "C", "verified_weight": 13}}
	round := jwxkRoundWindow{mode: "04", end: time.Now()}
	body := func() string {
		message, err := api.jwxkRoundReport(context.Background(), session, round, task.Batch, []academic.JWXKAutomationTask{task})
		if err != nil {
			t.Fatal(err)
		}
		return message.Body
	}
	if s := body(); !strings.Contains(s, "已投 5 点") || strings.Contains(s, "13 点") || strings.Contains(s, "25 点") {
		t.Fatal(s)
	}
	if err := api.finishWeightTask(context.Background(), api.accounts.Runtime(session), &task, "direct"); err != nil {
		t.Fatal(err)
	}
	if s := body(); !strings.Contains(s, "已投 12 点") || strings.Contains(s, "已选中") || strings.Contains(s, "已投 5 点") || strings.Contains(s, "未启动") {
		t.Fatal(s)
	}
	task.Groups[0].TargetMode = "all"
	if err := api.finishWeightTask(context.Background(), api.accounts.Runtime(session), &task, "direct"); err != nil || task.Status != "failed" || !strings.Contains(body(), "已选或已投 1 / 2 门") {
		t.Fatal(err, body())
	}
	task.Groups[0].TargetMode, task.Groups[0].TargetCredits = "credits", 1.5
	task.WeightStatus["recommendation"] = []map[string]any{{"class_id": "A", "course_code": "A", "credits": "1.5"}}
	if err := api.finishWeightTask(context.Background(), api.accounts.Runtime(session), &task, "direct"); err != nil || task.Status != "success" || !strings.Contains(body(), "已选或已投 1.5 / 1.5 学分") {
		t.Fatal(err, body())
	}
}
