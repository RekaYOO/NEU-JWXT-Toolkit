package application

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/campus"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

// 预览只读本账号的任务。写入时从学校预检或已校验的清单重新构造同一操作。
type manualCourse struct {
	Code     string `json:"course_code"`
	Class    string `json:"class_id"`
	Withdraw bool   `json:"withdraw_only"`
}

type manualAction struct {
	Term    string         `json:"term_code"`
	Batch   string         `json:"batch_code"`
	Bid     bool           `json:"bid"`
	Courses []manualCourse `json:"items"`
}

type taskImpact struct {
	ID        string `json:"task_id"`
	Name      string `json:"name"`
	Batch     string `json:"batch_code"`
	BatchName string `json:"batch_name,omitempty"`
	Effect    string `json:"effect"`
	Risk      bool   `json:"risk"`
	ReviewKey string `json:"review_key,omitempty"`
	task      academic.JWXKAutomationTask
	document  store.Document
}

// 空位换课按班退选。手选另一个班，不会授权换课任务退掉它。
func (course manualCourse) matches(item academic.JWXKAutomationCourse) bool {
	return strings.EqualFold(course.Code, item.Course) && (course.Class == "" || course.Class == item.Class)
}

func (action manualAction) swapEffect(task academic.JWXKAutomationTask) string {
	for _, course := range action.Courses {
		for _, group := range task.SwapGroups {
			if course.Withdraw && course.matches(group.Target) {
				return "有空位时可能再次选入「" + group.Target.Name + "」"
			}
			state := academic.Object(task.SwapResults[group.ID])
			if state["status"] == "success" || action.Batch != "" && action.Batch != task.Batch {
				continue
			}
			for _, drop := range group.Drop {
				if !course.matches(drop) || academic.Object(state["drop_states"])[drop.Class] == "confirmed" {
					continue
				}
				if course.Withdraw {
					return "有空位时会尝试选入「" + group.Target.Name + "」"
				}
				return "换课时会退掉「" + drop.Name + "」"
			}
		}
	}
	return ""
}

// 暂停以任务为单位。只等首选只检查有效意愿档，自动投权只检查本次参与组。
func (action manualAction) impact(task academic.JWXKAutomationTask) *taskImpact {
	if task.Term != action.Term || task.Desired != "running" || (task.Status != "waiting" && task.Status != "running") {
		return nil
	}
	// 志愿只占用原轮次的预算，未录取前不能当成其他轮次的已选课。
	if action.Bid && (task.Type != "weight_strategy" || task.Batch != action.Batch) {
		return nil
	}
	effect := &taskImpact{ID: task.ID, Name: task.Name, Batch: task.Batch, task: task}
	var items []map[string]any
	switch task.Type {
	case "vacancy_swap":
		effect.Effect = action.swapEffect(task)
		if effect.Effect == "" {
			return nil
		}
		effect.Risk = true
		return effect
	case "weight_strategy":
		plan := task.WeightPlan()
		items = plan.Items
		effect.Name = "自动投权"
		if count := len(plan.Groups); count > 1 {
			effect.Name += fmt.Sprintf("（%d 组）", count)
		}
	case "selection":
		if len(task.Groups) == 1 {
			effect.Name = task.Groups[0].Name
		}
		for _, group := range task.Groups {
			items = append(items, rankedGrabItems(&task, group)...)
		}
	}
	titles := make(map[string]string, len(items))
	for _, item := range items {
		code := strings.ToUpper(academic.Text(item["course_code"]))
		if code != "" {
			titles[code] = academic.Text(item["course_name"])
		}
	}
	var withdrawn []string
	for _, course := range action.Courses {
		title, matched := titles[strings.ToUpper(course.Code)]
		if !matched {
			continue
		}
		if course.Withdraw {
			if title == "" {
				title = course.Code
			}
			withdrawn = append(withdrawn, title)
		} else if action.Batch == task.Batch {
			if task.Type == "selection" {
				effect.Effect = "选中后计入本组目标，任务继续运行"
			} else {
				effect.Effect = "下次重算只调整未固定的点数"
			}
		}
	}
	if len(withdrawn) > 0 {
		effect.Risk = true
		effect.Effect = "可能重新抢选"
		if task.Type == "weight_strategy" {
			effect.Effect = "可能重投"
		}
		effect.Effect += "「" + withdrawn[0] + "」"
		if len(withdrawn) > 1 {
			effect.Effect += fmt.Sprintf("等 %d 门课", len(withdrawn))
		}
	}
	if effect.Effect == "" {
		return nil
	}
	return effect
}

// 风险确认绑定到任务的执行范围，避免两份同名方案共用决定。轮询次数和人数变化不影响确认。
func (effect *taskImpact) reviewKey() string {
	task := effect.task
	plan := task.JWXKSavedPlan
	if task.Type == "weight_strategy" {
		plan = task.WeightPlan()
	}
	scope := []any{effect.ID, effect.Name, effect.Effect, task.Term, task.Batch, task.Type, task.Policy, plan.Groups, task.SwapGroups}
	for _, item := range plan.Items {
		scope = append(scope, []any{item["plan_group_id"], item["course_code"], item["class_id"], item["utility"]})
	}
	data, _ := json.Marshal(scope)
	return fmt.Sprintf("%x", sha256.Sum256(data))
}

func (api *API) relevantTask(ctx context.Context, session store.Session, action manualAction, task academic.JWXKAutomationTask) (*taskImpact, error) {
	effect := action.impact(task)
	if effect == nil {
		return nil, nil
	}
	round, now, err := api.taskRound(ctx, session, task.Batch)
	if err != nil || round.closedFor(&task, now) {
		return nil, err
	}
	if task.Type == "weight_strategy" {
		if pending, err := api.hasWeightRunLeft(ctx, session, &task, round, now); err != nil || !pending {
			return nil, err
		}
	}
	effect.BatchName = round.name
	if effect.BatchName == "" {
		effect.BatchName = academic.Text(task.Execution["batch_name"])
	}
	return effect, nil
}

func (api *API) manualTaskImpacts(ctx context.Context, session store.Session, action manualAction) ([]taskImpact, error) {
	documents, err := api.database.ListDocuments(ctx, session, jwxkAutomationTaskNamespace)
	if err != nil {
		return nil, err
	}
	effects := []taskImpact{}
	for _, document := range documents {
		var task academic.JWXKAutomationTask
		if json.Unmarshal(document.Payload, &task) != nil {
			return nil, store.ErrConflict
		}
		effect, err := api.relevantTask(ctx, session, action, task)
		if err != nil {
			return nil, err
		}
		if effect != nil {
			if effect.Risk {
				effect.ReviewKey = effect.reviewKey()
			}
			effect.document = document
			effects = append(effects, *effect)
		}
	}
	return effects, nil
}

func (api *API) jwxkManualTaskImpact(response http.ResponseWriter, request *http.Request) {
	response.Header().Set("Cache-Control", "no-store")
	session, ok := api.requireSession(response, request)
	if !ok {
		return
	}
	var action manualAction
	if !decodeJSON(response, request, &action) {
		return
	}
	if action.Term == "" || len(action.Courses) == 0 || len(action.Courses) > 100 {
		writeJSON(response, 422, map[string]string{"detail": "请核对学期和课程"})
		return
	}
	effects, err := api.manualTaskImpacts(request.Context(), session, action)
	if err != nil {
		api.documentError(response, err)
		return
	}
	writeJSON(response, 200, effects)
}

type manualTaskReview struct {
	Pause   map[string]bool `json:"pause_tasks"`
	restore []store.DocumentChange
	paused  []string
}

func (review *manualTaskReview) pauseNote() string {
	if review == nil || len(review.paused) == 0 {
		return ""
	}
	if len(review.paused) > 1 {
		return fmt.Sprintf("，已暂停 %d 个关联任务", len(review.paused))
	}
	return "，已暂停「" + review.paused[0] + "」"
}

// 账号锁内重新核对。后台轮询会反复改变 revision，确认范围按实际受影响的任务识别。
func (api *API) pauseManualTasks(ctx context.Context, session store.Session, review *manualTaskReview, action manualAction) error {
	if review == nil {
		return nil
	}
	impacts, err := api.manualTaskImpacts(ctx, session, action)
	if err != nil {
		return err
	}
	var changes, restore []store.DocumentChange
	now := time.Now().UTC()
	for _, effect := range impacts {
		if !effect.Risk {
			continue
		}
		pause, seen := review.Pause[effect.ReviewKey]
		if !seen {
			return &campus.Error{Code: "JWXK_PREFLIGHT_FAILED", Message: "关联的自动任务已变化，请重新打开确认窗口核对"}
		}
		if !pause {
			continue
		}
		task := effect.task
		if err := task.Action("pause", now); err != nil {
			return err
		}
		if task.Type == "weight_strategy" {
			task.DiscardWeightProposal()
		}
		if task.Execution == nil {
			task.Execution = map[string]any{}
		}
		task.Message = "恢复任务后，" + effect.Effect
		task.Execution["state"], task.Execution["stage_code"], task.Execution["stage"] = "idle", "manual_pause", task.Message
		if task.Type == "selection" && !task.HasPendingOperation() {
			// 原有进度可能包含正在退选的班。恢复时由学校名单重新计算，历史提交记录保留。
			task.GroupResults = map[string]any{}
		}
		events := jwxkArchiveRows(task.Execution["events"])
		events = append(events, map[string]any{"at": task.Updated, "level": "info", "message": "手动操作时暂停任务。" + task.Message, "stage_code": "manual_pause"})
		task.Execution["events"] = events[max(0, len(events)-80):]
		encoded, err := json.Marshal(task)
		if err != nil {
			return err
		}
		changes = append(changes, store.DocumentChange{Namespace: jwxkAutomationTaskNamespace, Key: effect.ID, Revision: effect.document.Revision, Payload: encoded})
		restore = append(restore, store.DocumentChange{Namespace: jwxkAutomationTaskNamespace, Key: effect.ID, Payload: effect.document.Payload})
		review.paused = append(review.paused, effect.Name)
	}
	if len(changes) == 0 {
		return nil
	}
	saved, err := api.database.SaveBatchForSession(ctx, session, changes)
	if err != nil {
		return err
	}
	for i := range saved {
		restore[i].Revision = saved[i].Revision
	}
	review.restore = restore
	return nil
}

// 只在确定没有产生学校侧变更时回滚暂停。未知结果及部分成功都保留用户的保护选择。
func (api *API) restoreManualTasks(ctx context.Context, session store.Session, review *manualTaskReview) error {
	if review == nil || len(review.restore) == 0 {
		return nil
	}
	persist, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
	defer cancel()
	if _, err := api.database.SaveBatchForSession(persist, session, review.restore); err != nil {
		return err
	}
	review.paused, review.restore = nil, nil
	api.wakeAutomationScheduler()
	return nil
}
