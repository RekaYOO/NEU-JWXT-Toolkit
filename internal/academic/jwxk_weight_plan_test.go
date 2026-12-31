package academic

import (
	"context"
	"reflect"
	"strings"
	"testing"
)

func TestJWXKWeightPlanUsesOfficialMarketAndReclaimableBudget(t *testing.T) {
	input := JWXKWeightPlan{JWXKSavedPlan: JWXKSavedPlan{Batch: "round", Term: "2026-2027-1", Groups: []JWXKPlanGroup{{ID: "g", Name: "目标", Target: 1}}, Items: []map[string]any{{"class_id": "class", "course_code": "CODE", "plan_group_id": "g", "utility": 9, "capacity": 9999, "weight_participant_count": 0}}}, GradeSize: 5000}
	market := []map[string]any{{"class_id": "class", "course_code": "CODE", "course_name": "课程", "source_scopes": []string{"FANKC"}, "capacity": 10, "weight_participant_count": 20}}
	official := map[string]any{"complete": true, "selection_type_code": "04", "term_code": input.Term, "selected": []map[string]any{}, "volunteered": []map[string]any{{"class_id": "old-class", "course_code": "CODE", "current_batch_record": true, "devoted_weight": 15, "selection_source": "fakcyx"}, {"class_id": "external", "course_code": "EXTERNAL", "current_batch_record": true, "devoted_weight": 50}}}
	budget := map[string]any{"remaining": 20, "total": 85, "used": 65, "minimum": 5, "step": 1}
	result, err := BuildJWXKWeightPlan(context.Background(), input, market, official, budget)
	if err != nil {
		t.Fatal(err)
	}
	item := result["items"].([]map[string]any)[0]
	if result["budget"] != 35 || result["reclaimable_weight"] != 15 || item["current_capacity"] != 10 || item["current_participant_count"] != 20 || item["weight"] != 35 || item["current_class_id"] != "old-class" || item["reapply_required"] != true {
		t.Fatal(result)
	}
	if _, exists := market[0]["weight"]; exists {
		t.Fatal("mutated source market")
	}
	if result["official_total"] != 85 || result["official_used"] != 65 {
		t.Fatal("missing verified weight totals", result)
	}
	partial := map[string]any{"remaining": 20, "total": 20, "used": 0, "usage_known": false, "minimum": 5, "step": 1}
	estimate, err := BuildJWXKWeightPlan(context.Background(), input, market, official, partial)
	if err != nil || estimate["usage_known"] != false || estimate["official_total"] != nil || estimate["official_used"] != nil || estimate["budget"] != 35 {
		t.Fatal("compatibility values reported as official totals", estimate, err)
	}
	market[0]["weight_participant_count"] = nil
	if _, err := BuildJWXKWeightPlan(context.Background(), input, market, official, budget); err == nil {
		t.Fatal("missing official bidders replaced with client values")
	}
	market[0]["weight_participant_count"] = 20
	official["complete"] = false
	if _, err := BuildJWXKWeightPlan(context.Background(), input, market, official, budget); err == nil {
		t.Fatal("incomplete results accepted")
	}
}

func TestWeightLimitOnlyConstrainsOwnAllocation(t *testing.T) {
	input := JWXKWeightPlan{JWXKSavedPlan: JWXKSavedPlan{Batch: "round", Term: "term", Groups: []JWXKPlanGroup{{ID: "g", Name: "G", Target: 2}}}, GradeSize: 5000}
	var market []map[string]any
	for _, id := range []string{"A", "B"} {
		market = append(market, map[string]any{"class_id": id, "course_code": id, "source_scopes": []string{"FANKC"}, "capacity": 150, "weight_participant_count": 185})
		input.Items = append(input.Items, map[string]any{"class_id": id, "course_code": id, "plan_group_id": "g", "utility": 5})
	}
	// 通过其他入口改投后，预算和固定额度都应采用本轮名单里的 30 点。
	input.Pinned = map[string]int{"A": 35}
	official := map[string]any{"term_code": "term", "selection_type_code": "04", "complete": true, "volunteered": []map[string]any{{"class_id": "A", "course_code": "A", "current_batch_record": true, "devoted_weight": 30}}}
	for _, known := range []bool{false, true} {
		budget := map[string]any{"remaining": 75, "minimum": 5, "step": 1, "usage_known": known}
		if known {
			budget["total"], budget["used"] = 105, 30
		}
		for _, limit := range []int{0, 80, 120, 25} {
			input.WeightLimit = limit
			result, err := BuildJWXKWeightPlan(context.Background(), input, market, official, budget)
			if limit == 25 {
				if err == nil {
					t.Fatal("limit ignored fixed points")
				}
				continue
			}
			want := 105
			if limit == 80 {
				want = 80
			}
			if err != nil || result["used"] != want || result["budget"] != want || Number(Object(result["diagnostics"])["points_per_entry"]) != 105 {
				t.Fatal(result, err)
			}
			if result["pinned_weight"] != 30 || result["courses"].([]map[string]any)[0]["weight"] != 30 {
				t.Fatal("expected the current bid to be preserved", result)
			}
		}
	}
}

func TestJWXKWeightPlanExcludesOtherRoundPoints(t *testing.T) {
	input := JWXKWeightPlan{JWXKSavedPlan: JWXKSavedPlan{Batch: "weight", Term: "2026-2027-1", Groups: []JWXKPlanGroup{{ID: "g", Name: "目标", Target: 1}}, Items: []map[string]any{{"class_id": "A", "course_code": "CODE", "plan_group_id": "g", "utility": 9}}}, GradeSize: 5000}
	market := []map[string]any{{"class_id": "A", "course_code": "CODE", "source_scopes": []string{"FANKC"}, "capacity": 10, "weight_participant_count": 20}}
	types := map[string]jwxkRecordBatch{"weight": {mode: "04"}, "old": {mode: "04"}}
	row := map[string]any{"KCH": "CODE", "JXBID": "A", "electiveBatchCode": "old", "TRQZ": 15, "secretVal": "private"}
	budget := map[string]any{"remaining": 20, "minimum": 5, "step": 1}
	plan := func() map[string]any {
		bid := jwxkResultCourse(row, types, "weight", input.Term, "volunteered", "fakcyx")
		official := map[string]any{"complete": true, "selection_type_code": "04", "term_code": input.Term, "volunteered": []map[string]any{bid}}
		result, err := BuildJWXKWeightPlan(context.Background(), input, market, official, budget)
		if err != nil {
			t.Fatal(err)
		}
		return result
	}
	if p := plan(); p["reclaimable_weight"] != 0 || p["budget"] != 20 {
		t.Fatal(p)
	}
	row["electiveBatchCode"], row["SFKT"] = "weight", "0"
	if p := plan(); p["reclaimable_weight"] != 0 || p["pinned_weight"] != 15 {
		t.Fatal(p)
	}
}

func TestJWXKWeightPlanIncludesWithdrawalForZeroBidExistingTarget(t *testing.T) {
	input := JWXKWeightPlan{JWXKSavedPlan: JWXKSavedPlan{Batch: "round", Term: "2026-2027-1", Groups: []JWXKPlanGroup{{ID: "g", Name: "目标", Target: 1}}, Items: []map[string]any{{"class_id": "A", "course_code": "A", "plan_group_id": "g", "utility": 9}, {"class_id": "B", "course_code": "B", "plan_group_id": "g", "utility": 1}}}, GradeSize: 5000}
	market := []map[string]any{{"class_id": "A", "course_code": "A", "source_scopes": []string{"FANKC"}, "capacity": 10, "weight_participant_count": 0}, {"class_id": "B", "course_code": "B", "source_scopes": []string{"FANKC"}, "capacity": 10, "weight_participant_count": 0}}
	official := map[string]any{"complete": true, "selection_type_code": "04", "term_code": input.Term, "selected": []map[string]any{}, "volunteered": []map[string]any{{"class_id": "B", "course_code": "B", "current_batch_record": true, "devoted_weight": 5, "selection_source": "fakcyx"}}}
	result, err := BuildJWXKWeightPlan(context.Background(), input, market, official, map[string]any{"remaining": 0, "minimum": 5, "step": 1})
	if err != nil {
		t.Fatal(err)
	}
	items := result["items"].([]map[string]any)
	if len(items) != 2 {
		t.Fatal("model reclaimed weight without scheduling withdrawal", result)
	}
	for _, item := range items {
		if item["course_code"] == "B" && (item["withdraw_only"] != true || Number(item["weight"]) != 0) {
			t.Fatal(item)
		}
	}
}

func TestWeightPlanKeepsClassMarketsAndConflictsSeparate(t *testing.T) {
	input := JWXKWeightPlan{JWXKSavedPlan: JWXKSavedPlan{Batch: "round", Term: "2026-2027-1", Groups: []JWXKPlanGroup{{ID: "g", Name: "组", Target: 2}}}, GradeSize: 100}
	market := []map[string]any{}
	for _, row := range []struct {
		id, code                      string
		day, capacity, count, utility int
	}{{"A1", "A", 1, 10, 20, 10}, {"A2", "A", 2, 80, 5, 8}, {"B", "B", 1, 50, 25, 9}} {
		market = append(market, map[string]any{"class_id": row.id, "course_code": row.code, "capacity": row.capacity, "weight_participant_count": row.count, "source_scopes": []string{"FANKC"}, "schedules": []map[string]any{{"weekday": row.day, "weeks": []int{1}, "start_section": 1, "end_section": 2}}})
		input.Items = append(input.Items, map[string]any{"class_id": row.id, "course_code": row.code, "plan_group_id": "g", "utility": row.utility})
	}
	official := map[string]any{"term_code": input.Term, "selection_type_code": "04", "complete": true, "volunteered": []map[string]any{{"course_code": "A", "class_id": "A1", "devoted_weight": 10, "current_batch_record": true}}}
	budget := map[string]any{"remaining": 20, "minimum": 5, "step": 1}
	result, err := BuildJWXKWeightPlan(context.Background(), input, market, official, budget)
	if err != nil {
		t.Fatal(err)
	}
	rows := result["courses"].([]map[string]any)
	if len(result["items"].([]map[string]any)) != 2 || result["budget"] != 30 || rows[0]["current_capacity"] != 10 || rows[1]["current_participant_count"] != 5 {
		t.Fatal(rows)
	}
	if rows[0]["current_class_id"] != "A1" || rows[0]["action"] != "change" || rows[0]["weight"] != 25 || rows[1]["action"] != "alternative" || rows[2]["weight"] != 5 {
		t.Fatal(rows)
	}
	// 只有意愿顺序改变后才需要换班。改投时仍按原班计一次可回收点数。
	input.Items[0]["utility"] = 7
	switched, err := BuildJWXKWeightPlan(context.Background(), input, market, official, budget)
	if err != nil {
		t.Fatal(err)
	}
	rows = switched["courses"].([]map[string]any)
	if rows[1]["current_class_id"] != "A1" || rows[1]["action"] != "switch" || rows[1]["weight"] != 5 || rows[0]["withdraw_only"] == true || switched["budget"] != 30 {
		t.Fatal(rows)
	}
	input.Pinned = map[string]int{"A1": 10}
	locked, err := BuildJWXKWeightPlan(context.Background(), input, market, official, budget)
	if err != nil {
		t.Fatal(err)
	}
	kept := locked["items"].([]map[string]any)
	if len(kept) != 2 || kept[0]["class_id"] != "A1" || kept[0]["pinned"] != true || kept[0]["already_selected"] == true ||
		kept[0]["action"] != "keep" || kept[0]["weight"] != 10 || kept[1]["weight"] != 5 {
		t.Fatal("overlapping course omitted or fixed bid changed", kept)
	}
	for _, bid := range kept[0]["scenario_bids"].(map[string]int) {
		if bid != 10 {
			t.Fatal("scenario changed fixed bid", kept)
		}
	}
	input.Items[0]["utility"] = 10
	input.Items = input.Items[:2]
	official["volunteered"] = []map[string]any{{"course_code": "B", "class_id": "B", "devoted_weight": 10, "current_batch_record": true}}
	result, err = BuildJWXKWeightPlan(context.Background(), input, market, official, budget)
	if err != nil {
		t.Fatal(err)
	}
	items := result["items"].([]map[string]any)
	if len(items) != 1 || items[0]["class_id"] != "A1" || result["budget"] != 20 || !strings.Contains(strings.Join(result["warnings"].([]string), ""), "时间重叠") {
		t.Fatal(result)
	}
	official["selected"] = []map[string]any{{"class_id": "external", "course_code": "A"}}
	result, err = BuildJWXKWeightPlan(context.Background(), input, market, official, budget)
	if err != nil || len(result["items"].([]map[string]any)) != 0 || result["courses"].([]map[string]any)[0]["selected_elsewhere"] != true {
		t.Fatal(err, result)
	}
}

func TestWeightPlanTimeOverlapOnlyWarnsForIncludedCourses(t *testing.T) {
	input := JWXKWeightPlan{JWXKSavedPlan: JWXKSavedPlan{Batch: "round", Term: "2026-2027-1", Groups: []JWXKPlanGroup{
		{ID: "g1", Name: "专业", Target: 1}, {ID: "g2", Name: "通识", TargetMode: "all"},
	}}, GradeSize: 100}
	schedule := func(day int) []map[string]any {
		return []map[string]any{{"weekday": day, "weeks": []int{1}, "start_section": 1, "end_section": 2}}
	}
	market := []map[string]any{}
	for i, code := range []string{"A", "B", "C"} {
		market = append(market, map[string]any{"class_id": code, "course_code": code, "source_scopes": []string{"FANKC"}, "capacity": 10, "weight_participant_count": 20, "schedules": schedule(i + 1)})
		input.Items = append(input.Items, map[string]any{"class_id": code, "course_code": code, "plan_group_id": []string{"g1", "g2", "g1"}[i], "utility": 10 - i})
	}
	mandatory := map[string]any{"class_id": "core", "course_code": "CORE", "course_nature": "必修", "schedules": schedule(3)}
	official := map[string]any{"complete": true, "selection_type_code": "04", "term_code": input.Term, "selected": []map[string]any{mandatory}}
	compute := func(warn bool) []map[string]any {
		t.Helper()
		plan, err := BuildJWXKWeightPlan(context.Background(), input, market, official, map[string]any{"remaining": 30, "minimum": 5, "step": 1})
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(strings.Join(plan["warnings"].([]string), ""), "时间重叠") != warn {
			t.Fatal(plan["warnings"])
		}
		items := plan["items"].([]map[string]any)
		if len(items) != 2 || items[0]["class_id"] != "A" || items[1]["class_id"] != "B" || plan["used"] != 30 {
			t.Fatal(items)
		}
		return items
	}
	baseline := compute(false) // 仅未投的 C 与必修课重叠。
	mandatory["schedules"] = schedule(1)
	if !reflect.DeepEqual(baseline, compute(true)) {
		t.Fatal("required course changed recommendations, allocation or model estimates")
	}
	mandatory["schedules"] = schedule(3)
	market[1]["schedules"] = schedule(1)
	for i, item := range compute(true) {
		for _, key := range []string{"weight", "scenario_bids", "scenario_success_rates", "scenario_bid_success_rates", "recommendation_reason"} {
			if !reflect.DeepEqual(item[key], baseline[i][key]) {
				t.Fatalf("overlap between groups changed %s", key)
			}
		}
	}
}
