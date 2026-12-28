package application

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"strconv"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

type jwxkMailMarket struct {
	Class, Course   string
	Capacity, Count float64
}

func mailMarketNumber(value any) (float64, bool) {
	number, err := strconv.ParseFloat(academic.Text(value), 64)
	return number, err == nil && !math.IsNaN(number) && !math.IsInf(number, 0) && number >= 0 && math.Trunc(number) == number
}

func jwxkTaskMarkets(task academic.JWXKAutomationTask) []jwxkMailMarket {
	rows := []jwxkMailMarket{}
	seen := map[string]bool{}
	add := func(class, course string, capacityValue, countValue any) {
		capacity, capacityOK := mailMarketNumber(capacityValue)
		count, countOK := mailMarketNumber(countValue)
		if class != "" && course != "" && capacityOK && countOK && !seen[class] {
			rows = append(rows, jwxkMailMarket{class, course, capacity, count})
			seen[class] = true
		}
	}
	if task.Type == "weight_strategy" {
		allowed := map[string]string{}
		for _, item := range task.WeightPlan().Items {
			allowed[academic.Text(item["class_id"])] = academic.Text(item["course_code"])
		}
		for _, row := range jwxkArchiveRows(task.WeightStatus["recommendation"]) {
			class := academic.Text(row["class_id"])
			if course := allowed[class]; course != "" {
				add(class, course, row["current_capacity"], row["current_participant_count"])
			}
		}
	} else if task.Type == "vacancy_swap" {
		for _, group := range task.SwapGroups {
			state := academic.Object(task.SwapResults[group.ID])
			snapshot := academic.Object(state["last_participant_snapshot"])
			add(group.Target.Class, group.Target.Course, snapshot["capacity"], snapshot["selected_count"])
		}
	} else {
		for _, group := range task.Groups {
			state := academic.Object(task.GroupResults[group.ID])
			class := academic.Text(state["current_class_id"])
			for _, item := range task.Items {
				if item["plan_group_id"] == group.ID && academic.Text(item["class_id"]) == class {
					snapshot := academic.Object(state["last_participant_snapshot"])
					add(class, academic.Text(item["course_code"]), snapshot["capacity"], snapshot["selected_count"])
				}
			}
		}
	}
	return rows
}

func (api *API) notifyJWXKMarket(ctx context.Context, session store.Session, task academic.JWXKAutomationTask, settings academic.JWXKAutomationSettings) error {
	if task.Desired != "running" || task.Status == "cancelled" {
		return nil
	}
	var pinned map[string]int
	if task.Type == "weight_strategy" && settings.NotifyPinnedWeight {
		app, err := api.readWeightApplication(ctx, session, task.Batch)
		if err != nil {
			return err
		}
		pinned = app.Pinned
	}
	for _, row := range jwxkTaskMarkets(task) {
		for _, event := range []string{"vacancy", "capacity", "over_capacity", "underfilled"} {
			if pinned[row.Class] > 0 && event == "capacity" {
				continue
			}
			active := false
			title, reason := "", ""
			switch event {
			case "vacancy":
				if task.Type == "weight_strategy" || row.Capacity <= 0 || !settings.NotifyVacancy {
					continue
				}
				active = row.Count < row.Capacity
				title, reason = "满员课程出现空位", "人数低于容量，能否选中以学校确认的结果为准。"
			case "capacity":
				if row.Capacity <= 0 {
					continue
				}
				active = row.Count >= row.Capacity
				title, reason = "关注课程人数达到容量", "课程从未满变为满员或超额。"
			case "over_capacity":
				if row.Capacity <= 0 {
					continue
				}
				active = row.Count > row.Capacity && (row.Count-row.Capacity)/row.Capacity >= settings.OverCapacityRatio
				title, reason = "关注课程达到超额阈值", fmt.Sprintf("人数重新达到超额提醒阈值 %.0f%%。", settings.OverCapacityRatio*100)
			case "underfilled":
				window := academic.Text(task.WeightStatus["active_window"])
				calculated, err := time.Parse(time.RFC3339Nano, academic.Text(task.WeightStatus["last_calculated_at"]))
				if task.Type != "weight_strategy" || window != "final_check" && window != "final_notice" || err != nil || time.Since(calculated) > 10*time.Minute || task.Execution["round_ended"] == true || row.Count >= 10 || !jwxkMailEnabled(settings, event) {
					continue
				}
				active = true
				title, reason = "关注课程开课风险提示", "结束前检查发现已投注人数不足10；这只是风险提示，不代表官方最终停开决定。"
			}
			signature := "under"
			if active {
				signature = "reached"
			}
			var payload json.RawMessage
			if active && jwxkMailEnabled(settings, event) {
				label := "已选人数"
				if task.Type == "weight_strategy" {
					label = "已投注人数"
				}
				course := grabCourseLabel(task, row.Class, row.Course)
				content := newJWXKMailContent(task, title)
				content.Rows = []mailRow{{Heading: course, Lines: []string{fmt.Sprintf("%s %.0f / 容量 %.0f", label, row.Count, row.Capacity)}}}
				content.Note = reason
				message := content.message(task, event, title+" · "+course)
				message.Context["class_id"] = row.Class
				var err error
				payload, err = json.Marshal(message)
				if err != nil {
					return err
				}
			}
			var queued bool
			var err error
			scope := task.ID + "/" + event + "/" + row.Class
			if event == "underfilled" {
				queued, err = api.database.ObserveMailEvent(ctx, session, "course_selection", scope, signature, payload)
			} else {
				queued, err = api.database.ObserveMailTransition(ctx, session, "course_selection", scope, signature, payload)
			}
			if err != nil {
				return err
			}
			if queued {
				select {
				case api.accounts.mailWake <- struct{}{}:
				default:
				}
			}
		}
	}
	return nil
}
