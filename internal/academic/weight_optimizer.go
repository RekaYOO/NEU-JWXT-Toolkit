package academic

import (
	"context"
	"fmt"
	"math"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/campus"
)

const WeightModelVersion = "course-weight-optimizer-d70349b-group-v6"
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
	Code                         string
	Credits                      float64
	Capacity, Bidders            int
	Utility                      float64
	Groups                       []string
	AlreadySelected, TimeUnknown bool
	TimeOverlap                  bool
	PinnedWeight                 int
}

func (course WeightCandidate) key() string {
	if course.Code == "" {
		return course.ID
	}
	return strings.ToUpper(course.Code)
}

// 全选的门数由本次候选课号决定，学分组以整数单位比较进度。
type weightGoal struct {
	group                JWXKPlanGroup
	codes                map[string]bool
	target, count, units int
}

func (goal *weightGoal) progress() int {
	if goal.group.TargetMode == "credits" {
		return goal.units
	}
	return goal.count
}

func (goal *weightGoal) result() map[string]any {
	group := goal.group
	row := map[string]any{"group_id": group.ID, "name": group.Name, "selected_count": goal.count, "satisfied": goal.progress() >= goal.target}
	if group.TargetMode != "" {
		row["target_mode"] = group.TargetMode
	}
	if group.TargetMode == "credits" {
		row["target_credits"], row["selected_credits"] = group.TargetCredits, float64(goal.units)/100
		row["missing_credits"] = float64(max(0, goal.target-goal.units)) / 100
	} else {
		row["target_count"], row["missing_count"] = goal.target, max(0, goal.target-goal.count)
	}
	return row
}

func weightError(message string) error {
	return &campus.Error{Code: "WEIGHT_PLAN_INVALID", Message: message}
}

func goalError(message string) error {
	return &campus.Error{Code: "WEIGHT_GOAL_UNAVAILABLE", Message: message}
}

func weightProbability(bid, alpha float64) float64 {
	return 1 - math.Exp(-bid/(alpha+weightEpsilon))
}

// 对同一组合，代理效用随投权递增且边际收益递减。每一步取最大增量，
// 直接求整数步长下的最优分配，避免连续解取整后把余量投给收益较低的班。
type weightGain struct {
	id                      string
	logGain, decay, utility float64
}

func (gain weightGain) betterThan(other weightGain) bool {
	if gain.logGain != other.logGain {
		return gain.logGain > other.logGain
	}
	// 组合枚举顺序会随全选约束改变，并列时仍按原意愿和班号排序。
	if gain.utility != other.utility {
		return gain.utility > other.utility
	}
	return gain.id < other.id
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
		gains[course.ID] = weightGain{course.ID, gain, decay, course.Utility}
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
			if competing[i].betterThan(competing[best]) {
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

// WeightEntriesPerStudent 与手动志愿提醒共用市场范围判断。市场不完整时按人均一门粗估。
func WeightEntriesPerStudent(average, maximum float64, scopeMismatch bool) (float64, bool) {
	if scopeMismatch || average > maximum+weightEpsilon {
		return 1, true
	}
	return max(1, min(maximum, average)), false
}

// CurrentWeightProbability 只估算实际达到竞争条件的班。未满和数据缺失由调用方分别展示。
func CurrentWeightProbability(points, perEntry, bidders, capacity float64) (float64, bool) {
	if !(points > 0 && perEntry > 0 && capacity > 0 && bidders >= capacity) {
		return 0, false
	}
	return weightProbability(points, competitionScale(perEntry, bidders, int(capacity))), true
}

// 组合目标只决定哪些班参与投权，分点和成功率仍按原始意愿及市场竞争计算。
func weightCoverage(groups []JWXKPlanGroup, goals map[string]*weightGoal, normalize bool) (float64, bool) {
	covered := 0.0
	for _, group := range groups {
		goal := goals[group.ID]
		if group.TargetMode == "all" {
			if goal.count != goal.target {
				return 0, false
			}
			continue
		}
		amount := float64(min(goal.progress(), goal.target))
		if normalize {
			amount /= float64(goal.target)
		}
		covered += amount
	}
	return covered, true
}

func OptimizeGroupedWeights(ctx context.Context, policy WeightPolicy, gradeSize int, market []WeightMarketCourse, candidates []WeightCandidate, groups []JWXKPlanGroup, conflicts [][2]string) (map[string]any, error) {
	if gradeSize < 1 || gradeSize > 100000 || policy.Minimum < 1 || policy.Budget < 0 || policy.Budget > 150 || policy.Step < 1 || policy.Minimum%policy.Step != 0 {
		return nil, weightError("年级人数、官方预算或投权步长无效")
	}
	if len(market) == 0 || len(candidates) == 0 || len(candidates) > 100 || !policy.HeldOnly && len(groups) == 0 || len(groups) > 20 {
		return nil, weightError("请准备完整轮次市场数据和包含候选课程的方案组")
	}
	if policy.Budget < policy.Minimum {
		if slices.ContainsFunc(groups, JWXKPlanGroup.WeightGoal) {
			return nil, goalError(fmt.Sprintf("可分配 %d 点，低于每门最低投点 %d 点，请核对本轮余额和参与组", policy.Budget, policy.Minimum))
		}
		return nil, weightError("年级人数、官方预算或投权步长无效")
	}
	if policy.NodeLimit <= 0 {
		policy.NodeLimit = 200000
	}
	if policy.TimeLimit <= 0 {
		policy.TimeLimit = 1500 * time.Millisecond
	}
	goals, marketByID := map[string]*weightGoal{}, map[string]WeightMarketCourse{}
	required := map[string]bool{}
	hasCredits := false
	marketOrder := []string{}
	for _, group := range groups {
		if group.ID == "" || !group.validGoal() || goals[group.ID] != nil {
			return nil, weightError("方案组目标或标识无效")
		}
		goal := &weightGoal{group: group, target: group.Target}
		switch group.TargetMode {
		case "all":
			goal.codes = map[string]bool{}
			goal.target = 0
		case "credits":
			hasCredits = true
			goal.target = CreditUnits(group.TargetCredits)
		}
		goals[group.ID] = goal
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
	creditCandidates := map[string]bool{}
	for _, candidate := range candidates {
		if candidate.ID == "" || seen[candidate.ID] || !policy.HeldOnly && len(candidate.Groups) == 0 || candidate.Utility < 1 || candidate.Utility > 10 || math.IsNaN(candidate.Utility) || math.IsInf(candidate.Utility, 0) || candidate.Capacity <= 0 || candidate.Bidders < 0 {
			return nil, weightError("候选课程重复或缺少有效意愿值、容量及投注人数")
		}
		seen[candidate.ID] = true
		memberships := map[string]bool{}
		for _, group := range candidate.Groups {
			goal := goals[group]
			if goal == nil || memberships[group] {
				return nil, weightError("候选课程没有有效且唯一的方案组归属")
			}
			switch goal.group.TargetMode {
			case "all":
				goal.codes[candidate.key()] = true
				goal.target = len(goal.codes)
				required[candidate.key()] = true
			case "credits":
				if CreditUnits(candidate.Credits) == 0 {
					return nil, goalError(fmt.Sprintf("%s 的学分缺失或无效，请刷新课程目录或调整学分组", firstText(candidate.Name, candidate.Code, candidate.ID)))
				}
				creditCandidates[candidate.ID] = true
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
	entriesPerStudent, scopeMismatch := WeightEntriesPerStudent(averageRaw, maximum, scopeMismatch)
	perEntry := float64(studentBudget) / entriesPerStudent
	current := make(map[string]float64, len(candidates))
	for _, candidate := range candidates {
		current[candidate.ID] = competitionScale(perEntry, float64(candidate.Bidders), candidate.Capacity)
	}
	safe, fixedIDs, taken := map[string]bool{}, map[string]bool{}, map[string]bool{}
	update := func(course WeightCandidate, sign int) {
		taken[course.key()] = sign > 0
		for _, id := range course.Groups {
			goals[id].count += sign
			goals[id].units += sign * CreditUnits(course.Credits)
		}
	}
	gains := weightGains(candidates, current, policy)
	selectable := []WeightCandidate{}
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
			if taken[candidate.key()] {
				return nil, weightError("同一课号已有多个固定班次，请核验志愿")
			}
			fixedIDs[candidate.ID] = true
			delete(required, candidate.key())
			update(candidate, 1)
		} else {
			selectable = append(selectable, candidate)
		}
	}
	if len(required) > free.Budget/policy.Minimum {
		return nil, goalError(fmt.Sprintf("全选还需投 %d 门，至少需要 %d 点，当前可分配 %d 点", len(required), len(required)*policy.Minimum, free.Budget))
	}
	for _, goal := range goals {
		if goal.target == 0 {
			return nil, goalError("请先为全选组添加候选课程")
		}
	}
	// 先枚举全选课号的班次，每个课号恰选一个。避免在必选课程上枚举所有子集。
	sort.SliceStable(selectable, func(left, right int) bool {
		a, b := selectable[left].key(), selectable[right].key()
		if required[a] != required[b] {
			return required[a]
		}
		if required[a] && a != b {
			return a < b
		}
		if selectable[left].Utility != selectable[right].Utility {
			return selectable[left].Utility > selectable[right].Utility
		}
		if hasCredits && a != b {
			return a < b
		}
		return selectable[left].ID < selectable[right].ID
	})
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
		// 仍有全选课号时只尝试当前课号的各个班；不会把部分全选当成可执行建议。
		end := len(selectable)
		mandatory := index < end && required[selectable[index].key()]
		if mandatory {
			end = index + 1
			for end < len(selectable) && selectable[end].key() == selectable[index].key() {
				end++
			}
		}
		if !mandatory {
			covered, feasible := weightCoverage(groups, goals, hasCredits)
			if !feasible {
				return
			}
			bids := allocateWeights(selected, gains, free)
			utility, proxy, spent := 0.0, 0.0, 0
			for _, candidate := range selected {
				utility += candidate.Utility
				probability := 1.0
				if !safe[candidate.ID] {
					probability = weightProbability(float64(bids[candidate.ID]), current[candidate.ID])
				}
				proxy += candidate.Utility * probability
				spent += bids[candidate.ID]
			}
			score := []float64{covered, utility, proxy, float64(-spent)}
			if slices.Compare(score, bestScore) > 0 {
				bestScore, bestBids, chosen = score, bids, append([]WeightCandidate{}, selected...)
			}
		}
		if len(selected) >= free.Budget/policy.Minimum {
			return
		}
		for next := index; next < end; next++ {
			candidate := selectable[next]
			// 同课号只能选一个班。时间重叠在选定组合后提示，不参与筛选或评分。
			blocked := taken[candidate.key()]
			for _, group := range candidate.Groups {
				goal := goals[group]
				blocked = blocked || !mandatory && goal.progress() >= goal.target
			}
			if blocked {
				continue
			}
			resume := next + 1
			if mandatory {
				resume = end
			}
			update(candidate, 1)
			walk(resume, append(selected, candidate))
			update(candidate, -1)
			// 学分组按意愿顺序取首个可投班。递归中累计到目标即停，
			// 回溯时禁止跳过这个班去凑学分。全选仍需比较同课号的备选班。
			if approximate || !mandatory && creditCandidates[candidate.ID] {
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
		if approximate {
			return nil, goalError("搜索时限内未找到完整投权方案，请缩小候选范围")
		}
		if len(required) > 0 {
			return nil, goalError("全选无法覆盖每个课号，请检查同课号的固定班次与方案组归属")
		}
		return nil, weightError("当前预算和方案组目标下不存在可行投权方案")
	}
	chosenIDs, spent := map[string]bool{}, policy.Budget-free.Budget
	for _, candidate := range chosen {
		chosenIDs[candidate.ID] = true
		spent += bestBids[candidate.ID]
		update(candidate, 1)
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
	// 只提示最终组合里的重叠，排除未投的备选班和两门已录取课程之间的冲突。
	included := func(id string) bool { return fixedIDs[id] || chosenIDs[id] }
	overlaps := map[string]bool{}
	for _, pair := range conflicts {
		if pair[0] != pair[1] && included(pair[0]) && included(pair[1]) {
			overlaps[pair[0]], overlaps[pair[1]] = true, true
		}
	}
	var overlapping []string
	unknown := false
	for _, candidate := range candidates {
		unknown = unknown || candidate.TimeUnknown
		selected, bid := included(candidate.ID), max(candidate.PinnedWeight, bestBids[candidate.ID])
		if bid > 0 && (candidate.TimeOverlap || overlaps[candidate.ID]) {
			overlapping = append(overlapping, firstText(candidate.Name, candidate.Code, candidate.ID))
		}
		forecast, rates, bidRates := map[string]float64{}, map[string]float64{}, map[string]float64{}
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
				bidRates[name] = weightProbability(float64(bids[name]), alphas[name][candidate.ID])
			}
		}
		forecastStatus := "available"
		if flat {
			forecastStatus = "flat_current"
		}
		if scopeMismatch {
			forecastStatus = "scope_mismatch"
		}
		if !selected {
			switch {
			case taken[candidate.key()]:
				reason = "同课号已安排其他教学班"
			case creditCandidates[candidate.ID]:
				for _, id := range candidate.Groups {
					goal := goals[id]
					if goal.group.TargetMode == "credits" && goal.units >= goal.target {
						reason = fmt.Sprintf("按意愿排序后已覆盖 %g 学分，达到 %g 学分目标", float64(goal.units)/100, goal.group.TargetCredits)
						break
					}
				}
			}
		}
		courseResults = append(courseResults, map[string]any{
			"course_id": candidate.ID, "name": candidate.Name, "bid": bid, "utility": candidate.Utility,
			"classification": classification, "pinned": candidate.PinnedWeight > 0, "selected": selected, "already_selected": candidate.AlreadySelected,
			"scenario_bids": bids, "scenario_scales": scales, "scenario_success_rates": rates, "scenario_bid_success_rates": bidRates,
			"forecast_participants": forecast, "forecast_status": forecastStatus, "recommendation_reason": reason,
			"blocked_by_conflicts": []string{}, "time_unknown": candidate.TimeUnknown,
		})
	}
	missing := false
	for _, group := range groups {
		row := goals[group.ID].result()
		missing = missing || row["satisfied"] != true
		groupResults = append(groupResults, row)
	}
	warnings := []string{}
	if averageRaw < 1-weightEpsilon {
		warnings = append(warnings, "当前总投次少于年级人数，按人均 1 门估算竞争")
	}
	if scopeMismatch {
		warnings = append(warnings, "年级人数与市场范围不符，按人均 1 门估算，已跳过情景对照")
	}
	if len(overlapping) > 0 {
		label := strings.Join(overlapping[:min(2, len(overlapping))], "、")
		if len(overlapping) > 2 {
			label += fmt.Sprintf("等 %d 门课", len(overlapping))
		}
		warnings = append(warnings, label+"存在上课时间重叠，已纳入投权方案，提交时由学校核验。")
	}
	if unknown {
		warnings = append(warnings, "部分课程时间信息待核验，模型没有将其视为无冲突")
	}
	if missing {
		warnings = append(warnings, "当前预算或候选范围无法满足全部方案组目标")
	}
	if approximate {
		warnings = append(warnings, "候选组合较多，已返回搜索时限内找到的最佳可行方案")
	}
	return map[string]any{"model_version": WeightModelVersion, "market_confidence": "uncalibrated_proxy", "approximate": approximate, "nodes_visited": visited, "budget_used": spent, "courses": courseResults, "groups": groupResults, "warnings": warnings, "diagnostics": map[string]any{"grade_size": gradeSize, "market_course_count": len(marketByID), "total_current_bidders": totalBidders, "average_entries_raw": averageRaw, "entries_per_student": entriesPerStudent, "points_per_entry": perEntry, "market_scope_mismatch": scopeMismatch, "scenario_entries": entries}}, nil
}
