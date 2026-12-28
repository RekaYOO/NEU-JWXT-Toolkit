package application

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/notifications"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

func weightNotificationFixture(t *testing.T, client *weightTaskClient) (*API, store.Session, academic.JWXKAutomationTask) {
	t.Helper()
	api, _, _, session, id := weightTaskSetup(t, client)
	task := enableJWXKTaskMail(t, api, session, id)
	ctx := context.Background()
	settings, doc, err := api.readJWXKAutomationSettings(ctx, session, task.Batch)
	if err != nil {
		t.Fatal(err)
	}
	settings.NotifyFinalRebalance, settings.NotifyWeightAttention, settings.NotifyPinnedWeight = true, true, true
	settings.NotifyRoundReport, settings.NotifyRoundEnd = true, true
	settings.RoundReportEnabledAt = time.Now().Add(-time.Hour).Format(time.RFC3339)
	payload, _ := json.Marshal(settings)
	if _, err := api.database.SaveForSession(ctx, session, jwxkAutomationSettingsNamespace, task.Batch, payload, doc.Revision, false); err != nil {
		t.Fatal(err)
	}
	return api, session, task
}

func checkWeightMailCount(t *testing.T, api *API, session store.Session, want int) {
	t.Helper()
	if count, err := api.database.PendingMailCount(context.Background(), session, "course_selection"); err != nil || count != want {
		t.Fatalf("got %d notifications, want %d: %v", count, want, err)
	}
}

func TestWeightReceiptWaitsForVerifiedChangesAndSkipsKeep(t *testing.T) {
	ctx := context.Background()
	client := &weightTaskClient{weightApplyClient: weightApplyClient{weights: map[string]int{"A": 5, "B": 25}}}
	api, session, task := weightNotificationFixture(t, client)
	task = prepareWeightTaskMarket(t, api, session, task.ID)
	checkWeightMailCount(t, api, session, 0)
	for i := 0; i < 8 && task.WeightApplication != nil; i++ {
		task = runSelectionTaskTick(t, api, session, task.ID)
		if task.WeightApplication != nil {
			checkWeightMailCount(t, api, session, 0)
		}
	}
	if task.WeightApplication != nil || task.Status == "needs_review" {
		t.Fatal(task.Message)
	}
	if err := api.notifyJWXKTask(ctx, session, task); err != nil {
		t.Fatal(err)
	}
	checkWeightMailCount(t, api, session, 1)
	sent := false
	api.sendMail = func(_ context.Context, _ notifications.MailConfig, msg notifications.MailMessage) error {
		sent = true
		if msg.Context["event"] != "strategy" || !strings.Contains(msg.Subject, "自动投权已确认") {
			t.Fatal(msg.Subject)
		}
		for _, body := range []string{msg.Body, msg.HTML} {
			if !strings.Contains(body, "已投 30 点") || !strings.Contains(body, "已撤回") || strings.Contains(body, "建议") || strings.Contains(body, "保持") {
				t.Fatal(body)
			}
		}
		return nil
	}
	if err := api.deliverOneMail(ctx, session); err != nil || !sent {
		t.Fatal(err, sent)
	}
	task.WeightStatus["retry_strategy"] = true
	if err := api.saveAutomationTask(ctx, session, &task); err != nil {
		t.Fatal(err)
	}
	task = runSelectionTaskTick(t, api, session, task.ID)
	job, ok := api.resources.Job(session, task.WeightScanJob)
	if !ok {
		t.Fatal("missing scan")
	}
	select {
	case <-job.done:
	case <-time.After(5 * time.Second):
		t.Fatal("scan timeout")
	}
	task = runSelectionTaskTick(t, api, session, task.ID)
	if task.WeightStatus["phase"] != "idle" || task.WeightApplication != nil || task.WeightStatus["confirmed_calculation"] == task.WeightStatus["last_calculated_at"] {
		t.Fatal(task.Message)
	}
	checkWeightMailCount(t, api, session, 0)
}

func TestWeightAttentionDoesNotClaimUnconfirmedBids(t *testing.T) {
	ctx := context.Background()
	client := &weightTaskClient{weightApplyClient: weightApplyClient{weights: map[string]int{"A": 5, "B": 25}, unknownDrop: true}}
	api, session, task := weightNotificationFixture(t, client)
	prepareWeightTaskMarket(t, api, session, task.ID)
	task = runSelectionTaskTick(t, api, session, task.ID)
	if task.Status != "needs_review" || len(client.writes) != 1 {
		t.Fatal(task.Message, client.writes)
	}
	if err := api.notifyJWXKTask(ctx, session, task); err != nil {
		t.Fatal(err)
	}
	checkWeightMailCount(t, api, session, 1)
	sent := false
	api.sendMail = func(_ context.Context, _ notifications.MailConfig, msg notifications.MailMessage) error {
		sent = true
		if msg.Context["event"] != "weight_attention" || !strings.Contains(msg.Body, "已选结果") || strings.Contains(msg.Body, "已投 30 点") || strings.Contains(msg.Body, "已确认") {
			t.Fatal(msg.Body)
		}
		return nil
	}
	if err := api.deliverOneMail(ctx, session); err != nil || !sent {
		t.Fatal(err, sent)
	}
}

func TestWeightDeadlineSendsOneReportForCompletedTask(t *testing.T) {
	ctx := context.Background()
	client := &weightTaskClient{weightApplyClient: weightApplyClient{weights: map[string]int{"A": 5}}}
	api, session, task := weightNotificationFixture(t, client)
	runtime := api.accounts.Runtime(session)
	end := time.Now().Add(-time.Minute)
	runtime.RecordJWXKSchedule(map[string]any{
		"official_time": time.Now().UnixMilli(),
		"batches":       []map[string]any{{"selection_type_code": "04", "term_code": task.Term, "code": task.Batch, "end_time": end.Format(time.RFC3339)}},
	}, time.Now())
	if err := api.finishWeightTask(ctx, runtime, &task, "direct"); err != nil {
		t.Fatal(err)
	}
	task.Execution["round_ended"] = true
	if err := api.saveAutomationTask(ctx, session, &task); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		api.mailScanTimes.Delete(session.Account)
		api.scheduleAutomationTasks()
	}
	checkWeightMailCount(t, api, session, 1)
	var message notifications.MailMessage
	api.sendMail = func(_ context.Context, _ notifications.MailConfig, msg notifications.MailMessage) error {
		message = msg
		return nil
	}
	if err := api.deliverOneMail(ctx, session); err != nil || message.Context["event"] != "round_report" || !strings.Contains(message.Body, "已投 5 点") || strings.Contains(message.Body, "已选中") {
		t.Fatal(message.Body, err)
	}
}

func TestPinnedWatchFillsOnlyMissingClassCounts(t *testing.T) {
	ctx := context.Background()
	client := &weightTaskClient{weightApplyClient: weightApplyClient{weights: map[string]int{"A": 5, "B": 10}}}
	result, err := academic.FetchJWXKSelected(ctx, client, "direct", "round")
	if err != nil {
		t.Fatal(err)
	}
	rows := jwxkArchiveRows(result["volunteered"])
	for _, row := range rows {
		delete(row, "weight_participant_count")
	}
	fillPinnedCounts(ctx, client, "direct", "round", map[string]int{"A": 5}, result)
	if len(rows) != 2 || academic.Number(rows[0]["weight_participant_count"]) != 20 || rows[1]["weight_participant_count"] != nil || len(client.writes) != 0 {
		t.Fatal(rows, client.writes)
	}
	client.missingMarket = true
	delete(rows[0], "weight_participant_count")
	fillPinnedCounts(ctx, client, "direct", "round", map[string]int{"A": 5}, result)
	if status, _, _ := pinnedStatus(rows[0], 5); status != "" {
		t.Fatal("missing count misclassified", status)
	}
}

func TestPinnedStatusRequiresReliableData(t *testing.T) {
	for _, tc := range []struct {
		row  map[string]any
		want string
	}{
		{nil, "本轮名单未找到"},
		{map[string]any{"devoted_weight": 5}, ""},
		{map[string]any{"devoted_weight": 12}, "学校点数与固定值不同"},
		{map[string]any{"devoted_weight": 5, "weight_participant_count": 11, "capacity": 10}, "投权人数超额"},
		{map[string]any{"confirmed_for_term": true}, "已选中"},
	} {
		status, item, _ := pinnedStatus(tc.row, 5)
		if item.Value != tc.want || (status == "") != (tc.want == "") {
			t.Fatal(tc, status, item)
		}
	}
}

func TestPinnedWatchWithoutRunningTaskAndWeightReport(t *testing.T) {
	ctx := context.Background()
	client := &weightTaskClient{weightApplyClient: weightApplyClient{weights: map[string]int{"A": 5}}}
	api, session, task := weightNotificationFixture(t, client)
	task.Desired, task.Status = "paused", "draft"
	if err := api.saveAutomationTask(ctx, session, &task); err != nil {
		t.Fatal(err)
	}
	app := weightApplication{Term: task.Term, Phase: "complete", Pinned: map[string]int{"A": 5}}
	if err := api.saveWeightApplication(ctx, session, task.Batch, &app); err != nil {
		t.Fatal(err)
	}
	end := time.Now().Add(time.Hour)
	runtime := api.accounts.Runtime(session)
	setTime := func(now time.Time) {
		runtime.RecordJWXKSchedule(map[string]any{"official_time": now.UnixMilli(), "batches": []map[string]any{{"selection_type_code": "04", "name": "权重测试", "term_code": task.Term, "code": task.Batch, "begin_time": end.Add(-2 * time.Hour).Format(time.RFC3339), "end_time": end.Format(time.RFC3339)}}}, time.Now())
	}
	setTime(time.Now())
	api.scheduleAutomationTasks()
	api.resources.mutex.Lock()
	var watch *CacheJob
	for _, job := range api.resources.jobs {
		if job.Resource == "jwxk-pinned" {
			watch = job
		}
	}
	api.resources.mutex.Unlock()
	if watch == nil {
		t.Fatal("manual pin did not start monitoring")
	}
	select {
	case <-watch.done:
	case <-time.After(5 * time.Second):
		t.Fatal("watch blocked")
	}
	if watch.Status != "completed" || len(client.writes) != 0 {
		t.Fatal(watch.Status, client.writes)
	}
	checkWeightMailCount(t, api, session, 0)
	observe := func(count int, complete bool, term string) {
		t.Helper()
		data := map[string]any{"term_code": term, "selection_type_code": "04", "complete": complete, "volunteered": []map[string]any{{"class_id": "A", "current_batch_record": true, "course_name": "测试<甲>", "devoted_weight": 5, "capacity": 10, "weight_participant_count": count}, {"class_id": "B", "current_batch_record": true, "course_name": "其他志愿", "devoted_weight": 10, "capacity": 10, "weight_participant_count": count}}}
		if err := api.observePinnedWeights(ctx, session, task.Batch, data); err != nil {
			t.Fatal(err)
		}
	}
	observe(19, true, task.Term)
	observe(9, false, task.Term)
	observe(9, true, "other")
	checkWeightMailCount(t, api, session, 0)
	observe(9, true, task.Term)
	observe(8, true, task.Term)
	checkWeightMailCount(t, api, session, 1)
	var messages []notifications.MailMessage
	api.sendMail = func(_ context.Context, _ notifications.MailConfig, msg notifications.MailMessage) error {
		messages = append(messages, msg)
		return nil
	}
	deliver := func() {
		t.Helper()
		if err := api.deliverOneMail(ctx, session); err != nil {
			t.Fatal(err)
		}
	}
	deliver()
	if len(messages) != 1 || !strings.Contains(messages[0].Body, "投权人数未满") || strings.Contains(messages[0].Body, "其他志愿") || !strings.Contains(messages[0].HTML, "测试&lt;甲&gt;") {
		t.Fatal(messages)
	}
	observe(10, true, task.Term)
	checkWeightMailCount(t, api, session, 1)
	app.setPin("A", 0)
	if err := api.saveWeightApplication(ctx, session, task.Batch, &app); err != nil {
		t.Fatal(err)
	}
	deliver()
	if len(messages) != 1 {
		t.Fatal("sent after unlock")
	}
	app.setPin("A", 5)
	if err := api.saveWeightApplication(ctx, session, task.Batch, &app); err != nil {
		t.Fatal(err)
	}
	setTime(end.Add(time.Minute))
	observe(11, true, task.Term)
	checkWeightMailCount(t, api, session, 0)
	api.mailScanTimes.Delete(session.Account)
	api.scheduleAutomationTasks()
	checkWeightMailCount(t, api, session, 1)
	deliver()
	if len(messages) != 2 || messages[1].Context["event"] != "round_report" || !strings.Contains(messages[1].Body, "本地固定 5 点") || strings.Contains(messages[1].Body, "已选中") {
		t.Fatal(messages)
	}
	if len(client.writes) != 0 {
		t.Fatal(client.writes)
	}
}
