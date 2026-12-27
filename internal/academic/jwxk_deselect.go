package academic

import (
	"context"
	"net/url"
	"strings"
	"time"
)

type JWXKDeselect struct {
	Batch       string `json:"batch_code"`
	Class       string `json:"class_id"`
	Source      string `json:"selection_source"`
	ConfirmRisk bool   `json:"confirm_risk"`
	// 新版手动确认携带原始批次，空字符串表示学校未注明。旧版请求省略此字段。
	RecordBatch  *string `json:"record_batch_code,omitempty"`
	CourseCode   string  `json:"course_code,omitempty"`
	RecordWeight *int    `json:"devoted_weight,omitempty"`
	// 任务换优时只允许退掉原轮次中已确认的课程。
	ExpectedWeight *int      `json:"-"`
	ExpectedCourse string    `json:"-"`
	ExpectedTerm   string    `json:"-"`
	Deadline       time.Time `json:"-"`
}

func (input JWXKDeselect) Valid() bool {
	return jwxkBatchCode.MatchString(input.Batch) && jwxkBatchCode.MatchString(input.Class) &&
		(input.RecordBatch == nil || *input.RecordBatch == "" || jwxkBatchCode.MatchString(*input.RecordBatch)) &&
		(input.Source == "" || input.Source == "yxkcyx" || input.Source == "fakcyx" || input.Source == "xgxkyx")
}

// 从不同工作台操作同一条记录时，共用原轮次的提交记录和固定点数。
func (input JWXKDeselect) OwnerBatch() string {
	if input.RecordBatch != nil && *input.RecordBatch != "" {
		return *input.RecordBatch
	}
	return input.Batch
}

type PreparedJWXKDeselection struct {
	mutation   PreparedJWXKSelection
	course     string
	LegacyGrab bool
}

func (prepared PreparedJWXKDeselection) Term() string   { return prepared.mutation.term }
func (prepared PreparedJWXKDeselection) Course() string { return prepared.course }
func (prepared PreparedJWXKDeselection) IsBid() bool {
	return prepared.mutation.form.Get("source") != "yxkcyx"
}

func PrepareJWXKDeselection(ctx context.Context, requester ServiceRequester, mode string, input JWXKDeselect) (PreparedJWXKDeselection, error) {
	empty := PreparedJWXKDeselection{}
	if !input.Valid() {
		return empty, selectionPreflightError("退课参数无效")
	}
	batch, deadline, err := jwxkWriteWindow(ctx, requester, mode, input.Batch)
	if err != nil {
		return empty, err
	}
	if !input.Deadline.IsZero() && input.Deadline.Before(deadline) {
		deadline = input.Deadline
	}
	selectionMode := Text(batch["selection_type_code"])
	if selectionMode != "02" && selectionMode != "04" {
		return empty, selectionPreflightError("该轮次的退课模式尚未确认")
	}
	activated, types, err := activateJWXKBatchWithTypes(ctx, requester, mode, input.Batch, false)
	if err != nil {
		return empty, err
	}
	if Text(activated["typeCode"]) != selectionMode || Text(activated["schoolTerm"]) != Text(batch["term_code"]) {
		return empty, selectionPreflightError("轮次信息已变化，请重新核验")
	}
	primary := "selected"
	if selectionMode == "04" {
		primary = "volunteered"
	}
	row, feed, err := input.removalRow(ctx, requester, mode, primary)
	if err != nil {
		return empty, err
	}
	if !jwxkHasRemovalMaterial(row) {
		return empty, selectionPreflightError("已选教学班缺少可核验的退课材料")
	}
	course := jwxkResultCourse(row, types, input.Batch, Text(batch["term_code"]), feed.target, feed.source)
	origin := Text(course["record_batch_code"])
	batchChanged := input.RecordBatch != nil && *input.RecordBatch != origin
	courseChanged := input.CourseCode != "" && !strings.EqualFold(input.CourseCode, Text(course["course_code"]))
	if batchChanged || courseChanged {
		return empty, selectionPreflightError("退选课程或原轮次已变化，请刷新后重新确认")
	}
	if course["current_batch_record"] != true {
		if input.ExpectedCourse != "" || input.ExpectedWeight != nil {
			return empty, selectionPreflightError("自动操作只能使用本轮的原始记录")
		}
		crossMode := feed.target != primary || types[origin].mode != "" && types[origin].mode != selectionMode
		if crossMode && (input.Source == "" || input.RecordBatch == nil || input.CourseCode == "" || !input.ConfirmRisk || feed.target == "volunteered" && input.RecordWeight == nil) {
			return empty, selectionPreflightError("请在已选结果中重新确认跨方式退选的原始记录")
		}
	}
	expectedWeight := input.RecordWeight
	if input.ExpectedWeight != nil {
		expectedWeight = input.ExpectedWeight
	}
	if expectedWeight != nil {
		weight, ok := jwxkWeightNumber(course["devoted_weight"])
		if !ok || weight != *expectedWeight {
			return empty, selectionPreflightError("原志愿的投权已变更，请刷新后重新核对")
		}
	}
	if input.ExpectedCourse != "" {
		term := Text(course["record_term_code"])
		if !strings.EqualFold(Text(row["KCH"]), input.ExpectedCourse) || input.ExpectedTerm != Text(batch["term_code"]) || term != "" && term != input.ExpectedTerm || origin != "" && origin != input.Batch {
			return empty, selectionPreflightError("待退课程的课号、轮次或学期发生变化，停止退选")
		}
	}
	if course["operation_allowed"] != true {
		return empty, selectionPreflightError(Text(course["operation_block_reason"]))
	}
	form := url.Values{"clazzType": {Text(row["teachingClassType"])}, "clazzId": {input.Class}, "secretVal": {Text(row["secretVal"])}, "source": {feed.source}}
	if origin != "" && origin != input.Batch {
		form.Set("crossBatch", "1")
	}
	return PreparedJWXKDeselection{
		mutation: PreparedJWXKSelection{path: "/xsxk/elective/neu/clazz/del", form: form, term: Text(batch["term_code"]), deadline: deadline},
		course:   Text(row["KCH"]), LegacyGrab: isLegacyGrabResult(course, selectionMode),
	}, nil
}

// 旧请求省略来源时仍只查询本轮主名单。新请求必须精确匹配确认过的来源。
func (input JWXKDeselect) removalRow(ctx context.Context, requester ServiceRequester, mode, primary string) (map[string]any, jwxkResultFeed, error) {
	var match map[string]any
	var source jwxkResultFeed
	for _, feed := range jwxkResultFeeds {
		if feed.source == "" {
			continue
		}
		wanted := feed.source == input.Source || input.Source == "" && feed.target == primary
		// 先核对跨轮志愿是否只是已录取课程的副本。
		checkMirror := feed.target == "selected" && (primary == "selected" || input.OwnerBatch() != input.Batch)
		if !wanted && !checkMirror {
			continue
		}
		rows, err := feed.rows(ctx, requester, mode)
		if err != nil {
			return nil, source, err
		}
		for _, row := range rows {
			if firstText(row["JXBID"], row["KXH"]) != input.Class {
				continue
			}
			if !wanted || match != nil {
				return nil, source, selectionPreflightError("该教学班存在重复记录或已形成选课结果，请刷新核验")
			}
			match, source = row, feed
		}
	}
	if match == nil {
		return nil, source, selectionPreflightError("已选教学班已变化，请刷新官方结果后重试")
	}
	return match, source, nil
}

func SendJWXKDeselection(ctx context.Context, requester ServiceRequester, mode string, prepared PreparedJWXKDeselection, confirmRisk bool) JWXKMutationResult {
	return sendJWXKMutation(ctx, requester, mode, prepared.mutation, confirmRisk)
}

func VerifyJWXKDeselection(ctx context.Context, requester ServiceRequester, mode string, input JWXKDeselect) (bool, string, error) {
	selected, err := FetchJWXKSelected(ctx, requester, mode, input.Batch)
	if err != nil {
		return false, "", err
	}
	return input.VerifiedBy(selected), Text(selected["term_code"]), nil
}

// VerifiedBy 复用已选页刚读取的同一轮次名单，核验结果不明的退课。
func (input JWXKDeselect) VerifiedBy(selected map[string]any) bool {
	term := Text(selected["term_code"])
	selectionMode := Text(selected["selection_type_code"])
	if selectionMode != "02" && selectionMode != "04" {
		return false
	}
	if input.ExpectedTerm != "" && term != input.ExpectedTerm {
		return false
	}
	// 跨轮或跨方式操作需要同时排除已选和志愿镜像。退课历史不参与缺席判定。
	cross := input.OwnerBatch() != input.Batch || input.Source == "" || (input.Source == "yxkcyx") != (selectionMode == "02")
	for _, failure := range selected["unavailable_feeds"].([]string) {
		if failure == "withdrawal" {
			continue
		}
		missingSource := failure == "selected" && input.Source == "yxkcyx" || failure != "selected" && input.Source != "yxkcyx"
		if cross || missingSource {
			return false
		}
	}
	for _, resultFeed := range []string{"selected", "volunteered"} {
		for _, course := range selected[resultFeed].([]map[string]any) {
			if Text(course["class_id"]) == input.Class {
				return false
			}
		}
	}
	return true
}
