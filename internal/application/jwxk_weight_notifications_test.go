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
			if !strings.Contains(body, "已投 30 点") || !strings.Contains(body, "已撤回") || !strings.Contains(body, "成功率") || !strings.Contains(body, "参与组共投 30 / 30 点") || strings.Contains(body, "建议") || strings.Contains(body, "保持") {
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

func TestWeightThresholdMailUsesLatestConfirmedBidAndSameMarket(t *testing.T) {
	ctx := context.Background()
	client := &weightTaskClient{}
	api, session, task := weightNotificationFixture(t, client)
	settings, doc, err := api.readJWXKAutomationSettings(ctx, session, task.Batch)
	if err != nil {
		t.Fatal(err)
	}
	settings.NotifyOverCapacity = true
	settings.OverCapacityRatio = 0.2
	data, _ := json.Marshal(settings)
	if _, err := api.database.SaveForSession(ctx, session, jwxkAutomationSettingsNamespace, task.Batch, data, doc.Revision, false); err != nil {
		t.Fatal(err)
	}
	task.Items[0]["course_name"], task.Items[0]["teacher"] = "测试<甲>", "测试教师"
	task.Groups = append([]academic.JWXKPlanGroup{{ID: "empty", Name: "其他组", Target: 1}}, task.Groups...)
	task.Execution["round_end_at"] = time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
	rec := map[string]any{"class_id": "A", "course_code": "A", "current_class_id": "A", "action": "change", "current_capacity": 150, "current_weight": 50, "weight": 80}
	task.WeightStatus = map[string]any{"points_per_entry": 105.0 / 1.548, "recommendation": []map[string]any{rec}, "last_calculated_at": time.Now().UTC().Format(time.RFC3339)}
	observe := func(count int) {
		t.Helper()
		rec["current_participant_count"] = count
		if err := api.saveAutomationTask(ctx, session, &task); err != nil {
			t.Fatal(err)
		}
		if err := api.notifyJWXKTask(ctx, session, task); err != nil {
			t.Fatal(err)
		}
	}
	observe(179)
	checkWeightMailCount(t, api, session, 0)
	observe(185)
	checkWeightMailCount(t, api, session, 1)
	before := marketMail(task, settings, "over_capacity", jwxkTaskMarkets(task)[0])
	for _, want := range []string{"测算时已投 50 点", "预估成功率 97.0%", "计划投 80 点", "按计划预估成功率 99.6%"} {
		if !strings.Contains(before.Body, want) {
			t.Fatalf("missing %s: %s", want, before.Body)
		}
	}
	rec["verified_weight"] = 80
	observe(185)
	checkWeightMailCount(t, api, session, 1)
	var msg notifications.MailMessage
	api.sendMail = func(_ context.Context, _ notifications.MailConfig, m notifications.MailMessage) error {
		msg = m
		return nil
	}
	if err := api.deliverOneMail(ctx, session); err != nil {
		t.Fatal(err)
	}
	for _, body := range []string{msg.Body, msg.HTML} {
		for _, want := range []string{"已投 80 点", "原投 50 点", "预估成功率 99.6%", "185 人 / 可选 150", "超额 35 人", "23.3%", "20%", "目标", "测试教师", "截止", "已选结果"} {
			if !strings.Contains(body, want) {
				t.Fatalf("missing %s: %s", want, body)
			}
		}
		if strings.Contains(body, "97.0%") || strings.Contains(body, "待核验") {
			t.Fatal(body)
		}
	}
	if msg.Context["event"] != "over_capacity" || !strings.Contains(msg.HTML, "测试&lt;甲&gt;") || len(client.writes) != 0 {
		t.Fatal(msg.Subject, client.writes)
	}
}

func TestWeightMailWaitsForOutcomeAndReportsCrossingOnce(t *testing.T) {
	for _, outcome := range []string{"confirmed", "review", "urgent"} {
		t.Run(outcome, func(t *testing.T) {
			ctx := context.Background()
			api, session, task := weightNotificationFixture(t, &weightTaskClient{})
			settings, doc, _ := api.readJWXKAutomationSettings(ctx, session, task.Batch)
			settings.NotifyCapacityTransition, settings.NotifyOverCapacity, settings.OverCapacityRatio = true, true, 0.2
			payload, _ := json.Marshal(settings)
			if _, err := api.database.SaveForSession(ctx, session, jwxkAutomationSettingsNamespace, task.Batch, payload, doc.Revision, false); err != nil {
				t.Fatal(err)
			}
			task.Items[0]["course_name"] = "逻辑课<甲>"
			task.Execution["round_end_at"] = time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
			rec := map[string]any{"class_id": "A", "course_code": "A", "action": "change", "current_class_id": "A", "current_weight": 50, "weight": 80, "current_capacity": 150, "current_participant_count": 149}
			task.WeightStatus = map[string]any{"points_per_entry": 105.0 / 1.548, "recommendation": []map[string]any{rec}, "budget": 80, "used": 80}
			observe := func() {
				t.Helper()
				if err := api.saveAutomationTask(ctx, session, &task); err != nil {
					t.Fatal(err)
				}
				if err := api.notifyJWXKTask(ctx, session, task); err != nil {
					t.Fatal(err)
				}
			}
			observe()
			task.WeightApplication = &academic.JWXKSavedPlan{Batch: task.Batch, Term: task.Term}
			task.WeightStatus["last_calculated_at"] = time.Now().UTC().Format(time.RFC3339Nano)
			rec["current_participant_count"] = 185
			if outcome == "urgent" {
				task.Execution["round_end_at"] = time.Now().Add(25 * time.Second).UTC().Format(time.RFC3339)
			}
			observe()
			if outcome == "urgent" {
				checkWeightMailCount(t, api, session, 2)
				return
			}
			checkWeightMailCount(t, api, session, 0)
			if outcome == "confirmed" {
				task.WeightApplication = nil
				rec["verified_weight"] = 80
				task.WeightStatus["last_adjusted_at"] = time.Now().UTC().Format(time.RFC3339Nano)
				task.WeightStatus["confirmed_calculation"] = task.WeightStatus["last_calculated_at"]
			} else {
				task.Status, task.Desired = "needs_review", "paused"
			}
			observe()
			checkWeightMailCount(t, api, session, 3)
			var sent notifications.MailMessage
			api.sendMail = func(_ context.Context, _ notifications.MailConfig, m notifications.MailMessage) error {
				sent = m
				return nil
			}
			if err := api.deliverOneMail(ctx, session); err != nil {
				t.Fatal(err)
			}
			checkWeightMailCount(t, api, session, 0)
			if strings.Count(sent.HTML, "<h1") != 1 || strings.Count(sent.Body, "逻辑课<甲>") != 1 || strings.Count(sent.Body, "超额 35 人") != 1 || !strings.Contains(sent.Body, "超额提醒阈值 20%") {
				t.Fatal(sent.Body)
			}
			if outcome == "confirmed" {
				if !strings.Contains(sent.Subject, "投权已确认") || !strings.Contains(sent.Body, "已投 80 点") || !strings.Contains(sent.Body, "99.6%") || !strings.Contains(sent.Body, "原投 50 点") {
					t.Fatal(sent.Body)
				}
			} else if !strings.Contains(sent.Subject, "核验") || strings.Contains(sent.Body, "已投 80 点") || strings.Contains(sent.Body, "99.6%") {
				t.Fatal(sent.Body)
			}
		})
	}
}

func TestWeightMailNeverPricesTheWrongClassOrUnverifiedProposal(t *testing.T) {
	var task academic.JWXKAutomationTask
	task.WeightStatus = map[string]any{"points_per_entry": 105.0 / 1.548}
	rec := map[string]any{"class_id": "B", "current_class_id": "A", "action": "switch", "current_weight": 50, "weight": 80, "current_capacity": 150, "current_participant_count": 185}
	line := func() string {
		row := weightMailRow(task, rec)
		return (mailContent{Rows: []mailRow{row}}).render("投权", nil).Body
	}
	if text := line(); strings.Contains(text, "97.0%") || !strings.Contains(text, "按计划预估成功率 99.6%") {
		t.Fatal(text)
	}
	rec["verified_weight"] = 0
	rec["reapply_required"] = true
	task.WeightStatus["inflight"] = map[string]any{"class_id": "B"}
	if text := line(); strings.Contains(text, "成功率") || strings.Contains(text, "已投 80") || !strings.Contains(text, "待核验") {
		t.Fatal(text)
	}
	delete(task.WeightStatus, "inflight")
	rec["verified_weight"] = 80
	rec["current_participant_count"] = 123
	if text := line(); strings.Contains(text, "成功率") || !strings.Contains(text, "已换班投 80 点") || !strings.Contains(text, "距满额还差 27 人") {
		t.Fatal(text)
	}
	rec["current_participant_count"] = 185
	delete(task.WeightStatus, "points_per_entry")
	rec["scenario_scales"] = map[string]any{"current": 14.25}
	if text := line(); !strings.Contains(text, "粗估成功率 99.6%") {
		t.Fatal(text)
	}
}

func TestWeightMarketSwitchUsesOriginalClassUntilWithdrawal(t *testing.T) {
	var task academic.JWXKAutomationTask
	task.Type = "weight_strategy"
	task.Groups = []academic.JWXKPlanGroup{{ID: "g", Name: "通用", Target: 1}}
	task.Items = []map[string]any{{"class_id": "A", "course_code": "logic", "plan_group_id": "g"}, {"class_id": "B", "course_code": "logic", "plan_group_id": "g"}}
	old := map[string]any{"action": "alternative", "class_id": "A", "course_code": "logic", "current_participant_count": 185, "current_capacity": 150}
	next := map[string]any{"action": "switch", "class_id": "B", "course_code": "logic", "current_class_id": "A", "current_weight": 50, "current_participant_count": 135, "current_capacity": 150, "weight": 5}
	task.WeightStatus = map[string]any{"points_per_entry": 105.0 / 1.548, "recommendation": []map[string]any{old, next}}
	rows := jwxkTaskMarkets(task)
	if len(rows) != 2 || weightMailRow(task, rows[0].Bid).Highlight != "预估成功率 97.0%" || weightMailRow(task, rows[1].Bid).Highlight != "" {
		t.Fatal(rows)
	}
	next["verified_weight"] = 5
	confirmed := weightMailRow(task, jwxkTaskMarkets(task)[0].Bid)
	if confirmed.Value != "已撤回" || confirmed.Highlight != "" || old["action"] != "alternative" || old["current_weight"] != nil {
		t.Fatal(confirmed, old)
	}
}

func TestPinnedMailUsesSchoolPointsAndIsolatesModelByRound(t *testing.T) {
	runtime := &Runtime{}
	budget := map[string]any{"term_code": "term", "market_peak": 1200, "market_bidders": 7740, "minimum": 5, "grade_size": 5000, "usage_known": false, "remaining": 55, "total": 55}
	runtime.rememberWeightBudget("round", budget, nil)
	if runtime.pinnedModel("term", "round").perEntry != 0 {
		t.Fatal("used balance as total")
	}
	roster := map[string]any{"complete": true, "selection_type_code": "04", "term_code": "term", "volunteered": []map[string]any{{"current_batch_record": true, "devoted_weight": 50}, {"current_batch_record": false, "devoted_weight": 95}}}
	runtime.rememberWeightBudget("round", budget, roster)
	if got := runtime.pinnedModel("term", "round").estimate(50, 185, 150, nil); got != "粗估成功率 97.0%" {
		t.Fatal(got)
	}
	if runtime.pinnedModel("other", "round").perEntry != 0 || runtime.pinnedModel("term", "other").perEntry != 0 {
		t.Fatal("cross-round estimate")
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
		{map[string]any{"devoted_weight": 12}, "投点与上次固定时不同"},
		{map[string]any{"devoted_weight": 5, "weight_participant_count": 11, "capacity": 10}, "投权人数超额"},
		{map[string]any{"confirmed_for_term": true}, "已选中"},
	} {
		status, item, _ := pinnedStatus(tc.row, 5)
		if item.Value != tc.want || (status == "") != (tc.want == "") {
			t.Fatal(tc, status, item)
		}
	}
}

func TestPinnedMailPrioritizesExceptionsWithinOneRoster(t *testing.T) {
	ctx := context.Background()
	api, session, task := weightNotificationFixture(t, &weightTaskClient{})
	app := weightApplication{Term: task.Term, Phase: "complete", Pinned: map[string]int{"A": 15, "B": 35, "C": 30}}
	if err := api.saveWeightApplication(ctx, session, task.Batch, &app); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	runtime := api.accounts.Runtime(session)
	runtime.RecordJWXKSchedule(map[string]any{"official_time": now.UnixMilli(), "batches": []map[string]any{{
		"selection_type_code": "04", "name": "选修课初选", "term_code": task.Term, "code": task.Batch,
		"begin_time": now.Add(-time.Hour).Format(time.RFC3339), "end_time": now.Add(time.Hour).Format(time.RFC3339),
	}}}, time.Now())
	rows := []map[string]any{
		{"class_id": "A", "course_name": "工业设计", "class_number": "01 班", "devoted_weight": 15, "capacity": 100, "weight_participant_count": 99, "current_batch_record": true},
		{"class_id": "B", "course_name": "工业设计", "class_number": "02 班", "devoted_weight": 35, "capacity": 50, "weight_participant_count": 62, "current_batch_record": true},
		{"class_id": "C", "course_name": "工程实践", "devoted_weight": 30, "capacity": 100, "weight_participant_count": 104, "current_batch_record": true},
	}
	observe := func() {
		t.Helper()
		if err := api.observePinnedWeights(ctx, session, task.Batch, map[string]any{"term_code": task.Term, "complete": true, "selection_type_code": "04", "volunteered": rows}); err != nil {
			t.Fatal(err)
		}
	}
	observe()
	rows[0]["weight_participant_count"], rows[1]["devoted_weight"] = 110, 20
	observe()
	rows[2]["devoted_weight"] = 25
	observe()
	checkWeightMailCount(t, api, session, 3)
	var messages []notifications.MailMessage
	api.sendMail = func(_ context.Context, _ notifications.MailConfig, msg notifications.MailMessage) error {
		messages = append(messages, msg)
		return nil
	}
	for range 2 {
		if err := api.deliverOneMail(ctx, session); err != nil {
			t.Fatal(err)
		}
	}
	checkWeightMailCount(t, api, session, 0)
	if len(messages) != 2 {
		t.Fatal(len(messages))
	}
	for _, msg := range messages {
		if strings.Contains(msg.Body, "工程实践") {
			if strings.Contains(msg.Body, "工业设计") {
				t.Fatal("different roster joined", msg.Body)
			}
			continue
		}
		if strings.Count(msg.Body, "工业设计") != 2 || !strings.Contains(msg.Subject, "1 门固定课程需要核对") || strings.Index(msg.Body, "02 班") >= strings.Index(msg.Body, "01 班") {
			t.Fatal(msg.Subject, msg.Body)
		}
		for _, body := range []string{msg.Body, msg.HTML} {
			if !strings.Contains(body, "当前已投 20 点") || !strings.Contains(body, "上次固定 35 点") ||
				!strings.Contains(body, "当前已投 15 点") || strings.Contains(body, "上次固定 15 点") {
				t.Fatal("compare only the teaching class whose bid changed", body)
			}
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
	runtime.rememberWeightBudget(task.Batch, map[string]any{"term_code": task.Term, "total": 105, "minimum": 5, "usage_known": true, "market_bidders": 7740, "market_peak": 1200, "grade_size": 5000}, nil)
	changed := map[string]any{"term_code": task.Term, "selection_type_code": "04", "complete": true, "volunteered": []map[string]any{{"class_id": "A", "current_batch_record": true, "course_name": "测试<甲>", "devoted_weight": 50, "capacity": 150, "weight_participant_count": 185}}}
	if err := api.observePinnedWeights(ctx, session, task.Batch, changed); err != nil {
		t.Fatal(err)
	}
	deliver()
	if len(messages) != 2 {
		t.Fatal("missing pin difference")
	}
	for _, body := range []string{messages[1].Body, messages[1].HTML} {
		if !strings.Contains(body, "上次固定 5 点") || !strings.Contains(body, "当前已投 50 点") || !strings.Contains(body, "预估成功率 97.0%") || !strings.Contains(body, "超额 35 人") {
			t.Fatal(body)
		}
	}
	observe(10, true, task.Term)
	checkWeightMailCount(t, api, session, 1)
	app.setPin("A", 0)
	if err := api.saveWeightApplication(ctx, session, task.Batch, &app); err != nil {
		t.Fatal(err)
	}
	deliver()
	if len(messages) != 2 {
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
	if len(messages) != 3 || messages[2].Context["event"] != "round_report" || !strings.Contains(messages[2].Body, "本地固定 5 点") || strings.Contains(messages[2].Body, "已选中") {
		t.Fatal(messages)
	}
	if len(client.writes) != 0 {
		t.Fatal(client.writes)
	}
}
