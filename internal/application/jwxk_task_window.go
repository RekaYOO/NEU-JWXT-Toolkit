package application

import (
	"context"
	"strconv"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

type jwxkRoundWindow struct {
	name, term, mode string
	start, end       time.Time
	observed         bool
}

func roundWindow(row map[string]any) jwxkRoundWindow {
	start, _ := academic.ParseJWXKTaskTime(academic.Text(row["begin_time"]))
	end, _ := academic.ParseJWXKTaskTime(academic.Text(row["end_time"]))
	return jwxkRoundWindow{
		name: academic.Text(row["name"]), term: academic.Text(row["term_code"]),
		mode: academic.Text(row["selection_type_code"]), start: start, end: end,
	}
}

func taskSelectionMode(taskType string) string {
	if taskType == "weight_strategy" {
		return "04"
	}
	return "02"
}

// 自动任务只能在用户授权时段与学校开放时段的交集内提交。
func (round jwxkRoundWindow) forTask(task *academic.JWXKAutomationTask) (time.Time, time.Time) {
	start, end := round.start, round.end
	if begin, err := academic.ParseJWXKTaskTime(task.Start); err == nil && begin.After(start) {
		start = begin
	}
	if stop, err := academic.ParseJWXKTaskTime(task.End); err == nil && (end.IsZero() || stop.Before(end)) {
		end = stop
	}
	return start, end
}

// 仅在本次登录内保留最近一次校时及时间范围，不缓存权限或写操作材料。
type jwxkSchedule struct {
	schoolTime, sampledAt time.Time
	rounds                map[string]jwxkRoundWindow
}

func (runtime *Runtime) RecordJWXKSchedule(data map[string]any, sampledAt time.Time) {
	millis, err := strconv.ParseInt(academic.Text(data["official_time"]), 10, 64)
	if err != nil || millis <= 0 {
		return
	}
	schedule := &jwxkSchedule{schoolTime: time.UnixMilli(millis), sampledAt: sampledAt, rounds: map[string]jwxkRoundWindow{}}
	for _, row := range jwxkArchiveRows(data["batches"]) {
		round := roundWindow(row)
		round.observed = true
		schedule.rounds[academic.Text(row["code"])] = round
	}
	runtime.jwxkSchedule.Store(schedule)
}

func (runtime *Runtime) weightDeadlineChanged(task academic.JWXKAutomationTask) bool {
	schedule := runtime.jwxkSchedule.Load()
	if schedule == nil {
		return false
	}
	last, _ := time.Parse(time.RFC3339Nano, task.LastAttempt)
	// 连续两次校时可能落在同一个系统时钟刻度。此时仍按实际截止时间判定是否改期。
	if schedule.sampledAt.Before(last) {
		return false
	}
	round, ok := schedule.rounds[task.Batch]
	if !ok || round.end.IsZero() || !round.matchesTask(task) {
		return false
	}
	_, end := round.forTask(&task)
	return end.UTC().Format(time.RFC3339Nano) != task.WeightStatus["round_end_at"]
}

func (api *API) taskRound(ctx context.Context, session store.Session, batch string) (jwxkRoundWindow, time.Time, error) {
	now := time.Now()
	if runtime := api.accounts.Runtime(session); runtime != nil {
		if schedule := runtime.jwxkSchedule.Load(); schedule != nil {
			now = schedule.schoolTime.Add(now.Sub(schedule.sampledAt))
			if round, ok := schedule.rounds[batch]; ok {
				return round, now, nil
			}
		}
	}
	row, err := api.readJWXKRound(ctx, session, batch)
	return roundWindow(row), now, err
}

func (round jwxkRoundWindow) matchesTask(task academic.JWXKAutomationTask) bool {
	return (round.term == "" || round.term == task.Term) && (round.mode == "" || round.mode == taskSelectionMode(task.Type))
}

func (round jwxkRoundWindow) closedFor(task *academic.JWXKAutomationTask, now time.Time) bool {
	if !round.matchesTask(*task) {
		return true
	}
	start, end := round.forTask(task)
	// 持久快照可能早于任务最后一次校时，只有本次登录内学校给出的新截止时间可以覆盖结束标记。
	if task.Execution["round_ended"] == true && (!round.observed || round.end.IsZero()) {
		return true
	}
	return !end.IsZero() && (!now.Before(end) || !start.Before(end))
}

func (api *API) hasWeightRunLeft(ctx context.Context, session store.Session, task *academic.JWXKAutomationTask, round jwxkRoundWindow, now time.Time) (bool, error) {
	start, end := round.forTask(task)
	if task.HasPendingOperation() {
		return true, nil
	}
	if !task.WeightScopeReady() {
		return false, nil
	}
	if task.WeightScanJob != "" || task.ManualCheck != "" || end.IsZero() {
		return true, nil
	}
	settings, _, err := api.readJWXKAutomationSettings(ctx, session, task.Batch)
	if err != nil {
		return false, err
	}
	// 末次调整已经完成、或下一次定时调整落在截止之后时，只剩结果核验。
	if start.After(now) {
		now = start
	}
	kind, _ := weightStrategySchedule(task, settings, now, end)
	return kind != "", nil
}
