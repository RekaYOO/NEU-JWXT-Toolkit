package application

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

func (api *API) startAutomationScheduler() {
	api.accounts.mutex.Lock()
	defer api.accounts.mutex.Unlock()
	if api.accounts.context.Err() != nil {
		return
	}
	api.accounts.automationTick = api.scheduleAutomationTasks
	api.accounts.automationOnce.Do(func() {
		api.accounts.automationWake = make(chan struct{}, 1)
		api.accounts.workers.Add(1)
		go func() {
			defer api.accounts.workers.Done()
			timer := time.NewTimer(time.Second)
			defer timer.Stop()
			for {
				select {
				case <-api.accounts.context.Done():
					return
				case <-api.accounts.automationWake:
				case <-timer.C:
				}
				api.accounts.mutex.RLock()
				callback := api.accounts.automationTick
				api.accounts.mutex.RUnlock()
				delay := time.Second
				if callback != nil {
					delay = time.Until(callback())
				}
				timer.Reset(delay)
			}
		}()
	})
}

// 临开场才启动、改期或完成校时，需让调度器重新计算最近的唤醒点。
func (api *API) wakeAutomationScheduler() {
	api.accounts.mutex.RLock()
	defer api.accounts.mutex.RUnlock()
	select {
	case api.accounts.automationWake <- struct{}{}:
	default:
	}
}

// 新连接只提前唤醒等待人工登录的任务，其他错误（尤其是学校限流）仍遵守原等待时间。
func (api *API) jwxkLoginRestored(session store.Session, task academic.JWXKAutomationTask) bool {
	if jwxkLoginAction(task) == "" {
		return false
	}
	runtime := api.accounts.Runtime(session)
	if runtime == nil {
		return false
	}
	current := runtime.jwxkLoginRevision.Load()
	return current != 0 && strconv.FormatInt(current, 10) != task.Execution["login_revision"]
}

func jwxkCheckInterval(task academic.JWXKAutomationTask) time.Duration {
	if task.Type == "weight_strategy" {
		return 15 * time.Second
	}
	return task.PollInterval()
}

func jwxkNextCheck(task academic.JWXKAutomationTask) time.Time {
	last, _ := time.Parse(time.RFC3339Nano, task.LastAttempt)
	return last.Add(jwxkCheckInterval(task))
}

func (api *API) jwxkTaskDue(session store.Session, task academic.JWXKAutomationTask, now time.Time) bool {
	if next, err := time.Parse(time.RFC3339Nano, task.NextAttempt); err != nil || !now.Before(next) {
		return true
	}
	// 复用前台或其他任务已读到的改期信息，长间隔等待期间无需单独轮询学校。
	if task.WeightStatus["round_end_at"] != nil && task.Execution["state"] == "idle" && task.Desired == "running" {
		if runtime := api.accounts.Runtime(session); runtime != nil && runtime.weightDeadlineChanged(task) {
			return true
		}
	}
	return api.jwxkLoginRestored(session, task) && !now.Before(jwxkNextCheck(task))
}

func (api *API) scheduleAutomationTasks() time.Time {
	// 保留每秒一次的常规扫描。开场在本秒内时，定时器直接等到校准后的时刻。
	wakeAt := time.Now().Add(time.Second)
	sessions := []store.Session{}
	activeAccounts := map[string]bool{}
	api.accounts.mutex.RLock()
	for account, runtime := range api.accounts.runtimes {
		active, _ := runtime.Client.Status()
		if service, ok := runtime.Client.(interface{ TaskServiceAvailable(string) bool }); ok {
			active = active || service.TaskServiceAvailable("jwxk")
		}
		if runtime.Context.Err() == nil {
			sessions = append(sessions, store.Session{Account: account, Generation: runtime.Generation})
			activeAccounts[account] = active
		}
	}
	api.accounts.mutex.RUnlock()
	for _, session := range sessions {
		api.scheduleAuthRecovery(session)
		if !api.backgroundAllowed() {
			continue
		}
		api.scheduleGradeTracking(api.accounts.context, session)
		notify := true
		if previous, exists := api.mailScanTimes.Load(session.Account); exists && time.Since(previous.(time.Time)) < 20*time.Second {
			notify = false
		}
		if notify {
			api.mailScanTimes.Store(session.Account, time.Now())
		}
		documents, err := api.database.ListDocuments(api.accounts.context, session, jwxkAutomationTaskNamespace)
		if err != nil {
			continue
		}
		reports := map[string][]academic.JWXKAutomationTask{}
		for _, document := range documents {
			var task academic.JWXKAutomationTask
			if json.Unmarshal(document.Payload, &task) != nil {
				continue
			}
			task.Revision = document.Revision
			if notify && roundReportParticipant(task) {
				reports[task.Batch] = append(reports[task.Batch], task)
			}
			if notify && task.Execution["stage_code"] != "scheduled" {
				api.notifyJWXKTask(api.accounts.context, session, task)
			}
			if !activeAccounts[session.Account] || task.Desired != "running" || task.Status != "running" && task.Status != "waiting" {
				continue
			}
			if !api.jwxkTaskDue(session, task, time.Now()) {
				if task.Type == "weight_strategy" || task.Type == "selection" && task.PollingMode == "opening_burst" {
					if next, err := time.Parse(time.RFC3339Nano, task.NextAttempt); err == nil && next.Before(wakeAt) {
						wakeAt = next
					}
				}
				continue
			}
			id := task.ID
			api.resources.startDocumentWork(session, "jwxk-automation", id, func(ctx context.Context, runtime *Runtime) error {
				return api.resources.documentWorkStep(ctx, session, func() error { return api.tickJWXKSelectionTask(ctx, runtime, session, id) })
			})
		}
		if notify {
			if activeAccounts[session.Account] {
				api.refreshClosingCatalogs(session)
			}
			batches, _ := api.pinnedRounds(api.accounts.context, session)
			for _, batch := range batches {
				if activeAccounts[session.Account] {
					api.schedulePinnedWatch(session, batch)
				}
				if _, exists := reports[batch]; !exists {
					reports[batch] = nil
				}
			}
		}
		for batch, tasks := range reports {
			api.notifyRoundReport(api.accounts.context, session, batch, tasks)
		}
	}
	return wakeAt
}

func (api *API) saveAutomationTask(ctx context.Context, session store.Session, task *academic.JWXKAutomationTask) error {
	task.Updated = time.Now().UTC().Format(time.RFC3339Nano)
	encoded, err := json.Marshal(task)
	if err != nil {
		return err
	}
	document, err := api.database.SaveForSession(ctx, session, jwxkAutomationTaskNamespace, task.ID, encoded, task.Revision, false)
	if err == nil {
		task.Revision = document.Revision
	}
	return err
}

func (api *API) jwxkTaskAction(response http.ResponseWriter, request *http.Request) {
	session, ok := api.requireSession(response, request)
	if !ok {
		return
	}
	action := request.PathValue("action")
	if action == "start" && !api.backgroundAllowed() {
		writeJSON(response, 409, map[string]string{"detail": "请允许通知并开启前台服务"})
		return
	}
	if action != "start" && action != "pause" && action != "cancel" && action != "check_now" && action != "policy" {
		writeJSON(response, 404, map[string]string{"detail": "未知任务操作"})
		return
	}
	var input struct {
		ID              string   `json:"task_id"`
		UpgradeRevision int64    `json:"confirm_upgrade_revision"`
		Revision        int64    `json:"revision"`
		Policy          string   `json:"selection_policy"`
		GroupIDs        []string `json:"group_ids"`
		WeightLimit     *int     `json:"weight_limit"`
	}
	if !decodeJSON(response, request, &input) {
		return
	}
	if !(academic.JWXKSearch{Batch: input.ID, Scope: "FANKC", Page: 1, Size: 20}).Valid() {
		writeJSON(response, 422, map[string]string{"detail": "任务标识无效"})
		return
	}
	release, err := api.resources.acquireAccount(request.Context(), session)
	if err != nil {
		api.resourceError(response, err)
		return
	}
	defer release()
	document, err := api.database.Read(request.Context(), session.Account, jwxkAutomationTaskNamespace, input.ID)
	if err != nil {
		api.documentError(response, err)
		return
	}
	var task academic.JWXKAutomationTask
	if document.Deleted || json.Unmarshal(document.Payload, &task) != nil {
		api.documentError(response, store.ErrConflict)
		return
	}
	if action == "start" && task.Policy == "upgrade" && (input.UpgradeRevision <= 0 || input.UpgradeRevision != document.Revision) {
		writeJSON(response, 409, map[string]string{"detail": "请刷新任务并确认当前候选顺序和自动退课范围"})
		return
	}
	if action == "start" && task.Type == "selection" && !task.HasPendingOperation() && (len(task.Items) == 0 || len(task.Groups) == 0) {
		writeJSON(response, 409, map[string]string{"detail": "请先添加候选课程"})
		return
	}
	if input.GroupIDs != nil {
		if action != "start" || task.Type != "weight_strategy" || input.Revision != document.Revision {
			writeJSON(response, 409, map[string]string{"detail": "任务状态已变化，请重新确认投权方案组"})
			return
		}
		if err := task.ChooseWeightGroups(input.GroupIDs); err != nil {
			writeJSON(response, 422, map[string]string{"detail": err.Error()})
			return
		}
		if input.WeightLimit != nil && task.WeightLimit != *input.WeightLimit {
			if *input.WeightLimit < 0 || *input.WeightLimit > 150 {
				writeJSON(response, 422, map[string]string{"detail": "自动投权上限无效"})
				return
			}
			task.WeightLimit = *input.WeightLimit
			task.DiscardWeightProposal()
		}
	} else if input.WeightLimit != nil {
		writeJSON(response, 422, map[string]string{"detail": "调整上限时请重新选择参与投权的方案组"})
		return
	} else if action == "start" && task.Type == "weight_strategy" && !task.HasPendingOperation() && !task.WeightScopeReady() {
		writeJSON(response, 409, map[string]string{"detail": "请重新确认参与投权的方案组"})
		return
	}
	// 旧版换课草稿没有保存轮次时间，只使用本账号同学期同轮次的本地记录补齐。
	if action == "start" && task.Start == "" && task.End == "" {
		round, err := api.readJWXKRound(request.Context(), session, task.Batch)
		if err != nil {
			api.documentError(response, err)
			return
		}
		if round["term_code"] == task.Term {
			begin, end := academic.Text(round["begin_time"]), academic.Text(round["end_time"])
			startAt, startErr := academic.ParseJWXKTaskTime(begin)
			endAt, endErr := academic.ParseJWXKTaskTime(end)
			if startErr == nil && endErr == nil && endAt.After(startAt) {
				task.Start, task.End = begin, end
			}
		}
	}
	now := time.Now().UTC()
	if action == "policy" {
		if task.Type != "selection" || len(task.Groups) != 1 || input.Revision != document.Revision || (task.Status != "draft" && task.Status != "paused") || task.HasPendingOperation() {
			writeJSON(response, 409, map[string]string{"detail": "任务状态已变化，请刷新后再调整策略"})
			return
		}
		task.Policy = input.Policy
		if task.Policy == "" || !task.JWXKAutomationRequest.Valid() {
			writeJSON(response, 422, map[string]string{"detail": "当前方案无法使用该策略"})
			return
		}
		task.RejectedClasses = nil
		task.Message = "抢选策略已更新"
	} else if err := task.Action(action, now); err != nil {
		writeJSON(response, 409, map[string]string{"detail": err.Error()})
		return
	}
	if action == "check_now" {
		next := jwxkNextCheck(task)
		if next.Before(now) {
			next = now
		}
		if current, err := time.Parse(time.RFC3339Nano, task.NextAttempt); err == nil {
			backoff := task.HasPendingOperation() || (academic.Text(task.Execution["last_error_type"]) != "" && !api.jwxkLoginRestored(session, task))
			if backoff && current.After(next) {
				next = current
			} else if !backoff && (task.Type == "weight_strategy" || task.Type == "selection" && task.Execution["opens_at"] != nil) && current.Before(next) {
				// 手动检查不能推迟已经安排好的开场或投权检查。
				next = current
			}
		}
		task.NextAttempt = next.Format(time.RFC3339Nano)
	}
	task.Revision = document.Revision
	if err := api.saveAutomationTask(request.Context(), session, &task); err != nil {
		api.documentError(response, err)
		return
	}
	if task.Type == "selection" && action == "start" {
		api.wakeAutomationScheduler()
	}
	writeJSON(response, 200, task)
}

func selectionTaskMayReconcile(ctx context.Context, api *API, session store.Session, input academic.JWXKSelect) (bool, error) {
	attempt, err := api.database.SelectionAttempt(ctx, session, jwxkSelectionKey(input))
	if errors.Is(err, store.ErrMissing) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return attempt.State == "pending" || attempt.State == "unknown" || attempt.State == "confirmed", nil
}
