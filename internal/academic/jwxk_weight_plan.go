package academic

import (
	"context"
	"sort"
	"strings"
)

type JWXKWeightPlan struct {
	JWXKSavedPlan
	HeldOnly    bool           `json:"held_only"`
	GradeSize   int            `json:"grade_size"`
	WeightLimit int            `json:"-"` // 仅由自动任务传入，零表示使用全部可分配预算。
	Pinned      map[string]int `json:"-"` // 只接受服务端按账号、轮次读取的固定点数。
}

func (input JWXKWeightPlan) Valid() bool {
	return input.JWXKSavedPlan.Valid() && input.GradeSize >= 1 && input.GradeSize <= 100000 && len(input.Items) > 0 && (len(input.Groups) > 0 || input.HeldOnly)
}

// JWXKWeightMarket keeps manual estimates and strategy calculations on the same set of classes.
func JWXKWeightMarket(marketRows []map[string]any) ([]WeightMarketCourse, map[string]map[string]any, error) {
	market, marketByID := []WeightMarketCourse{}, map[string]map[string]any{}
	for _, course := range marketRows {
		if !JWXKBusinessCourse(course) {
			continue
		}
		capacity, capacityOK := jwxkWeightNumber(course["capacity"])
		bidders, biddersOK := jwxkWeightNumber(course["weight_participant_count"])
		id := Text(course["class_id"])
		if id == "" || !capacityOK || !biddersOK {
			return nil, nil, weightError("当前市场缺少已确认的容量或已投注人数，请重新刷新")
		}
		marketByID[id] = course
		if capacity > 0 {
			market = append(market, WeightMarketCourse{id, capacity, bidders})
		}
	}
	return market, marketByID, nil
}

func BuildJWXKWeightPlan(ctx context.Context, input JWXKWeightPlan, marketRows []map[string]any, official, budget map[string]any) (map[string]any, error) {
	if !input.Valid() || official["complete"] != true || Text(official["selection_type_code"]) != "04" || Text(official["term_code"]) != input.Term {
		return nil, weightError("权重策略需要完整的当前学期官方结果及有效方案")
	}
	market, marketByID, err := JWXKWeightMarket(marketRows)
	if err != nil {
		return nil, err
	}
	targets, order := map[string]map[string]any{}, []string{}
	groupsByClass := map[string][]string{}
	byCode := map[string][]string{}
	for _, item := range input.Items {
		code := strings.ToUpper(strings.TrimSpace(Text(item["course_code"])))
		id := Text(item["class_id"])
		live := marketByID[id]
		if code == "" || live == nil || !strings.EqualFold(code, Text(live["course_code"])) {
			return nil, weightError("候选教学班不在本轮最新市场中，请刷新方案")
		}
		if !input.HeldOnly {
			groupsByClass[id] = append(groupsByClass[id], Text(item["plan_group_id"]))
		}
		utility := Number(item["utility"])
		if item["utility"] == nil {
			utility = 5
		}
		if target := targets[id]; target != nil {
			target["utility"] = max(Number(target["utility"]), utility)
			continue
		}
		target := make(map[string]any, len(live))
		for field, value := range live {
			target[field] = value
		}
		target["utility"], target["plan_group_id"], target["course_code"] = utility, item["plan_group_id"], code
		targets[id] = target
		order = append(order, id)
		byCode[code] = append(byCode[code], id)
	}
	volunteered, confirmed := map[string]map[string]any{}, map[string]map[string]any{}
	for _, course := range jwxkArchiveMeetings(official["volunteered"]) {
		if course["current_batch_record"] != true {
			continue
		}
		code := strings.ToUpper(Text(course["course_code"]))
		if volunteered[code] != nil {
			return nil, weightError("官方同课程志愿重复，无法可靠计算可回收权重")
		}
		volunteered[code] = course
	}
	for _, course := range jwxkArchiveMeetings(official["selected"]) {
		code := strings.ToUpper(Text(course["course_code"]))
		term := Text(course["record_term_code"])
		if volunteered[code] == nil && (term == "" || term == input.Term) {
			confirmed[code] = course
		}
	}
	remaining, remainingOK := jwxkWeightNumber(budget["remaining"])
	minimum, minimumOK := jwxkWeightNumber(budget["minimum"])
	step, stepOK := jwxkWeightNumber(budget["step"])
	if !remainingOK || !minimumOK || !stepOK {
		return nil, weightError("无法核验官方权重预算")
	}
	// 回收、撤回和已选占位按课号计一次。班级的容量、人数、意愿和时间必须来自同一个班。
	reclaimable, pinnedTotal := 0, 0
	fixed := map[string]bool{}
	for code, ids := range byCode {
		if input.HeldOnly && (len(ids) != 1 || Text(volunteered[code]["class_id"]) != ids[0]) {
			return nil, weightError("已投志愿有变化，请刷新后重新测算")
		}
		if row := confirmed[code]; row != nil {
			id := Text(row["class_id"])
			if targets[id] == nil {
				// 组目标按课号计数，但不能把未在候选中的实际班次标成候选班已录取。
				id = ids[0]
				targets[id]["selected_elsewhere"] = true
			}
			fixed[id] = true
		}
		if row := volunteered[code]; row != nil {
			weight, valid := jwxkWeightNumber(row["devoted_weight"])
			if !valid || Text(row["class_id"]) == "" {
				return nil, weightError("已有志愿班次或权重未知，不能估算可回收预算")
			}
			reclaimable += weight
		}
	}
	if budget["usage_known"] == true && reclaimable > int(Number(budget["used"])) {
		return nil, weightError("已投志愿与官方权重余额不一致，请刷新后重试")
	}
	candidates := []WeightCandidate{}
	meetings := map[string][]SelectionMeeting{}
	for _, id := range order {
		target := targets[id]
		code := Text(target["course_code"])
		schedule := target
		if fixed[id] {
			schedule = weightSchedule(confirmed[code], marketByID)
		}
		meetings[id] = weightMeetings(schedule, input.Term)
		unknown := len(meetings[id]) == 0
		for _, meeting := range meetings[id] {
			unknown = unknown || len(meeting.Weeks) == 0 || meeting.Day < 1 || meeting.Day > 7 || !selectionTimingKnown(meeting)
		}
		memberships := uniqueJWXK(groupsByClass[id])
		sort.Strings(memberships)
		target["plan_group_ids"] = memberships
		candidate := WeightCandidate{ID: id, Name: Text(target["course_name"]), Capacity: int(Number(target["capacity"])), Bidders: int(Number(target["weight_participant_count"])), Utility: Number(target["utility"]), Groups: memberships, AlreadySelected: fixed[id], TimeUnknown: unknown}
		candidate.Code, candidate.Credits = code, Number(target["credits"])
		if fixed[id] && Number(confirmed[code]["credits"]) > 0 {
			candidate.Credits = Number(confirmed[code]["credits"])
			target["credits"] = confirmed[code]["credits"]
		}
		if row := volunteered[code]; row != nil && Text(row["class_id"]) == id && (input.Pinned[id] > 0 || row["operation_allowed"] == false) {
			// 以官方仍在本轮的实际投入为准，不能用旧值覆盖后续手调。
			candidate.PinnedWeight = int(Number(row["devoted_weight"]))
			pinnedTotal += candidate.PinnedWeight
		}
		target["current_participant_count"], target["current_capacity"], target["current_participant_label"] = candidate.Bidders, candidate.Capacity, "已投注人数"
		candidates = append(candidates, candidate)
	}
	// 组外志愿和已确认课程只参与时间提示，组外点数仍不计入可回收预算。
	var reserved []SelectionMeeting
	for _, feed := range []map[string]map[string]any{confirmed, volunteered} {
		for code, row := range feed {
			if len(byCode[code]) == 0 {
				reserved = append(reserved, weightMeetings(weightSchedule(row, marketByID), input.Term)...)
			}
		}
	}
	conflicts := [][2]string{}
	for left, first := range candidates {
		candidates[left].TimeOverlap = weightConflict(meetings[first.ID], reserved)
		for _, second := range candidates[left+1:] {
			if first.Code != second.Code && weightConflict(meetings[first.ID], meetings[second.ID]) {
				conflicts = append(conflicts, [2]string{first.ID, second.ID})
			}
		}
	}
	available := remaining + reclaimable
	studentBudget, _ := jwxkWeightNumber(budget["total"])
	// 个人上限不能降低竞争者预算，包括学校只提供余额时的估算基数。
	studentBudget = max(available, studentBudget)
	if input.WeightLimit > 0 {
		available = min(available, input.WeightLimit)
		if available < minimum || available < pinnedTotal {
			return nil, goalError("自动投权预算不足以覆盖最低投点或已固定点数，请调整上限或固定值")
		}
	}
	optimized, err := OptimizeGroupedWeights(ctx, WeightPolicy{Budget: available, StudentBudget: studentBudget, Minimum: minimum, Step: step, HeldOnly: input.HeldOnly}, input.GradeSize, market, candidates, input.Groups, conflicts)
	if err != nil {
		return nil, err
	}
	courses, allocations := []map[string]any{}, []map[string]any{}
	chosen := map[string]string{}
	for _, result := range optimized["courses"].([]map[string]any) {
		id := Text(result["course_id"])
		target := targets[id]
		for field, value := range result {
			target[field] = value
		}
		if result["selected"] == true {
			chosen[Text(target["course_code"])] = id
		}
	}
	for _, id := range order {
		target := targets[id]
		code := Text(target["course_code"])
		current := volunteered[code]
		allocation := chosen[code]
		if allocation == "" && current != nil {
			allocation = Text(current["class_id"])
			if targets[allocation] == nil {
				allocation = byCode[code][0]
			}
		}
		target["weight"], target["current_weight"], target["current_class_id"], target["current_selection_source"] = target["bid"], nil, "", ""
		target["reapply_required"], target["withdraw_only"] = false, false
		switch {
		case fixed[id]:
			target["action"] = "selected"
			if target["selected_elsewhere"] == true {
				target["recommendation_reason"] = "同课号已选，实际班次见已选结果"
			}
		case allocation != id:
			target["action"] = "out"
			if allocation != "" {
				target["action"] = "alternative"
			}
		case current == nil:
			target["action"] = "add"
		default:
			weight, _ := jwxkWeightNumber(current["devoted_weight"])
			target["current_weight"], target["current_class_id"], target["current_selection_source"] = weight, current["class_id"], current["selection_source"]
			switch {
			case Number(target["bid"]) == 0:
				target["action"], target["withdraw_only"], target["reapply_required"] = "drop", true, true
			case current["class_id"] == id && Number(target["bid"]) == float64(weight):
				target["action"] = "keep"
			default:
				target["action"], target["reapply_required"] = "change", true
				if current["class_id"] != id {
					target["action"] = "switch"
				}
			}
		}
		courses = append(courses, target)
		if id == allocation && !fixed[id] {
			allocations = append(allocations, target)
		}
	}
	optimized["courses"], optimized["items"], optimized["used"] = courses, allocations, optimized["budget_used"]
	optimized["budget"], optimized["official_remaining"] = available, remaining
	optimized["reclaimable_weight"], optimized["pinned_weight"] = reclaimable-pinnedTotal, pinnedTotal
	optimized["minimum"], optimized["step"] = minimum, step
	// 余额接口为旧客户端保留的兼容数值不能作为学校已核实的总额和用量。
	usageKnown := budget["usage_known"] != false && budget["total"] != nil && budget["used"] != nil
	optimized["usage_known"] = usageKnown
	if usageKnown {
		optimized["official_total"], optimized["official_used"] = budget["total"], budget["used"]
	} else {
		optimized["warnings"] = append(optimized["warnings"].([]string), "学校未提供总点数，按本次可用预算估算其他同学的投点")
	}
	return optimized, nil
}

func weightSchedule(row map[string]any, market map[string]map[string]any) map[string]any {
	if live := market[Text(row["class_id"])]; live != nil && len(jwxkArchiveMeetings(live["schedules"])) > 0 {
		return live
	}
	return row
}

func weightMeetings(course map[string]any, term string) []SelectionMeeting {
	var result []SelectionMeeting
	for _, row := range jwxkArchiveMeetings(course["schedules"]) {
		meeting := NormalizeSelectionMeeting(row, term, "jwxk_weight_plan")
		if row["recurrence_unknown"] == true {
			meeting.Weeks = nil
		}
		result = append(result, meeting)
	}
	return result
}

func weightConflict(left, right []SelectionMeeting) bool {
	for _, a := range left {
		for _, b := range right {
			if compareSelectionMeetings(a, b, "jwxk_weight_plan")["status"] == "conflict" {
				return true
			}
		}
	}
	return false
}
