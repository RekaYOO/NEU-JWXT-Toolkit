package application

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/campus"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

func manualFixtureTask(id string) academic.JWXKAutomationTask {
	request := academic.DefaultJWXKAutomationRequest()
	request.Term, request.Batch = "term", "round"
	request.Groups = []academic.JWXKPlanGroup{{ID: "main", Name: "通识", Target: 1}}
	request.Items = []map[string]any{
		{"course_code": "C1", "course_name": "主选课", "class_id": "class", "utility": 10, "plan_group_id": "main", "teaching_class_type": "XGKC"},
		{"course_code": "C2", "course_name": "备选课", "class_id": "backup", "utility": 5, "plan_group_id": "main", "teaching_class_type": "XGKC"},
	}
	return academic.JWXKAutomationTask{JWXKAutomationRequest: request, ID: id, Status: "waiting", Desired: "running", Execution: map[string]any{"events": []any{map[string]any{"message": "启动"}}}}
}

func TestManualTaskScope(t *testing.T) {
	action := manualAction{Term: "term", Batch: "round", Courses: []manualCourse{{Code: "c2", Class: "backup", Withdraw: true}}}
	task := manualFixtureTask("task")
	task.Policy = "preferred"
	if action.impact(task) != nil {
		t.Fatal("只等首选不抢低档备选")
	}
	task.Policy = "upgrade"
	if effect := action.impact(task); effect == nil || !effect.Risk {
		t.Fatal(effect)
	}
	action.Courses[0].Withdraw = false
	if effect := action.impact(task); effect == nil || effect.Risk {
		t.Fatal("手动选中可直接计入目标", effect)
	}
	task.Type = "vacancy_swap"
	task.SwapGroups = []academic.JWXKSwapGroup{{Target: academic.JWXKAutomationCourse{Course: "C3", Class: "new", Name: "换入课"}, Drop: []academic.JWXKAutomationCourse{{Course: "C2", Class: "backup", Name: "原课"}}}}
	if effect := action.impact(task); effect == nil || !effect.Risk || !strings.Contains(effect.Effect, "原课") {
		t.Fatal(effect)
	}
	action.Courses[0].Class = "other"
	if action.impact(task) != nil {
		t.Fatal("同课号另一班不会成为待退班")
	}
	task = manualFixtureTask("weight")
	task.Type = "weight_strategy"
	task.Items[1]["plan_group_id"] = "excluded"
	task.ActiveWeightGroups = []string{"main"}
	action.Bid = true
	action.Courses[0].Withdraw = true
	if action.impact(task) != nil {
		t.Fatal("未参与的方案组")
	}
	action.Courses[0].Code = "C1"
	if effect := action.impact(task); effect == nil || !effect.Risk {
		t.Fatal(effect)
	}
	action.Courses[0].Withdraw = false
	if effect := action.impact(task); effect == nil || effect.Risk {
		t.Fatal("调点时保留任务", effect)
	}
	action.Courses[0].Withdraw = true
	action.Batch = "other"
	if action.impact(task) != nil {
		t.Fatal("其他轮次未录取的志愿不可用作本轮已选课")
	}
	action.Bid = false
	if effect := action.impact(task); effect == nil || !effect.Risk {
		t.Fatal("跨轮已录取课程退选", effect)
	}
	task.Term = "past"
	if action.impact(task) != nil {
		t.Fatal("不同学期")
	}
	task.Term, task.Desired, task.Status = "term", "paused", "draft"
	if action.impact(task) != nil {
		t.Fatal("未启动的任务")
	}
}

func manualFixture(t *testing.T, client CampusClient) (*API, http.Handler, *http.Cookie, store.Session) {
	t.Helper()
	api, handler := testApplication(t, "remote-multi")
	api.accounts.mutex.Lock()
	api.accounts.automationTick = nil
	api.accounts.mutex.Unlock()
	if err := api.database.AddAccount(context.Background(), "student-a"); err != nil {
		t.Fatal(err)
	}
	api.accounts.factory = func(string) (CampusClient, error) { return client, nil }
	cookie := loginCookie(t, handler, "student-a")
	session, err := api.database.Session(context.Background(), cookie.Value)
	if err != nil {
		t.Fatal(err)
	}
	return api, handler, cookie, session
}

func saveManualFixtureTask(t *testing.T, api *API, session store.Session, task academic.JWXKAutomationTask) {
	t.Helper()
	if err := api.saveAutomationTask(context.Background(), session, &task); err != nil {
		t.Fatal(err)
	}
}

const manualPreview = "/api/course-selection/jwxk/automation/impact"
const manualDrop = "/api/course-selection/jwxk/courses/deselect"
const dropBody = `{"batch_code":"round","class_id":"class","selection_source":"yxkcyx"}`

func reviewedBody(t *testing.T, handler http.Handler, cookie *http.Cookie, action manualAction, body string, choices map[string]bool) string {
	t.Helper()
	payload, _ := json.Marshal(action)
	response := apiRequest(handler, "POST", manualPreview, string(payload), cookie)
	var effects []taskImpact
	if response.Code != 200 || json.Unmarshal(response.Body.Bytes(), &effects) != nil || len(effects) != len(choices) {
		t.Fatal(response.Code, response.Body.String())
	}
	decisions := map[string]bool{}
	for _, effect := range effects {
		pause, ok := choices[effect.ID]
		if !ok || effect.ReviewKey == "" || !effect.Risk {
			t.Fatal(effect)
		}
		decisions[effect.ReviewKey] = pause
	}
	encoded, _ := json.Marshal(decisions)
	return strings.TrimSuffix(body, "}") + `,"pause_tasks":` + string(encoded) + "}"
}

func TestManualTaskWindowsAndEligibleCandidates(t *testing.T) {
	ctx := context.Background()
	client := &jwxkRemovalClient{jwxkMutationClient: jwxkMutationClient{testCampusClient: testCampusClient{account: "student-a"}, visible: true}}
	api, handler, cookie, session := manualFixture(t, client)
	// 特意让本机与学校日期相差数年。等待执行的补选仍有风险，正在收尾的任务只读对账。
	now := time.Date(2024, 1, 1, 0, 0, 0, 0, time.UTC)
	rounds := []map[string]any{
		{"code": "closed", "term_code": "term", "selection_type_code": "02", "end_time": "2024-01-01 08:00:00"},
		{"code": "next", "term_code": "term", "selection_type_code": "02", "name": "下一轮补选", "begin_time": "2024-01-02 08:00:00", "end_time": "2024-01-03 08:00:00"},
		{"code": "changed", "term_code": "term", "selection_type_code": "04"},
		{"code": "reused", "term_code": "other-term", "selection_type_code": "02"},
	}
	runtime := api.accounts.Runtime(session)
	runtime.RecordJWXKSchedule(map[string]any{"official_time": now.UnixMilli(), "batches": rounds}, time.Now())
	for _, code := range []string{"closed", "next", "changed", "reused", "expired", "disjoint", "finishing", "backup", "paused", "done"} {
		task := manualFixtureTask(code)
		task.Batch = code
		switch code {
		case "closed":
			task.End = now.Add(time.Hour).Format(time.RFC3339)
			task.PendingSelection = &academic.JWXKSelect{Class: "class", Course: "C1"}
		case "expired":
			task.End = now.Format(time.RFC3339)
		case "disjoint":
			task.Batch, task.End = "next", now.Add(time.Hour).Format(time.RFC3339)
		case "finishing":
			task.Execution["round_ended"] = true
		case "backup":
			task.Policy, task.Items[0]["utility"] = "preferred", 1
		case "paused":
			task.Status, task.Desired = "paused", "paused"
		case "done":
			task.Status = "success"
		}
		saveManualFixtureTask(t, api, session, task)
	}
	action := manualAction{Term: "term", Batch: "closed", Courses: []manualCourse{{Code: "C1", Class: "class", Withdraw: true}}}
	effects, err := api.manualTaskImpacts(ctx, session, action)
	if err != nil || len(effects) != 1 || effects[0].ID != "next" || effects[0].BatchName != "下一轮补选" {
		t.Fatal(effects, err)
	}
	// 独立退课也使用同样的窗口，关闭会话内校时后从本地轮次快照识别旧任务。
	if err := api.saveJWXKRounds(ctx, session, map[string]any{"batches": rounds}); err != nil {
		t.Fatal(err)
	}
	runtime.jwxkSchedule.Store(nil)
	old := manualFixtureTask("expired-local")
	old.Batch = "closed"
	saveManualFixtureTask(t, api, session, old)
	action.Batch = ""
	payload, _ := json.Marshal(action)
	res := apiRequest(handler, "POST", manualPreview, string(payload), cookie)
	if res.Code != 200 || strings.Contains(res.Body.String(), "expired-local") || client.removals != 0 {
		t.Fatal(res)
	}
	// 旧快照里的未来时间不能让已经收尾的任务再次成为关联项。学校重新开放后按最新时段判断。
	row := map[string]any{"code": "finishing", "term_code": "term", "selection_type_code": "02", "end_time": "2099-01-03 08:00:00"}
	data := map[string]any{"batches": []map[string]any{row}, "official_time": now.UnixMilli()}
	if err := api.saveJWXKRounds(ctx, session, data); err != nil {
		t.Fatal(err)
	}
	finishing := readSelectionTask(t, api, session, "finishing")
	if effect, err := api.relevantTask(ctx, session, action, finishing); err != nil || effect != nil {
		t.Fatal(effect, err)
	}
	runtime.RecordJWXKSchedule(data, time.Now())
	if effect, err := api.relevantTask(ctx, session, action, finishing); err != nil || effect == nil {
		t.Fatal(effect, err)
	}
}

func TestManualTaskConfirmationFollowsScopeNotPollRevision(t *testing.T) {
	client := &jwxkRemovalClient{jwxkMutationClient: jwxkMutationClient{testCampusClient: testCampusClient{account: "student-a"}, visible: true}}
	api, handler, cookie, session := manualFixture(t, client)
	task := manualFixtureTask("first")
	saveManualFixtureTask(t, api, session, task)
	action := manualAction{Term: "term", Batch: task.Batch, Courses: []manualCourse{{Code: "C1", Class: "class", Withdraw: true}}}
	body := reviewedBody(t, handler, cookie, action, dropBody, map[string]bool{"first": true})
	task = readSelectionTask(t, api, session, task.ID)
	task.Items[0]["class_id"] = "alternate"
	saveManualFixtureTask(t, api, session, task)
	if res := apiRequest(handler, "POST", manualDrop, body, cookie); res.Code != 409 || client.removals != 0 {
		t.Fatal("same name, different candidate", res)
	}
	body = reviewedBody(t, handler, cookie, action, dropBody, map[string]bool{"first": true})
	task = readSelectionTask(t, api, session, task.ID)
	task.Attempts++
	task.Execution["stage_code"] = "official_state"
	saveManualFixtureTask(t, api, session, task)
	if res := apiRequest(handler, "POST", manualDrop, body, cookie); res.Code != 200 || client.removals != 1 || readSelectionTask(t, api, session, task.ID).Status != "paused" {
		t.Fatal("normal polling interrupted confirmation", res)
	}
}

func TestManualWithdrawalOnlyReviewsFutureWeightWrites(t *testing.T) {
	ctx := context.Background()
	api, _, _, session := manualFixture(t, &testCampusClient{account: "student-a"})
	now := time.Now().UTC()
	task := manualFixtureTask("weight")
	task.Type, task.End = "weight_strategy", now.Add(time.Minute).Format(time.RFC3339)
	action := manualAction{Term: task.Term, Batch: task.Batch, Bid: true, Courses: []manualCourse{{Code: "C1", Class: "class", Withdraw: true}}}
	check := func(want bool) {
		t.Helper()
		effect, err := api.relevantTask(ctx, session, action, task)
		if err != nil || (effect != nil) != want {
			t.Fatal(want, effect, err)
		}
	}
	check(true)
	task.WeightStatus = map[string]any{"final_check_executed": true}
	check(false)
	task.WeightScanJob = "market"
	check(true)
	task.WeightScanJob = ""
	task.ActiveWeightGroups = []string{"main", "removed"}
	task.WeightStatus = nil
	check(false)
	task.ActiveWeightGroups = nil
	settings := academic.DefaultJWXKAutomationSettings()
	settings.ForceFinalRebalance = false
	payload, _ := json.Marshal(settings)
	if _, err := api.database.SaveForSession(ctx, session, jwxkAutomationSettingsNamespace, task.Batch, payload, 0, false); err != nil {
		t.Fatal(err)
	}
	task.WeightStatus = map[string]any{"last_strategy_at": now.Format(time.RFC3339Nano)}
	check(false)
	task.End = now.Add(time.Hour).Format(time.RFC3339)
	check(true)
	task.Type, task.SwapGroups = "vacancy_swap", []academic.JWXKSwapGroup{{ID: "done", Target: academic.JWXKAutomationCourse{Course: "C2", Class: "next"}, Drop: []academic.JWXKAutomationCourse{{Course: "C1", Class: "class"}}}}
	action.Bid = false
	task.SwapResults = map[string]any{"done": map[string]any{"status": "success"}}
	check(false)
	action.Courses[0] = manualCourse{Code: "C2", Class: "next", Withdraw: true}
	check(true)
}

func TestExpiredPeerDoesNotPreventUpgrade(t *testing.T) {
	api, _, _, session := manualFixture(t, &testCampusClient{account: "student-a"})
	task := manualFixtureTask("upgrade")
	peer := manualFixtureTask("other")
	peer.End = time.Now().Add(-time.Hour).Format(time.RFC3339)
	saveManualFixtureTask(t, api, session, peer)
	from := academic.JWXKAutomationCourse{Course: "C1", Class: "class"}
	target := academic.JWXKSelect{Batch: task.Batch, Course: "C3", Class: "target"}
	if ok, err := api.canDropForTarget(context.Background(), session, &task, from, target); err != nil || !ok {
		t.Fatal(task.Message, err)
	}
}

func TestManualWithdrawalRechecksTasksAndPausesOnlyChosen(t *testing.T) {
	for _, unknown := range []bool{false, true} {
		client := &jwxkRemovalClient{jwxkMutationClient: jwxkMutationClient{testCampusClient: testCampusClient{account: "student-a"}, visible: true}, uncertainRemoval: unknown}
		api, handler, cookie, session := manualFixture(t, client)
		saveManualFixtureTask(t, api, session, manualFixtureTask("first"))
		action := manualAction{Term: "term", Batch: "round", Courses: []manualCourse{{Code: "C1", Class: "class", Withdraw: true}}}
		stale := reviewedBody(t, handler, cookie, action, dropBody, map[string]bool{"first": true})
		extra := manualFixtureTask("second")
		extra.Batch = "next"
		saveManualFixtureTask(t, api, session, extra)
		for _, body := range []string{dropBody, stale} {
			if response := apiRequest(handler, "POST", manualDrop, body, cookie); response.Code != 409 || client.removals != 0 || readSelectionTask(t, api, session, "first").Status != "waiting" {
				t.Fatal(response, client.removals)
			}
		}
		body := reviewedBody(t, handler, cookie, action, dropBody, map[string]bool{"first": true, "second": false})
		if client.removals != 0 {
			t.Fatal("preview mutated enrollment")
		}
		for range 2 {
			res := apiRequest(handler, "POST", manualDrop, body, cookie)
			if res.Code != 200 || client.removals != 1 || strings.Contains(res.Body.String(), `"state":"unknown"`) != unknown {
				t.Fatal(res, client.removals)
			}
		}
		paused := readSelectionTask(t, api, session, "first")
		if paused.Status != "paused" || paused.Execution["stage_code"] != "manual_pause" || len(jwxkArchiveRows(paused.Execution["events"])) != 2 || readSelectionTask(t, api, session, "second").Status != "waiting" {
			t.Fatal(paused)
		}
		if err := paused.Action("start", time.Now()); err != nil || paused.Execution["stage_code"] == "manual_pause" || !paused.RestartReconcile {
			t.Fatal(paused, err)
		}
	}
}

type manualRefusalClient struct{ jwxkMutationClient }

func (client *manualRefusalClient) RequestService(ctx context.Context, input campus.ServiceRequest) ([]byte, error) {
	if input.Path == "/xsxk/elective/clazz/add" {
		client.writes++
		return []byte(`{"code":500,"msg":"课程已满"}`), nil
	}
	return client.jwxkMutationClient.RequestService(ctx, input)
}

func TestManualSelectRejectionRestoresSwap(t *testing.T) {
	client := &manualRefusalClient{jwxkMutationClient{testCampusClient: testCampusClient{account: "student-a"}}}
	api, handler, cookie, session := manualFixture(t, client)
	task := manualFixtureTask("swap")
	task.Type = "vacancy_swap"
	task.SwapGroups = []academic.JWXKSwapGroup{{Drop: []academic.JWXKAutomationCourse{{Course: "C1", Class: "class", Name: "原课"}}}}
	saveManualFixtureTask(t, api, session, task)
	action := manualAction{Term: "term", Batch: "round", Courses: []manualCourse{{Code: "C1", Class: "class"}}}
	body := reviewedBody(t, handler, cookie, action, `{"batch_code":"round","teaching_class_type":"XGKC","class_id":"class","course_code":"C1"}`, map[string]bool{"swap": true})
	response := apiRequest(handler, "POST", "/api/course-selection/jwxk/courses/select", body, cookie)
	restored := readSelectionTask(t, api, session, "swap")
	if response.Code != 200 || client.writes != 1 || !strings.Contains(response.Body.String(), `"state":"rejected"`) || restored.Status != "waiting" || restored.Revision != 3 || len(jwxkArchiveRows(restored.Execution["events"])) != 1 {
		t.Fatal(response, restored)
	}
}

type manualBidRefusalClient struct {
	weightApplyClient
	closeBeforeDrop bool
	clockReads      int
}

func (client *manualBidRefusalClient) RequestService(ctx context.Context, input campus.ServiceRequest) ([]byte, error) {
	if input.Path == "/xsxk/web/now" && client.closeBeforeDrop {
		client.clockReads++
		if client.clockReads > 1 {
			return []byte(`{"code":200,"data":{"currentTime":1924992000000}}`), nil
		}
	}
	if input.Path == "/xsxk/elective/neu/clazz/del" {
		client.writes = append(client.writes, "rejected")
		return []byte(`{"code":429,"msg":"操作频繁"}`), nil
	}
	return client.weightApplyClient.RequestService(ctx, input)
}

func TestManualFirstBidRejectionLeavesTaskRunnable(t *testing.T) {
	for _, closeBeforeDrop := range []bool{false, true} {
		client := &manualBidRefusalClient{weightApplyClient: weightApplyClient{testCampusClient: testCampusClient{account: "student-a"}, weights: map[string]int{"A": 30}}, closeBeforeDrop: closeBeforeDrop}
		api, handler, cookie, session := manualFixture(t, client)
		task := manualFixtureTask("weight")
		task.Term, task.Type = "2026-2027-1", "weight_strategy"
		task.Items[0]["course_code"] = "A"
		saveManualFixtureTask(t, api, session, task)
		action := manualAction{Term: task.Term, Batch: "round", Bid: true, Courses: []manualCourse{{Code: "A", Class: "A", Withdraw: true}}}
		body := strings.Replace(weightApplyBody, `"weight":25`, `"weight":0,"withdraw_only":true`, 1)
		body = reviewedBody(t, handler, cookie, action, body, map[string]bool{"weight": true})
		res := apiRequest(handler, "POST", "/api/course-selection/jwxk/weights/apply", body, cookie)
		app, err := api.readWeightApplication(context.Background(), session, "round")
		wantWrites := 1
		if closeBeforeDrop {
			wantWrites = 0
		}
		if err != nil || res.Code != 200 || app.Phase != "cancelled" || len(client.writes) != wantWrites || readSelectionTask(t, api, session, "weight").Status != "waiting" || strings.Contains(res.Body.String(), "pause_note") {
			t.Fatal(res, app, err)
		}
	}
}

func TestManualBidWithdrawalGuardsOriginalPlan(t *testing.T) {
	client := &weightApplyClient{testCampusClient: testCampusClient{account: "student-a"}, weights: map[string]int{"A": 5, "B": 25}, deniedAdd: true}
	api, handler, cookie, session := manualFixture(t, client)
	task := manualFixtureTask("weight")
	task.Term, task.Type = "2026-2027-1", "weight_strategy"
	task.Items[0]["course_code"] = "B"
	task.WeightStatus = map[string]any{"phase": "prepared"}
	task.WeightApplication = &task.JWXKSavedPlan
	saveManualFixtureTask(t, api, session, task)
	body := strings.Replace(weightApplyBody, `"weight":25`, `"weight":30`, 1)
	body = strings.Replace(body, `"weight":5`, `"weight":0,"withdraw_only":true`, 1)
	endpoint := "/api/course-selection/jwxk/weights/apply"
	if res := apiRequest(handler, "POST", endpoint, body, cookie); res.Code != 409 || len(client.writes) > 0 {
		t.Fatal(res, client.writes)
	}
	if app, err := api.readWeightApplication(context.Background(), session, "round"); err != nil || app.Revision != 0 {
		t.Fatal("stale confirmation created a plan", app, err)
	}
	action := manualAction{Term: task.Term, Batch: "round", Bid: true, Courses: []manualCourse{{Code: "B", Class: "B", Withdraw: true}}}
	body = reviewedBody(t, handler, cookie, action, body, map[string]bool{"weight": true})
	res := apiRequest(handler, "POST", endpoint, body, cookie)
	paused := readSelectionTask(t, api, session, "weight")
	if res.Code != 200 || !strings.Contains(res.Body.String(), `"completed":false`) || len(client.writes) != 3 || paused.Status != "paused" || paused.WeightApplication != nil {
		t.Fatal(res, paused, client.writes)
	}
}

func TestManualDropOfAdmittedCourseOnlyPausesActiveReenrollment(t *testing.T) {
	client := &crossRoundClient{
		jwxkMutationClient: jwxkMutationClient{testCampusClient: testCampusClient{account: "student-a"}},
		weightEnded:        true,
		selected:           map[string]any{"JXBID": "class", "KCH": "C1", "electiveBatchCode": "weight", "SFYX": "1", "SFKT": "1", "KRL": 40, "YXRS": 12, "teachingClassType": "XGKC", "secretVal": "fixture"},
	}
	api, handler, cookie, session := manualFixture(t, client)
	old := manualFixtureTask("settling")
	old.Batch, old.Type = "weight", "weight_strategy"
	saveManualFixtureTask(t, api, session, old)
	active := manualFixtureTask("retry")
	active.Batch = "grab"
	saveManualFixtureTask(t, api, session, active)
	if _, err := academic.FetchJWXKContext(context.Background(), api.accounts.Runtime(session), "direct"); err != nil {
		t.Fatal(err)
	}
	action := manualAction{Term: old.Term, Batch: old.Batch, Courses: []manualCourse{{Code: "C1", Class: "class", Withdraw: true}}}
	const request = `{"batch_code":"grab","class_id":"class","course_code":"C1","record_batch_code":"weight","selection_source":"yxkcyx","confirm_risk":true}`
	body := reviewedBody(t, handler, cookie, action, request, map[string]bool{active.ID: true})
	client.selected["SFKT"] = "0"
	res := apiRequest(handler, "POST", manualDrop, body, cookie)
	if res.Code != 409 || len(client.removed) != 0 || readSelectionTask(t, api, session, active.ID).Revision != 1 {
		t.Fatal("permission change affected running task", res, client.removed)
	}
	client.selected["SFKT"] = "1"
	res = apiRequest(handler, "POST", manualDrop, body, cookie)
	if res.Code != 200 || !strings.Contains(res.Body.String(), `"state":"confirmed"`) || strings.Join(client.removed, ",") != "grab:yxkcyx" {
		t.Fatal(res, client.removed)
	}
	if readSelectionTask(t, api, session, old.ID).Revision != 1 || readSelectionTask(t, api, session, active.ID).Status != "paused" {
		t.Fatal("only the active task can reselect this course")
	}
}

func TestEndedWeightRoundAllowsOnlyExplicitCrossRoundWithdrawal(t *testing.T) {
	for _, scenario := range []string{"closed", "closed-after-review", "open", "unresolved", "response-lost", "new-plan"} {
		t.Run(scenario, func(t *testing.T) {
			ctx := context.Background()
			uncertain := scenario == "response-lost" || scenario == "new-plan"
			client := &crossRoundClient{jwxkMutationClient: jwxkMutationClient{testCampusClient: testCampusClient{account: "student-a"}, uncertain: uncertain}}
			client.weightEnded = scenario != "open" && scenario != "closed-after-review"
			client.bid = map[string]any{"JXBID": "class", "KCH": "C1", "electiveBatchCode": "weight", "SFKT": "1", "TRQZ": 25, "KRL": 40, "QZXKRS": 12, "teachingClassType": "XGKC", "secretVal": "fixture"}
			api, handler, cookie, session := manualFixture(t, client)
			task := manualFixtureTask("strategy")
			task.Batch, task.Type = "weight", "weight_strategy"
			saveManualFixtureTask(t, api, session, task)
			if _, err := academic.FetchJWXKContext(ctx, api.accounts.Runtime(session), "direct"); err != nil {
				t.Fatal(err)
			}
			action := manualAction{Term: task.Term, Batch: task.Batch, Bid: true, Courses: []manualCourse{{Code: "C1", Class: "class", Withdraw: true}}}
			const request = `{"batch_code":"grab","class_id":"class","course_code":"C1","record_batch_code":"weight","selection_source":"xgxkyx","devoted_weight":25,"confirm_risk":true}`
			choices := map[string]bool{}
			if !client.weightEnded {
				choices[task.ID] = true
			}
			body := reviewedBody(t, handler, cookie, action, request, choices)
			client.weightEnded = scenario != "open"
			points := 25
			item := academic.JWXKSelect{Batch: task.Batch, Course: "C1", Class: "class", Weight: &points}
			app := weightApplication{Term: task.Term, Phase: "select", Pinned: map[string]int{"class": 25, "kept": 10}, Items: []weightApplyItem{{Selection: item}}}
			if err := api.saveWeightApplication(ctx, session, task.Batch, &app); err != nil {
				t.Fatal(err)
			}
			if scenario == "unresolved" {
				if _, err := api.database.BeginSelection(ctx, session, jwxkSelectionKey(item)); err != nil {
					t.Fatal(err)
				}
			}
			res := apiRequest(handler, "POST", manualDrop, body, cookie)
			if current := readSelectionTask(t, api, session, task.ID); current.Status != "waiting" || current.Revision != 1 {
				t.Fatal("inactive or blocked task modified", current)
			}
			if scenario == "open" || scenario == "unresolved" {
				if res.Code != 409 || len(client.removed) != 0 {
					t.Fatal("unfinished application lost", res, client.removed)
				}
				return
			}
			if res.Code != 200 || len(client.removed) != 1 || client.removed[0] != "grab:xgxkyx" || strings.Contains(res.Body.String(), "已暂停") {
				t.Fatal(res, client.removed)
			}
			if uncertain {
				if before, err := api.readWeightApplication(ctx, session, task.Batch); err != nil || before.Phase != "select" || before.Pinned["class"] != 25 {
					t.Fatal("pending withdrawal ended original plan", before, err)
				}
				if scenario == "new-plan" {
					app.Phase, app.Pinned["class"] = "complete", 30
					if err := api.saveWeightApplication(ctx, session, task.Batch, &app); err != nil {
						t.Fatal(err)
					}
				}
				client.missingBids = false
				res = apiRequest(handler, "POST", "/api/course-selection/jwxk/selected?include_market=false", `{"batch_code":"grab"}`, cookie)
				if res.Code != 200 || len(client.removed) != 1 {
					t.Fatal(res, client.removed)
				}
			}
			saved, err := api.readWeightApplication(ctx, session, task.Batch)
			if scenario == "new-plan" {
				if err != nil || saved.Revision != app.Revision || saved.Phase != "complete" || saved.Pinned["class"] != 30 {
					t.Fatal("late response overwrote newer plan", saved, err)
				}
				return
			}
			if err != nil || saved.Phase != "cancelled" || saved.Pinned["kept"] != 10 || saved.Pinned["class"] != 0 {
				t.Fatal(saved, err)
			}
		})
	}
}

func TestExpiredManualRebalanceCannotPauseOrLeaveNewApplication(t *testing.T) {
	client := &weightTaskClient{weightApplyClient: weightApplyClient{testCampusClient: testCampusClient{account: "student-a"}, weights: map[string]int{"A": 30}}, ended: true}
	api, handler, cookie, session := manualFixture(t, client)
	task := manualFixtureTask("weight")
	task.Term, task.Type = "2026-2027-1", "weight_strategy"
	task.Items[0]["course_code"] = "A"
	saveManualFixtureTask(t, api, session, task)
	body := strings.Replace(weightApplyBody, `"weight":25`, `"weight":0,"withdraw_only":true`, 1)
	res := apiRequest(handler, "POST", "/api/course-selection/jwxk/weights/apply", body, cookie)
	app, err := api.readWeightApplication(context.Background(), session, task.Batch)
	if res.Code != 409 || len(client.writes) > 0 || err != nil || app.Revision != 0 || readSelectionTask(t, api, session, task.ID).Status != "waiting" {
		t.Fatal(res, client.writes, app, err)
	}
}

func TestManualOfficialWithdrawalUsesSchoolCourse(t *testing.T) {
	client := &officialWithdrawalClient{testCampusClient: testCampusClient{account: "student-a"}}
	api, handler, cookie, session := manualFixture(t, client)
	task := manualFixtureTask("round")
	task.Term = "2099-2100-1"
	saveManualFixtureTask(t, api, session, task)
	endpoint := "/api/course-selection/official-withdrawal/deselect"
	body := `{"term_code":"2099-2100-1","wid":"W1","confirmed":true}`
	if res := apiRequest(handler, "POST", endpoint, body, cookie); res.Code != 409 || client.writes != 0 {
		t.Fatal(res)
	}
	action := manualAction{Term: task.Term, Courses: []manualCourse{{Code: "C1", Withdraw: true}}}
	body = reviewedBody(t, handler, cookie, action, body, map[string]bool{"round": true})
	if res := apiRequest(handler, "POST", endpoint, body, cookie); res.Code != 200 || client.writes != 1 || readSelectionTask(t, api, session, "round").Status != "paused" {
		t.Fatal(res)
	}
}
