package application

import (
	"context"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

// 固定来自手动投权，不依赖策略任务，也不更改投权清单的版本。
func (api *API) pinnedRounds(ctx context.Context, session store.Session) ([]string, error) {
	docs, err := api.database.ListDocuments(ctx, session, jwxkWeightApplicationNamespace)
	if err != nil {
		return nil, err
	}
	var batches []string
	for _, doc := range docs {
		var app weightApplication
		if json.Unmarshal(doc.Payload, &app) == nil && len(app.Pinned) > 0 {
			batches = append(batches, doc.Key)
		}
	}
	return batches, nil
}

func (api *API) pinnedWatch(ctx context.Context, session store.Session, batch string) (jwxkRoundWindow, bool, error) {
	settings, _, err := api.readJWXKAutomationSettings(ctx, session, batch)
	if err != nil || !jwxkMailEnabled(settings, "pinned_weight") {
		return jwxkRoundWindow{}, false, err
	}
	round, now, err := api.taskRound(ctx, session, batch)
	active := round.mode == "04" && round.term != "" && !round.start.IsZero() && !now.Before(round.start) && now.Before(round.end)
	return round, active, err
}

func (api *API) schedulePinnedWatch(session store.Session, batch string) {
	runtime := api.accounts.Runtime(session)
	if runtime == nil {
		return
	}
	if last, ok := runtime.pinnedChecks.Load(batch); ok && time.Since(last.(time.Time)) < 5*time.Minute {
		return
	}
	ctx := runtime.Context
	if _, active, err := api.pinnedWatch(ctx, session, batch); err != nil || !active {
		return
	}
	if config, err := api.readMailConfig(ctx, session); err != nil || api.mobile == nil && !config.Valid(true) {
		return
	}
	// 失败也要退避。只查本人名单及缺数据的固定班，不扫描全目录。
	runtime.pinnedChecks.Store(batch, time.Now())
	api.resources.startDocumentWork(session, "jwxk-pinned", batch, func(ctx context.Context, runtime *Runtime) error {
		ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
		defer cancel()
		return api.resources.documentWorkStep(ctx, session, func() error {
			round, active, err := api.pinnedWatch(ctx, session, batch)
			if err != nil || !active {
				return err
			}
			app, err := api.readWeightApplication(ctx, session, batch)
			if err != nil || !app.canWatch(round) {
				return err
			}
			mode, _, err := api.jwxkPreference(ctx, session)
			if err != nil {
				return err
			}
			if mode == "follow" {
				_, mode = runtime.Client.Status()
			}
			if mode == "webvpn" {
				if err := api.pendingJWXKVerification(session, runtime); err != nil {
					return err
				}
			}
			result, err := academic.FetchJWXKSelected(ctx, runtime, mode, batch)
			if err != nil || result["complete"] != true || result["term_code"] != round.term || result["selection_type_code"] != "04" {
				return err
			}
			fillPinnedCounts(ctx, runtime, mode, batch, app.Pinned, result)
			// 登录重建后仅为竞争中的固定班补一次预算，邮件投递本身不访问学校。
			if runtime.pinnedModel(round.term, batch).perEntry == 0 {
				for _, row := range jwxkArchiveRows(result["volunteered"]) {
					capacity := academic.Number(row["capacity"])
					if app.Pinned[academic.Text(row["class_id"])] <= 0 || row["current_batch_record"] != true || capacity <= 0 || academic.Number(row["weight_participant_count"]) < capacity {
						continue
					}
					if budget, err := academic.FetchJWXKWeightBudget(ctx, runtime, mode, batch); err == nil && budget["term_code"] == round.term {
						api.addWeightMarketStats(ctx, session, batch, budget)
						runtime.rememberWeightBudget(batch, budget, result)
					}
					break
				}
			}
			return api.observePinnedWeights(ctx, session, batch, result)
		})
	})
}

// 志愿来源可能缺人数。沿用已选页的定向查询，匹配课号和班号后再采用容量和人数。
func fillPinnedCounts(ctx context.Context, requester academic.ServiceRequester, mode, batch string, pins map[string]int, result map[string]any) {
	live := map[string]map[string]any{}
	seen := map[string]bool{}
	for _, row := range jwxkArchiveRows(result["volunteered"]) {
		class := academic.Text(row["class_id"])
		if pins[class] <= 0 || row["current_batch_record"] != true || seen[class] || row["capacity"] != nil && row["weight_participant_count"] != nil {
			continue
		}
		search, ok := selectedCourseSearch(batch, row)
		if !ok {
			continue
		}
		seen[class] = true
		page, err := academic.SearchJWXKCourses(ctx, requester, mode, search)
		if err != nil {
			break
		}
		for _, candidate := range jwxkArchiveRows(page["courses"]) {
			if candidate["class_id"] == class && candidate["course_code"] == search.Keyword && candidate["selection_type_code"] == "04" && candidate["capacity"] != nil && candidate["weight_participant_count"] != nil {
				live[class] = candidate
				break
			}
		}
	}
	if len(live) > 0 {
		academic.EnrichJWXKSelected(result, live)
	}
}

func (app weightApplication) canWatch(round jwxkRoundWindow) bool {
	return len(app.Pinned) > 0 && (app.Term == "" || app.Term == round.term) && (app.Phase == "complete" || app.Phase == "cancelled")
}

func (api *API) pinnedMailValid(ctx context.Context, session store.Session, fields map[string]string) (bool, error) {
	batch := fields["batch_code"]
	round, active, err := api.pinnedWatch(ctx, session, batch)
	if err != nil || !active || round.term != fields["term_code"] {
		return false, err
	}
	app, err := api.readWeightApplication(ctx, session, batch)
	pin := app.Pinned[fields["class_id"]]
	return app.canWatch(round) && pin > 0 && strconv.Itoa(pin) == fields["pin"], err
}

// 只比较实际点数和竞争状态。人数在同一档内波动时不打扰用户。
func pinnedStatus(row map[string]any, pin int) (string, mailRow, string) {
	item := mailRow{}
	if row == nil {
		item.Value = "本轮名单未找到"
		item.Compare = fmt.Sprintf("上次固定 %d 点", pin)
		return "missing", item, "请在「已选结果」核对志愿和余额，再检查这门课是否仍在自动任务中。"
	}
	item.Heading = academic.Text(row["course_name"])
	if item.Heading == "" {
		item.Heading = academic.Text(row["course_code"])
	}
	if row["confirmed_for_term"] == true {
		item.Value = "已选中"
		return "selected", item, "学校已选名单中已有该教学班，可在「已选结果」查看。"
	}
	points, known := mailMarketNumber(row["devoted_weight"])
	if !known || points <= 0 {
		return "", item, ""
	}
	count, participantsOK := mailMarketNumber(row["weight_participant_count"])
	capacity, capacityOK := mailMarketNumber(row["capacity"])
	if participantsOK && capacityOK {
		item.Market = mailMarketSummary(count, capacity, true)
	}
	if points != float64(pin) {
		item.Value = "投点与上次固定时不同"
		item.Compare = fmt.Sprintf("上次固定 %d 点", pin)
		return fmt.Sprintf("changed/%.0f", points), item, "自动重算时会保留当前投点。如需调整，请在「已选结果」修改权重。"
	}
	if !participantsOK || !capacityOK {
		return "", item, ""
	}
	note := "固定点数由你决定。如需调整，请在「已选结果」修改点数或解除固定。"
	switch {
	case capacity == 0:
		item.Value = "可选容量为零"
	case count > capacity:
		item.Value = "投权人数超额"
	case count == capacity:
		item.Value = "投权人数已满"
	default:
		item.Value = "投权人数未满"
		note = "目前无需操作。最终录取以学校名单为准。"
	}
	return fmt.Sprintf("%s/%.0f", item.Value, points), item, note
}

// 在账号串行区内消费新名单。来源缺失、跨学期或清单正在撤回重投时不判断志愿消失。
func (api *API) observePinnedWeights(ctx context.Context, session store.Session, batch string, result map[string]any) error {
	if result["complete"] != true || result["selection_type_code"] != "04" {
		return nil
	}
	app, err := api.readWeightApplication(ctx, session, batch)
	if err != nil || len(app.Pinned) == 0 {
		return err
	}
	round, active, err := api.pinnedWatch(ctx, session, batch)
	if err != nil || !active || result["term_code"] != round.term || !app.canWatch(round) {
		return err
	}
	if config, err := api.readMailConfig(ctx, session); err != nil || api.mobile == nil && !config.Valid(true) {
		return err
	}
	records := map[string]map[string]any{}
	uncertain := map[string]bool{}
	for _, feed := range []string{"volunteered", "selected"} {
		for _, row := range jwxkArchiveRows(result[feed]) {
			class := academic.Text(row["class_id"])
			if row["current_batch_record"] == true || row["confirmed_for_term"] == true && row["record_batch_relation"] == "current" {
				records[class] = row
			} else {
				uncertain[class] = true
			}
		}
	}
	var labels map[string]string
	var model weightMailModel
	if runtime := api.accounts.Runtime(session); runtime != nil {
		model = runtime.pinnedModel(round.term, batch)
	}
	notices := api.beginSelectionMail(session)
	defer notices.finish()
	checkedAt := time.Now().UTC().Format(time.RFC3339Nano)
	complete := true
	for class, pin := range app.Pinned {
		if pin <= 0 || uncertain[class] && records[class] == nil {
			complete = false
			continue
		}
		status, item, note := pinnedStatus(records[class], pin)
		if status == "" {
			complete = false
			continue
		}
		if item.Heading == "" {
			if labels == nil {
				labels = api.pinnedLabels(ctx, session, batch)
			}
			item.Heading = labels[class]
			if item.Heading == "" {
				item.Heading = "教学班 " + class
			}
		}
		row := records[class]
		for _, key := range []string{"class_number", "teacher"} {
			if text := academic.Text(row[key]); text != "" {
				item.Caption = mailCaption(item.Caption, text)
			}
		}
		count, countOK := mailMarketNumber(row["weight_participant_count"])
		capacity, capacityOK := mailMarketNumber(row["capacity"])
		title := item.Value
		item.Value = ""
		if points, ok := mailMarketNumber(row["devoted_weight"]); ok && points > 0 && row["confirmed_for_term"] != true {
			item.Value = fmt.Sprintf("当前已投 %.0f 点", points)
			if countOK && capacityOK {
				item.Highlight = model.estimate(points, count, capacity, nil)
			}
		}
		item.Class = class
		content := mailContent{Category: "固定权重提醒", Title: title, Subtitle: round.name, Deadline: "截止 " + shortMailTime(round.end), Checked: mailTime(checkedAt), Rows: []mailRow{item}, Note: note}
		message := content.render("[NEU 教务工具箱] 固定课程 · "+item.Heading+" · "+title, map[string]string{
			"batch_code": batch, "term_code": round.term, "class_id": class, "event": "pinned_weight",
			"pin": strconv.Itoa(pin), "status": status, "observation": "pinned/" + checkedAt,
		})
		payload, err := json.Marshal(message)
		if err != nil {
			return err
		}
		scope := fmt.Sprintf("pinned/%s/%s/%s/%d", round.term, batch, class, pin)
		var queued bool
		if strings.HasPrefix(status, "投权人数") {
			queued, err = api.database.ObserveMarketTransition(ctx, session, "course_selection", scope, "market/"+status, payload, 10*time.Minute)
		} else {
			queued, err = api.database.ObserveMailTransition(ctx, session, "course_selection", scope, status, payload)
		}
		if err != nil {
			return err
		}
		notices.queued = notices.queued || queued
	}
	if runtime := api.accounts.Runtime(session); runtime != nil && complete {
		runtime.pinnedChecks.Store(batch, time.Now())
	}
	return nil
}

func (api *API) pinnedLabels(ctx context.Context, session store.Session, batch string) map[string]string {
	labels := map[string]string{}
	_, archive, err := api.readJWXKArchive(ctx, session, batch)
	if err == nil {
		for _, row := range jwxkArchiveRows(archive["courses"]) {
			labels[academic.Text(row["class_id"])] = academic.Text(row["course_name"])
		}
	}
	return labels
}
