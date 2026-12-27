package academic

import (
	"context"
	"fmt"
	"math"
	"sort"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/campus"
)

const WeightModelVersion = "course-weight-optimizer-d70349b-group-v4"
const weightEpsilon = 1e-9

var weightScenarios = []string{"conservative", "neutral", "aggressive"}

type WeightPolicy struct {
	Budget, Minimum, Step, NodeLimit int
	StudentBudget                    int
	TimeLimit                        time.Duration
	HeldOnly                         bool
}

type WeightMarketCourse struct {
	ID                string
	Capacity, Bidders int
}

type WeightCandidate struct {
	ID, Name                     string
	Capacity, Bidders            int
	Utility                      float64
	Groups, BlockedBy            []string
	AlreadySelected, TimeUnknown bool
	PinnedWeight                 int
}

func weightError(message string) error {
	return &campus.Error{Code: "WEIGHT_PLAN_INVALID", Message: message}
}

func weightProbability(bid, alpha float64) float64 {
	return 1 - math.Exp(-bid/(alpha+weightEpsilon))
}

// 对同一组合，代理效用随投权递增且边际收益递减。每一步取最大增量，
// 直接求整数步长下的最优分配，避免连续解取整后把余量投给收益较低的班。
type weightGain struct {
	id             string
	logGain, decay float64
}

func weightGains(candidates []WeightCandidate, scales map[string]float64, policy WeightPolicy) map[string]weightGain {
	gains := map[string]weightGain{}
	for _, course := range candidates {
		if course.Bidders < course.Capacity {
			continue
		}
		alpha := scales[course.ID] + weightEpsilon
		decay := float64(policy.Step) / alpha
		gain := math.Log(course.Utility*-math.Expm1(-decay)) - float64(policy.Minimum)/alpha
		gains[course.ID] = weightGain{course.ID, gain, decay}
	}
	return gains
}

func allocateWeights(selected []WeightCandidate, gains map[string]weightGain, policy WeightPolicy) map[string]int {
	bids := make(map[string]int, len(selected))
	competing := make([]weightGain, 0, len(selected))
	for _, course := range selected {
		bids[course.ID] = policy.Minimum
		if gain, ok := gains[course.ID]; ok {
			competing = append(competing, gain)
		}
	}
	left := policy.Budget - len(selected)*policy.Minimum
	for len(competing) > 0 && left >= policy.Step {
		best := 0
		for i := 1; i < len(competing); i++ {
			if competing[i].logGain > competing[best].logGain {
				best = i
			}
		}
		bids[competing[best].id] += policy.Step
		competing[best].logGain -= competing[best].decay
		left -= policy.Step
	}
	return bids
}

func competitionScale(budget, bidders float64, capacity int) float64 {
	return budget * math.Log(max(bidders/float64(capacity), 1.05))
}

func OptimizeGroupedWeights(ctx context.Context, policy WeightPolicy, gradeSize int, market []WeightMarketCourse, candidates []WeightCandidate, groups []JWXKPlanGroup, conflicts [][2]string) (map[string]any, error) {
	if gradeSize < 1 || gradeSize > 100000 || policy.Minimum < 1 || policy.Budget < policy.Minimum || policy.Budget > 150 || policy.Step < 1 || policy.Minimum%policy.Step != 0 {
		return nil, weightError("年级人数、官方预算或投权步长无效")
	}
	if len(market) == 0 || len(candidates) == 0 || len(candidates) > 100 || !policy.HeldOnly && len(groups) == 0 || len(groups) > 20 {
		return nil, weightError("请准备完整轮次市场数据和包含候选课程的方案组")
	}
	if policy.NodeLimit <= 0 {
		policy.NodeLimit = 200000
	}
	if policy.TimeLimit <= 0 {
		policy.TimeLimit = 1500 * time.Millisecond
	}
	groupTargets, marketByID := map[string]int{}, map[string]WeightMarketCourse{}
	marketOrder := []string{}
	for _, group := range groups {
		if group.ID == "" || group.Target < 1 || group.Target > 20 || groupTargets[group.ID] != 0 {
			return nil, weightError("方案组目标或标识无效")
		}
		groupTargets[group.ID] = group.Target
	}
	for _, course := range market {
		if course.ID == "" || course.Capacity <= 0 || course.Bidders < 0 {
			return nil, weightError("市场数据缺少有效容量或投注人数")
		}
		if _, exists := marketByID[course.ID]; !exists {
			marketOrder = append(marketOrder, course.ID)
		}
		marketByID[course.ID] = course
	}
	seen := map[string]bool{}
	for _, candidate := range candidates {
		if candidate.ID == "" || seen[candidate.ID] || !policy.HeldOnly && len(candidate.Groups) == 0 || candidate.Utility < 1 || candidate.Utility > 10 || math.IsNaN(candidate.Utility) || math.IsInf(candidate.Utility, 0) || candidate.Capacity <= 0 || candidate.Bidders < 0 {
			return nil, weightError("候选课程重复或缺少有效意愿值、容量及投注人数")
		}
		seen[candidate.ID] = true
		memberships := map[string]bool{}
		for _, group := range candidate.Groups {
			if groupTargets[group] == 0 || memberships[group] {
				return nil, weightError("候选课程没有有效且唯一的方案组归属")
			}
			memberships[group] = true
		}
		if _, exists := marketByID[candidate.ID]; !exists {
			marketOrder = append(marketOrder, candidate.ID)
		}
		marketByID[candidate.ID] = WeightMarketCourse{candidate.ID, candidate.Capacity, candidate.Bidders}
	}
	totalBidders := 0.0
	scopeMismatch := false
	for _, id := range marketOrder {
		totalBidders += float64(marketByID[id].Bidders)
		scopeMismatch = scopeMismatch || marketByID[id].Bidders > gradeSize
	}
	// 竞争者拥有整轮点数。个人已固定或留给其他组的点数只限制自己的可分配预算。
	studentBudget := max(policy.Budget, policy.StudentBudget)
	averageRaw, maximum := totalBidders/float64(gradeSize), float64(studentBudget/policy.Minimum)
	average := max(1, min(maximum, averageRaw))
	scopeMismatch = scopeMismatch || averageRaw > maximum+weightEpsilon
	entriesPerStudent := 1.0
	if !scopeMismatch {
		entriesPerStudent = average
	}
	perEntry := float64(studentBudget) / entriesPerStudent
	current := make(map[string]float64, len(candidates))
	for _, candidate := range candidates {
		current[candidate.ID] = competitionScale(perEntry, float64(candidate.Bidders), candidate.Capacity)
	}
	safe, fixedIDs, counts := map[string]bool{}, map[string]bool{}, map[string]int{}
	gains := weightGains(candidates, current, policy)
	selectable, fixedUtility := []WeightCandidate{}, 0.0
	free := policy
	for _, candidate := range candidates {
		safe[candidate.ID] = candidate.Bidders < candidate.Capacity
		if candidate.PinnedWeight != 0 {
			if candidate.AlreadySelected || candidate.PinnedWeight < policy.Minimum || candidate.PinnedWeight%policy.Step != 0 || candidate.PinnedWeight > free.Budget {
				return nil, weightError("固定点数与本轮预算或步长不符，请核对已投志愿")
			}
			free.Budget -= candidate.PinnedWeight
		}
		if candidate.AlreadySelected || candidate.PinnedWeight > 0 {
			fixedIDs[candidate.ID] = true
			fixedUtility += candidate.Utility
			for _, group := range candidate.Groups {
				counts[group]++
			}
		} else {
			selectable = append(selectable, candidate)
		}
	}
	sort.SliceStable(selectable, func(left, right int) bool {
		if selectable[left].Utility != selectable[right].Utility {
			return selectable[left].Utility > selectable[right].Utility
		}
		return selectable[left].ID < selectable[right].ID
	})
	pairs := map[[2]string]bool{}
	for _, pair := range conflicts {
		if pair[0] != pair[1] {
			pairs[pair], pairs[[2]string{pair[1], pair[0]}] = true, true
		}
	}
	started, visited, approximate := time.Now(), 0, false
	var bestScore []float64
	var chosen []WeightCandidate
	var bestBids map[string]int
	var walk func(int, []WeightCandidate)
	walk = func(index int, selected []WeightCandidate) {
		visited++
		if visited > policy.NodeLimit || time.Since(started) > policy.TimeLimit || ctx.Err() != nil {
			approximate = true
			return
		}
		bids := allocateWeights(selected, gains, free)
		covered, utility, proxy, spent := 0, fixedUtility, 0.0, 0
		for _, group := range groups {
			covered += min(counts[group.ID], group.Target)
		}
		for _, candidate := range selected {
			utility += candidate.Utility
			probability := 1.0
			if !safe[candidate.ID] {
				probability = weightProbability(float64(bids[candidate.ID]), current[candidate.ID])
			}
			proxy += candidate.Utility * probability
			spent += bids[candidate.ID]
		}
		score := []float64{float64(covered), utility, proxy, float64(-spent)}
		better := bestScore == nil
		if !better {
			for position, value := range score {
				if value != bestScore[position] {
					better = value > bestScore[position]
					break
				}
			}
		}
		if better {
			bestScore, bestBids, chosen = score, bids, append([]WeightCandidate{}, selected...)
		}
		if len(selected) >= free.Budget/policy.Minimum {
			return
		}
		for next := index; next < len(selectable); next++ {
			candidate := selectable[next]
			blocked := len(candidate.BlockedBy) > 0
			for _, group := range candidate.Groups {
				blocked = blocked || counts[group] >= groupTargets[group]
			}
			for id := range fixedIDs {
				blocked = blocked || pairs[[2]string{candidate.ID, id}]
			}
			for _, other := range selected {
				blocked = blocked || pairs[[2]string{candidate.ID, other.ID}]
			}
			if blocked {
				continue
			}
			for _, group := range candidate.Groups {
				counts[group]++
			}
			walk(next+1, append(selected, candidate))
			for _, group := range candidate.Groups {
				counts[group]--
			}
			if approximate {
				return
			}
		}
	}
	if policy.HeldOnly {
		// “调整已投”只比较原有教学班的点数，不能把选班搜索的淘汰项变成退选。
		if len(selectable) > free.Budget/policy.Minimum {
			return nil, weightError("可用权重不足以保留所有已投班次")
		}
		walk(len(selectable), selectable)
	} else {
		walk(0, nil)
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if bestScore == nil {
		return nil, weightError("当前预算和冲突约束下不存在可行投权方案")
	}
	chosenIDs, spent := map[string]bool{}, policy.Budget-free.Budget
	for _, candidate := range chosen {
		chosenIDs[candidate.ID] = true
		spent += bestBids[candidate.ID]
		for _, group := range candidate.Groups {
			counts[group]++
		}
	}
	// 执行组合及投点已确定。以下模拟固定组合、预算与最低值，只改变对需求的假设。
	entries := map[string]float64{}
	forecasts, alphas := map[string]map[string]float64{}, map[string]map[string]float64{}
	simulations := map[string]map[string]int{}
	for index, multiplier := range []float64{0.8, 1, 1.6} {
		name := weightScenarios[index]
		entries[name] = max(1, min(maximum, average*multiplier))
		forecasts[name], alphas[name] = map[string]float64{}, map[string]float64{}
		addition := max(0, float64(gradeSize)*entries[name]-totalBidders)
		for _, candidate := range candidates {
			count := float64(candidate.Bidders)
			extra := addition / float64(len(marketByID))
			if totalBidders > 0 {
				extra = addition * count / totalBidders
			}
			forecast := max(count, min(float64(gradeSize), count+extra))
			forecasts[name][candidate.ID] = forecast
			alphas[name][candidate.ID] = competitionScale(float64(studentBudget)/entries[name], forecast, candidate.Capacity)
		}
		simulations[name] = allocateWeights(chosen, weightGains(chosen, alphas[name], policy), free)
	}
	courseResults, groupResults := []map[string]any{}, []map[string]any{}
	unknown := false
	for _, candidate := range candidates {
		unknown = unknown || candidate.TimeUnknown
		selected, bid := fixedIDs[candidate.ID] || chosenIDs[candidate.ID], max(candidate.PinnedWeight, bestBids[candidate.ID])
		forecast, rates := map[string]float64{}, map[string]float64{}
		bids, scales := map[string]int{}, map[string]float64{}
		classification, reason := "OUT", "该课程未进入满足方案组目标的本轮推荐组合"
		if candidate.AlreadySelected {
			classification, reason = "SELECTED", "该课程已经形成选课结果，不参与本轮投权分配"
		} else if selected && safe[candidate.ID] {
			classification, reason = "SAFE", fmt.Sprintf("当前 %d/%d 尚未满，按最低权重投 %d 点，截止前人数仍可能增加", candidate.Bidders, candidate.Capacity, policy.Minimum)
		} else if selected {
			classification, reason = "COMP", fmt.Sprintf("已投注 %d 人，容量 %d 人，按当前竞争程度和意愿分配 %d 点", candidate.Bidders, candidate.Capacity, bid)
			scales["current"] = current[candidate.ID] + weightEpsilon
		}
		if candidate.PinnedWeight > 0 {
			reason = fmt.Sprintf("保留手动固定的 %d 点，自动任务只分配剩余预算", bid)
		}
		flat, firstForecast := true, math.Round(forecasts["conservative"][candidate.ID]*1e6)
		for _, name := range weightScenarios {
			forecast[name] = forecasts[name][candidate.ID]
			flat = flat && math.Round(forecast[name]*1e6) == firstForecast
			bids[name] = max(candidate.PinnedWeight, simulations[name][candidate.ID])
			if classification == "COMP" && !scopeMismatch {
				scales[name] = alphas[name][candidate.ID] + weightEpsilon
				rates[name] = weightProbability(float64(bid), alphas[name][candidate.ID])
			}
		}
		forecastStatus := "available"
		if flat {
			forecastStatus = "flat_current"
		}
		if scopeMismatch {
			forecastStatus = "scope_mismatch"
		}
		blocked := append([]string{}, candidate.BlockedBy...)
		if !selected {
			if len(candidate.BlockedBy) > 0 {
				reason = "与已选课程或保留志愿时间冲突"
			}
			for _, other := range candidates {
				if (fixedIDs[other.ID] || chosenIDs[other.ID]) && pairs[[2]string{candidate.ID, other.ID}] {
					blocked = append(blocked, other.ID)
				}
			}
		}
		courseResults = append(courseResults, map[string]any{
			"course_id": candidate.ID, "name": candidate.Name, "bid": bid, "utility": candidate.Utility,
			"classification": classification, "pinned": candidate.PinnedWeight > 0, "selected": selected, "already_selected": candidate.AlreadySelected,
			"scenario_bids": bids, "scenario_scales": scales, "scenario_success_rates": rates,
			"forecast_participants": forecast, "forecast_status": forecastStatus, "recommendation_reason": reason,
			"blocked_by_conflicts": blocked, "time_unknown": candidate.TimeUnknown,
		})
	}
	missing := false
	for _, group := range groups {
		missing = missing || counts[group.ID] < group.Target
		groupResults = append(groupResults, map[string]any{"group_id": group.ID, "name": group.Name, "target_count": group.Target, "selected_count": counts[group.ID], "missing_count": max(0, group.Target-counts[group.ID]), "satisfied": counts[group.ID] >= group.Target})
	}
	warnings := []string{}
	if averageRaw < 1-weightEpsilon {
		warnings = append(warnings, "当前总投次少于年级人数，按人均 1 门估算竞争")
	}
	if scopeMismatch {
		warnings = append(warnings, "年级人数与市场范围不符，按人均 1 门估算，已跳过情景对照")
	}
	if unknown {
		warnings = append(warnings, "部分课程时间信息待核验，模型没有将其视为无冲突")
	}
	if missing {
		warnings = append(warnings, "当前预算、冲突或候选范围无法满足全部方案组目标")
	}
	if approximate {
		warnings = append(warnings, "候选组合较多，已返回搜索时限内找到的最佳可行方案")
	}
	return map[string]any{"model_version": WeightModelVersion, "market_confidence": "uncalibrated_proxy", "approximate": approximate, "nodes_visited": visited, "budget_used": spent, "courses": courseResults, "groups": groupResults, "warnings": warnings, "diagnostics": map[string]any{"grade_size": gradeSize, "market_course_count": len(marketByID), "total_current_bidders": totalBidders, "average_entries_raw": averageRaw, "entries_per_student": entriesPerStudent, "points_per_entry": perEntry, "market_scope_mismatch": scopeMismatch, "scenario_entries": entries}}, nil
}
