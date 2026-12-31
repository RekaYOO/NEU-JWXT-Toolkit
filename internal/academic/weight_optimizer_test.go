package academic

import (
	"context"
	"errors"
	"math"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestWeightOptimizerUsesLiveMarketAndKeepsNeutralComparison(t *testing.T) {
	market := []WeightMarketCourse{{"A", 30, 35}, {"B", 30, 30}, {"C", 30, 19}, {"D", 80, 58}}
	candidates := []WeightCandidate{
		{ID: "A", Name: "A", Capacity: 30, Bidders: 35, Utility: 10, Groups: []string{"g1"}},
		{ID: "B", Name: "B", Capacity: 30, Bidders: 30, Utility: 8, Groups: []string{"g1"}},
		{ID: "C", Name: "C", Capacity: 30, Bidders: 19, Utility: 7, Groups: []string{"g1"}},
		{ID: "D", Name: "D", Capacity: 80, Bidders: 58, Utility: 9, Groups: []string{"g2"}},
	}
	result, err := OptimizeGroupedWeights(context.Background(), WeightPolicy{Budget: 105, Minimum: 5, Step: 1}, 126, market, candidates, []JWXKPlanGroup{{ID: "g1", Name: "A", Target: 2}, {ID: "g2", Name: "B", Target: 1}}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if result["budget_used"] != 105 || result["nodes_visited"] != 14 || result["approximate"] != false {
		t.Fatal(result)
	}
	expected := []int{73, 27, 0, 5}
	for index, course := range result["courses"].([]map[string]any) {
		if course["bid"] != expected[index] || course["scenario_bids"].(map[string]int)["neutral"] != expected[index] {
			t.Fatal(course)
		}
	}
	for _, scenario := range weightScenarios {
		spent := 0
		for _, course := range result["courses"].([]map[string]any) {
			bid := course["scenario_bids"].(map[string]int)[scenario]
			spent += bid
			scale := course["scenario_scales"].(map[string]float64)[scenario]
			rates := course["scenario_success_rates"].(map[string]float64)
			if course["classification"] == "COMP" {
				if scale <= 0 || rates[scenario] != 1-math.Exp(-float64(course["bid"].(int))/scale) {
					t.Fatal("invalid projection for executed bid", course)
				}
			} else if scale != 0 || len(rates) != 0 {
				t.Fatal("non-competitive rows must not claim a success rate", course)
			}
		}
		if spent != 105 {
			t.Fatal(scenario, spent)
		}
	}
	first := result["courses"].([]map[string]any)[0]
	if first["scenario_bids"].(map[string]int)["aggressive"] == first["bid"] {
		t.Fatal("higher demand did not reallocate the budget", first)
	}
	if math.Abs(first["scenario_success_rates"].(map[string]float64)["neutral"]-weightProbability(73, first["scenario_scales"].(map[string]float64)["neutral"]-weightEpsilon)) > 1e-12 {
		t.Fatal(first)
	}
}

func TestWeightGoalPredictionParity(t *testing.T) {
	market := []WeightMarketCourse{{"A", 40, 62}, {"B", 80, 88}}
	candidates := []WeightCandidate{
		{ID: "A", Code: "z", Credits: 1.5, Capacity: 40, Bidders: 62, Utility: 10, Groups: []string{"g"}},
		{ID: "B", Code: "a", Credits: 2.5, Capacity: 80, Bidders: 88, Utility: 8, Groups: []string{"g"}},
	}
	policy := WeightPolicy{Budget: 100, Minimum: 5, Step: 5}
	var baseline []map[string]any
	for _, group := range []JWXKPlanGroup{{ID: "g", Target: 2}, {ID: "g", TargetMode: "all"}, {ID: "g", TargetMode: "credits", TargetCredits: 4}} {
		plan, err := OptimizeGroupedWeights(context.Background(), policy, 100, market, candidates, []JWXKPlanGroup{group}, nil)
		if err != nil {
			t.Fatal(err)
		}
		rows := plan["courses"].([]map[string]any)
		if baseline != nil && !reflect.DeepEqual(rows, baseline) {
			t.Fatal("same combination changed allocation or probability", group, rows, baseline)
		}
		baseline = rows
		for i, row := range rows {
			scale := row["scenario_scales"].(map[string]float64)
			alpha := 100.0/1.5*math.Log(float64(market[i].Bidders)/float64(market[i].Capacity)) + 1e-9
			if math.Abs(scale["current"]-alpha) > 1e-10 {
				t.Fatal("market calibration changed", group, row)
			}
			bid := row["bid"].(int)
			t.Logf("goal=%q class=%s bid=%d current=%.4f%%", group.TargetMode, market[i].ID, bid, 100*(1-math.Exp(-float64(bid)/alpha)))
			for _, key := range weightScenarios {
				points := row["scenario_bids"].(map[string]int)[key]
				fixed := row["scenario_success_rates"].(map[string]float64)[key]
				adjusted := row["scenario_bid_success_rates"].(map[string]float64)[key]
				if fixed != 1-math.Exp(-float64(bid)/scale[key]) || adjusted != 1-math.Exp(-float64(points)/scale[key]) {
					t.Fatal("misaligned bid and rate", key, row)
				}
			}
		}
	}
}

func TestAllRequiresOneClassPerCodeAndKeepsFixedBids(t *testing.T) {
	classes := []WeightCandidate{
		{ID: "a", Code: "A", Capacity: 10, Bidders: 15, Utility: 10, Groups: []string{"g"}},
		{ID: "alt", Code: "a", Capacity: 10, Bidders: 13, Utility: 4, Groups: []string{"g"}},
		{ID: "b", Code: "B", Capacity: 10, Bidders: 12, Utility: 1, Groups: []string{"g"}},
		{ID: "p", Code: "C", Capacity: 10, Bidders: 16, Utility: 1, PinnedWeight: 15, Groups: []string{"g"}},
	}
	groups := []JWXKPlanGroup{{ID: "g", TargetMode: "all"}}
	policy := WeightPolicy{Budget: 25, Minimum: 5, Step: 1}
	solve := func() (map[string]any, error) {
		return OptimizeGroupedWeights(context.Background(), policy, 100, []WeightMarketCourse{{"a", 10, 15}}, classes, groups, [][2]string{{"a", "b"}})
	}
	plan, err := solve()
	if err != nil {
		t.Fatal(err)
	}
	for i, row := range plan["courses"].([]map[string]any) {
		if row["bid"] != []int{5, 0, 5, 15}[i] {
			t.Fatal(row)
		}
	}
	if g := plan["groups"].([]map[string]any)[0]; g["target_count"] != 3 || g["satisfied"] != true {
		t.Fatal(g)
	}
	policy.Budget = 24
	if _, err := solve(); err == nil || !strings.Contains(err.Error(), "至少需要 10 点") {
		t.Fatal(err)
	}
	policy.Budget = 25
	classes[0].TimeOverlap = true
	withOverlap, err := solve()
	if err != nil || !reflect.DeepEqual(withOverlap["courses"], plan["courses"]) {
		t.Fatal("a timetable overlap changed the all-course bids", err, withOverlap)
	}
}

func TestCreditGoalUsesLiveCreditsInPreferenceOrder(t *testing.T) {
	group := JWXKPlanGroup{ID: "g", Name: "学分组", TargetMode: "credits", TargetCredits: 4}
	input := JWXKWeightPlan{JWXKSavedPlan: JWXKSavedPlan{Batch: "round", Term: "2026-2027-1", Groups: []JWXKPlanGroup{group}}, GradeSize: 100}
	market := []map[string]any{}
	for i, id := range []string{"A", "B", "C", "D"} {
		input.Items = append(input.Items, map[string]any{"class_id": id, "course_code": id, "plan_group_id": "g", "utility": []int{10, 9, 8, 7}[i], "credits": 99})
		market = append(market, map[string]any{"class_id": id, "course_code": id, "course_name": id, "credits": []string{"3", "2.5", "1", "1.5"}[i], "capacity": 20, "weight_participant_count": 25, "source_scopes": []string{"FANKC"}})
	}
	compute := func() (map[string]any, error) {
		return BuildJWXKWeightPlan(context.Background(), input, market, map[string]any{"complete": true, "selection_type_code": "04", "term_code": input.Term}, map[string]any{"remaining": 30, "minimum": 5, "step": 1})
	}
	plan, err := compute()
	if err != nil {
		t.Fatal(err)
	}
	items := plan["items"].([]map[string]any)
	if len(items) != 2 || items[0]["course_code"] != "A" || items[1]["course_code"] != "B" {
		t.Fatal(items)
	}
	if row := plan["groups"].([]map[string]any)[0]; row["selected_credits"] != 5.5 || row["satisfied"] != true || row["missing_credits"] != 0.0 {
		t.Fatal(row)
	}
	input.Groups[0].TargetCredits = 9
	plan, err = compute()
	if err != nil {
		t.Fatal(err)
	}
	if row := plan["groups"].([]map[string]any)[0]; row["satisfied"] != false || row["missing_credits"] != 1.0 {
		t.Fatal(row)
	}
	market[0]["credits"] = nil
	if _, err := compute(); err == nil {
		t.Fatal("stale plan credits used instead of the market")
	}
	input.Groups[0].TargetCredits = 0.001
	if input.Valid() {
		t.Fatal("unsupported precision")
	}
}

func TestCreditGoalStopsAtFirstReachableThreshold(t *testing.T) {
	group := JWXKPlanGroup{ID: "g", Name: "选修", TargetMode: "credits", TargetCredits: 4}
	classes := []WeightCandidate{
		{ID: "low", Code: "C", Credits: 4, Capacity: 10, Bidders: 17, Utility: 1, Groups: []string{"g"}},
		{ID: "other", Code: "A", Credits: 1.5, Capacity: 10, Bidders: 18, Utility: 9, Groups: []string{"g"}},
		{ID: "top", Code: "A", Credits: 1.5, Capacity: 10, Bidders: 19, Utility: 10, Groups: []string{"g"}},
		{ID: "next", Code: "B", Credits: 3, Capacity: 10, Bidders: 20, Utility: 8, Groups: []string{"g"}},
	}
	check := func(budget int, conflicts [][2]string, want ...string) {
		t.Helper()
		plan, err := OptimizeGroupedWeights(context.Background(), WeightPolicy{Budget: budget, Minimum: 5, Step: 1}, 100, []WeightMarketCourse{{"top", 10, 19}}, classes, []JWXKPlanGroup{group}, conflicts)
		if err != nil {
			t.Fatal(err)
		}
		var selected []string
		for _, row := range plan["courses"].([]map[string]any) {
			if row["selected"] == true {
				selected = append(selected, Text(row["course_id"]))
			}
		}
		if !reflect.DeepEqual(selected, want) {
			t.Fatalf("got %v, want %v", selected, want)
		}
	}
	check(20, nil, "top", "next")
	check(5, nil, "top") // 预算只够一门时，保留首选，即使低意愿课能单独达标。
	check(20, [][2]string{{"top", "next"}}, "top", "next")
	classes[2].TimeOverlap = true
	check(20, nil, "top", "next")
	classes[1].AlreadySelected = true
	classes[3].PinnedWeight = 10
	check(20, nil, "other", "next")
}

func TestLiveWeightsUseObservedBiddersAndGradeBudget(t *testing.T) {
	policy := WeightPolicy{Budget: 100, Minimum: 5, Step: 5}
	groups := []JWXKPlanGroup{{ID: "g", Name: "G", Target: 2}}
	market := []WeightMarketCourse{{"a", 40, 62}, {"b", 80, 88}}
	compute := func(grade, bidders int) []map[string]any {
		t.Helper()
		classes := []WeightCandidate{
			{ID: "a", Capacity: 40, Bidders: bidders, Utility: 10, Groups: []string{"g"}},
			{ID: "b", Capacity: 80, Bidders: 88, Utility: 8, Groups: []string{"g"}},
		}
		result, err := OptimizeGroupedWeights(context.Background(), policy, grade, market, classes, groups, nil)
		if err != nil {
			t.Fatal(err)
		}
		return result["courses"].([]map[string]any)
	}
	base, early := compute(100, 62), compute(5000, 62)
	scale := func(rows []map[string]any) float64 { return rows[0]["scenario_scales"].(map[string]float64)["current"] }
	if math.Abs(scale(base)-100/1.5*math.Log(62.0/40)-weightEpsilon) > 1e-10 || scale(early) != scale(compute(50, 62)) || scale(base) >= scale(early) {
		t.Fatal("grade calibration and scope fallback", base, early)
	}
	if base[0]["bid"] == early[0]["bid"] || base[0]["bid"].(int)+base[1]["bid"].(int) != policy.Budget {
		t.Fatal("grade calibration should change allocation within budget", base, early)
	}
	policy.Budget, policy.StudentBudget = 65, 100
	reserved := compute(100, 62)
	if scale(reserved) != scale(base) || reserved[0]["bid"].(int)+reserved[1]["bid"].(int) != 65 {
		t.Fatal("private reservations must not reduce the competition scale", reserved)
	}
	// 对这一组当前人数枚举全部合法分配，与求解器的边际分配核对。
	value := func(a int) float64 {
		return 10*weightProbability(float64(a), 100/1.5*math.Log(62.0/40)) + 8*weightProbability(float64(100-a), 100/1.5*math.Log(88.0/80))
	}
	for a := 5; a <= 95; a += 5 {
		if value(a) > value(base[0]["bid"].(int))+1e-10 {
			t.Fatal("better feasible live allocation", a, base)
		}
	}
	policy.Budget = 100
	if now := compute(5000, 39); now[0]["bid"] != 5 || now[1]["bid"] != 95 {
		t.Fatal("open class must only use the minimum", now)
	}
}

func TestWeightForecastRespectsObservedParticipants(t *testing.T) {
	result, err := OptimizeGroupedWeights(context.Background(), WeightPolicy{Budget: 100, Minimum: 5, Step: 5}, 60,
		[]WeightMarketCourse{{"x", 40, 85}}, []WeightCandidate{{ID: "x", Capacity: 40, Bidders: 85, Utility: 5, Groups: []string{"g"}}},
		[]JWXKPlanGroup{{ID: "g", Name: "G", Target: 1}}, nil)
	if err != nil {
		t.Fatal(err)
	}
	row := result["courses"].([]map[string]any)[0]
	if row["forecast_status"] != "scope_mismatch" || len(row["scenario_success_rates"].(map[string]float64)) > 0 {
		t.Fatal(row)
	}
	for _, forecast := range row["forecast_participants"].(map[string]float64) {
		if forecast < 85 {
			t.Fatal("forecast below observed attendance", row)
		}
	}
}

func TestWeightOptimizerConstraintsAndForecasts(t *testing.T) {
	for _, scenario := range []string{"conflict", "fixed", "safe", "stale", "mismatch", "approximate", "steps"} {
		t.Run(scenario, func(t *testing.T) {
			policy := WeightPolicy{Budget: 20, Minimum: 5, Step: 1}
			market := []WeightMarketCourse{{"A", 30, 90}, {"B", 30, 30}}
			candidates := []WeightCandidate{{ID: "A", Capacity: 30, Bidders: 35, Utility: 10, Groups: []string{"g"}}, {ID: "B", Capacity: 30, Bidders: 30, Utility: 9, Groups: []string{"g"}}}
			grade := 100
			var conflicts [][2]string
			switch scenario {
			case "conflict":
				conflicts = [][2]string{{"A", "B"}}
			case "fixed":
				candidates[0].AlreadySelected = true
			case "safe":
				policy.Budget = 105
				candidates[0].Bidders = 20
			case "stale":
				candidates[0].Bidders = 20
				candidates[0].TimeUnknown = true
			case "mismatch":
				grade, policy.Budget = 10, 10
			case "approximate":
				policy.NodeLimit = 2
			case "steps":
				policy.Minimum, policy.Step = 6, 3
			}
			result, err := OptimizeGroupedWeights(context.Background(), policy, grade, market, candidates, []JWXKPlanGroup{{ID: "g", Name: "目标", Target: 2}}, conflicts)
			if err != nil {
				t.Fatal(err)
			}
			courses := result["courses"].([]map[string]any)
			if result["budget_used"].(int) > policy.Budget {
				t.Fatal(result)
			}
			for _, course := range courses {
				bid := course["bid"].(int)
				if bid != 0 && (bid < policy.Minimum || bid%policy.Step != 0) {
					t.Fatal(course)
				}
			}
			switch scenario {
			case "conflict":
				if courses[1]["bid"] == 0 || result["groups"].([]map[string]any)[0]["missing_count"] != 0 || !strings.Contains(strings.Join(result["warnings"].([]string), ""), "时间重叠") {
					t.Fatal(result)
				}
			case "fixed":
				if courses[0]["classification"] != "SELECTED" || courses[0]["bid"] != 0 || courses[1]["bid"] != 20 {
					t.Fatal(result)
				}
			case "safe":
				if courses[0]["bid"] != 5 || courses[1]["bid"] != 100 {
					t.Fatal(result)
				}
			case "stale":
				if result["diagnostics"].(map[string]any)["total_current_bidders"] != float64(50) || courses[0]["classification"] != "SAFE" || len(result["warnings"].([]string)) == 0 {
					t.Fatal(result)
				}
			case "mismatch":
				if courses[0]["forecast_status"] != "scope_mismatch" {
					t.Fatal(result)
				}
			case "approximate":
				if result["approximate"] != true {
					t.Fatal(result)
				}
			}
		})
	}
}

func TestWeightOptimizerCancellationAndInvalidValues(t *testing.T) {
	policy := WeightPolicy{Budget: 20, Minimum: 5, Step: 1, TimeLimit: time.Second}
	market := []WeightMarketCourse{{"A", 30, 35}}
	candidates := []WeightCandidate{{ID: "A", Capacity: 30, Bidders: 35, Utility: 10, Groups: []string{"g"}}}
	groups := []JWXKPlanGroup{{ID: "g", Name: "目标", Target: 1}}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := OptimizeGroupedWeights(ctx, policy, 100, market, candidates, groups, nil); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	candidates[0].Utility = math.NaN()
	if _, err := OptimizeGroupedWeights(context.Background(), policy, 100, market, candidates, groups, nil); err == nil {
		t.Fatal("nonfinite utility accepted")
	}
	candidates[0].Utility, candidates[0].Groups = 5, []string{"g", "g"}
	if _, err := OptimizeGroupedWeights(context.Background(), policy, 100, market, candidates, groups, nil); err == nil {
		t.Fatal("duplicate memberships inflated group count")
	}
}

func TestIntegerWeightsMaximizeNeutralUtility(t *testing.T) {
	for _, step := range []int{1, 2, 5} {
		for _, alpha := range []float64{0.35, 1.8, 4, 11, 45} {
			// 穷举两门课所有合规组合，独立核对步长和代理效用。
			policy := WeightPolicy{Budget: 31, Minimum: step, Step: step}
			courses := []WeightCandidate{{ID: "A", Utility: 7}, {ID: "B", Utility: 4}}
			gains := map[string]weightGain{}
			for i, c := range courses {
				a := []float64{alpha, 7.3}[i]
				decay := float64(step) / (a + weightEpsilon)
				gains[c.ID] = weightGain{id: c.ID, logGain: math.Log(c.Utility*-math.Expm1(-decay)) - decay, decay: decay, utility: c.Utility}
			}
			bids := allocateWeights(courses, gains, policy)
			score := func(a, b int) float64 {
				return 7*weightProbability(float64(a), alpha) + 4*weightProbability(float64(b), 7.3)
			}
			for a := step; a+step <= 31; a += step {
				b := (31 - a) / step * step
				if score(a, b) > score(bids["A"], bids["B"])+1e-12 {
					t.Fatal(bids, a, b)
				}
			}
		}
	}
}
