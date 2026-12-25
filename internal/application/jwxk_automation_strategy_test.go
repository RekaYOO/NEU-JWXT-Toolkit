package application

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/campus"
)

const grabTasksPath = "/api/course-selection/jwxk/automation/tasks"

func TestGrabGroupIsolationAndPolicy(t *testing.T) {
	api, handler, cookie, session, id := selectionTaskSetup(t, &selectionTaskClient{})
	body := strings.NewReplacer(`"g"`, `"other-group"`, "FANKC", "XGKC", "C1", "C2", `"class"`, `"other"`).Replace(automationTaskBody)
	response := apiRequest(handler, "POST", grabTasksPath, body, cookie)
	var second academic.JWXKAutomationTask
	if response.Code != 200 || json.Unmarshal(response.Body.Bytes(), &second) != nil {
		t.Fatal(response)
	}
	if conflict := apiRequest(handler, "POST", grabTasksPath, body, cookie); conflict.Code != 409 {
		t.Fatal(conflict)
	}
	post := func(taskID, action string, code int, revision int64) {
		t.Helper()
		r := apiRequest(handler, "POST", grabTasksPath+"/"+action, fmt.Sprintf(`{"task_id":%q,"selection_policy":"preferred","revision":%d}`, taskID, revision), cookie)
		if r.Code != code {
			t.Fatal(r.Code, r.Body.String())
		}
	}
	revision := readSelectionTask(t, api, session, id).Revision
	post(id, "policy", 200, revision)
	post(id, "policy", 409, revision)
	post(id, "start", 200, 0)
	post(id, "policy", 409, readSelectionTask(t, api, session, id).Revision)
	if other := readSelectionTask(t, api, session, second.ID); other.Status != "draft" {
		t.Fatal(other)
	}
	post(second.ID, "start", 200, 0)
	if other := readSelectionTask(t, api, session, second.ID); other.Desired != "running" {
		t.Fatal(other)
	}
	post(second.ID, "pause", 200, 0)
	clientTask := runSelectionTaskTick(t, api, session, id)
	if clientTask.Policy != "preferred" || clientTask.Status != "success" || readSelectionTask(t, api, session, second.ID).Status != "paused" {
		t.Fatal(clientTask)
	}
}

func TestGrabPreferredKeepsTiesAcrossDistinctCourses(t *testing.T) {
	var task academic.JWXKAutomationTask
	task.Policy = "preferred"
	for i, code := range []string{"A", "A", "B", "C", "D"} {
		task.Items = append(task.Items, map[string]any{"course_code": code, "plan_group_id": "g", "utility": []int{10, 9, 7, 7, 5}[i]})
	}
	for n, expected := range map[int]int{1: 1, 2: 4, 3: 4, 4: 5} {
		if got := rankedGrabItems(&task, academic.JWXKPlanGroup{ID: "g", Target: n}); len(got) != expected {
			t.Fatal(n, got)
		}
	}
}

func TestGrabUpgradeRequiresConsentAndConfirmedOwnership(t *testing.T) {
	for _, scenario := range []string{"success", "manual", "lost-drop", "eligibility", "reorder", "lost-target", "missing-capacity", "pending-removal", "same-course", "other-task", "ended"} {
		t.Run(scenario, func(t *testing.T) {
			client := &selectionTaskClient{fullFirst: true}
			held := ""
			backupCode := "C2"
			if scenario == "same-course" {
				backupCode = "C1"
			}
			if scenario == "manual" {
				held = "other"
			}
			writes := []string{}
			client.observe = func(input campus.ServiceRequest) ([]byte, error) {
				switch input.Path {
				case "/xsxk/elective/select":
					rows := []map[string]any{}
					if held != "" {
						rows = append(rows, map[string]any{"KCH": map[string]string{"class": "C1", "other": backupCode}[held], "JXBID": held, "KRL": 10, "YXRS": 1, "secretVal": "fixture", "teachingClassType": "XGKC"})
					}
					return json.Marshal(map[string]any{"code": 200, "data": rows})
				case "/xsxk/elective/check":
					if !client.fullFirst && scenario == "eligibility" {
						return []byte(`{"code":200,"data":["是否可选：不可选"]}`), nil
					}
				case "/xsxk/elective/clazz/list":
					if scenario == "same-course" {
						count := 0
						if client.fullFirst {
							count = 10
						}
						return json.Marshal(map[string]any{"code": 200, "data": map[string]any{"rows": []map[string]any{{"KCH": "C1", "JXBID": "class", "KRL": 10, "YXRS": count, "secretVal": "fixture"}, {"KCH": "C1", "JXBID": "other", "KRL": 10, "YXRS": 3, "secretVal": "fixture"}}}})
					}
					if !client.fullFirst && scenario == "missing-capacity" {
						return []byte(`{"code":200,"data":{"rows":[{"KCH":"C1","JXBID":"class","secretVal":"fixture"}]}}`), nil
					}
				case "/xsxk/elective/clazz/add":
					target := input.Form.Get("clazzId")
					writes = append(writes, "add-"+target)
					if scenario == "lost-target" && target == "class" {
						return nil, errors.New("offline")
					}
					held = target
					return []byte(`{"code":200}`), nil
				case "/xsxk/elective/neu/clazz/del":
					writes = append(writes, "drop-"+held)
					if scenario == "lost-drop" {
						return nil, errors.New("offline")
					}
					held = ""
					return []byte(`{"code":200}`), nil
				}
				return nil, nil
			}
			api, handler, cookie, session, id := selectionTaskSetup(t, client)
			task := readSelectionTask(t, api, session, id)
			task.Policy = "upgrade"
			task.Items[0]["utility"] = 10
			task.Items = append(task.Items, map[string]any{"plan_group_id": "g", "course_code": backupCode, "class_id": "other", "utility": 5, "teaching_class_type": "XGKC"})
			if err := api.saveAutomationTask(context.Background(), session, &task); err != nil {
				t.Fatal(err)
			}
			start := func(revision int64, code int) {
				t.Helper()
				r := apiRequest(handler, "POST", grabTasksPath+"/start", fmt.Sprintf(`{"task_id":%q,"confirm_upgrade_revision":%d}`, id, revision), cookie)
				if r.Code != code {
					t.Fatal(r.Code, r.Body.String())
				}
			}
			start(0, 409)
			start(task.Revision-1, 409)
			start(task.Revision, 200)
			tick := func() { task = runSelectionTaskTick(t, api, session, id) }
			tick()
			if scenario == "manual" {
				if task.Status != "success" || len(writes) != 0 {
					t.Fatal(task.Status, writes)
				}
				return
			}
			tick()
			tick()
			if task.Execution["stage_code"] != "watching_upgrade" || strings.Join(writes, ",") != "add-other" || held != "other" {
				t.Fatal(task.Status, task.Message, task.Execution, writes)
			}
			client.fullFirst = false
			switch scenario {
			case "reorder":
				plan := task.JWXKSavedPlan
				plan.Items = append([]map[string]any{}, plan.Items[:1]...)
				if !task.SyncPlan(plan, time.Now()) || task.Desired != "paused" {
					t.Fatal(task)
				}
				return
			case "ended":
				client.ended = true
			case "other-task":
				body := strings.NewReplacer(`"g"`, `"other-group"`, "FANKC", "XGKC", "C1", "C2", `"class"`, `"alternate"`).Replace(automationTaskBody)
				response := apiRequest(handler, "POST", grabTasksPath, body, cookie)
				var other academic.JWXKAutomationTask
				if response.Code != 200 || json.Unmarshal(response.Body.Bytes(), &other) != nil {
					t.Fatal(response)
				}
				if r := apiRequest(handler, "POST", grabTasksPath+"/start", fmt.Sprintf(`{"task_id":%q}`, other.ID), cookie); r.Code != 200 {
					t.Fatal(r)
				}
			case "pending-removal":
				if _, err := api.database.BeginSelectionOperation(context.Background(), session, jwxkDeselectionKey(task.Batch, "old"), "C1", task.Term, task.Batch, "old"); err != nil {
					t.Fatal(err)
				}
			}
			tick()
			switch scenario {
			case "success", "same-course":
				tick()
				if task.Status != "success" || held != "class" || strings.Join(writes, ",") != "add-other,drop-other,add-class" || task.HasPendingOperation() {
					t.Fatal(task.Status, task.Message, writes, task.Execution)
				}
			case "lost-drop", "lost-target":
				if task.Desired != "paused" || !task.HasPendingOperation() || len(writes) < 2 {
					t.Fatal(task.Status, task.Message, writes)
				}
				count := len(writes)
				start(task.Revision, 200)
				tick()
				tick()
				if len(writes) != count || task.Desired != "paused" {
					t.Fatal(task.Status, task.Message, writes)
				}
			default:
				if held != "other" || len(writes) != 1 || scenario == "ended" && task.Status != "success" {
					t.Fatal(task.Status, task.Message, writes)
				}
			}
		})
	}
}
