package application

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"math"
	"strconv"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/notifications"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

type jwxkMailMarket struct {
	Class, Course   string
	Capacity, Count float64
	Bid             map[string]any
	Repeated        bool
}

func mailMarketNumber(value any) (float64, bool) {
	number, err := strconv.ParseFloat(academic.Text(value), 64)
	return number, err == nil && !math.IsNaN(number) && !math.IsInf(number, 0) && number >= 0 && math.Trunc(number) == number
}

func jwxkTaskMarkets(task academic.JWXKAutomationTask) []jwxkMailMarket {
	rows := []jwxkMailMarket{}
	seen := map[string]bool{}
	add := func(class, course string, capacityValue, countValue any, bid map[string]any) {
		capacity, capacityOK := mailMarketNumber(capacityValue)
		count, countOK := mailMarketNumber(countValue)
		if class != "" && course != "" && capacityOK && countOK && !seen[class] {
			rows = append(rows, jwxkMailMarket{Class: class, Course: course, Capacity: capacity, Count: count, Bid: bid})
			seen[class] = true
		}
	}
	if task.Type == "weight_strategy" {
		allowed := map[string]string{}
		for _, item := range task.WeightPlan().Items {
			allowed[academic.Text(item["class_id"])] = academic.Text(item["course_code"])
		}
		recommendations := jwxkArchiveRows(task.WeightStatus["recommendation"])
		// 换班方案把原投点记在目标班上。原班仍在候选中时，按原班的人数单独计算。
		moving := map[string]map[string]any{}
		for _, row := range recommendations {
			if row["action"] == "switch" && allowed[academic.Text(row["class_id"])] != "" {
				moving[academic.Text(row["current_class_id"])] = row
			}
		}
		for _, row := range recommendations {
			class := academic.Text(row["class_id"])
			if course := allowed[class]; course != "" {
				if target := moving[class]; target != nil && row["action"] == "alternative" && target["course_code"] == course {
					row = maps.Clone(row)
					row["current_weight"], row["current_class_id"] = target["current_weight"], class
					row["action"], row["withdraw_only"] = "drop", true
					if target["verified_weight"] != nil {
						row["verified_weight"] = 0
					}
				}
				add(class, course, row["current_capacity"], row["current_participant_count"], row)
			}
		}
	} else if task.Type == "vacancy_swap" {
		for _, group := range task.SwapGroups {
			state := academic.Object(task.SwapResults[group.ID])
			snapshot := academic.Object(state["last_participant_snapshot"])
			add(group.Target.Class, group.Target.Course, snapshot["capacity"], snapshot["selected_count"], nil)
		}
	} else {
		for _, group := range task.Groups {
			state := academic.Object(task.GroupResults[group.ID])
			class := academic.Text(state["current_class_id"])
			for _, item := range task.Items {
				if item["plan_group_id"] == group.ID && academic.Text(item["class_id"]) == class {
					snapshot := academic.Object(state["last_participant_snapshot"])
					add(class, academic.Text(item["course_code"]), snapshot["capacity"], snapshot["selected_count"], nil)
				}
			}
		}
	}
	return rows
}

func mailMarketSummary(count, capacity float64, weight bool) *notifications.MailMarket {
	text := fmt.Sprintf("已选人数 %.0f / 容量 %.0f", count, capacity)
	if weight {
		text = fmt.Sprintf("投注 %.0f 人 / 可选 %.0f 人", count, capacity)
	}
	market := &notifications.MailMarket{Total: text, Label: "已选 / 容量", Counts: fmt.Sprintf("%.0f / %.0f 人", count, capacity)}
	if weight {
		market.Label = "投注 / 容量"
	}
	switch {
	case capacity <= 0:
		return market
	case count > capacity:
		market.Difference = fmt.Sprintf("超额 %.0f 人（%.1f%%）", count-capacity, (count-capacity)*100/capacity)
	case count == capacity:
		market.Difference = "刚好满额"
	case weight:
		market.Difference = fmt.Sprintf("距满额还差 %.0f 人", capacity-count)
	default:
		market.Difference = fmt.Sprintf("余 %.0f 个名额", capacity-count)
	}
	return market
}

// 返回是否需要观察该条件，以及当前是否达到提醒线。入队和投递使用相同判定。
func (row jwxkMailMarket) condition(task academic.JWXKAutomationTask, settings academic.JWXKAutomationSettings, event string) (bool, bool) {
	switch event {
	case "vacancy":
		return row.Bid == nil && row.Capacity > 0 && settings.NotifyVacancy, row.Count < row.Capacity
	case "capacity":
		return row.Capacity > 0, row.Count >= row.Capacity
	case "over_capacity":
		return row.Capacity > 0, row.Capacity > 0 && row.Count > row.Capacity && (row.Count-row.Capacity)/row.Capacity >= settings.OverCapacityRatio
	case "underfilled":
		window := task.WeightStatus["active_window"]
		calculated, err := time.Parse(time.RFC3339Nano, academic.Text(task.WeightStatus["last_calculated_at"]))
		risk := row.Bid != nil && (window == "final_check" || window == "final_notice") && err == nil && time.Since(calculated) <= 10*time.Minute && task.Execution["round_ended"] != true && row.Count < 10 && settings.NotifyUnderfilledWarning
		return risk, risk
	}
	return false, false
}

func marketGroupLabel(task academic.JWXKAutomationTask, class string) string {
	for _, item := range task.Items {
		if item["class_id"] != class {
			continue
		}
		for _, group := range task.Groups {
			if item["plan_group_id"] != group.ID {
				continue
			}
			if task.Type == "selection" {
				state := academic.Object(task.GroupResults[group.ID])
				return fmt.Sprintf("%s · 已确认 %.0f / %d 门", group.Name, academic.Number(state["success_count"]), group.Target)
			}
			return group.Name
		}
	}
	return ""
}

func marketMail(task academic.JWXKAutomationTask, settings academic.JWXKAutomationSettings, event string, market jwxkMailMarket) notifications.MailMessage {
	title := "关注课程人数达到容量"
	if market.Bid != nil {
		task.JWXKSavedPlan = task.WeightPlan()
	}
	course := grabCourseLabel(task, market.Class, market.Course)
	row := mailRow{Class: market.Class, Heading: course}
	note := "请在「自动任务」查看递补进度，选中结果以学校名单为准。"
	if market.Bid != nil {
		row = weightMailRow(task, market.Bid)
		note = "如需改投，请在「已选结果」调整权重。最终录取以学校名单为准。"
		if market.Bid["already_selected"] == true || market.Bid["selected_elsewhere"] == true {
			row.Market = mailMarketSummary(market.Count, market.Capacity, true)
			note = "该课程已有选中记录。请在「已选结果」核对实际教学班。"
		} else if market.Bid["withdraw_only"] == true && market.Bid["verified_weight"] != nil {
			note = "该班志愿已撤回。请在「已选结果」查看现有志愿。"
		} else if task.Status == "needs_review" {
			note = "投权已暂停，请在「已选结果」核对已投志愿，再处理未完成的操作。"
		} else if task.WeightScopeLocked() || task.WeightApplication != nil {
			note = "本轮投权正在处理，请在「自动任务」查看进度，避免重复提交。"
		} else if market.Bid["pinned"] == true {
			note = "这门课的点数已固定。需要调整时，请在「已选结果」修改点数或解除固定。"
		} else if market.Bid["action"] == "out" || market.Bid["action"] == "alternative" {
			note = "本班未进入本次投权组合。请在「自动任务」查看本组投权安排。"
		}
	} else {
		row.Market = mailMarketSummary(market.Count, market.Capacity, false)
	}
	row.Caption = mailCaption(marketGroupLabel(task, market.Class), row.Caption)
	if task.Type == "vacancy_swap" {
		for _, group := range task.SwapGroups {
			if group.Target.Class == market.Class {
				row = swapMailRow(task, group)
				break
			}
		}
		note = "换课会先退原课再尝试选入。请在「自动任务」核对换课进度。"
	}
	switch event {
	case "vacancy":
		title = "满员课程出现空位"
		if task.Type == "selection" {
			note = "学校仍需核验选课资格。请在「自动任务」查看本次尝试的结果。"
		}
	case "over_capacity":
		title = "课程人数达到超额提醒线"
		if row.Market != nil {
			row.Market.Threshold = fmt.Sprintf("超额提醒阈值 %g%%", math.Round(settings.OverCapacityRatio*10000)/100)
		}
	case "underfilled":
		title = "关注课程开课风险提示"
		note = "截止前投注不足 10 人，有停开风险。请核对备选课程，当前人数不代表官方最终停开决定。"
	}
	recovered := false
	if market.Repeated {
		if _, active := market.condition(task, settings, event); active {
			title = "人数反复跨线 · " + title
		} else {
			recovered = true
			title = "人数反复跨线 · 目前已回落"
		}
		row.Lines = append(row.Lines, "近 10 分钟内多次跨线，已合并提醒")
	}
	content := newJWXKMailContent(task, title)
	if market.Bid != nil {
		if market.Bid["pinned"] != true {
			note += nextWeightMailTime(task)
		}
		if checked := mailTime(academic.Text(task.WeightStatus["last_calculated_at"])); checked != "" {
			if market.Bid["verified_weight"] == nil || content.Checked == "" {
				content.Checked = checked
			}
		}
	}
	content.Rows, content.Note = []mailRow{row}, note
	message := content.message(task, event, title+" · "+course)
	message.Context["class_id"] = market.Class
	if weightApplicationReview(task, settings) {
		message.Context["during_review"] = "true"
	}
	message.Context["signal"] = map[string]string{"capacity": "已满员", "over_capacity": "达到超额线", "vacancy": "出现空位", "underfilled": "有停开风险"}[event]
	if recovered {
		message.Context["recovered"], message.Context["signal"] = "true", "目前已回落"
	}
	return message
}

func weightApplicationReview(task academic.JWXKAutomationTask, settings academic.JWXKAutomationSettings) bool {
	return task.Type == "weight_strategy" && task.Status == "needs_review" && task.WeightApplication != nil && settings.NotifyWeightAttention
}

func (api *API) notifyJWXKMarket(ctx context.Context, session store.Session, task academic.JWXKAutomationTask, settings academic.JWXKAutomationSettings, batch *selectionMailBatch) error {
	if task.Status == "cancelled" || (task.Desired != "running" && !weightApplicationReview(task, settings)) {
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
	// 逐笔投权过程中人数来自同一轮测算。让普通跨线事件在核验结束时与回执一起观察。
	// 开课风险、临近截止、执行出错或长时间未完成时立即按实况通知。
	calculated, _ := time.Parse(time.RFC3339Nano, academic.Text(task.WeightStatus["last_calculated_at"]))
	end, _ := academic.ParseJWXKTaskTime(academic.Text(task.Execution["round_end_at"]))
	if end.IsZero() {
		end, _ = academic.ParseJWXKTaskTime(task.End)
	}
	awaitReceipt := task.WeightApplication != nil && task.Desired == "running" && task.Status != "needs_review" && settings.NotifyFinalRebalance && time.Since(calculated) < time.Minute &&
		(end.IsZero() || time.Until(end) > time.Minute) && academic.Text(task.Execution["last_error_type"]) == ""
	for _, row := range jwxkTaskMarkets(task) {
		for _, event := range []string{"vacancy", "capacity", "over_capacity", "underfilled"} {
			if awaitReceipt && (event == "capacity" || event == "over_capacity") {
				continue
			}
			if pinned[row.Class] > 0 && event == "capacity" {
				continue
			}
			observe, active := row.condition(task, settings, event)
			if !observe {
				continue
			}
			signature := "under"
			if active {
				signature = "reached"
			}
			var payload json.RawMessage
			if active && jwxkMailEnabled(settings, event) {
				message := marketMail(task, settings, event, row)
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
			} else if event == "capacity" || event == "over_capacity" {
				queued, err = api.database.ObserveMarketTransition(ctx, session, "course_selection", scope, signature, payload, 10*time.Minute)
			} else {
				queued, err = api.database.ObserveMailTransition(ctx, session, "course_selection", scope, signature, payload)
			}
			if err != nil {
				return err
			}
			batch.queued = batch.queued || queued
		}
	}
	return nil
}
