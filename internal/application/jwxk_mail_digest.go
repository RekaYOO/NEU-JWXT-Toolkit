package application

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/notifications"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

// 开放提醒属于轮次。排队期间任务可能被重建，按当前仍在运行的任务重新汇总。
func (api *API) currentRoundOpening(ctx context.Context, session store.Session, message *notifications.MailMessage) (bool, error) {
	batch := message.Context["batch_code"]
	round, now, err := api.taskRound(ctx, session, batch)
	if err != nil {
		return false, err
	}
	documents, err := api.database.ListDocuments(ctx, session, jwxkAutomationTaskNamespace)
	if err != nil {
		return false, err
	}
	var content mailContent
	for _, doc := range documents {
		var task academic.JWXKAutomationTask
		if doc.Deleted || json.Unmarshal(doc.Payload, &task) != nil || task.Batch != batch || task.Term != message.Context["term_code"] {
			continue
		}
		if task.Desired != "running" || (task.Status != "waiting" && task.Status != "running") || task.Execution["round_active"] != true || round.closedFor(&task, now) {
			continue
		}
		if content.Title == "" {
			content = newJWXKMailContent(task, "选课轮次已开放")
		}
		if task.Type == "weight_strategy" {
			task.JWXKSavedPlan = task.WeightPlan()
		}
		if task.Execution["stage_code"] == "confirm_notice" {
			content.Action = "请进入本轮阅读并确认须知，任务会在下次检查时继续。"
		}
		content.Rows = append(content.Rows, taskScopeRows(task)...)
	}
	if content.Title == "" {
		return false, nil
	}
	if content.Action != "" {
		content.Title = "本轮已开放，请先确认须知"
	} else {
		content.Note = "可在「自动任务」查看本轮进度。"
	}
	updated := content.render("[NEU 教务工具箱] "+content.Title, message.Context)
	message.Subject, message.Body, message.HTML, message.Selection = updated.Subject, updated.Body, updated.HTML, updated.Selection
	return message.Valid(), nil
}

func canCombineSelectionMail(message notifications.MailMessage) bool {
	event := message.Context["event"]
	return message.Selection != nil && message.Context["observation"] != "" && message.Context["batch_code"] != "" && event != "auth" && event != "round_report" &&
		(message.Context["class_id"] == "" || len(message.Selection.Rows) == 1)
}

func (api *API) combineSelectionMail(ctx context.Context, entry store.MailEntry, first notifications.MailMessage) ([]store.MailEntry, notifications.MailMessage, error) {
	entries := []store.MailEntry{entry}
	messages := []notifications.MailMessage{first}
	// 每一项独立复核有效性和重试次数，限制一次 SMTP 投递的正文大小。
	size := len(first.Body) + len(first.HTML)
	for i := 1; i < 64 && size < 800*1024; i++ {
		next, err := api.database.ClaimSelectionMail(ctx, entry.Session, time.Now(), first.Context["batch_code"], first.Context["term_code"], first.Context["observation"])
		if errors.Is(err, store.ErrMissing) {
			break
		}
		if err != nil {
			return entries, first, err
		}
		var message notifications.MailMessage
		valid := false
		if json.Unmarshal(next.Payload, &message) == nil {
			valid, err = api.mailEntryValid(ctx, next, &message)
			if valid && !canCombineSelectionMail(message) {
				err = errors.New("invalid selection observation")
			}
		}
		if err == nil && !valid {
			if err = api.database.DiscardMail(ctx, next.Session, next.Source, next.Dedupe); err == nil {
				continue
			}
		}
		entries = append(entries, next)
		if err != nil {
			return entries, first, err
		}
		size += len(message.Body) + len(message.HTML)
		messages = append(messages, message)
	}
	return entries, selectionDigest(messages), nil
}

// 先选出需要用户处理的主事件，再用同一教学班的竞争信息补齐它。
// 投递顺序由队列决定，标题、行顺序和行动建议不能依赖哪一条先出队。
func selectionDigest(messages []notifications.MailMessage) notifications.MailMessage {
	if len(messages) == 1 {
		return messages[0]
	}
	if messages[0].Context["event"] == "pinned_weight" {
		return pinnedSummary(messages)
	}
	events := make(map[string]*notifications.MailContent)
	var markets []notifications.MailMessage
	var reason string
	var watchingUpgrade bool
	for _, msg := range messages {
		watchingUpgrade = watchingUpgrade || msg.Context["stage"] == "watching_upgrade"
		if msg.Context["class_id"] != "" {
			markets = append(markets, msg)
		} else {
			events[msg.Context["event"]] = msg.Selection
			if msg.Context["reason"] != "" {
				reason = msg.Context["reason"]
			}
		}
	}
	var content mailContent
	for _, event := range []string{"weight_attention", "attention", "strategy", "round_end", "result", "overdue", "round_start"} {
		if source := events[event]; source != nil {
			content = mailContent(*source)
			content.Rows = slices.Clone(source.Rows)
			break
		}
	}
	opening := events["round_start"]
	attention := events["attention"] != nil || events["weight_attention"] != nil
	switch {
	case attention:
		if content.Action == "" {
			content.Action, content.Note = content.Note, ""
		}
		if opening != nil && reason != "" {
			content.Title = "选课轮次已开放，" + reason
			if opening.Action != "" && content.Action == opening.Action {
				content.Title = opening.Title
				content.Rows = slices.Clone(opening.Rows)
			}
		}
		if events["round_end"] != nil {
			content.Category = "任务结束 · 待核验"
		}
	case events["strategy"] != nil:
		content.Category = "投权回执"
		if len(markets) > 0 {
			content.Title = "投权已确认"
		}
	case events["result"] != nil && events["overdue"] != nil:
		// 超时模板已列出各组确认课程和缺口，并附最近一次未选中班的检查结果。
		content = mailContent(*events["overdue"])
		content.Rows = slices.DeleteFunc(slices.Clone(content.Rows), func(row mailRow) bool { return row.Role == "progress" })
		content.Title = "已选中部分课程"
		content.Category = "抢选 · 开放满 3 分钟"
		if watchingUpgrade {
			content.Note = events["result"].Note
		}
	}
	if opening != nil && !attention && len(events) > 1 {
		content.Category = "选课轮次已开放"
	}
	if len(markets) > 0 {
		addMarketSignals(&content, markets, opening != nil && len(events) == 1, events["overdue"] != nil)
	}
	subject := content.Title
	if events["result"] != nil && events["overdue"] != nil && !attention {
		subject += "，仍有目标待完成"
	}
	if events["strategy"] != nil && !attention && len(markets) > 0 {
		content.Title = "投权调整已确认"
	}
	return content.render("[NEU 教务工具箱] "+subject, messages[0].Context)
}

func pinnedSummary(messages []notifications.MailMessage) notifications.MailMessage {
	content := mailContent(*messages[0].Selection)
	content.Rows = nil
	issues, selected := 0, 0
	for _, msg := range messages {
		row := msg.Selection.Rows[0]
		row.Status = msg.Selection.Title
		status := msg.Context["status"]
		switch {
		case status == "missing":
			row.Status, row.Warning = "缺少志愿", true
		case strings.HasPrefix(status, "changed/"):
			row.Status, row.Warning = "投点有变化", true
		case strings.HasPrefix(status, "可选容量为零/"):
			row.Warning = true
		case status == "selected":
			selected++
		}
		if row.Warning {
			issues++
		}
		if msg.Repeated {
			row.Status, row.Warning = "人数反复跨线", true
		}
		content.Rows = append(content.Rows, row)
	}
	slices.SortFunc(content.Rows, func(a, b mailRow) int {
		if a.Warning != b.Warning {
			if a.Warning {
				return -1
			}
			return 1
		}
		return strings.Compare(a.Class, b.Class)
	})
	content.Note = "如需改投，请在「已选结果」调整点数或解除固定。"
	switch {
	case issues > 0:
		content.Title = fmt.Sprintf("%d 门固定课程需要核对", issues)
		content.Action = "请在「已选结果」核对志愿、实际投点和可用余额。"
		content.Note = "自动重算时会保留当前投点。"
	case selected == len(messages):
		content.Title = fmt.Sprintf("%d 门固定课程已选中", selected)
		content.Note = "学校名单已确认，可在「已选结果」查看。"
	case selected > 0:
		content.Title = fmt.Sprintf("已选中 %d 门，其余固定课程人数有变化", selected)
	default:
		content.Title = fmt.Sprintf("%d 门固定课程竞争情况有变化", len(messages))
	}
	return content.render("[NEU 教务工具箱] "+content.Title, messages[0].Context)
}

// 同一班的超额提醒已包含满员事实。开课风险与超额可能同时存在，必须保留两者。
func addMarketSignals(content *mailContent, markets []notifications.MailMessage, justOpening, overdue bool) {
	priority := map[string]int{"underfilled": 0, "over_capacity": 1, "capacity": 2, "vacancy": 3}
	slices.SortFunc(markets, func(a, b notifications.MailMessage) int {
		if diff := priority[a.Context["event"]] - priority[b.Context["event"]]; diff != 0 {
			return diff
		}
		return strings.Compare(a.Context["class_id"], b.Context["class_id"])
	})
	standalone := content.Title == ""
	if standalone {
		content.Category, content.Subtitle, content.Checked = "课程人数变化", markets[0].Selection.Subtitle, markets[0].Selection.Checked
		content.Deadline = markets[0].Selection.Deadline
	}
	index := make(map[string]int)
	for i, row := range content.Rows {
		if row.Class != "" {
			index[row.Class] = i
		}
	}
	seen := map[string]bool{}
	counts := map[string]int{}
	for _, msg := range markets {
		class, event := msg.Context["class_id"], msg.Context["event"]
		if event == "capacity" && seen[class] {
			continue
		}
		if event == "over_capacity" {
			seen[class] = true
		}
		row := msg.Selection.Rows[0]
		status := msg.Context["signal"]
		if updated := msg.Context["new_calculation"]; updated != "" {
			// 在途回执保留当次确认点数，下一次测算的行情单列并注明时刻。
			class += "/" + updated
			status = mailCaption("最新测算 "+mailTime(updated), status)
		}
		if msg.Repeated {
			status = "人数反复跨线 · " + status
		}
		if msg.Context["recovered"] == "true" {
			event = "recovered"
		}
		warning := event != "vacancy" && event != "recovered"
		if i, ok := index[class]; ok {
			previous := content.Rows[i]
			if previous.Role == "confirmed" {
				continue
			}
			if previous.Status != "" {
				status = mailCaption(previous.Status, status)
				warning = warning || previous.Warning
			} else if previous.Role == "checking" {
				previous.Status, previous.Warning = status, warning
				previous.Market = row.Market
				content.Rows[i] = previous
				counts[event]++
				continue
			}
			content.Rows[i] = row
		} else {
			index[class] = len(content.Rows)
			content.Rows = append(content.Rows, row)
		}
		i := index[class]
		content.Rows[i].Status = status
		content.Rows[i].Warning = warning
		counts[event]++
	}
	var changes []string
	for _, kind := range []struct{ event, label string }{
		{"underfilled", "有停开风险"}, {"over_capacity", "达到超额线"}, {"capacity", "达到容量"}, {"vacancy", "出现空位"}, {"recovered", "已回落"},
	} {
		if n := counts[kind.event]; n > 0 {
			changes = append(changes, fmt.Sprintf("%d 个班%s", n, kind.label))
		}
	}
	if len(changes) == 0 {
		return
	}
	change := strings.Join(changes, "，")
	if standalone || justOpening {
		content.Note = markets[0].Selection.Note
		if len(index) > 1 && counts["underfilled"] == 0 {
			switch {
			case markets[0].Context["calculation"] != "":
				content.Note = "请在「已选结果」核对实投点数，在「自动任务」查看下次重算。"
			case counts["vacancy"] > 0:
				content.Note = "有空位的班次仍需学校核验资格，请在「自动任务」查看选课进度。"
			}
		}
	}
	if standalone {
		content.Title = change
	} else if overdue && len(markets) > 1 {
		content.Summary = change
	} else if !overdue && content.Action == "" {
		content.Title += "，" + change
	}
	if counts["underfilled"] > 0 && !standalone {
		content.Action = mailCaption(content.Action, "截止前投注不足 10 人，请核对备选课程。")
	}
}
