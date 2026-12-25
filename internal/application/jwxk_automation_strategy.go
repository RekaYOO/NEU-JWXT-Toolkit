package application

import (
	"context"
	"encoding/json"
	"errors"
	"sort"
	"strings"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

func selectionClasses(official map[string]any) map[string]string {
	selected := map[string]string{}
	for _, course := range jwxkArchiveRows(official["selected"]) {
		if course["current_batch_record"] == true {
			selected[strings.ToUpper(academic.Text(course["course_code"]))] = academic.Text(course["class_id"])
		}
	}
	return selected
}

// 目标按不同课号计数。只等首选时保留第 N 门所在意愿档的所有并列候选。
func rankedGrabItems(task *academic.JWXKAutomationTask, group academic.JWXKPlanGroup) []map[string]any {
	var items []map[string]any
	for _, item := range task.Items {
		if item["plan_group_id"] == group.ID {
			items = append(items, item)
		}
	}
	sort.SliceStable(items, func(i, j int) bool {
		a, b := items[i], items[j]
		if academic.Number(a["utility"]) != academic.Number(b["utility"]) {
			return academic.Number(a["utility"]) > academic.Number(b["utility"])
		}
		if academic.Text(a["course_code"]) != academic.Text(b["course_code"]) {
			return academic.Text(a["course_code"]) < academic.Text(b["course_code"])
		}
		return academic.Text(a["class_id"]) < academic.Text(b["class_id"])
	})
	if task.Policy == "preferred" {
		codes := map[string]bool{}
		for i, item := range items {
			if i > 0 && len(codes) >= group.Target && academic.Number(item["utility"]) < academic.Number(items[i-1]["utility"]) {
				return items[:i]
			}
			codes[strings.ToUpper(academic.Text(item["course_code"]))] = true
		}
	}
	return items
}

func upgradeCourse(item map[string]any) academic.JWXKAutomationCourse {
	return academic.JWXKAutomationCourse{Class: academic.Text(item["class_id"]), Course: academic.Text(item["course_code"]), Scope: academic.Text(item["teaching_class_type"]), Name: academic.Text(item["course_name"]), Teacher: academic.Text(item["teacher"])}
}

// 只允许替换本任务确认抢到的班。同课号只能替换该课号当前的班。
func nextUpgrade(task *academic.JWXKAutomationTask, selected, skipped map[string]string) *academic.JWXKUpgrade {
	if len(task.Groups) != 1 || len(task.OwnedClasses) == 0 {
		return nil
	}
	items := rankedGrabItems(task, task.Groups[0])
	for _, target := range items {
		to := upgradeCourse(target)
		current := selected[strings.ToUpper(to.Course)]
		if current == to.Class || skipped[to.Class] != "" || !to.Valid(task.Batch) {
			continue
		}
		for i := len(items) - 1; i >= 0; i-- {
			source := items[i]
			if academic.Number(target["utility"]) <= academic.Number(source["utility"]) {
				break
			}
			from := upgradeCourse(source)
			code := strings.ToUpper(from.Course)
			if selected[code] == from.Class && task.OwnedClasses[from.Class].Course == code && (current == "" || current == from.Class) {
				return &academic.JWXKUpgrade{From: from, To: to}
			}
		}
	}
	return nil
}

func waitForUpgrade(task *academic.JWXKAutomationTask) {
	if task.PollingMode != "vacancy_watch" {
		task.RejectedClasses = nil
	}
	task.PollingMode = "vacancy_watch"
	task.Status, task.Desired, task.Message = "waiting", "running", "已达标，保留当前课程并等待更高意愿的空位"
	task.NextAttempt = time.Now().UTC().Add(task.PollInterval()).Format(time.RFC3339Nano)
	task.Execution["stage_code"], task.Execution["stage"] = "watching_upgrade", task.Message
	task.Execution["round_overdue"] = false
}

func pauseUpgrade(task *academic.JWXKAutomationTask, message string) {
	task.Status, task.Desired, task.Message = "needs_review", "paused", message
	task.Execution["stage_code"], task.Execution["stage"] = "upgrade_review", message
}

func (api *API) checkGrabUpgrade(ctx context.Context, runtime *Runtime, session store.Session, task *academic.JWXKAutomationTask, mode string, selected map[string]string, check academic.GrabCheck) error {
	pair := nextUpgrade(task, selected, task.RejectedClasses)
	if pair == nil {
		task.RejectedClasses = nil
		pair = nextUpgrade(task, selected, nil)
	}
	if pair == nil {
		return nil
	}
	from, to := pair.From, pair.To
	group := task.Groups[0].ID
	state := academic.Object(task.GroupResults[group])
	input := academic.JWXKSelect{Batch: task.Batch, Class: to.Class, Course: to.Course, Scope: to.Scope, ConfirmRisk: true}
	if err := check.ProbeUpgrade(ctx, runtime, mode, input, from.Class); err != nil {
		return err
	}
	state["current_class_id"], state["current_course_code"], state["current_course_name"] = to.Class, to.Course, to.Name
	state["last_participant_snapshot"] = map[string]any{"capacity": check.Capacity, "selected_count": check.Count}
	state["data_updated_at"] = time.Now().UTC().Format(time.RFC3339Nano)
	if blocked := check.Blocked; blocked != nil {
		state["candidate_status"], state["message"] = strings.ToLower(blocked.Failure), blocked.Message
		task.Message = "保留「" + from.Name + "」，等待「" + to.Name + "」"
		if from.Name == to.Name || from.Name == "" || to.Name == "" {
			task.Message = "已保留原班，等待「" + grabCourseLabel(*task, to.Class, to.Course) + "」"
		}
		if blocked.Failure == "FULL" {
			task.Message += "放出空位"
		} else {
			task.Message += " · " + blocked.Message
		}
		switch blocked.Failure {
		case "FULL", "UNAVAILABLE", "RACE_LOST":
			if task.RejectedClasses == nil {
				task.RejectedClasses = map[string]string{}
			}
			task.RejectedClasses[to.Class] = blocked.Failure
		case "AUTH_REQUIRED", "RATE_LIMITED":
			task.Execution["last_error_type"] = blocked.Failure
			task.NextAttempt = time.Now().UTC().Add(time.Minute).Format(time.RFC3339Nano)
		}
		return nil
	}
	// 人工退选后再选回同班也会生成新流水，不能沿用旧的退课授权。
	original, err := api.database.SelectionAttempt(ctx, session, jwxkSelectionKey(academic.JWXKSelect{Batch: task.Batch, Course: from.Course}))
	if err != nil && !errors.Is(err, store.ErrMissing) {
		return err
	}
	if original.State != "confirmed" || original.Number != task.OwnedClasses[from.Class].Attempt {
		delete(task.OwnedClasses, from.Class)
		pauseUpgrade(task, "保底课选课记录已变化，已停止换课")
		return nil
	}
	if ok, err := api.canDropForTarget(ctx, session, task, from, input); err != nil || !ok {
		return err
	}
	drop := academic.JWXKDeselect{Batch: task.Batch, Class: from.Class, Source: "yxkcyx", ConfirmRisk: true, ExpectedCourse: from.Course, ExpectedTerm: task.Term, Deadline: check.Deadline}
	task.Upgrade, task.PendingDrop, task.PendingDropGroup = pair, &drop, group
	task.Execution["stage_code"], task.Execution["stage"] = "upgrade_drop", "核验并退选本组保底课"
	if err := api.saveAutomationTask(ctx, session, task); err != nil {
		return err
	}
	result, err := api.deselectJWXKCourse(ctx, runtime, session, mode, drop)
	if err != nil {
		return err
	}
	if !recordUpgradeDrop(task, result, selected) {
		return nil
	}
	// 退课已确认。立即重读结果、资格和教学班材料，不等下个补位周期。
	task.Execution["stage_code"], task.Execution["stage"] = "upgrade_select", "保底课已退，核验并选择更高意愿课程"
	if err := api.saveAutomationTask(ctx, session, task); err != nil {
		return err
	}
	check.Selected, err = academic.FetchJWXKGrabResults(ctx, runtime, mode, task.Batch)
	if err != nil {
		return err
	}
	selected = selectionClasses(check.Selected)
	if selected[strings.ToUpper(from.Course)] != "" {
		pauseUpgrade(task, "保底课仍在已选结果中，请核验换课进度")
		return nil
	}
	task.PendingSelection, task.PendingGroup = &input, group
	attempt := &grabAttempt{task: task, check: &check}
	result, err = api.runJWXKSelection(ctx, runtime, session, mode, input, attempt)
	if err != nil {
		return err
	}
	applySelectionTaskResult(task, result)
	if result.Success {
		task.Upgrade = nil
		task.RejectedClasses = nil
		selected[strings.ToUpper(to.Course)] = to.Class
		updateGrabProgress(task, selected)
	} else {
		if task.PendingSelection == nil {
			task.Upgrade = nil
		}
		pauseUpgrade(task, "保底课已退，新课尚未选中。"+result.Message)
	}
	return attempt.verifyErr
}

// 退选之前先排除会阻止新课提交的本地流水和另一个任务正在使用的保底课。
// 调度、手动操作、任务和方案变更都持有账号锁。
func (api *API) canDropForTarget(ctx context.Context, session store.Session, task *academic.JWXKAutomationTask, from academic.JWXKAutomationCourse, target academic.JWXKSelect) (bool, error) {
	if !strings.EqualFold(from.Course, target.Course) {
		exists, err := selectionTaskMayReconcile(ctx, api, session, target)
		if err != nil {
			return false, err
		}
		if exists {
			pauseUpgrade(task, "目标课程已有操作记录，请先核对官方结果")
			return false, nil
		}
	}
	pending, err := api.hasPendingRemoval(ctx, session, target)
	if err != nil {
		return false, err
	}
	if pending {
		pauseUpgrade(task, "目标课程仍有退课结果待核验，已保留原课")
		return false, nil
	}
	docs, err := api.database.ListDocuments(ctx, session, jwxkAutomationTaskNamespace)
	if err != nil {
		return false, err
	}
	for _, doc := range docs {
		var other academic.JWXKAutomationTask
		if doc.Key == task.ID {
			continue
		}
		if json.Unmarshal(doc.Payload, &other) != nil {
			return false, store.ErrConflict
		}
		if other.Batch != task.Batch || other.Desired != "running" {
			continue
		}
		if taskUsesCourse(other, from.Course) {
			pauseUpgrade(task, "其他运行中的任务也使用这门课，请先核对方案")
			return false, nil
		}
	}
	return true, nil
}

func taskUsesCourse(task academic.JWXKAutomationTask, code string) bool {
	for _, item := range task.Items {
		if strings.EqualFold(academic.Text(item["course_code"]), code) {
			return true
		}
	}
	for _, group := range task.SwapGroups {
		if strings.EqualFold(group.Target.Course, code) {
			return true
		}
		for _, drop := range group.Drop {
			if strings.EqualFold(drop.Course, code) {
				return true
			}
		}
	}
	return false
}

func recordUpgradeDrop(task *academic.JWXKAutomationTask, result academic.JWXKMutationResult, selected map[string]string) bool {
	from := task.Upgrade.From
	task.Results = append(task.Results, map[string]any{"action": "drop", "group_id": task.PendingDropGroup, "class_id": from.Class, "course_code": from.Course, "at": time.Now().UTC().Format(time.RFC3339Nano), "message": result.Message, "state": result.State})
	if len(task.Results) > 80 {
		task.Results = task.Results[len(task.Results)-80:]
	}
	if result.Success || result.State == "not_sent" || result.State == "rejected" {
		task.PendingDrop, task.PendingDropGroup = nil, ""
	}
	if !result.Success {
		if task.PendingDrop == nil {
			task.Upgrade = nil
		}
		pauseUpgrade(task, "换课已暂停。"+result.Message)
		return false
	}
	delete(task.OwnedClasses, from.Class)
	delete(selected, strings.ToUpper(from.Course))
	updateGrabProgress(task, selected)
	return true
}

// 中断后只读核对已落账的那一步，不把未发送的意图当作重新退选的授权。
func (api *API) reconcileUpgrade(ctx context.Context, runtime *Runtime, session store.Session, task *academic.JWXKAutomationTask, mode string) error {
	if drop := task.PendingDrop; drop != nil {
		attempt, err := api.database.SelectionAttempt(ctx, session, jwxkDeselectionKey(drop.Batch, drop.Class))
		if err != nil && !errors.Is(err, store.ErrMissing) {
			return err
		}
		if attempt.State == "confirmed" || attempt.State == "pending" || attempt.State == "unknown" {
			result, err := api.deselectJWXKCourse(ctx, runtime, session, mode, *drop)
			if err != nil {
				return err
			}
			var selected map[string]string
			if result.Success {
				official, err := academic.FetchJWXKGrabResults(ctx, runtime, mode, task.Batch)
				if err != nil {
					return err
				}
				selected = selectionClasses(official)
			}
			if !recordUpgradeDrop(task, result, selected) {
				return nil
			}
		} else {
			task.PendingDrop, task.PendingDropGroup = nil, ""
		}
	}
	if input := task.PendingSelection; input != nil {
		may, err := selectionTaskMayReconcile(ctx, api, session, *input)
		if err != nil {
			return err
		}
		if may {
			attempt := &grabAttempt{task: task}
			result, err := api.runJWXKSelection(ctx, runtime, session, mode, *input, attempt)
			if err != nil {
				return err
			}
			applySelectionTaskResult(task, result)
			if task.PendingSelection != nil {
				pauseUpgrade(task, "新课仍待学校确认，暂停换课")
				return attempt.verifyErr
			}
			if result.Success {
				task.Upgrade = nil
				task.Status, task.Desired = "waiting", "running"
				task.Message = "已核验换课成功，等待更新本组进度"
				return nil
			}
		} else {
			task.PendingSelection, task.PendingGroup = nil, ""
		}
	}
	task.Upgrade = nil
	pauseUpgrade(task, "换课流程曾中断，请核对已选结果再继续抢选")
	return nil
}
