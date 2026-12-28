package academic

import (
	"context"
	"net/url"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/campus"
)

// 结果可能在多个接口重复出现。原始轮次、当前名单和可退资格分别判定，
// 例如本轮允许跨轮退课，并不意味着那门课在本轮抢到或可以回收权重。
func ClassifyJWXKRecord(record map[string]any, mode, batch, term, feed string) {
	origin, semester := Text(record["record_batch_code"]), Text(record["record_term_code"])
	relation := "unknown"
	switch {
	case semester != "" && term != "" && semester != term:
		relation = "other_term"
	case origin != "" && batch != "":
		relation = "other"
		if origin == batch {
			relation = "current"
		}
	}
	sourceMode := Text(record["record_selection_type_code"])
	if relation == "current" {
		sourceMode = mode
	} else if sourceMode == "" && feed == "volunteered" && Number(record["devoted_weight"]) > 0 {
		sourceMode = "04"
	}
	record["record_batch_relation"], record["record_selection_type_code"] = relation, sourceMode
	record["selection_record_type"] = feed

	selected := feed == "selected"
	bid := feed == "volunteered"
	primary := mode == "02" && selected || mode == "04" && bid
	compatible := primary && (sourceMode == "" || sourceMode == mode)
	zeroCapacity := record["capacity"] != nil && Number(record["capacity"]) == 0
	count := record["selected_count"]
	if bid && record["weight_participant_count"] != nil {
		count = record["weight_participant_count"]
	}
	placeholder := zeroCapacity && count != nil && Number(count) == 0
	record["current_batch_record"] = compatible && !placeholder && relation != "other" && relation != "other_term"
	sameTerm := semester != "" && semester == term
	record["confirmed_for_term"] = selected && sameTerm && (record["selected"] == true || !placeholder && origin != "")

	// 只有学校逐行明确允许时才扩展到不同选课方式。抢选期间志愿接口也会镜像已选课。
	explicit := sameTerm && record["withdrawal_permitted"] == true && (mode == "02" || mode == "04")
	distinctBid := bid && sourceMode == "04" && Number(record["devoted_weight"]) > 0
	reason := ""
	switch {
	case relation == "other_term":
		reason = "记录属于其他学期"
	case placeholder:
		reason = "人数和容量均为 0，仅供查看"
	case record["withdrawal_disabled"] == true || record["official_operation_available"] != true:
		reason = "学校未开放该课程退选"
	case !compatible && !(explicit && (selected || distinctBid)):
		reason = "学校未在本轮开放此记录的操作"
		// 查看轮次未注明跨轮权限时，可回到仍开放的原轮次单独核验调权资格。
		if sameTerm && relation == "other" && distinctBid {
			record["check_original_bid"] = true
		}
	}
	record["operation_allowed"], record["operation_block_reason"] = reason == "", reason
}

// 方案内志愿的教学班可能在 tcList 中。只在服务端保留原始操作材料。
func jwxkResultRows(data any) ([]map[string]any, error) {
	// 只有显式列表能用于核验课程是否消失。嵌套的 tcList 仍是可选字段。
	if _, ok := data.([]any); !ok {
		return nil, &campus.Error{Code: "UPSTREAM_RESPONSE_INVALID", Message: "学校未返回有效的选课结果列表"}
	}
	rows, err := reportRows(data)
	if err != nil {
		return nil, err
	}
	classes := make([]map[string]any, 0, len(rows))
	for _, row := range rows {
		children, err := reportRows(row["tcList"])
		if err != nil {
			return nil, err
		}
		if len(children) == 0 {
			classes = append(classes, row)
			continue
		}
		for _, child := range children {
			classes = append(classes, jwxkClassFields(child, row))
		}
	}
	return classes, nil
}

func jwxkHasRemovalMaterial(row map[string]any) bool {
	return Text(row["secretVal"]) != "" && selectionMutationScope(Text(row["teachingClassType"])) &&
		Text(row["KCH"]) != "" && jwxkBatchCode.MatchString(firstText(row["JXBID"], row["KXH"]))
}

func jwxkResultCourse(row map[string]any, types map[string]jwxkRecordBatch, batch, term, feed, source string) map[string]any {
	course := normalizeJWXKClass(row, nil)
	origin := types[Text(course["record_batch_code"])]
	if Text(course["record_term_code"]) == "" || origin.term != "" && origin.term != term {
		course["record_term_code"] = origin.term
	}
	course["selection_source"] = source
	course["official_operation_available"] = source != "" && jwxkHasRemovalMaterial(row)
	permission := Text(row["SFKT"])
	course["withdrawal_permitted"] = permission == "1"
	course["withdrawal_disabled"] = permission != "" && permission != "1" || course["official_operation_available"] != true
	course["record_selection_type_code"] = origin.mode
	ClassifyJWXKRecord(course, types[batch].mode, batch, term, feed)
	if feed == "volunteered" && (course["current_batch_record"] == true || course["record_selection_type_code"] == "04") {
		ApplyJWXKMarket([]map[string]any{course}, "04")
	}
	return course
}

func FetchJWXKSelected(ctx context.Context, requester ServiceRequester, mode, batchCode string) (map[string]any, error) {
	return fetchJWXKResults(ctx, requester, mode, batchCode, false)
}

// 普通抢选只依赖本轮已选课。权重志愿与退课记录由完整结果页另行读取。
func FetchJWXKGrabResults(ctx context.Context, requester ServiceRequester, mode, batchCode string) (map[string]any, error) {
	return fetchJWXKResults(ctx, requester, mode, batchCode, true)
}

// LoadSelected 在账号锁内为一次抢选预检同时取得激活轮次与最新名单。
func (grab *GrabCheck) LoadSelected(ctx context.Context, requester ServiceRequester, mode string) error {
	var err error
	grab.Selected, grab.activeBatch, err = fetchJWXKResultsAndBatch(ctx, requester, mode, Text(grab.Batch["code"]), true)
	return err
}

func fetchJWXKResults(ctx context.Context, requester ServiceRequester, mode, batchCode string, grabOnly bool) (map[string]any, error) {
	result, _, err := fetchJWXKResultsAndBatch(ctx, requester, mode, batchCode, grabOnly)
	return result, err
}

type jwxkResultFeed struct{ name, target, source, path string }

var jwxkResultFeeds = []jwxkResultFeed{
	{"selected", "selected", "yxkcyx", "/xsxk/elective/select"},
	{"volunteered", "volunteered", "fakcyx", "/xsxk/volunteer/select"},
	{"general_volunteered", "volunteered", "xgxkyx", "/xsxk/volunteer/xgxk/select"},
	{"withdrawal", "withdrawal", "", "/xsxk/elective/neu/deselect"},
}

func (feed jwxkResultFeed) rows(ctx context.Context, requester ServiceRequester, mode string) ([]map[string]any, error) {
	payload, err := requester.RequestService(ctx, campus.ServiceRequest{Service: "jwxk", Mode: mode, Method: "POST", Path: feed.path, Form: url.Values{}, PreserveSessionOnAuth: true})
	if err != nil {
		return nil, err
	}
	decoded, err := jwxkPayload(payload)
	if err != nil {
		return nil, err
	}
	return jwxkResultRows(decoded["data"])
}

func fetchJWXKResultsAndBatch(ctx context.Context, requester ServiceRequester, mode, batchCode string, grabOnly bool) (map[string]any, map[string]any, error) {
	if !jwxkBatchCode.MatchString(batchCode) {
		return nil, nil, &campus.Error{Code: "INVALID_REQUEST", Message: "选课轮次无效"}
	}
	feeds := jwxkResultFeeds
	if grabOnly {
		feeds = feeds[:1]
	}
	for refresh := false; ; refresh = true {
		batch, types, err := activateJWXKBatchWithTypes(ctx, requester, mode, batchCode, refresh)
		if err != nil {
			return nil, nil, err
		}
		result, err := readJWXKResultFeeds(ctx, requester, mode, batchCode, batch, types, feeds)
		if refresh || !jwxkReadNeedsBatch(ctx, err) {
			return result, batch, err
		}
	}
}

// 只有全部来源都拒绝会话才允许整体续接。部分开放的轮次保留可用名单及缺失标记。
func readJWXKResultFeeds(ctx context.Context, requester ServiceRequester, mode, batchCode string, batch map[string]any, types map[string]jwxkRecordBatch, feeds []jwxkResultFeed) (map[string]any, error) {
	result := map[string]any{"selected": []map[string]any{}, "volunteered": []map[string]any{}, "withdrawal": []map[string]any{}}
	failed := []string{}
	var firstError error
	for _, feed := range feeds {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		rows, fetchError := feed.rows(ctx, requester, mode)
		if fetchError != nil {
			if firstError == nil || jwxkReadNeedsBatch(ctx, firstError) {
				firstError = fetchError
			}
			failed = append(failed, feed.name)
			continue
		}
		for _, row := range rows {
			course := jwxkResultCourse(row, types, batchCode, Text(batch["schoolTerm"]), feed.target, feed.source)
			result[feed.target] = append(result[feed.target].([]map[string]any), course)
		}
	}
	if len(failed) == len(feeds) {
		return nil, firstError
	}
	result["complete"], result["unavailable_feeds"] = len(failed) == 0, failed
	result["selection_type_code"], result["term_code"] = Text(batch["typeCode"]), Text(batch["schoolTerm"])
	return result, nil
}

func EnrichJWXKSelected(result map[string]any, live map[string]map[string]any) {
	fields := []string{"total_capacity", "capacity", "selected_count", "first_choice_count", "weight_participant_count", "market_participant_count", "market_participant_label", "market_capacity_label", "full", "location", "campus", "campus_name", "teacher", "teaching_class_type", "course_nature", "course_category", "normalized_course_category", "general_elective_category", "general_elective_category_code"}
	for _, feed := range []string{"selected", "volunteered", "withdrawal"} {
		for _, course := range result[feed].([]map[string]any) {
			if course["current_batch_record"] != true {
				continue
			}
			if current := live[Text(course["class_id"])]; current != nil && current["course_code"] == course["course_code"] {
				if Text(course["exam_type"]) == "" && Text(current["exam_type"]) != "" {
					course["exam_type"], course["exam_type_code"] = current["exam_type"], current["exam_type_code"]
				}
				if schedules, _ := current["schedules"].([]map[string]any); len(schedules) > 0 {
					course["schedules"] = schedules
				}
				if categories, _ := current["course_categories"].([]string); len(categories) > 0 {
					course["course_categories"] = categories
				}
				for _, field := range fields {
					if value := current[field]; value != nil && value != "" {
						course[field] = value
					}
				}
			}
		}
	}
}
