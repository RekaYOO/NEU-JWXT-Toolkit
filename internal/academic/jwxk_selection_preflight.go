package academic

import (
	"context"
	"encoding/json"
	"net/url"
	"strings"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/campus"
)

type JWXKSelect struct {
	Batch             string `json:"batch_code"`
	Scope             string `json:"teaching_class_type"`
	Class             string `json:"class_id"`
	Course            string `json:"course_code"`
	Weight            *int   `json:"weight"`
	ConfirmRisk       bool   `json:"confirm_risk"`
	PreflightVerified bool   `json:"preflight_verified"`
}

func (input JWXKSelect) Valid() bool {
	return (JWXKDetail{Batch: input.Batch, Scope: input.Scope, Class: input.Class, Course: input.Course}).Valid() && selectionMutationScope(input.Scope) && (input.Weight == nil || *input.Weight >= 5 && *input.Weight <= 150)
}

type PreparedJWXKSelection struct {
	path     string
	form     url.Values
	term     string
	deadline time.Time
}

// 仅在本次检查持有轮次和已选结果。对外只记录人数，不保存提交材料。
type GrabCheck struct {
	Batch, Selected map[string]any
	Deadline        time.Time
	Capacity, Count any
	Blocked         *JWXKMutationResult
	activeBatch     map[string]any
}

func (prepared PreparedJWXKSelection) Term() string { return prepared.term }

func selectionPreflightError(message string) error {
	return &campus.Error{Code: "JWXK_PREFLIGHT_FAILED", Message: message}
}

func selectionMutationScope(scope string) bool {
	return jwxkScopeCode.MatchString(scope) && scope != "ALL" && scope != "ROUND" && scope != "ALLKC"
}

func findJWXKSelectionMaterial(ctx context.Context, requester ServiceRequester, mode string, input JWXKSelect, menus []map[string]string, grab *GrabCheck) (map[string]any, string, error) {
	scopes := []string{input.Scope}
	for _, menu := range menus {
		if selectionMutationScope(menu["code"]) {
			scopes = append(scopes, menu["code"])
		}
	}
	for _, scope := range uniqueJWXK(scopes) {
		var active map[string]any
		if grab != nil && grab.activeBatch != nil {
			// 仅首个查询范围复用刚刚读取已选名单的轮次激活结果。
			active, grab.activeBatch = grab.activeBatch, nil
		} else {
			var err error
			active, err = activateJWXKBatch(ctx, requester, mode, input.Batch, false)
			if err != nil {
				return nil, "", err
			}
		}
		if grab != nil && (Text(active["typeCode"]) != "02" || Text(active["schoolTerm"]) != Text(grab.Batch["term_code"]) || Text(active["canSelect"]) != "1") {
			return nil, "", selectionPreflightError("学校轮次或可选资格发生变化")
		}
		body, _ := json.Marshal(map[string]any{"teachingClassType": scope, "pageNumber": 1, "pageSize": 50, "orderBy": "", "KEY": input.Course})
		payload, err := requester.RequestService(ctx, campus.ServiceRequest{Service: "jwxk", Mode: mode, Method: "POST", Path: "/xsxk/elective/clazz/list", JSON: body, BatchID: input.Batch})
		if err != nil {
			return nil, "", err
		}
		decoded, err := jwxkPayload(payload)
		if err != nil {
			return nil, "", err
		}
		data := Object(decoded["data"])
		if _, ok := data["rows"].([]any); !ok {
			return nil, "", selectionPreflightError("学校未返回有效的教学班列表")
		}
		rows, err := reportRows(data["rows"])
		if err != nil {
			return nil, "", err
		}
		for _, parent := range rows {
			children, err := reportRows(parent["tcList"])
			if err != nil {
				return nil, "", err
			}
			if len(children) == 0 {
				children = []map[string]any{parent}
			}
			for _, child := range children {
				row := jwxkClassFields(child, parent)
				if firstText(row["JXBID"], row["KXH"]) != input.Class || !strings.EqualFold(Text(row["KCH"]), input.Course) {
					continue
				}
				if grab != nil {
					live := normalizeJWXKClass(child, parent)
					grab.Capacity, grab.Count = live["capacity"], live["selected_count"]
					if live["full"] == true {
						grab.Blocked = &JWXKMutationResult{State: "not_sent", Failure: "FULL", Message: "学校显示该教学班已满"}
						return nil, "", nil
					}
				}
				if Text(row["secretVal"]) == "" {
					continue
				}
				mutationScope := firstText(row["teachingClassType"], row["clazzType"])
				if !selectionMutationScope(mutationScope) && selectionMutationScope(scope) {
					mutationScope = scope
				}
				if selectionMutationScope(mutationScope) {
					return row, mutationScope, nil
				}
			}
		}
	}
	return nil, "", selectionPreflightError("无法确认教学班的真实投选类型或操作材料，请刷新目录")
}

// 使用实际发出操作的轮次计算最后可发送时刻。跨轮退课不要求原轮次仍能选课。
func jwxkWriteWindow(ctx context.Context, requester ServiceRequester, mode, code string) (map[string]any, time.Time, error) {
	contextData, sampledAt, err := FetchJWXKTimedContext(ctx, requester, mode)
	if err != nil {
		return nil, time.Time{}, err
	}
	for _, batch := range contextData["batches"].([]map[string]any) {
		if batch["code"] != code {
			continue
		}
		if batch["can_enter"] != true {
			return nil, time.Time{}, selectionPreflightError("当前账号不能在该轮次提交，请核验轮次资格和开放时间")
		}
		if batch["need_confirm"] == true && batch["confirmed"] != true {
			return nil, time.Time{}, selectionPreflightError("请先阅读并确认轮次须知")
		}
		end, err := ParseJWXKTaskTime(Text(batch["end_time"]))
		schoolNow := time.UnixMilli(int64(Number(contextData["official_time"])))
		deadline := sampledAt.Add(end.Sub(schoolNow))
		if err != nil || !time.Now().Before(deadline) {
			return nil, time.Time{}, selectionPreflightError("该轮次已截止，请刷新轮次状态")
		}
		return batch, deadline, nil
	}
	return nil, time.Time{}, selectionPreflightError("当前账号没有该轮次")
}

func CheckJWXKWeightWindow(ctx context.Context, requester ServiceRequester, mode, code, term string) error {
	batch, _, err := jwxkWriteWindow(ctx, requester, mode, code)
	if err != nil {
		return err
	}
	if batch["selection_type_code"] != "04" || batch["term_code"] != term {
		return selectionPreflightError("原投权轮次或学期发生变化，请刷新后核对")
	}
	return nil
}

func PrepareJWXKSelection(ctx context.Context, requester ServiceRequester, mode string, input JWXKSelect) (PreparedJWXKSelection, error) {
	if !input.Valid() {
		return PreparedJWXKSelection{}, selectionPreflightError("选课参数无效")
	}
	batch, deadline, err := jwxkWriteWindow(ctx, requester, mode, input.Batch)
	if err != nil {
		return PreparedJWXKSelection{}, err
	}
	prepared, err := prepareJWXKSelection(ctx, requester, mode, input, batch, nil, nil)
	prepared.deadline = deadline
	return prepared, err
}

func (grab *GrabCheck) Prepare(ctx context.Context, requester ServiceRequester, mode string, input JWXKSelect) (PreparedJWXKSelection, error) {
	if !input.Valid() || grab.Batch["code"] != input.Batch || grab.Batch["selection_type_code"] != "02" || grab.Selected == nil || grab.Deadline.IsZero() {
		return PreparedJWXKSelection{}, selectionPreflightError("抢选轮次或候选参数无效")
	}
	return prepareJWXKSelection(ctx, requester, mode, input, grab.Batch, grab, nil)
}

// ProbeUpgrade 只核验目标，允许原班与目标同课号。退选确认后必须重新取得提交材料。
func (grab *GrabCheck) ProbeUpgrade(ctx context.Context, requester ServiceRequester, mode string, input JWXKSelect, from string) error {
	if !input.Valid() || input.Class == from || grab.Selected == nil || grab.Deadline.IsZero() || grab.Batch["code"] != input.Batch || grab.Batch["selection_type_code"] != "02" {
		return selectionPreflightError("换课目标或轮次无效")
	}
	_, err := prepareJWXKSelection(ctx, requester, mode, input, grab.Batch, grab, &from)
	return err
}

func prepareJWXKSelection(ctx context.Context, requester ServiceRequester, mode string, input JWXKSelect, batch map[string]any, grab *GrabCheck, replaceClass *string) (PreparedJWXKSelection, error) {
	empty := PreparedJWXKSelection{}
	if batch == nil || batch["account_selectable"] != true || batch["state"] != "active" {
		return empty, selectionPreflightError("当前账号不能在该轮次提交，请核验轮次资格和开放时间")
	}
	if batch["need_confirm"] == true && batch["confirmed"] != true {
		return empty, selectionPreflightError("请先阅读并确认轮次须知")
	}
	selectionMode := Text(batch["selection_type_code"])
	if selectionMode != "02" && selectionMode != "04" {
		return empty, selectionPreflightError("该轮次的提交模式尚未确认")
	}
	if selectionMode == "04" {
		if input.Weight == nil {
			return empty, selectionPreflightError("权重轮次必须填写投注权重")
		}
		budget, err := FetchJWXKWeightBudget(ctx, requester, mode, input.Batch)
		if err != nil {
			return empty, err
		}
		if *input.Weight < int(Number(budget["minimum"])) || *input.Weight%int(Number(budget["step"])) != 0 || *input.Weight > int(Number(budget["remaining"])) {
			return empty, selectionPreflightError("投入权重不符合学校最低值、步长或余额要求")
		}
	} else if input.Weight != nil {
		return empty, selectionPreflightError("抢选轮次不接受权重参数")
	}
	var selected map[string]any
	if grab != nil {
		selected = grab.Selected
	} else {
		var err error
		selected, err = fetchJWXKResults(ctx, requester, mode, input.Batch, selectionMode == "02")
		if err != nil {
			return empty, err
		}
	}
	if Text(selected["selection_type_code"]) != selectionMode || Text(selected["term_code"]) != Text(batch["term_code"]) {
		return empty, selectionPreflightError("轮次类型或学期已变化，请刷新后重新核验")
	}
	for _, failed := range selected["unavailable_feeds"].([]string) {
		if failed == "selected" || selectionMode == "04" && (failed == "volunteered" || failed == "general_volunteered") {
			return empty, selectionPreflightError("当前轮次已选结果未完整读取，暂时不能核验重复课程")
		}
	}
	for _, source := range []string{"selected", "volunteered"} {
		rows, _ := selected[source].([]map[string]any)
		for _, course := range rows {
			if replaceClass != nil && *replaceClass != "" && Text(course["class_id"]) == *replaceClass {
				continue
			}
			if (course["current_batch_record"] == true || course["confirmed_for_term"] == true) && strings.EqualFold(Text(course["course_code"]), input.Course) {
				if grab != nil && course["current_batch_record"] != true {
					grab.Blocked = &JWXKMutationResult{State: "not_sent", Failure: "UNAVAILABLE", Message: "本学期已有这门课，跳过重复抢选"}
					return empty, nil
				}
				return empty, selectionPreflightError("当前已选结果中存在同课程代码，不能重复选择")
			}
		}
	}
	row, scope, err := findJWXKSelectionMaterial(ctx, requester, mode, input, batch["menus"].([]map[string]string), grab)
	if err != nil || grab != nil && grab.Blocked != nil {
		return empty, err
	}
	if replaceClass != nil && (grab.Capacity == nil || grab.Count == nil || Number(grab.Count) < 0 || Number(grab.Capacity) <= Number(grab.Count) || Text(row["SFXZXK"]) == "1" || Text(row["SFYX"]) == "1") {
		return empty, selectionPreflightError("目标余量或资格不明确，保留已选课程")
	}
	if Text(row["hasTest"]) == "1" {
		return empty, selectionPreflightError("该课程要求同时选择实验班，请使用实验班选择流程")
	}
	payload, err := requester.RequestService(ctx, campus.ServiceRequest{Service: "jwxk", Mode: mode, Method: "POST", Path: "/xsxk/elective/check", BatchID: input.Batch, Form: url.Values{"clazzId": {input.Class}, "secretVal": {Text(row["secretVal"])}}})
	if err != nil {
		return empty, err
	}
	decoded, err := Decode(payload)
	if err != nil {
		return empty, err
	}
	eligibility := ParseJWXKEligibility(decoded, input.Class)
	if grab != nil && eligibility["status"] == "unavailable" {
		reason := Text(eligibility["reason"])
		failure := classifyJWXKMutation("", reason)
		// 此处学校已明确回答“不可选”，与提交后只提及冲突、没有明确拒绝的回执不同。
		if failure == "UNKNOWN" && strings.Contains(reason, "时间冲突") {
			failure = "TIME_CONFLICT"
		}
		if failure == "UNKNOWN" && reason == "当前轮次不可选择该教学班" {
			failure = "UNAVAILABLE"
		}
		grab.Blocked = &JWXKMutationResult{State: "not_sent", Failure: failure, Message: reason}
		return empty, nil
	}
	if eligibility["status"] != "selectable" {
		return empty, selectionPreflightError(firstText(eligibility["reason"], "学校未明确确认该教学班可选"))
	}
	if replaceClass != nil {
		return empty, nil
	}
	form := url.Values{"clazzType": {scope}, "clazzId": {input.Class}, "secretVal": {Text(row["secretVal"])}, "batchId": {input.Batch}, "needBook": {""}}
	path := "/xsxk/elective/clazz/add"
	if selectionMode == "04" {
		form.Set("weight", Text(*input.Weight))
		path = "/xsxk/elective/neu/clazz/weightAdd"
	}
	prepared := PreparedJWXKSelection{path: path, form: form, term: Text(batch["term_code"])}
	if grab != nil {
		prepared.deadline = grab.Deadline
	}
	return prepared, nil
}
