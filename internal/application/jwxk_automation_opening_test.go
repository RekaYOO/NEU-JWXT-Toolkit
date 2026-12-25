package application

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/campus"
)

func TestGrabScheduledRoundsStayLocalAndManualCheckIsOnce(t *testing.T) {
	client := &selectionTaskClient{}
	api, handler, cookie, session, id := selectionTaskSetup(t, client)
	ctx := context.Background()
	start := time.Now().UTC().Truncate(time.Second).Add(36 * time.Hour)
	opening := start.Format(time.RFC3339)
	end := start.Add(time.Hour).Format(time.RFC3339)
	const base = "/api/course-selection/jwxk/automation/tasks/"
	post := func(action, body string) {
		t.Helper()
		if resp := apiRequest(handler, "POST", base+action, body, cookie); resp.Code != 200 {
			t.Fatal(action, resp.Code, resp.Body.String())
		}
	}
	syncTimes := func() {
		post("sync-batch-times", `{"batch_code":"round","start_at":"`+opening+`","end_at":"`+end+`"}`)
	}
	syncTimes()
	clockReads, profileReads := 0, 0
	client.observe = func(req campus.ServiceRequest) ([]byte, error) {
		switch req.Path {
		case "/xsxk/web/now":
			clockReads++
			return json.Marshal(map[string]any{"code": 200, "data": map[string]any{"currentTime": time.Now().UnixMilli()}})
		case "/xsxk/web/studentInfo":
			profileReads++
		default:
			t.Fatal("unexpected request before opening", req.Path)
		}
		return nil, nil
	}
	body := `{"task_id":"` + id + `"}`
	post("start", body)
	task := readSelectionTask(t, api, session, id)
	prepare := start.Add(-5 * time.Minute)
	if task.Execution["stage_code"] != "scheduled" || task.NextAttempt != prepare.Format(time.RFC3339) || api.jwxkTaskDue(session, task, prepare.Add(-time.Millisecond)) || !api.jwxkTaskDue(session, task, prepare) {
		t.Fatal(task.Execution, task.NextAttempt)
	}
	for i := 0; i < 3; i++ {
		if err := api.tickJWXKSelectionTask(ctx, api.accounts.Runtime(session), session, id); err != nil {
			t.Fatal(err)
		}
	}
	if readSelectionTask(t, api, session, id).Revision != task.Revision || clockReads+profileReads != 0 {
		t.Fatal("idle task polled or wrote to disk")
	}
	post("check_now", body)
	for i := 0; i < 2; i++ {
		if err := api.tickJWXKSelectionTask(ctx, api.accounts.Runtime(session), session, id); err != nil {
			t.Fatal(err)
		}
	}
	task = readSelectionTask(t, api, session, id)
	if task.ManualCheck != "" || task.Attempts != 1 || clockReads != 1 || profileReads != 1 || task.Execution["stage_code"] != "scheduled" || api.jwxkTaskDue(session, task, time.Now().Add(time.Hour)) {
		t.Fatal(task.Execution, task.Attempts, clockReads, profileReads)
	}
	opening = start.Add(-12 * time.Hour).Format(time.RFC3339)
	syncTimes()
	task = readSelectionTask(t, api, session, id)
	if task.NextAttempt != prepare.Add(-12*time.Hour).Format(time.RFC3339) {
		t.Fatal("old wake time retained", task.NextAttempt)
	}
	opening = time.Now().Add(time.Minute).Format(time.RFC3339)
	syncTimes()
	task = readSelectionTask(t, api, session, id)
	if !api.jwxkTaskDue(session, task, time.Now().Add(time.Second)) || task.Execution["stage_code"] == "scheduled" {
		t.Fatal("rescheduled task would miss opening", task.NextAttempt)
	}
}

func TestGrabPreparationUsesSchoolClockForEveryWake(t *testing.T) {
	client := &selectionTaskClient{}
	api, _, _, session, id := selectionTaskSetup(t, client)
	ctx := context.Background()
	// 本机比学校慢 1 小时，学校又将开放时间延后了 10 分钟。
	start := time.Now().UTC().Truncate(time.Second).Add(time.Hour)
	task := readSelectionTask(t, api, session, id)
	task.Start = start.Add(-10 * time.Minute).Format(time.RFC3339)
	task.End = start.Add(time.Hour).Format(time.RFC3339)
	if err := task.Action("start", time.Now()); err != nil {
		t.Fatal(err)
	}
	zone := time.FixedZone("Beijing", 8*3600)
	round := map[string]any{"code": "round", "name": "测试轮次", "schoolTerm": "term", "typeCode": "02", "canSelect": "1",
		"beginTime": start.In(zone).Format(time.DateTime), "endTime": start.Add(time.Hour).In(zone).Format(time.DateTime), "clazzTypeList": []string{"XGKC"}}
	var remaining time.Duration
	var calls int
	client.observe = func(req campus.ServiceRequest) ([]byte, error) {
		calls++
		switch req.Path {
		case "/xsxk/web/now":
			return json.Marshal(map[string]any{"code": 200, "data": map[string]any{"currentTime": start.Add(-remaining).UnixMilli()}})
		case "/xsxk/web/studentInfo":
			return json.Marshal(map[string]any{"code": 200, "data": map[string]any{"student": map[string]any{"electiveBatchList": []any{round}}}})
		default:
			if remaining > 0 {
				t.Fatal("unexpected request before opening", req.Path)
			}
			return nil, nil
		}
	}
	for i, point := range []struct{ remaining, delay time.Duration }{
		{15 * time.Minute, 10 * time.Minute}, {5 * time.Minute, 4 * time.Minute},
		{time.Minute, 45 * time.Second}, {15 * time.Second, 15 * time.Second}, {2 * time.Second, 2 * time.Second},
	} {
		remaining = point.remaining
		// 模拟调度到期，保留上次根据学校时钟生成的记录。
		task.NextAttempt = time.Now().Add(-time.Second).Format(time.RFC3339Nano)
		if err := api.saveAutomationTask(ctx, session, &task); err != nil {
			t.Fatal(err)
		}
		before := time.Now()
		if err := api.tickJWXKSelectionTask(ctx, api.accounts.Runtime(session), session, id); err != nil {
			t.Fatal(err)
		}
		task = readSelectionTask(t, api, session, id)
		next, err := time.Parse(time.RFC3339Nano, task.NextAttempt)
		if err != nil || next.Before(before.Add(point.delay)) || next.After(time.Now().Add(point.delay)) || calls != 2*(i+1) || task.Attempts != i+1 {
			t.Fatalf("remaining %s, expected wake in %s, got %s after %d requests: %v", remaining, point.delay, next.Sub(before), calls, task.Execution)
		}
		if (task.Execution["stage_code"] == "scheduled") != (i == 0) || client.writes != 0 {
			t.Fatal(task.Execution)
		}
	}
	// 学校开场后即使本机时钟偏慢，也要继续追踪空位。
	remaining = 0
	client.fullFirst = true
	task.NextAttempt = time.Now().Add(-time.Second).Format(time.RFC3339Nano)
	if err := api.saveAutomationTask(ctx, session, &task); err != nil {
		t.Fatal(err)
	}
	if err := api.tickJWXKSelectionTask(ctx, api.accounts.Runtime(session), session, id); err != nil {
		t.Fatal(err)
	}
	task = readSelectionTask(t, api, session, id)
	if task.Execution["round_active"] != true || client.writes != 0 {
		t.Fatal(task.Execution)
	}
	client.fullFirst = false
	task = runSelectionTaskTick(t, api, session, id)
	if task.Status != "success" || client.writes != 1 {
		t.Fatal("lost the active round after opening", task.Execution, client.writes)
	}
}

func TestGrabLegacyTaskUsesLocalRoundBeforePolling(t *testing.T) {
	client := &selectionTaskClient{}
	api, handler, cookie, session, id := selectionTaskSetup(t, client)
	ctx := context.Background()
	start := time.Now().UTC().Truncate(time.Second).Add(36 * time.Hour)
	round := map[string]any{"code": "round", "term_code": "term", "begin_time": start.Format(time.RFC3339), "end_time": start.Add(time.Hour).Format(time.RFC3339)}
	if err := api.saveJWXKRounds(ctx, session, map[string]any{"batches": []map[string]any{round}}); err != nil {
		t.Fatal(err)
	}
	client.observe = func(req campus.ServiceRequest) ([]byte, error) {
		t.Fatal("unexpected request", req.Path)
		return nil, nil
	}
	resp := apiRequest(handler, "POST", "/api/course-selection/jwxk/automation/tasks/start", `{"task_id":"`+id+`"}`, cookie)
	task := readSelectionTask(t, api, session, id)
	prepare := start.Add(-5 * time.Minute).Format(time.RFC3339)
	if resp.Code != 200 || task.NextAttempt != prepare {
		t.Fatal(resp.Code, task.NextAttempt)
	}
	// 已运行的旧任务只有开始时间和旧版的等待状态。
	task.Execution = map[string]any{"stage_code": "waiting_start"}
	task.NextAttempt = ""
	if err := api.saveAutomationTask(ctx, session, &task); err != nil {
		t.Fatal(err)
	}
	if err := api.tickJWXKSelectionTask(ctx, api.accounts.Runtime(session), session, id); err != nil {
		t.Fatal(err)
	}
	task = readSelectionTask(t, api, session, id)
	if task.NextAttempt != prepare || task.Attempts != 0 || task.Execution["stage_code"] != "scheduled" {
		t.Fatal(task)
	}
}

func TestGrabOpeningRetryKeepsServerBackoff(t *testing.T) {
	start := time.Now().UTC().Add(15 * time.Second)
	for _, kind := range []string{"UPSTREAM_HTTP_ERROR", "JWXK_NOT_IN_SELECTION_ROUND", "SERVICE_RATE_LIMIT"} {
		task := academic.JWXKAutomationTask{Desired: "running", PollingMode: "opening_burst", Execution: map[string]any{"opens_at": start.Format(time.RFC3339Nano)}}
		failure := &campus.Error{Code: kind}
		if kind == "SERVICE_RATE_LIMIT" {
			failure.RetryAfterSeconds = 120
		}
		waitForJWXKRetry(&task, "", failure)
		next, err := time.Parse(time.RFC3339Nano, task.NextAttempt)
		if err != nil || next.Before(start) || (kind == "SERVICE_RATE_LIMIT" && time.Until(next) < 119*time.Second) || (kind != "SERVICE_RATE_LIMIT" && next.After(start.Add(time.Second))) {
			t.Fatal(kind, next)
		}
	}
}

func TestGrabOpeningWaitAndFreshChecks(t *testing.T) {
	client := &selectionTaskClient{fullFirst: true}
	api, _, _, session, id := selectionTaskSetup(t, client)
	task := readSelectionTask(t, api, session, id)
	task.Items = append(task.Items, map[string]any{"class_id": "other", "course_code": "C2", "teaching_class_type": "XGKC", "plan_group_id": "g", "utility": 1})
	task.Desired, task.Status = "running", "waiting"
	task.PendingSelection = &academic.JWXKSelect{Batch: "round", Class: "class", Course: "C1", Scope: "XGKC"}
	if err := api.saveAutomationTask(context.Background(), session, &task); err != nil {
		t.Fatal(err)
	}
	calls := map[string]int{}
	open := false
	client.observe = func(req campus.ServiceRequest) ([]byte, error) {
		calls[req.Path]++
		if !open && req.Path == "/xsxk/web/now" {
			return []byte(`{"code":200,"data":{"currentTime":1577807998000}}`), nil
		}
		return nil, nil
	}
	task = runSelectionTaskTick(t, api, session, id)
	next, _ := time.Parse(time.RFC3339Nano, task.NextAttempt)
	if task.PendingSelection != nil || task.Execution["stage_code"] != "waiting_start" || calls["/xsxk/elective/user"] != 0 || time.Until(next) > 2*time.Second || time.Until(next) <= 0 {
		t.Fatal(task, calls)
	}
	open = true
	task = runSelectionTaskTick(t, api, session, id)
	if task.PollInterval() != time.Second || task.RejectedClasses["class"] != "FULL" || client.writes != 0 {
		t.Fatal(task, calls)
	}
	clear(calls)
	task = runSelectionTaskTick(t, api, session, id)
	if task.Status != "success" || client.writes != 1 || client.selectedClass != "other" {
		t.Fatal(task, calls)
	}
	for path, n := range map[string]int{"web/now": 1, "web/studentInfo": 1, "elective/select": 2, "volunteer/select": 0, "elective/neu/deselect": 0, "elective/clazz/list": 1, "elective/check": 1, "elective/clazz/add": 1} {
		if calls["/xsxk/"+path] != n {
			t.Fatal(path, calls)
		}
	}
}

func TestGrabRejectOnlyConfirmedAndRespectBackoff(t *testing.T) {
	for _, reason := range []string{"无选课资格", "已选课程超过选课模块门数或学分", "限流"} {
		t.Run(reason, func(t *testing.T) {
			client := &selectionTaskClient{}
			api, _, _, session, id := selectionTaskSetup(t, client)
			task := readSelectionTask(t, api, session, id)
			task.Items = append(task.Items, map[string]any{"class_id": "other", "course_code": "C2", "teaching_class_type": "XGKC", "plan_group_id": "g", "utility": 1})
			task.Desired, task.Status, task.PollingMode = "running", "waiting", "opening_burst"
			if err := api.saveAutomationTask(context.Background(), session, &task); err != nil {
				t.Fatal(err)
			}
			client.observe = func(req campus.ServiceRequest) ([]byte, error) {
				if req.Path == "/xsxk/elective/check" {
					if reason == "限流" {
						return nil, &campus.Error{Code: "SERVICE_RATE_LIMIT", RetryAfterSeconds: 120}
					}
					return []byte(`{"code":200,"data":["是否可选：不可选","` + reason + `"]}`), nil
				}
				return nil, nil
			}
			task = runSelectionTaskTick(t, api, session, id)
			if client.writes != 0 || (task.RejectedClasses["class"] != "") != (reason == "无选课资格") {
				t.Fatal(task)
			}
			next, _ := time.Parse(time.RFC3339Nano, task.NextAttempt)
			if reason == "限流" && time.Until(next) < 119*time.Second {
				t.Fatal(task)
			}
		})
	}
}

func TestGrabRequiresNoticeAndCompleteResult(t *testing.T) {
	for _, block := range []string{"missing", "notice", "no_list"} {
		t.Run(block, func(t *testing.T) {
			client := &selectionTaskClient{}
			api, _, _, session, id := selectionTaskSetup(t, client)
			task := readSelectionTask(t, api, session, id)
			task.Desired, task.Status, task.End = "running", "waiting", "2030-01-01 00:00:00"
			if err := api.saveAutomationTask(context.Background(), session, &task); err != nil {
				t.Fatal(err)
			}
			client.observe = func(req campus.ServiceRequest) ([]byte, error) {
				if req.Path == "/xsxk/web/studentInfo" && block == "missing" {
					return []byte(`{"code":200,"data":{"student":{"electiveBatchList":[]}}}`), nil
				}
				if req.Path == "/xsxk/web/studentInfo" && block == "notice" {
					return []byte(`{"code":200,"data":{"student":{"electiveBatchList":[{"code":"round","name":"轮次","typeCode":"02","schoolTerm":"term","canSelect":"1","needConfirm":"1","beginTime":"2020-01-01 00:00:00","endTime":"2030-01-01 00:00:00","clazzTypeList":["XGKC"]}]}}}`), nil
				}
				if req.Path == "/xsxk/elective/select" {
					if block != "no_list" {
						t.Fatal("premature result request")
					}
					return []byte(`{"code":200,"data":null}`), nil
				}
				return nil, nil
			}
			task = runSelectionTaskTick(t, api, session, id)
			if task.Status != "waiting" || client.writes != 0 || task.PendingSelection != nil {
				t.Fatal(task)
			}
			client.observe = nil
			task = runSelectionTaskTick(t, api, session, id)
			if task.Status != "success" || client.writes != 1 {
				t.Fatal(task)
			}
		})
	}
}

func TestGrabCountsActualTeachingClassOnce(t *testing.T) {
	task := academic.JWXKAutomationTask{JWXKAutomationRequest: academic.DefaultJWXKAutomationRequest()}
	task.Groups = []academic.JWXKPlanGroup{{ID: "g", Target: 2}}
	task.Items = []map[string]any{{"class_id": "a", "course_code": "C1", "plan_group_id": "g"}, {"class_id": "b", "course_code": "C1", "plan_group_id": "g"}}
	if updateGrabProgress(&task, map[string]string{"C1": "b"}) {
		t.Fatal("same course counted twice")
	}
	classes := academic.Object(task.GroupResults["g"])["confirmed_class_ids"].([]string)
	if len(classes) != 1 || classes[0] != "b" {
		t.Fatal(classes)
	}
}
