package academic

import (
	"encoding/json"
	"errors"
	"maps"
	"reflect"
	"slices"
	"strings"
	"time"
	"unicode/utf8"
)

type JWXKAutomationCourse struct {
	Class   string `json:"class_id"`
	Course  string `json:"course_code"`
	Name    string `json:"course_name"`
	Scope   string `json:"teaching_class_type"`
	Teacher string `json:"teacher"`
}

func (course JWXKAutomationCourse) Valid(batch string) bool {
	return (JWXKSelect{Batch: batch, Class: course.Class, Course: course.Course, Scope: course.Scope}).Valid() && utf8.RuneCountInString(course.Name) <= 120 && utf8.RuneCountInString(course.Teacher) <= 120
}

type JWXKSwapGroup struct {
	ID     string                 `json:"group_id"`
	Name   string                 `json:"name"`
	Target JWXKAutomationCourse   `json:"target"`
	Drop   []JWXKAutomationCourse `json:"drop_courses"`
}

type JWXKAutomationRequest struct {
	JWXKSavedPlan
	Name             string          `json:"name"`
	Type             string          `json:"task_type"`
	Policy           string          `json:"selection_policy,omitempty"`
	SwapGroups       []JWXKSwapGroup `json:"swap_groups"`
	GradeSize        *int            `json:"grade_size"`
	WeightLimit      int             `json:"weight_limit,omitempty"`
	RebalanceSeconds int             `json:"rebalance_seconds"`
	ReplaceExisting  bool            `json:"replace_existing"`
	Start            string          `json:"start_at"`
	End              string          `json:"end_at"`
	PollSeconds      int             `json:"poll_seconds"`
}

const DefaultVacancySeconds = 3

func DefaultJWXKAutomationRequest() JWXKAutomationRequest {
	return JWXKAutomationRequest{Name: "自动抢课任务", Type: "selection", RebalanceSeconds: 1800, PollSeconds: DefaultVacancySeconds}
}

func ParseJWXKTaskTime(value string) (time.Time, error) {
	if parsed, err := time.Parse(time.RFC3339, value); err == nil {
		return parsed, nil
	}
	zone := time.FixedZone("Asia/Shanghai", 8*3600)
	for _, layout := range []string{"2006-01-02T15:04:05", "2006-01-02 15:04:05", "2006-01-02T15:04"} {
		if parsed, err := time.ParseInLocation(layout, value, zone); err == nil {
			return parsed, nil
		}
	}
	return time.Time{}, errors.New("invalid task time")
}

func (request JWXKAutomationRequest) Valid() bool {
	if !request.JWXKSavedPlan.Valid() || strings.TrimSpace(request.Name) == "" || utf8.RuneCountInString(request.Name) > 80 || request.PollSeconds < 1 || request.PollSeconds > 300 || request.RebalanceSeconds < 600 || request.RebalanceSeconds > 86400 || len(request.SwapGroups) > 20 {
		return false
	}
	if request.Type != "selection" && request.Type != "vacancy_swap" && request.Type != "weight_strategy" {
		return false
	}
	if request.Policy != "" && (request.Type != "selection" || request.Policy != "fill" && request.Policy != "preferred" && request.Policy != "upgrade") {
		return false
	}
	if request.Policy == "upgrade" && len(request.Groups) != 1 {
		return false
	}
	if request.WeightLimit != 0 && (request.Type != "weight_strategy" || request.WeightLimit < 1 || request.WeightLimit > 150) {
		return false
	}
	if request.Type == "weight_strategy" && request.GradeSize == nil {
		return false
	}
	if request.GradeSize != nil && (*request.GradeSize < 1 || *request.GradeSize > 100000) {
		return false
	}
	var start, end time.Time
	var err error
	if request.Start != "" {
		start, err = ParseJWXKTaskTime(request.Start)
		if err != nil {
			return false
		}
	}
	if request.End != "" {
		end, err = ParseJWXKTaskTime(request.End)
		if err != nil {
			return false
		}
	}
	if !start.IsZero() && !end.IsZero() && !end.After(start) {
		return false
	}
	groups := map[string]bool{}
	for _, group := range request.Groups {
		if request.Type != "weight_strategy" && group.WeightGoal() {
			return false
		}
		groups[group.ID] = true
	}
	for _, item := range request.Items {
		course := JWXKAutomationCourse{Class: Text(item["class_id"]), Course: Text(item["course_code"]), Scope: Text(item["teaching_class_type"]), Name: Text(item["course_name"]), Teacher: Text(item["teacher"])}
		if !course.Valid(request.Batch) {
			return false
		}
		if request.Type != "vacancy_swap" && !groups[firstText(item["plan_group_id"], item["group_id"], item["course_code"], item["class_id"])] {
			return false
		}
	}
	seen := map[string]bool{}
	for _, group := range request.SwapGroups {
		if !jwxkBatchCode.MatchString(group.ID) || seen[group.ID] || strings.TrimSpace(group.Name) == "" || utf8.RuneCountInString(group.Name) > 80 || !group.Target.Valid(request.Batch) || len(group.Drop) < 1 || len(group.Drop) > 20 {
			return false
		}
		seen[group.ID] = true
		drops := map[string]bool{}
		for _, course := range group.Drop {
			if !course.Valid(request.Batch) || drops[course.Class] || course.Class == group.Target.Class {
				return false
			}
			drops[course.Class] = true
		}
	}
	if request.Type == "vacancy_swap" {
		return len(request.SwapGroups) > 0
	}
	return len(request.Groups) > 0 && len(request.Items) > 0
}

// 从退课意图写入到替换课确认期间保留精确的教学班对，防止恢复时改退其他课程。
type JWXKUpgrade struct {
	From JWXKAutomationCourse `json:"from"`
	To   JWXKAutomationCourse `json:"to"`
}

type JWXKOwnedClass struct {
	Course  string `json:"course_code"`
	Attempt int64  `json:"attempt"`
}

type JWXKAutomationTask struct {
	JWXKAutomationRequest
	ID                 string                    `json:"task_id"`
	Status             string                    `json:"status"`
	Desired            string                    `json:"desired_state"`
	Message            string                    `json:"message"`
	Created            string                    `json:"created_at"`
	Updated            string                    `json:"updated_at"`
	LastAttempt        string                    `json:"last_attempt_at"`
	Attempts           int                       `json:"attempt_count"`
	BoundGroups        []string                  `json:"bound_group_ids"`
	ActiveWeightGroups []string                  `json:"active_weight_group_ids,omitempty"`
	PollingMode        string                    `json:"polling_mode"`
	ManualCheck        string                    `json:"manual_check_requested_at,omitempty"`
	RestartReconcile   bool                      `json:"restart_reconcile"`
	Results            []map[string]any          `json:"results"`
	GroupResults       map[string]any            `json:"group_results"`
	SwapResults        map[string]any            `json:"swap_results"`
	WeightStatus       map[string]any            `json:"weight_status,omitempty"`
	Execution          map[string]any            `json:"execution"`
	NextAttempt        string                    `json:"next_attempt_at"`
	PendingSelection   *JWXKSelect               `json:"pending_selection,omitempty"`
	PendingGroup       string                    `json:"pending_group,omitempty"`
	PendingDrop        *JWXKDeselect             `json:"pending_drop,omitempty"`
	PendingDropGroup   string                    `json:"pending_drop_group,omitempty"`
	OwnedClasses       map[string]JWXKOwnedClass `json:"owned_classes,omitempty"`
	Upgrade            *JWXKUpgrade              `json:"upgrade,omitempty"`
	RejectedClasses    map[string]string         `json:"rejected_classes,omitempty"`
	NextGroupIndex     int                       `json:"next_group_index"`
	WeightApplication  *JWXKSavedPlan            `json:"weight_application,omitempty"`
	WeightScanJob      string                    `json:"weight_scan_job,omitempty"`
	ImportedOperations []JWXKImportedOperation   `json:"imported_operations,omitempty"`
}

type JWXKImportedOperation struct {
	Action    string        `json:"action"`
	Course    string        `json:"course_code"`
	Selection *JWXKSelect   `json:"selection,omitempty"`
	Removal   *JWXKDeselect `json:"removal,omitempty"`
}

func (task JWXKAutomationTask) MarshalJSON() ([]byte, error) {
	type taskPayload JWXKAutomationTask
	return json.Marshal(struct {
		taskPayload
		PollIntervalSeconds int `json:"poll_interval_seconds"`
	}{taskPayload: taskPayload(task), PollIntervalSeconds: int(task.PollInterval() / time.Second)})
}

func setGroupGoal(state map[string]any, group JWXKPlanGroup) {
	state["group_id"], state["name"] = group.ID, group.Name
	delete(state, "target_count")
	delete(state, "target_mode")
	delete(state, "target_credits")
	if group.WeightGoal() {
		state["target_mode"] = group.TargetMode
		if group.TargetMode == "credits" {
			state["target_credits"] = group.TargetCredits
		}
	} else {
		state["target_count"] = group.Target
	}
}

func NewJWXKAutomationTask(request JWXKAutomationRequest, id string, now time.Time) (JWXKAutomationTask, error) {
	if !request.Valid() || !jwxkBatchCode.MatchString(id) {
		return JWXKAutomationTask{}, errors.New("invalid automation task")
	}
	request.JWXKSavedPlan = NormalizeJWXKPlan(request.JWXKSavedPlan)
	request.ReplaceExisting = false
	task := JWXKAutomationTask{JWXKAutomationRequest: request, ID: id, Status: "draft", Desired: "paused", Message: "任务已保存，启动后才会访问选课系统", Created: now.UTC().Format(time.RFC3339Nano), Updated: now.UTC().Format(time.RFC3339Nano), BoundGroups: []string{}, Results: []map[string]any{}, GroupResults: map[string]any{}, SwapResults: map[string]any{}, Execution: map[string]any{"state": "idle", "stage": "尚未执行", "stage_code": "idle", "events": []any{}}}
	for _, group := range request.Groups {
		task.BoundGroups = append(task.BoundGroups, group.ID)
		state := map[string]any{"selected_count": 0, "status": "pending", "candidate_index": 0}
		setGroupGoal(state, group)
		task.GroupResults[group.ID] = state
	}
	for _, group := range request.SwapGroups {
		task.SwapResults[group.ID] = map[string]any{"group_id": group.ID, "name": group.Name, "status": "pending", "pending_drop": group.Drop, "inflight_mutation": nil}
	}
	if request.Type == "weight_strategy" {
		task.WeightStatus = map[string]any{"phase": "idle", "recommendation": []any{}, "pending_drop": []any{}, "pending_add": []any{}, "inflight": nil, "confirmation_checks": 0}
	}
	task.PollingMode = task.pollingMode(now)
	return task, nil
}

func (task JWXKAutomationTask) pollingMode(now time.Time) string {
	if task.Type == "weight_strategy" {
		return "weight_rebalance"
	}
	if task.Type == "vacancy_swap" {
		return "vacancy_watch"
	}
	if start, err := ParseJWXKTaskTime(task.Start); err == nil && now.Before(start) {
		return "opening_burst"
	}
	return "vacancy_watch"
}

const jwxkPreparationLead = 5 * time.Minute

func (task JWXKAutomationTask) HasPendingOperation() bool {
	return task.PendingSelection != nil || task.PendingDrop != nil || task.Upgrade != nil || task.WeightApplication != nil ||
		task.WeightStatus["inflight"] != nil || len(task.ImportedOperations) > 0
}

// 首次唤醒只依赖保存的轮次时间。手动检查和已发操作的对账不受准备窗口限制。
func (task *JWXKAutomationTask) SchedulePreparation(now time.Time) bool {
	if task.Desired != "running" || task.ManualCheck != "" || task.HasPendingOperation() {
		return false
	}
	// 校时后的唤醒点已换算到本机，不能再按本机与学校的绝对时差推迟它。
	if task.NextAttempt != "" && Text(task.Execution["opens_at"]) != "" {
		return false
	}
	start, err := ParseJWXKTaskTime(task.Start)
	if err != nil || start.Sub(now) <= jwxkPreparationLead {
		return false
	}
	if Text(task.Execution["last_error_type"]) != "" {
		if retry, err := time.Parse(time.RFC3339Nano, task.NextAttempt); err == nil && now.Before(retry) {
			return false
		}
	}
	task.setOpening(start, start.Add(-jwxkPreparationLead), true)
	return true
}

// 用学校时钟算剩余时间，再换算为本机唤醒点，避免用本机时间决定是否可提交。
func (task *JWXKAutomationTask) WaitForOpening(start, schoolNow, localNow time.Time) {
	remaining := start.Sub(schoolNow)
	// 允许一次调度节拍的时钟抖动，避免在同一个准备点重复检查。
	for _, lead := range []time.Duration{jwxkPreparationLead, time.Minute, 15 * time.Second, 0} {
		if remaining > lead+time.Second || lead == 0 {
			delay := max(time.Second, remaining-lead)
			nearOpening := task.Type == "selection" && remaining < time.Second
			// 校时精度不足或时钟停滞时，同一读数只允许一次亚秒唤醒。
			if nearOpening && int64(Number(task.Execution["preopen_clock_ms"])) < schoolNow.UnixMilli() {
				delay = remaining
			}
			task.setOpening(start, localNow.Add(delay), lead == jwxkPreparationLead)
			if nearOpening {
				task.Execution["preopen_clock_ms"] = schoolNow.UnixMilli()
			}
			return
		}
	}
}

func (task *JWXKAutomationTask) setOpening(start, next time.Time, scheduled bool) {
	delete(task.Execution, "preopen_clock_ms")
	if task.Execution == nil {
		task.Execution = map[string]any{}
	}
	stage := "waiting_start"
	task.Status, task.Message = "waiting", "已启动，正在核验轮次开放时间"
	if scheduled {
		stage, task.Message = "scheduled", "已启动，开放前 5 分钟检查登录和轮次"
	}
	if task.Type == "selection" {
		task.PollingMode = "opening_burst"
	}
	task.Execution["state"], task.Execution["stage_code"], task.Execution["stage"] = "idle", stage, task.Message
	task.Execution["round_active"], task.Execution["round_ended"], task.Execution["round_overdue"] = false, false, false
	task.Execution["last_error_type"], task.Execution["last_error_message"] = "", ""
	task.Execution["opens_at"] = start.Format(time.RFC3339Nano)
	task.NextAttempt = next.UTC().Format(time.RFC3339Nano)
}

// ClearWeightSchedule 清除上次校时得到的等待计划，保留已经执行的窗口和重算间隔依据。
func (task *JWXKAutomationTask) ClearWeightSchedule() {
	delete(task.WeightStatus, "next_rebalance_at")
	delete(task.WeightStatus, "scheduled_at")
	delete(task.WeightStatus, "round_end_at")
}

func (task *JWXKAutomationTask) resetOpening(now time.Time) {
	if task.Type == "weight_strategy" && !task.HasPendingOperation() && Text(task.Execution["last_error_type"]) == "" {
		task.ClearWeightSchedule()
		task.NextAttempt = ""
	}
	delete(task.Execution, "preopen_clock_ms")
	delete(task.Execution, "opens_at")
	switch task.Execution["stage_code"] {
	case "scheduled", "waiting_start", "confirm_notice", "waiting_access":
		if Text(task.Execution["last_error_type"]) == "" {
			task.NextAttempt = ""
			task.Execution["stage_code"], task.Execution["stage"] = "idle", task.Message
		}
	}
	task.SchedulePreparation(now)
}

func (task *JWXKAutomationTask) Action(action string, now time.Time) error {
	terminal := task.Status == "success" || task.Status == "failed" || task.Status == "cancelled"
	switch action {
	case "start":
		if terminal {
			return errors.New("已结束任务不能重新启动")
		}
		task.Desired, task.Status, task.RestartReconcile = "running", "running", true
		if start, err := ParseJWXKTaskTime(task.Start); err == nil && now.Before(start) {
			task.Status = "waiting"
		}
		task.PollingMode = task.pollingMode(now)
		task.Message = "任务已启动，先核验当前官方状态与未完成操作"
		if task.Execution["stage_code"] == "manual_pause" {
			task.Execution["stage_code"], task.Execution["stage"] = "idle", task.Message
			if !task.HasPendingOperation() && Text(task.Execution["last_error_type"]) == "" {
				task.NextAttempt = ""
			}
		}
		task.resetOpening(now)
	case "pause":
		if terminal {
			return errors.New("已结束任务不能暂停")
		}
		task.Desired, task.Status, task.Message = "paused", "paused", "任务已暂停"
		task.ClearWeightSchedule()
		task.ManualCheck = ""
	case "check_now":
		if task.Desired != "running" || task.Status != "running" && task.Status != "waiting" {
			return errors.New("请先启动任务，再执行立即检查")
		}
		task.ManualCheck = now.UTC().Format(time.RFC3339Nano)
		task.ClearWeightSchedule()
		task.Message = "已请求立即检查，将在满足学校端最小请求间隔后执行"
	case "cancel":
		task.Desired, task.Status, task.Message = "cancelled", "cancelled", "任务已取消，保留未完成操作记录供核验"
	default:
		return errors.New("未知任务操作")
	}
	task.Updated = now.UTC().Format(time.RFC3339Nano)
	return nil
}

func (task JWXKAutomationTask) PollInterval() time.Duration {
	if task.Type == "weight_strategy" {
		if task.WeightApplication != nil || task.WeightScanJob != "" {
			return 15 * time.Second
		}
		return time.Duration(max(600, task.RebalanceSeconds)) * time.Second
	}
	if task.PollingMode == "opening_burst" {
		return time.Duration(max(1, int(Number(task.Execution["fallback_seconds"])))) * time.Second
	}
	return time.Duration(max(2, task.PollSeconds)) * time.Second
}

// WeightPlan 只缩小本次计算范围。完整绑定仍用于方案同步和下一次启动。
func (task JWXKAutomationTask) WeightPlan() JWXKSavedPlan {
	plan := task.JWXKSavedPlan
	if len(task.ActiveWeightGroups) == 0 {
		return plan
	}
	plan.Groups, plan.Items = nil, nil
	for _, group := range task.Groups {
		if slices.Contains(task.ActiveWeightGroups, group.ID) {
			plan.Groups = append(plan.Groups, group)
		}
	}
	for _, item := range task.Items {
		if slices.Contains(task.ActiveWeightGroups, Text(item["plan_group_id"])) {
			plan.Items = append(plan.Items, item)
		}
	}
	return plan
}

// WeightScopeLocked 表示有已进入执行阶段的清单，只能按原范围继续核验。
func (task JWXKAutomationTask) WeightScopeLocked() bool {
	return task.WeightStatus["inflight"] != nil || len(task.ImportedOperations) > 0 ||
		task.WeightApplication != nil && task.WeightStatus["phase"] != "prepared"
}

// DiscardWeightProposal 只清除尚未执行的建议，保留限频与截止窗口记录。
func (task *JWXKAutomationTask) DiscardWeightProposal() {
	if task.WeightScopeLocked() {
		return
	}
	state := map[string]any{"phase": "idle"}
	for _, key := range []string{"last_strategy_at", "last_adjusted_at", "final_notice_executed", "final_check_executed", "next_rebalance_at", "scheduled_at", "round_end_at"} {
		if value, ok := task.WeightStatus[key]; ok {
			state[key] = value
		}
	}
	task.WeightStatus, task.WeightApplication, task.WeightScanJob = state, nil, ""
}

func (task JWXKAutomationTask) weightGroupsWithCandidates(ids []string) []string {
	available := map[string]bool{}
	for _, item := range task.Items {
		available[Text(item["plan_group_id"])] = true
	}
	// 按绑定顺序规范化，拒绝无候选、已删除或重复的组。
	selected := []string{}
	for _, group := range task.Groups {
		if available[group.ID] && slices.Contains(ids, group.ID) {
			selected = append(selected, group.ID)
		}
	}
	return selected
}

// WeightScopeReady 允许旧任务沿用原范围。已选定的每个组都要有候选才能继续分配。
func (task JWXKAutomationTask) WeightScopeReady() bool {
	if len(task.ActiveWeightGroups) == 0 {
		return len(task.Groups) > 0 && len(task.Items) > 0
	}
	return len(task.weightGroupsWithCandidates(task.ActiveWeightGroups)) == len(task.ActiveWeightGroups)
}

func (task *JWXKAutomationTask) ChooseWeightGroups(ids []string) error {
	if task.Type != "weight_strategy" || task.WeightScopeLocked() || (task.Status != "draft" && task.Status != "paused" && task.Status != "needs_review") {
		return errors.New("请先暂停任务并核验未完成的投权操作")
	}
	if len(ids) == 0 || len(ids) > len(task.Groups) {
		return errors.New("请选择参与投权的方案组")
	}
	selected := task.weightGroupsWithCandidates(ids)
	if len(selected) != len(ids) {
		return errors.New("所选方案组已变化，请重新选择有候选课程的组")
	}
	previous := task.WeightPlan()
	task.ActiveWeightGroups = selected
	if !reflect.DeepEqual(previous.Groups, task.WeightPlan().Groups) {
		task.DiscardWeightProposal()
	}
	return nil
}

// 组名也会写进每个候选。两处显示名称都不影响执行顺序、目标或投点。
func sameAutomationChoices(kind string, previous, next JWXKSavedPlan) bool {
	if !slices.EqualFunc(previous.Groups, next.Groups, func(a, b JWXKPlanGroup) bool {
		a.Name = b.Name
		if !a.WeightGoal() && !b.WeightGoal() {
			a.TargetMode, b.TargetMode = "", ""
		}
		return a == b
	}) {
		return false
	}
	// 抢选建任务按意愿排序，编辑时按加入顺序保存。按班对齐后仍检查意愿值本身。
	if kind == "selection" {
		byClass := func(a, b map[string]any) int {
			return strings.Compare(Text(a["class_id"]), Text(b["class_id"]))
		}
		previous.Items = slices.SortedStableFunc(slices.Values(previous.Items), byClass)
		next.Items = slices.SortedStableFunc(slices.Values(next.Items), byClass)
	}
	return slices.EqualFunc(previous.Items, next.Items, func(a, b map[string]any) bool {
		if Text(a["plan_group_name"]) != Text(b["plan_group_name"]) {
			a = maps.Clone(a)
			a["plan_group_name"] = b["plan_group_name"]
		}
		return reflect.DeepEqual(a, b)
	})
}

func (task *JWXKAutomationTask) SyncPlan(plan JWXKSavedPlan, now time.Time) bool {
	if task.Batch != plan.Batch || task.Term != plan.Term || task.Type == "vacancy_swap" || task.Status == "cancelled" || task.Status == "success" || task.Status == "failed" {
		return false
	}
	bound := map[string]bool{}
	for _, group := range task.BoundGroups {
		bound[group] = true
	}
	if len(bound) == 0 {
		for _, group := range task.Groups {
			bound[group.ID] = true
			task.BoundGroups = append(task.BoundGroups, group.ID)
		}
	}
	groups, items := []JWXKPlanGroup{}, []map[string]any{}
	for _, group := range plan.Groups {
		if bound[group.ID] {
			if task.Type == "selection" && group.WeightGoal() {
				task.Desired, task.Status, task.Message = "paused", "needs_review", "抢选任务需要按门数设置目标"
				return true
			}
			groups = append(groups, group)
		}
	}
	for _, item := range plan.Items {
		if bound[Text(item["plan_group_id"])] {
			items = append(items, item)
		}
	}
	// 持久化后的意愿和目标为 float64，先与新方案使用相同的规范化口径。
	previous := NormalizeJWXKPlan(task.JWXKSavedPlan)
	if reflect.DeepEqual(task.Groups, groups) && reflect.DeepEqual(previous.Items, items) {
		return false
	}
	before := *task
	before.JWXKSavedPlan = previous
	if task.Type == "selection" && len(task.Groups) == 1 && len(groups) == 1 &&
		task.Groups[0].ID == groups[0].ID && task.Name == task.Groups[0].Name {
		task.Name = groups[0].Name
	}
	task.Groups, task.Items, task.Updated = groups, items, now.UTC().Format(time.RFC3339Nano)
	if sameAutomationChoices(task.Type, before.WeightPlan(), task.WeightPlan()) {
		for _, group := range groups {
			if result := Object(task.GroupResults[group.ID]); result != nil {
				result["name"] = group.Name
			}
		}
		return true
	}
	task.RejectedClasses = nil
	if task.Type == "selection" {
		// 旧进度按原候选计算。保留未决写意图，下一次由最新官方名单重建进度。
		task.GroupResults = map[string]any{}
		task.NextGroupIndex = 0
	}
	for _, group := range groups {
		state := Object(task.GroupResults[group.ID])
		if state == nil {
			state = map[string]any{"status": "pending", "selected_count": 0, "candidate_index": 0}
		}
		setGroupGoal(state, group)
		if task.GroupResults == nil {
			task.GroupResults = map[string]any{}
		}
		task.GroupResults[group.ID] = state
	}
	if len(groups) == 0 || len(items) == 0 {
		task.Desired, task.Status, task.Message = "paused", "paused", "绑定的方案组已删除或没有候选课程，任务已暂停"
	} else if task.Policy == "upgrade" && task.Desired == "running" {
		task.Desired, task.Status, task.Message = "paused", "paused", "方案已变更，请重新确认换优顺序后继续"
	} else {
		task.Message = "方案组内容已同步，等待下一次检查"
	}
	if task.Type == "weight_strategy" {
		if task.WeightScopeLocked() {
			if len(groups) > 0 && len(items) > 0 {
				task.Desired, task.Status, task.Message = "paused", "needs_review", "方案已变更，请先核验原投权清单"
			}
		} else {
			task.DiscardWeightProposal()
			if !task.WeightScopeReady() {
				task.Desired, task.Status, task.Message = "paused", "paused", "参与投权的方案组已删除或没有候选，请重新选组"
			}
		}
	}
	if task.Execution == nil {
		task.Execution = map[string]any{}
	}
	events := jwxkArchiveMeetings(task.Execution["events"])
	events = append(events, map[string]any{"at": task.Updated, "level": "info", "stage_code": "plan_sync", "message": "绑定的方案组与候选课程已同步"})
	if len(events) > 80 {
		events = events[len(events)-80:]
	}
	task.Execution["events"] = events
	return true
}

func (task *JWXKAutomationTask) SyncTimes(startText, endText string, now time.Time) (bool, error) {
	start, startError := ParseJWXKTaskTime(startText)
	end, endError := ParseJWXKTaskTime(endText)
	if startError != nil || endError != nil || !end.After(start) {
		return false, errors.New("选课轮次时间无效")
	}
	if task.Status == "success" || task.Status == "cancelled" || task.Start == startText && task.End == endText {
		return false, nil
	}
	if task.End != endText && task.WeightStatus != nil {
		for _, field := range []string{"final_5_executed", "final_3_executed", "final_rebalance_executed", "final_notice_executed", "final_check_executed", "final_window_requested", "final_rebalance_requested"} {
			delete(task.WeightStatus, field)
		}
	}
	task.Start, task.End, task.Updated = startText, endText, now.UTC().Format(time.RFC3339Nano)
	task.PollingMode = task.pollingMode(now)
	task.Message = "轮次时间已同步，启动后按新时间执行"
	if task.Desired == "running" {
		switch {
		case now.Before(start):
			task.Status, task.Message = "waiting", "轮次时间已同步，等待新的开放时间"
		case !now.Before(end):
			task.Desired, task.Status, task.Message = "paused", "paused", "同步后的轮次已经结束，任务已暂停"
		case task.Status == "running" || task.Status == "waiting":
			task.Status, task.Message = "running", "轮次时间已同步，按新时间继续运行"
		}
	}
	task.resetOpening(now)
	return true, nil
}
