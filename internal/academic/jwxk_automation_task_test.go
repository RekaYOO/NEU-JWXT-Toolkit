package academic

import (
	"encoding/json"
	"testing"
	"time"
)

func automationTaskFixture(t *testing.T) JWXKAutomationTask {
	t.Helper()
	request := DefaultJWXKAutomationRequest()
	err := json.Unmarshal([]byte(`{"batch_code":"round","term_code":"term","groups":[{"group_id":"g","name":"目标","target_count":1}],"items":[{"class_id":"class","course_code":"C1","teaching_class_type":"FANKC","plan_group_id":"g","secretVal":"must-not-persist","priority":2}],"start_at":"2026-11-17T08:00:00+08:00","end_at":"2026-11-17T10:00:00+08:00","poll_seconds":1}`), &request)
	if err != nil {
		t.Fatal(err)
	}
	task, err := NewJWXKAutomationTask(request, "task", time.Date(2026, 11, 16, 0, 0, 0, 0, time.UTC))
	if err != nil {
		t.Fatal(err)
	}
	return task
}

func TestAutomationLifecyclePreservesDraftAndReviewSemantics(t *testing.T) {
	task := automationTaskFixture(t)
	if task.Status != "draft" || task.Desired != "paused" || task.Items[0]["utility"] != 9 || task.Items[0]["secretVal"] != nil {
		t.Fatal(task)
	}
	before := time.Date(2026, 11, 17, 7, 0, 0, 0, time.FixedZone("school", 28800))
	if task.Action("check_now", before) == nil {
		t.Fatal("draft scheduled immediate request")
	}
	if err := task.Action("start", before); err != nil || task.Status != "waiting" || !task.RestartReconcile || task.PollInterval() != time.Second {
		t.Fatal(task, err)
	}
	after := before.Add(2 * time.Hour)
	if err := task.Action("pause", after); err != nil {
		t.Fatal(err)
	}
	if err := task.Action("start", after); err != nil || task.PollInterval() != 2*time.Second {
		t.Fatal(task, err)
	}
	task.Status = "needs_review"
	if err := task.Action("start", after); err != nil || !task.RestartReconcile {
		t.Fatal(err)
	}
	task.Status = "success"
	if task.Action("start", after) == nil {
		t.Fatal("terminal task restarted")
	}
	if err := task.Action("cancel", after); err != nil || task.Desired != "cancelled" {
		t.Fatal(err)
	}
}

func TestAutomationSchedulesEachRoundAndPreservesReconciliation(t *testing.T) {
	now := time.Date(2026, 12, 24, 1, 0, 0, 0, time.UTC)
	for i, kind := range []string{"selection", "weight_strategy", "vacancy_swap"} {
		task := automationTaskFixture(t)
		task.Type = kind
		start := now.AddDate(0, 0, i+1)
		task.Start = start.In(time.FixedZone("Beijing", 28800)).Format("2006-01-02 15:04:05")
		task.End = start.Add(time.Hour).Format(time.RFC3339)
		if err := task.Action("start", now); err != nil || task.NextAttempt != start.Add(-5*time.Minute).Format(time.RFC3339) || task.Execution["stage_code"] != "scheduled" {
			t.Fatal(kind, err, task.NextAttempt, task.Execution)
		}
		task.Action("pause", now)
		switch kind {
		case "selection":
			task.PendingSelection = &JWXKSelect{}
		case "weight_strategy":
			task.WeightApplication = &JWXKSavedPlan{}
		case "vacancy_swap":
			task.PendingDrop = &JWXKDeselect{}
		}
		if err := task.Action("start", now); err != nil || task.NextAttempt != "" || task.Execution["stage_code"] == "scheduled" {
			t.Fatal("pending operation slept until opening", kind, task.NextAttempt)
		}
	}
}

func TestAutomationPlanSyncPreservesPendingEvidenceAndPausesEmptyGroups(t *testing.T) {
	task := automationTaskFixture(t)
	task.Type = "weight_strategy"
	task.WeightStatus = map[string]any{"inflight": map[string]any{"class_id": "old"}, "recommendation": []any{"stale"}}
	plan := task.JWXKSavedPlan
	plan.Groups = []JWXKPlanGroup{{ID: "g", Name: "新目标", Target: 2}}
	if !task.SyncPlan(plan, time.Now()) || task.Groups[0].Target != 2 || Object(task.WeightStatus["inflight"])["class_id"] != "old" {
		t.Fatal(task)
	}
	plan.Groups, plan.Items = []JWXKPlanGroup{}, []map[string]any{}
	if !task.SyncPlan(plan, time.Now()) || task.Status != "paused" || len(task.BoundGroups) != 1 {
		t.Fatal(task)
	}
}

func TestAutomationRejectsCatalogScopesAndInvalidGroups(t *testing.T) {
	for _, scenario := range []string{"scope", "group", "time", "grade"} {
		task := automationTaskFixture(t)
		switch scenario {
		case "scope":
			task.Items[0]["teaching_class_type"] = "ALLKC"
		case "group":
			task.Items[0]["plan_group_id"] = "missing"
		case "time":
			task.End = task.Start
		case "grade":
			task.Type = "weight_strategy"
		}
		if task.JWXKAutomationRequest.Valid() {
			t.Fatal("invalid task accepted", scenario)
		}
	}
}

func TestAutomationTimeSyncRetainsUncertainOperations(t *testing.T) {
	task := automationTaskFixture(t)
	task.Type = "weight_strategy"
	task.WeightStatus = map[string]any{"inflight": map[string]any{"class_id": "class"}, "final_check_executed": true}
	task.Desired, task.Status = "running", "running"
	now := time.Date(2026, 11, 18, 0, 0, 0, 0, time.UTC)
	changed, err := task.SyncTimes("2026-11-19T08:00:00+08:00", "2026-11-19T10:00:00+08:00", now)
	if err != nil || !changed || task.Status != "waiting" || task.WeightStatus["final_check_executed"] != nil || Object(task.WeightStatus["inflight"])["class_id"] != "class" {
		t.Fatal(task, err)
	}
	changed, err = task.SyncTimes("2026-11-16T08:00:00+08:00", "2026-11-16T10:00:00+08:00", now)
	if err != nil || !changed || task.Status != "paused" || task.Desired != "paused" {
		t.Fatal(task, err)
	}
	task.Status = "success"
	changed, err = task.SyncTimes("2026-11-20T08:00:00+08:00", "2026-11-20T10:00:00+08:00", now)
	if err != nil || changed {
		t.Fatal("completed task time changed", err)
	}
}

func TestWeightScopeProtectsPendingStepsAndDeletedGroups(t *testing.T) {
	task := automationTaskFixture(t)
	task.Type, task.Status = "weight_strategy", "paused"
	task.Groups = append(task.Groups, JWXKPlanGroup{ID: "other", Name: "其它组", Target: 1})
	task.BoundGroups = []string{"g", "other"}
	task.Items = append(task.Items, map[string]any{"class_id": "B", "plan_group_id": "other"})
	task.WeightStatus = map[string]any{"phase": "applying", "final_notice_executed": true}
	task.WeightApplication = &JWXKSavedPlan{Batch: task.Batch}
	if task.ChooseWeightGroups([]string{"other"}) == nil || task.WeightApplication == nil {
		t.Fatal("pending operation discarded")
	}
	task.WeightStatus["phase"] = "prepared"
	if err := task.ChooseWeightGroups([]string{"other"}); err != nil || task.WeightApplication != nil || task.WeightStatus["final_notice_executed"] != true {
		t.Fatal(err, task)
	}
	task.Status, task.Desired = "waiting", "running"
	task.WeightStatus["budget"] = 100
	plan := NormalizeJWXKPlan(task.JWXKSavedPlan)
	plan.Groups = append([]JWXKPlanGroup{}, plan.Groups...)
	plan.Groups[0].Name = "未参与组改名"
	if !task.SyncPlan(plan, time.Now()) || task.WeightStatus["budget"] != 100 {
		t.Fatal("inactive edit interrupted task", task)
	}
	if !task.WeightScopeReady() {
		t.Fatal("valid subset rejected")
	}
	task.ActiveWeightGroups = []string{"g", "other"}
	plan.Items = plan.Items[:1]
	if !task.SyncPlan(plan, time.Now()) || task.Desired != "paused" || task.WeightScopeReady() {
		t.Fatal("empty active group allowed remaining group to take the whole budget", task)
	}
	task.ActiveWeightGroups = []string{"other"}
	plan.Groups = plan.Groups[:1]
	if !task.SyncPlan(plan, time.Now()) || task.Desired != "paused" || len(task.WeightPlan().Items) != 0 {
		t.Fatal("silently expanded scope", task)
	}
}

func TestAutomationRenamePreservesProgressAndWeightProposal(t *testing.T) {
	for _, kind := range []string{"selection", "weight_strategy"} {
		t.Run(kind, func(t *testing.T) {
			task := automationTaskFixture(t)
			task.Type, task.Status, task.Desired = kind, "waiting", "running"
			task.NextAttempt = "2026-11-17T09:30:00+08:00"
			Object(task.GroupResults["g"])["candidate_index"] = 2
			if kind == "selection" {
				task.Policy = "upgrade"
				task.Name = task.Groups[0].Name
				task.Items = append(task.Items, map[string]any{"class_id": "other", "plan_group_id": "g", "course_code": "C2", "utility": 2})
			} else {
				task.ActiveWeightGroups = []string{"g"}
				task.WeightStatus = map[string]any{"phase": "prepared", "budget": 90}
				task.WeightApplication = &JWXKSavedPlan{Batch: task.Batch, Items: task.Items}
			}
			plan := NormalizeJWXKPlan(task.JWXKSavedPlan)
			plan.Groups = []JWXKPlanGroup{{ID: "g", Name: "新组名", Target: 1}}
			for _, item := range plan.Items {
				item["plan_group_name"] = "新组名"
			}
			if kind == "selection" {
				plan.Items[0], plan.Items[1] = plan.Items[1], plan.Items[0]
			}
			if !task.SyncPlan(plan, time.Now()) || task.Status != "waiting" || task.Desired != "running" || task.NextAttempt == "" {
				t.Fatal("rename interrupted the scheduled task", task)
			}
			result := Object(task.GroupResults["g"])
			if task.Groups[0].Name != "新组名" || result["name"] != "新组名" || result["candidate_index"] != 2 {
				t.Fatal("rename did not update the group in place", result)
			}
			if kind == "weight_strategy" && (task.WeightApplication == nil || task.WeightStatus["budget"] != 90) {
				t.Fatal("rename discarded the pending proposal", task.WeightStatus)
			}
			if task.SyncPlan(plan, time.Now()) {
				t.Fatal("renaming was not idempotent")
			}
			if kind == "selection" {
				if task.Name != "新组名" {
					t.Fatal("the task still displays the old group name")
				}
				changed := NormalizeJWXKPlan(plan)
				changed.Items[0]["utility"] = 10
				if !task.SyncPlan(changed, time.Now()) || task.Status != "paused" {
					t.Fatal("a real priority change must still pause automatic swaps")
				}
			}
		})
	}
}

func TestWeightSyncDiscardsUnsentRecommendationOnly(t *testing.T) {
	for _, phase := range []string{"prepared", "applying", "withdraw", "select"} {
		task := automationTaskFixture(t)
		task.Type = "weight_strategy"
		task.WeightStatus = map[string]any{"phase": phase}
		task.WeightApplication = &JWXKSavedPlan{Batch: task.Batch, Term: task.Term, Items: task.Items}
		plan := task.JWXKSavedPlan
		plan.Groups = []JWXKPlanGroup{{ID: "g", Name: "新目标", Target: 2}}
		if !task.SyncPlan(plan, time.Now()) {
			t.Fatal(phase)
		}
		if (task.WeightApplication == nil) != (phase == "prepared") || phase != "prepared" && task.Status != "needs_review" {
			t.Fatal(task)
		}
	}
}
