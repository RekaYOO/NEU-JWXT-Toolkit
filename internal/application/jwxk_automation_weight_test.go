package application

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/campus"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

type weightTaskClient struct {
	weightApplyClient
	ended         bool
	missingMarket bool
	overlapping   bool
}

func (client *weightTaskClient) RequestService(ctx context.Context, input campus.ServiceRequest) ([]byte, error) {
	if client.overlapping && input.Path == "/xsxk/elective/clazz/list" {
		return []byte(`{"code":200,"data":{"total":2,"rows":[
			{"KCH":"A","JXBID":"A","KRL":10,"YXRS":0,"QZXKRS":20,"secretVal":"test-secret","SFCT":"1","SKSJ":[{"SKZCMC":"1-8周","SKXQ":1,"KSJC":1,"JSJC":2}]},
			{"KCH":"B","JXBID":"B","KRL":10,"YXRS":0,"QZXKRS":20,"secretVal":"test-secret","SFCT":"1","SKSJ":[{"SKZCMC":"4-9周","SKXQ":1,"KSJC":2,"JSJC":3}]}
		]}}`), nil
	}
	if client.missingMarket && input.Path == "/xsxk/elective/clazz/list" {
		return []byte(`{"code":200,"data":{"total":2,"rows":[{"KCH":"A","JXBID":"A","KRL":10},{"KCH":"B","JXBID":"B","KRL":10}]}}`), nil
	}
	if client.ended && input.Path == "/xsxk/web/now" {
		return []byte(`{"code":200,"data":{"currentTime":1924992000000}}`), nil
	}
	return client.weightApplyClient.RequestService(ctx, input)
}

func weightTaskSetup(t *testing.T, client *weightTaskClient) (*API, http.Handler, *http.Cookie, store.Session, string) {
	t.Helper()
	api, handler := testApplication(t, "remote-multi")
	api.accounts.mutex.Lock()
	api.accounts.automationTick = nil
	api.accounts.mutex.Unlock()
	api.database.AddAccount(context.Background(), "student-a")
	client.account = "student-a"
	api.accounts.factory = func(string) (CampusClient, error) { return client, nil }
	cookie := loginCookie(t, handler, "student-a")
	body := `{"batch_code":"round","term_code":"2026-2027-1","task_type":"weight_strategy","grade_size":5000,"groups":[{"group_id":"g","name":"目标","target_count":1}],"items":[{"class_id":"A","course_code":"A","teaching_class_type":"FANKC","plan_group_id":"g","utility":9},{"class_id":"B","course_code":"B","teaching_class_type":"FANKC","plan_group_id":"g","utility":1}]}`
	response := apiRequest(handler, "POST", "/api/course-selection/jwxk/automation/tasks", body, cookie)
	if response.Code != 200 {
		t.Fatal(response)
	}
	var task academic.JWXKAutomationTask
	json.Unmarshal(response.Body.Bytes(), &task)
	generation, _ := api.database.Generation(context.Background(), "student-a")
	response = apiRequest(handler, "POST", "/api/course-selection/jwxk/automation/tasks/start", `{"task_id":"`+task.ID+`"}`, cookie)
	if response.Code != 200 {
		t.Fatal(response)
	}
	return api, handler, cookie, store.Session{Account: "student-a", Generation: generation}, task.ID
}

func prepareWeightTaskMarket(t *testing.T, api *API, session store.Session, id string) academic.JWXKAutomationTask {
	t.Helper()
	task := runSelectionTaskTick(t, api, session, id)
	if task.WeightScanJob == "" {
		t.Fatal("market scan was not queued", task)
	}
	job, exists := api.resources.Job(session, task.WeightScanJob)
	if !exists {
		t.Fatal("shared market job missing")
	}
	select {
	case <-job.done:
	case <-time.After(5 * time.Second):
		t.Fatal("market scan blocked on account slot")
	}
	task = runSelectionTaskTick(t, api, session, id)
	if task.WeightApplication == nil || task.WeightScanJob != "" {
		t.Fatal("complete market did not produce a durable plan", task)
	}
	return task
}

func TestWeightManualPinSurvivesRecalculationAndUnlock(t *testing.T) {
	client := &weightTaskClient{weightApplyClient: weightApplyClient{weights: map[string]int{}}}
	api, handler, cookie, session, id := weightTaskSetup(t, client)
	ctx := context.Background()
	const root = "/api/course-selection/jwxk/"
	post := func(endpoint, body string) {
		t.Helper()
		response := apiRequest(handler, "POST", root+endpoint, body, cookie)
		if response.Code != 200 {
			t.Fatal(response.Body.String())
		}
	}
	post("courses/select", `{"batch_code":"round","class_id":"B","course_code":"B","teaching_class_type":"FANKC","weight":12,"confirm_risk":true}`)
	app, err := api.readWeightApplication(ctx, session, "round")
	if err != nil || app.Pinned["B"] != 12 || client.weights["B"] != 12 {
		t.Fatal(app, err, client.writes)
	}
	task := readSelectionTask(t, api, session, id)
	task.Groups[0].Target = 2
	if err := api.saveAutomationTask(ctx, session, &task); err != nil {
		t.Fatal(err)
	}
	task = prepareWeightTaskMarket(t, api, session, id)
	if len(task.WeightApplication.Items) != 1 || task.WeightApplication.Items[0]["class_id"] != "A" || academic.Number(task.WeightApplication.Items[0]["weight"]) != 18 || academic.Number(task.WeightStatus["pinned_weight"]) != 12 || academic.Number(task.WeightStatus["reclaimable_weight"]) != 0 {
		t.Fatal(task.WeightApplication)
	}
	runSelectionTaskTick(t, api, session, id)
	runSelectionTaskTick(t, api, session, id)
	if len(client.writes) != 2 || client.weights["B"] != 12 || client.weights["A"] != 18 {
		t.Fatal(client.writes, client.weights)
	}
	post("weights/apply", `{"batch_code":"round","term_code":"2026-2027-1","items":[{"class_id":"B","course_code":"B","teaching_class_type":"FANKC","weight":12,"current_class_id":"B","current_weight":12,"pinned":false,"was_pinned":true}]}`)
	app, err = api.readWeightApplication(ctx, session, "round")
	if err != nil || len(app.Pinned) != 0 || len(client.writes) != 2 {
		t.Fatal("unlock sent a write or lost its state", app, err, client.writes)
	}
}

func TestWeightHeldComparisonIsReadOnlyAndRespectsPinsInPlans(t *testing.T) {
	client := &weightTaskClient{weightApplyClient: weightApplyClient{weights: map[string]int{"A": 10, "B": 20}}}
	api, handler, cookie, session, _ := weightTaskSetup(t, client)
	app := weightApplication{Phase: "complete", Pinned: map[string]int{"B": 20}}
	if err := api.saveWeightApplication(context.Background(), session, "round", &app); err != nil {
		t.Fatal(err)
	}
	plan := func(extra string) map[string]any {
		t.Helper()
		body := `{"batch_code":"round","term_code":"2026-2027-1","grade_size":5000,"items":[{"class_id":"A","course_code":"A","utility":8,"plan_group_id":"g"},{"class_id":"B","course_code":"B","utility":2,"plan_group_id":"g"}],` + extra + `}`
		response := apiRequest(handler, "POST", "/api/course-selection/jwxk/weights/plan", body, cookie)
		var data map[string]any
		if response.Code != 200 || json.Unmarshal(response.Body.Bytes(), &data) != nil {
			t.Fatal(response.Body.String())
		}
		return data
	}
	held := plan(`"held_only":true`)
	rows := jwxkArchiveRows(held["items"])
	if len(rows) != 2 || rows[1]["was_pinned"] != true || rows[1]["pinned"] == true || academic.Number(rows[1]["bid"]) >= 20 || academic.Number(rows[1]["bid"]) < 5 {
		t.Fatal(held)
	}
	comparison := plan(`"groups":[{"group_id":"g","name":"任务","target_count":2}]`)
	rows = jwxkArchiveRows(comparison["items"])
	if len(rows) != 2 || rows[1]["pinned"] != true || academic.Number(rows[1]["bid"]) != 20 || comparison["unrestricted"] == nil || len(client.writes) > 0 {
		t.Fatal(comparison, client.writes)
	}
}

func TestWeightPinInvalidatesPreparedWithdrawal(t *testing.T) {
	client := &weightTaskClient{weightApplyClient: weightApplyClient{weights: map[string]int{"B": 30}}}
	api, handler, cookie, session, id := weightTaskSetup(t, client)
	prepareWeightTaskMarket(t, api, session, id)
	response := apiRequest(handler, "POST", "/api/course-selection/jwxk/weights/apply", `{"batch_code":"round","term_code":"2026-2027-1","items":[{"class_id":"B","course_code":"B","teaching_class_type":"FANKC","weight":30,"current_class_id":"B","current_weight":30,"pinned":true,"was_pinned":false}]}`, cookie)
	if response.Code != 200 {
		t.Fatal(response.Body.String())
	}
	task := runSelectionTaskTick(t, api, session, id)
	if task.WeightApplication != nil || task.WeightStatus["retry_strategy"] != true || len(client.writes) > 0 {
		t.Fatal("stale plan was not invalidated", task, client.writes)
	}
	task = runSelectionTaskTick(t, api, session, id)
	job, ok := api.resources.Job(session, task.WeightScanJob)
	if !ok {
		t.Fatal(task)
	}
	select {
	case <-job.done:
	case <-time.After(5 * time.Second):
		t.Fatal("scan stalled")
	}
	task = runSelectionTaskTick(t, api, session, id)
	if task.WeightApplication != nil || len(client.writes) > 0 || academic.Number(task.WeightStatus["used"]) != 30 {
		t.Fatal("full-budget pin did not satisfy target", task, client.writes)
	}
	if task.WeightStatus["next_rebalance_at"] == nil || api.jwxkTaskDue(session, task, time.Now().Add(29*time.Minute)) {
		t.Fatal("an unchanged plan should sleep until the next calculation", task.NextAttempt)
	}
}

func TestWeightSleepsUntilNextStrategyAndWakesForEarlierDeadline(t *testing.T) {
	api, _, _, session, id := weightTaskSetup(t, &weightTaskClient{})
	task := readSelectionTask(t, api, session, id)
	clock := time.UnixMilli(1794800000000).UTC()
	last := clock.Add(-10*time.Minute - 33*time.Second)
	task.WeightStatus["last_strategy_at"] = last.Format(time.RFC3339Nano)
	task.End = clock.Add(time.Hour).Format(time.RFC3339)
	if err := api.saveAutomationTask(context.Background(), session, &task); err != nil {
		t.Fatal(err)
	}
	task = runSelectionTaskTick(t, api, session, id)
	next, err := time.Parse(time.RFC3339Nano, task.NextAttempt)
	if err != nil || task.WeightStatus["next_rebalance_at"] != last.Add(30*time.Minute).Format(time.RFC3339Nano) || task.WeightStatus["scheduled_at"] != nil {
		t.Fatal("wrong interval target", task.WeightStatus, task.NextAttempt)
	}
	runtime := api.accounts.Runtime(session)
	sample := runtime.jwxkSchedule.Load().sampledAt
	if next.Sub(sample) != 19*time.Minute+27*time.Second || api.jwxkTaskDue(session, task, next.Add(-time.Millisecond)) || !api.jwxkTaskDue(session, task, next) {
		t.Fatal("idle task must wait for the full remaining interval", next.Sub(sample))
	}
	if err := api.tickJWXKSelectionTask(context.Background(), runtime, session, id); err != nil || readSelectionTask(t, api, session, id).Attempts != task.Attempts {
		t.Fatal("idle task polled the school early", err)
	}
	changed := map[string]any{"official_time": clock.UnixMilli(), "batches": []map[string]any{{"code": task.Batch, "end_time": clock.Add(10 * time.Minute).Format(time.RFC3339)}}}
	lastCheck, err := time.Parse(time.RFC3339Nano, task.LastAttempt)
	if err != nil {
		t.Fatal(err)
	}
	runtime.RecordJWXKSchedule(changed, lastCheck.Add(-time.Millisecond))
	if api.jwxkTaskDue(session, task, time.Now()) {
		t.Fatal("a stale clock sample interrupted the wait")
	}
	runtime.RecordJWXKSchedule(changed, lastCheck)
	if !api.jwxkTaskDue(session, task, time.Now()) {
		t.Fatal("an earlier observed deadline must interrupt the wait")
	}
	if _, err := task.SyncTimes(clock.Add(-time.Hour).Format(time.RFC3339), clock.Add(40*time.Minute).Format(time.RFC3339), clock); err != nil || task.NextAttempt != "" || task.WeightStatus["next_rebalance_at"] != nil {
		t.Fatal("explicit time change retained the old timer", err)
	}
}

func TestWeightFinalAdjustmentPreemptsRebalanceAndThenSleepsUntilClose(t *testing.T) {
	now := time.Date(2026, 12, 28, 10, 23, 21, 0, time.UTC)
	end := now.Add(20 * time.Minute)
	settings := academic.DefaultJWXKAutomationSettings()
	task := academic.JWXKAutomationTask{WeightStatus: map[string]any{"last_strategy_at": now.Add(-10 * time.Minute).Format(time.RFC3339)}}
	kind, at := weightStrategySchedule(&task, settings, now, end)
	if kind != "final_check" || !at.Equal(end.Add(-3*time.Minute)) {
		t.Fatal(kind, at)
	}
	settings.ForceFinalRebalance = false
	kind, at = weightStrategySchedule(&task, settings, now, end)
	waitForWeightStrategy(&task, kind, at, now, now, end)
	if kind != "" || task.NextAttempt != end.Format(time.RFC3339) || task.WeightStatus["next_rebalance_at"] != nil {
		t.Fatal("a calculation at the deadline must be skipped", task)
	}
}

func TestWeightDeadlineCatchupAndSettingsWake(t *testing.T) {
	client := &weightTaskClient{weightApplyClient: weightApplyClient{weights: map[string]int{"B": 30}}}
	api, handler, cookie, session, id := weightTaskSetup(t, client)
	settings := func(body string) {
		t.Helper()
		response := apiRequest(handler, "PUT", "/api/course-selection/jwxk/batches/round/automation-settings", body, cookie)
		if response.Code != 200 {
			t.Fatal(response.Body.String())
		}
	}
	settings(`{"strategy_schedule_mode":"final_windows","final_notice_minutes":1,"final_notice_latest_enabled":false}`)
	task := readSelectionTask(t, api, session, id)
	// 学校时钟比计划点晚 10 秒，重启后按持久化窗口补算。
	clock := time.UnixMilli(1794800000000)
	task.End = clock.Add(110 * time.Second).UTC().Format(time.RFC3339)
	if err := api.saveAutomationTask(context.Background(), session, &task); err != nil {
		t.Fatal(err)
	}
	task = runSelectionTaskTick(t, api, session, id)
	if task.WeightScanJob != "" || task.WeightStatus["scheduled_at"] == nil || task.NextAttempt == "" {
		t.Fatal(task)
	}
	if next, err := time.Parse(time.RFC3339Nano, task.NextAttempt); err != nil || next.Sub(api.accounts.Runtime(session).jwxkSchedule.Load().sampledAt) != 50*time.Second {
		t.Fatal("wrong final-only wakeup time", next, err)
	}
	settings(`{"strategy_schedule_mode":"final_windows","final_notice_minutes":2,"final_notice_latest_enabled":false}`)
	if task = readSelectionTask(t, api, session, id); task.NextAttempt != "" || task.WeightStatus["scheduled_at"] != nil {
		t.Fatal("sleeping task not rearmed", task)
	}
	task.WeightScanJob = "previous-process"
	task.WeightStatus["active_window"] = "final_notice"
	if err := api.saveAutomationTask(context.Background(), session, &task); err != nil {
		t.Fatal(err)
	}
	task = prepareWeightTaskMarket(t, api, session, id)
	for i := 0; i < 3; i++ {
		next, err := time.Parse(time.RFC3339Nano, task.NextAttempt)
		if err != nil || time.Until(next) > 2*time.Second || task.WeightStatus["final_notice_executed"] == true {
			t.Fatal("premature completion or missed window", task)
		}
		task = runSelectionTaskTick(t, api, session, id)
	}
	if task.WeightStatus["final_notice_executed"] != true || len(client.writes) != 2 || client.weights["A"] != 30 {
		t.Fatal(task, client.writes)
	}
	task = runSelectionTaskTick(t, api, session, id)
	if task.WeightScanJob != "" || len(client.writes) != 2 {
		t.Fatal("deadline repeated", task)
	}
	if task.WeightStatus["scheduled_at"] != nil || task.WeightStatus["next_rebalance_at"] != nil || task.WeightStatus["round_end_at"] != task.End {
		t.Fatal("finished final window should only wait for the end", task.WeightStatus)
	}
}

func TestManualWeightWaitForBusyTaskIsBounded(t *testing.T) {
	client := &weightTaskClient{weightApplyClient: weightApplyClient{weights: map[string]int{"A": 10}}}
	api, handler, cookie, session, _ := weightTaskSetup(t, client)
	release, err := api.resources.acquireAccount(context.Background(), session)
	if err != nil {
		t.Fatal(err)
	}
	response := apiRequest(handler, "POST", "/api/course-selection/jwxk/weights/budget", `{"batch_code":"round"}`, cookie)
	release()
	var details map[string]any
	if response.Code != http.StatusServiceUnavailable || json.Unmarshal(response.Body.Bytes(), &details) != nil || details["error_code"] != "BUSY" {
		t.Fatal(response)
	}
	response = apiRequest(handler, "POST", "/api/course-selection/jwxk/weights/budget", `{"batch_code":"round"}`, cookie)
	if response.Code != http.StatusOK || len(client.writes) != 0 {
		t.Fatal(response, client.writes)
	}
}

func TestWeightTaskStartScopesCalculationAndKeepsOtherBids(t *testing.T) {
	client := &weightTaskClient{weightApplyClient: weightApplyClient{weights: map[string]int{"B": 10}}}
	api, handler, cookie, session, id := weightTaskSetup(t, client)
	task := readSelectionTask(t, api, session, id)
	task.Groups = append(task.Groups, academic.JWXKPlanGroup{ID: "other", Name: "保留组", Target: 1})
	task.BoundGroups = append(task.BoundGroups, "other")
	task.Items[1]["plan_group_id"] = "other"
	task.Status, task.Desired = "draft", "paused"
	if err := api.saveAutomationTask(context.Background(), session, &task); err != nil {
		t.Fatal(err)
	}
	start := func(revision int64, groups []string, want int) {
		t.Helper()
		payload, _ := json.Marshal(map[string]any{"task_id": id, "revision": revision, "group_ids": groups, "weight_limit": 15})
		response := apiRequest(handler, "POST", "/api/course-selection/jwxk/automation/tasks/start", string(payload), cookie)
		if response.Code != want {
			t.Fatal(response)
		}
	}
	start(task.Revision-1, []string{"g"}, 409)
	for _, ids := range [][]string{{}, {"unknown"}, {"g", "g"}} {
		start(task.Revision, ids, 422)
	}
	start(task.Revision, []string{"g"}, 200)
	task = prepareWeightTaskMarket(t, api, session, id)
	if len(task.Items) != 2 || len(task.Groups) != 2 || len(task.WeightApplication.Items) != 1 || task.WeightApplication.Items[0]["class_id"] != "A" || academic.Number(task.WeightStatus["budget"]) != 15 {
		t.Fatal("inactive group lost or its bid reclaimed", task)
	}
	task = runSelectionTaskTick(t, api, session, id)
	if len(client.writes) != 1 || client.writes[0] != "add:A" || client.weights["B"] != 10 || client.weights["A"] != 15 {
		t.Fatal(client.writes, client.weights)
	}
	action := func(name string) {
		t.Helper()
		payload, _ := json.Marshal(map[string]string{"task_id": id})
		response := apiRequest(handler, "POST", "/api/course-selection/jwxk/automation/tasks/"+name, string(payload), cookie)
		if response.Code != 200 {
			t.Fatal(response)
		}
		task = readSelectionTask(t, api, session, id)
	}
	action("pause")
	start(task.Revision, []string{"other"}, 422)
	action("start")
	runSelectionTaskTick(t, api, session, id)
	action("pause")
	start(task.Revision, []string{"other"}, 200)
	task = readSelectionTask(t, api, session, id)
	if len(task.WeightPlan().Items) != 1 || task.WeightPlan().Items[0]["class_id"] != "B" || task.WeightStatus["recommendation"] != nil || task.WeightStatus["last_strategy_at"] == nil {
		t.Fatal(task)
	}
}

func TestWeightGoalsSyncIntoRunningTaskBeforeWrites(t *testing.T) {
	for _, mode := range []string{"all", "credits"} {
		t.Run(mode, func(t *testing.T) {
			client := &weightTaskClient{weightApplyClient: weightApplyClient{weights: map[string]int{"A": 30}}}
			api, handler, cookie, session, id := weightTaskSetup(t, client)
			task := readSelectionTask(t, api, session, id)
			plan := task.JWXKSavedPlan
			plan.Revision = 0 // 任务已有版本，方案首次保存。
			plan.Groups[0] = academic.JWXKPlanGroup{ID: "g", Name: "选修", TargetMode: mode}
			if mode == "credits" {
				plan.Groups[0].TargetCredits = 2.5
			}
			if err := api.saveJWXKRounds(context.Background(), session, map[string]any{"batches": []map[string]any{{"code": task.Batch, "term_code": task.Term, "selection_type_code": "04"}}}); err != nil {
				t.Fatal(err)
			}
			payload, _ := json.Marshal(plan)
			if response := apiRequest(handler, "POST", "/api/course-selection/jwxk/plan/save", string(payload), cookie); response.Code != 200 {
				t.Fatal(response)
			}
			if mode == "all" {
				task = prepareWeightTaskMarket(t, api, session, id)
				if task.Groups[0].TargetMode != mode || len(task.WeightApplication.Items) != 2 {
					t.Fatal("all did not include both courses", task)
				}
			} else {
				// 测试市场未提供 XF，应停在核验，不能退掉原有 30 点志愿。
				task = runSelectionTaskTick(t, api, session, id)
				job, ok := api.resources.Job(session, task.WeightScanJob)
				if !ok {
					t.Fatal("missing scan")
				}
				select {
				case <-job.done:
				case <-time.After(5 * time.Second):
					t.Fatal("scan timeout")
				}
				task = runSelectionTaskTick(t, api, session, id)
				if task.Status != "needs_review" || task.Desired != "paused" || task.WeightApplication != nil {
					t.Fatal(task)
				}
			}
			if len(client.writes) > 0 {
				t.Fatal("unexpected write", client.writes)
			}
		})
	}
}

func TestWeightTaskAllowsOverlappingClassesAfterOfficialChecks(t *testing.T) {
	client := &weightTaskClient{weightApplyClient: weightApplyClient{weights: map[string]int{}}, overlapping: true}
	api, _, _, session, id := weightTaskSetup(t, client)
	task := readSelectionTask(t, api, session, id)
	task.Groups[0] = academic.JWXKPlanGroup{ID: "g", Name: "目标", TargetMode: "all"}
	if err := api.saveAutomationTask(context.Background(), session, &task); err != nil {
		t.Fatal(err)
	}
	task = prepareWeightTaskMarket(t, api, session, id)
	if len(task.WeightApplication.Items) != 2 || len(client.writes) != 0 {
		t.Fatal("expected both classes in the proposal before any writes", task.WeightApplication, client.writes)
	}
	for step := 0; step < 4 && task.WeightApplication != nil; step++ {
		task = runSelectionTaskTick(t, api, session, id)
	}
	if task.WeightApplication != nil || task.Status != "waiting" || len(client.writes) != 2 || client.weights["A"] < 5 || client.weights["B"] < 5 || client.weights["A"]+client.weights["B"] != 30 {
		t.Fatal(task.Status, task.Message, client.writes, client.weights)
	}
}

func TestWeightTaskRefreshesMarketThenAppliesOneStepAtATime(t *testing.T) {
	client := &weightTaskClient{weightApplyClient: weightApplyClient{weights: map[string]int{"A": 5, "B": 25}}}
	api, _, _, session, id := weightTaskSetup(t, client)
	prepareWeightTaskMarket(t, api, session, id)
	if len(client.writes) != 0 {
		t.Fatal("model generation wrote to school")
	}
	completed := false
	for step := 0; step < 8; step++ {
		before := len(client.writes)
		task := runSelectionTaskTick(t, api, session, id)
		if len(client.writes)-before > 1 || task.Status == "needs_review" {
			t.Fatal("step limit or valid strategy failed", task, client.writes)
		}
		if task.WeightApplication == nil && task.WeightStatus["phase"] == "idle" {
			completed = true
			break
		}
	}
	if !completed || len(client.writes) == 0 {
		t.Fatal("strategy did not complete", client.writes)
	}
	before := len(client.writes)
	task := runSelectionTaskTick(t, api, session, id)
	if task.WeightScanJob != "" || len(client.writes) != before {
		t.Fatal("strategy bypassed minimum interval", task)
	}
	client.weights = map[string]int{}
	task.WeightStatus["retry_strategy"] = true
	if err := api.saveAutomationTask(context.Background(), session, &task); err != nil {
		t.Fatal(err)
	}
	prepareWeightTaskMarket(t, api, session, id)
	for step := 0; step < 8; step++ {
		task = runSelectionTaskTick(t, api, session, id)
		if task.WeightApplication == nil || task.Status == "needs_review" {
			break
		}
	}
	if task.WeightApplication != nil || task.Status == "needs_review" || len(client.writes) <= before {
		t.Fatal("fresh cycle did not handle externally removed old result", task, client.writes)
	}
}

func TestWeightTaskUnknownWithdrawalPausesAndEndedRoundNeverStartsNext(t *testing.T) {
	client := &weightTaskClient{weightApplyClient: weightApplyClient{weights: map[string]int{"A": 5, "B": 25}, unknownDrop: true}}
	api, handler, cookie, session, id := weightTaskSetup(t, client)
	prepareWeightTaskMarket(t, api, session, id)
	task := runSelectionTaskTick(t, api, session, id)
	if task.Status != "needs_review" || task.WeightApplication == nil || len(client.writes) != 1 {
		t.Fatal(task, client.writes)
	}
	apiRequest(handler, "POST", "/api/course-selection/jwxk/automation/tasks/start", `{"task_id":"`+id+`"}`, cookie)
	fresh := NewAPI(api.database, api.accounts, "test")
	api.accounts.mutex.Lock()
	api.accounts.automationTick = nil
	api.accounts.mutex.Unlock()
	task = runSelectionTaskTick(t, fresh, session, id)
	if task.Status != "needs_review" || len(client.writes) != 1 {
		t.Fatal("unknown write replayed after restart", task, client.writes)
	}
	delete(client.weights, "A")
	client.ended = true
	apiRequest(handler, "POST", "/api/course-selection/jwxk/automation/tasks/start", `{"task_id":"`+id+`"}`, cookie)
	runSelectionTaskTick(t, fresh, session, id)
	task = runSelectionTaskTick(t, fresh, session, id)
	if task.Status != "failed" || len(client.writes) != 1 {
		t.Fatal("ended round continued new writes", task, client.writes)
	}
}

func TestWeightStrategyTriggerHonorsIntervalAndFinalWindows(t *testing.T) {
	now := time.Date(2026, 11, 15, 7, 0, 0, 0, time.UTC)
	settings := academic.DefaultJWXKAutomationSettings()
	task := academic.JWXKAutomationTask{WeightStatus: map[string]any{"last_strategy_at": now.Format(time.RFC3339Nano)}}
	end := now.Add(time.Hour)
	if trigger := weightStrategyTrigger(&task, settings, now.Add(time.Minute), end); trigger != "" {
		t.Fatal(trigger)
	}
	if trigger := weightStrategyTrigger(&task, settings, now.Add(30*time.Minute), end); trigger != "interval" {
		t.Fatal(trigger)
	}
	if trigger := weightStrategyTrigger(&task, settings, end.Add(-3*time.Minute), end); trigger != "final_check" {
		t.Fatal(trigger)
	}
	task.WeightStatus["final_check_executed"] = true
	if got := weightStrategyTrigger(&task, settings, end.Add(-time.Minute), end); got != "" {
		t.Fatal("interval repeated after final check", got)
	}
	delete(task.WeightStatus, "final_check_executed")
	settings.StrategyScheduleMode = "final_windows"
	for _, state := range []map[string]any{{}, {"retry_strategy": true}} {
		fresh := academic.JWXKAutomationTask{WeightStatus: state}
		if got := weightStrategyTrigger(&fresh, settings, now, end); got != "" {
			t.Fatal("started before final window", got)
		}
	}
	for _, lead := range []time.Duration{5, 3} {
		if got := weightStrategyTrigger(&task, settings, end.Add(-lead*time.Minute), end); got != "final_notice" {
			t.Fatal(got)
		}
	}
	task.WeightStatus["final_notice_executed"] = true
	if trigger := weightStrategyTrigger(&task, settings, end.Add(-time.Minute), end); trigger != "" {
		t.Fatal("repeated final window", trigger)
	}
}

func TestWeightSwitchToDeadlineStopsPreparedIntervalBeforeFirstWrite(t *testing.T) {
	client := &weightTaskClient{weightApplyClient: weightApplyClient{weights: map[string]int{"A": 5, "B": 25}}}
	api, handler, cookie, session, id := weightTaskSetup(t, client)
	prepareWeightTaskMarket(t, api, session, id)
	response := apiRequest(handler, "PUT", "/api/course-selection/jwxk/batches/round/automation-settings", `{"strategy_schedule_mode":"final_windows","force_final_rebalance":true}`, cookie)
	if response.Code != 200 {
		t.Fatal(response)
	}
	task := runSelectionTaskTick(t, api, session, id)
	if len(client.writes) > 0 || task.WeightApplication != nil || task.WeightScanJob != "" || task.WeightStatus["recommendation"] != nil || task.Status != "waiting" {
		t.Fatal("obsolete interval plan executed after mode switch", task, client.writes)
	}
}

func TestWeightTaskEndedBeforeFirstWriteRetainsUnsentPlanWithoutSubmitting(t *testing.T) {
	client := &weightTaskClient{weightApplyClient: weightApplyClient{weights: map[string]int{"A": 5, "B": 25}}}
	api, _, _, session, id := weightTaskSetup(t, client)
	prepareWeightTaskMarket(t, api, session, id)
	client.ended = true
	task := runSelectionTaskTick(t, api, session, id)
	if task.Status != "failed" || len(client.writes) != 0 {
		t.Fatal(task, client.writes)
	}
	if app, err := api.readWeightApplication(context.Background(), session, "round"); err != nil || app.Revision != 0 {
		t.Fatal("created an application after the deadline", app, err)
	}
}

func TestWeightTaskCannotReviveCancelledApplicationAfterDeadline(t *testing.T) {
	client := &weightTaskClient{weightApplyClient: weightApplyClient{weights: map[string]int{"A": 5, "B": 25}}}
	api, _, _, session, id := weightTaskSetup(t, client)
	prepareWeightTaskMarket(t, api, session, id)
	runSelectionTaskTick(t, api, session, id)
	ctx := context.Background()
	app, err := api.readWeightApplication(ctx, session, "round")
	if err != nil || app.Phase != "withdraw" || len(client.writes) != 1 {
		t.Fatal(app, err, client.writes)
	}
	app.Phase = "cancelled"
	if err := api.saveWeightApplication(ctx, session, "round", &app); err != nil {
		t.Fatal(err)
	}
	client.ended = true
	task := runSelectionTaskTick(t, api, session, id)
	current, err := api.readWeightApplication(ctx, session, "round")
	if err != nil || current.Revision != app.Revision || current.Phase != "cancelled" || task.Status != "failed" || len(client.writes) != 1 {
		t.Fatal(current, err, task.Status, client.writes)
	}
}

func TestWeightTaskMissingMarketDoesNotCalculateOrWrite(t *testing.T) {
	client := &weightTaskClient{weightApplyClient: weightApplyClient{weights: map[string]int{"A": 5, "B": 25}}, missingMarket: true}
	api, _, _, session, id := weightTaskSetup(t, client)
	task := runSelectionTaskTick(t, api, session, id)
	job, exists := api.resources.Job(session, task.WeightScanJob)
	if !exists {
		t.Fatal(task)
	}
	select {
	case <-job.done:
	case <-time.After(5 * time.Second):
		t.Fatal("scan did not finish")
	}
	task = runSelectionTaskTick(t, api, session, id)
	if task.WeightApplication != nil || len(client.writes) != 0 || academic.Text(task.Execution["last_error_type"]) == "" {
		t.Fatal("missing bidders produced executable strategy", task)
	}
}

func TestWeightTaskUnchangedPlanDoesNotScheduleWrites(t *testing.T) {
	client := &weightTaskClient{weightApplyClient: weightApplyClient{weights: map[string]int{"A": 30}}}
	api, _, _, session, id := weightTaskSetup(t, client)
	task := runSelectionTaskTick(t, api, session, id)
	job, exists := api.resources.Job(session, task.WeightScanJob)
	if !exists {
		t.Fatal(task)
	}
	select {
	case <-job.done:
	case <-time.After(5 * time.Second):
		t.Fatal("scan timeout")
	}
	task = runSelectionTaskTick(t, api, session, id)
	if task.WeightApplication != nil || len(client.writes) > 0 || task.WeightStatus["last_adjusted_at"] != nil || academic.Number(task.WeightStatus["used"]) != 30 || task.WeightStatus["phase"] != "idle" {
		t.Fatal(task)
	}
}

func TestWeightTaskPreservesChangesAfterCalculation(t *testing.T) {
	client := &weightTaskClient{weightApplyClient: weightApplyClient{weights: map[string]int{"A": 5, "B": 25}}}
	api, _, _, session, id := weightTaskSetup(t, client)
	prepareWeightTaskMarket(t, api, session, id)
	client.weights["B"] = 10
	task := runSelectionTaskTick(t, api, session, id)
	if len(client.writes) != 0 || task.Status != "needs_review" || task.WeightApplication != nil {
		t.Fatal(task, client.writes)
	}
}

func TestWeightTaskRechecksRemainingDrops(t *testing.T) {
	client := &weightTaskClient{weightApplyClient: weightApplyClient{weights: map[string]int{"A": 5, "B": 25}}}
	api, _, _, session, id := weightTaskSetup(t, client)
	prepareWeightTaskMarket(t, api, session, id)
	runSelectionTaskTick(t, api, session, id)
	if len(client.writes) != 1 || client.writes[0] != "drop:A" {
		t.Fatal(client.writes)
	}
	client.weights["B"] = 10
	task := runSelectionTaskTick(t, api, session, id)
	if len(client.writes) != 1 || task.Status != "needs_review" || client.weights["B"] != 10 {
		t.Fatal(task, client.writes)
	}
}
