package academic

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/campus"
)

func TestJWXKCatalogMergeAndLocalCategoryFilter(t *testing.T) {
	reads := 0
	requester := serviceRequestFunc(func(_ context.Context, input campus.ServiceRequest) ([]byte, error) {
		switch input.Path {
		case "/xsxk/web/now":
			return []byte(`{"code":200,"data":{"currentTime":1794800000000}}`), nil
		case "/xsxk/web/studentInfo", "/xsxk/elective/user":
			return []byte(`{"code":200,"data":{"student":{"electiveBatchList":[{"code":"round","name":"测试轮次","typeCode":"04","clazzTypeList":["FANKC","XGKC","ALLKC"]}]}}}`), nil
		case "/xsxk/elective/clazz/list":
			reads++
			var body map[string]any
			json.Unmarshal(input.JSON, &body)
			if body["teachingClassType"] == "ALLKC" || body["KCLB"] != nil {
				t.Fatal(body)
			}
			return []byte(`{"code":200,"data":{"total":1,"rows":[{"KCH":"CS1","KCM":"课程","KCLB":"专业方向类","tcList":[{"JXBID":"A","KRL":10,"YXRS":2,"QZXKRS":12},{"JXBID":"B","KRL":10,"YXRS":5}]}]}}`), nil
		}
		t.Fatal(input.Path)
		return nil, nil
	})
	result, err := SearchJWXKCatalog(context.Background(), requester, "direct", JWXKCatalogSearch{Batch: "round", Scope: "ALL", Page: 1, Size: 20, OnlineMode: "all", Filters: map[string]string{"KCLB": "专业方向课"}})
	if err != nil || reads != 2 || result["total"] != 1 {
		t.Fatal(result, err, reads)
	}
	groups := result["groups"].([]map[string]any)
	if len(groups) != 1 || groups[0]["class_count"] != 2 || len(jwxkStrings(groups[0]["source_tags"])) != 2 {
		t.Fatal(groups)
	}
	for _, course := range groups[0]["classes"].([]map[string]any) {
		if len(jwxkStrings(course["source_scopes"])) != 2 || course["full"] != false {
			t.Fatal(course)
		}
		if course["class_id"] == "A" && course["capacity"] != 8 {
			t.Fatal("capacity subtracted twice", course)
		}
	}
}

func TestCatalogTimeCheckFiltersBeforePagination(t *testing.T) {
	requester := serviceRequestFunc(func(_ context.Context, req campus.ServiceRequest) ([]byte, error) {
		switch req.Path {
		case "/xsxk/web/now":
			return []byte(`{"code":200,"data":{"currentTime":1794800000000}}`), nil
		case "/xsxk/elective/clazz/list":
			var body map[string]any
			json.Unmarshal(req.JSON, &body)
			if body["time_check"] != nil || body["occupied"] != nil || body["SFCT"] != nil || Number(body["pageNumber"]) != 1 || Number(body["pageSize"]) != 50 {
				t.Fatal(body)
			}
			return []byte(`{"code":200,"data":{"total":3,"rows":[
				{"KCH":"A","KCM":"时间重叠","tcList":[{"JXBID":"miss","SFCT":"0","SKSJ":[{"SKZCMC":"11周","SKXQ":6,"KSJC":3,"JSJC":4}]}]},
				{"KCH":"B","KCM":"同课程多班","tcList":[{"JXBID":"partial","SKSJ":[{"SKZCMC":"10周","SKXQ":6,"KSJC":5,"JSJC":6},{"SKZCMC":"11周","SKXQ":6,"KSJC":6,"JSJC":7}]},{"JXBID":"adjacent","SFCT":"1","SKSJ":[{"SKZCMC":"11周","SKXQ":6,"KSJC":7,"JSJC":8}]}]},
				{"KCH":"C","KCM":"其他周","tcList":[{"JXBID":"later","SKSJ":[{"SKZCMC":"12周","SKXQ":6,"KSJC":3,"JSJC":4}]}]}
			]}}`), nil
		default:
			return []byte(`{"code":200,"data":{"student":{"electiveBatchList":[{"code":"round","schoolTerm":"term","name":"测试","typeCode":"02","clazzTypeList":["FANKC"]}]}}}`), nil
		}
	})
	check := &JWXKCatalogTimeCheck{Term: "term", Occupied: []JWXKOccupiedMeeting{{Code: "LAB", Day: 6, Start: 3, End: 6, Weeks: []int{11}}}}
	input := JWXKCatalogSearch{Batch: "round", Scope: "FANKC", Page: 1, Size: 1, OnlineMode: "all", TimeCheck: check}
	for i, want := range []string{"adjacent", "later"} {
		input.Page = i + 1
		result, err := SearchJWXKCatalog(context.Background(), requester, "direct", input)
		if err != nil || result["total"] != 2 {
			t.Fatal(err, result)
		}
		classes := jwxkArchiveMeetings(jwxkArchiveMeetings(result["groups"])[0]["classes"])
		if len(classes) != 1 || classes[0]["class_id"] != want || classes[0]["conflict"] != (i == 0) {
			t.Fatal(classes)
		}
	}
	input.Filters = map[string]string{"SFCT": "0"}
	if input.Valid() {
		t.Fatal("official flag must not prefilter local checks")
	}
	input.Filters = nil
	check.Term = "different"
	if _, err := SearchJWXKCatalog(context.Background(), requester, "direct", input); err == nil {
		t.Fatal("changed semester accepted")
	}
}

func TestCatalogTimeCheckArchiveIncludesOnlyChosenExperiments(t *testing.T) {
	check := &JWXKCatalogTimeCheck{Term: "term", Occupied: []JWXKOccupiedMeeting{{Code: "LAB", Day: 6, Start: 3, End: 6, Weeks: []int{11}}}}
	input := JWXKCatalogSearch{Scope: "ALL", Page: 1, Size: 20, OnlineMode: "all", TimeCheck: check}
	var rows []map[string]any
	if err := json.Unmarshal([]byte(`[
		{"class_id":"lab","teaching_class_type":"FANKC","course_code":"lab","schedules":[{"weeks":[11],"weekday":6,"start_section":3,"end_section":4}]},
		{"class_id":"B","teaching_class_type":"FANKC","course_code":"B","schedules":[{"weeks":[11],"weekday":2,"start_section":1,"end_section":2}],"experiment_schedules":[{"schedule_id":"exp","weeks":[11],"weekday":6,"start_section":4,"end_section":5}]},
		{"class_id":"C","teaching_class_type":"FANKC","course_code":"C","schedules":[{"weeks":[],"week_text":"12周","weekday":2,"start_section":1,"end_section":2}]},
		{"class_id":"D","teaching_class_type":"FANKC","course_code":"D","schedules":[{"weeks":[11],"weekday":2,"start_section":1,"end_section":2,"parse_status":"mismatch"}]},
		{"class_id":"E","teaching_class_type":"FANKC","course_code":"E","schedules":[]}
	]`), &rows); err != nil {
		t.Fatal(err)
	}
	if result := QueryJWXKArchive(rows, input); result["total"] != 2 {
		t.Fatal(result)
	}
	check.Experiments = map[string][]string{"B": {"exp"}}
	if result := QueryJWXKArchive(rows, input); result["total"] != 1 || jwxkArchiveMeetings(result["groups"])[0]["course_code"] != "lab" {
		t.Fatal(result)
	}
}

func TestJWXKGroupsStableIdentityAndCounts(t *testing.T) {
	rows := []map[string]any{
		{"course_code": "CS1", "course_name": "课程", "capacity": 10, "selected_count": 2, "eligibility_status": "selectable", "teacher": "甲", "campus": "00"},
		{"course_code": "cs1", "course_name": "另一显示名", "capacity": 10, "selected_count": 10, "eligibility_status": "unknown", "full": true, "teacher": "乙", "campus": "01"},
	}
	groups := GroupJWXKCourses(rows)
	if len(groups) != 1 || groups[0]["selectable_count"] != 1 || groups[0]["eligibility_pending_count"] != 1 || groups[0]["available_count"] != 1 || len(jwxkStrings(groups[0]["campuses"])) != 2 {
		t.Fatal(groups)
	}
	if groups[0]["group_id"] != jwxkID("jwxk-course-", "cs1") || len(Text(groups[0]["group_id"])) != len("jwxk-course-")+20 {
		t.Fatal(groups)
	}
}

func TestJWXKCatalogMeetingAndOnlineFilters(t *testing.T) {
	course := map[string]any{"course_name": "在线式课程", "campus": "00", "schedules": []map[string]any{{"weekday": 2, "start_section": 3, "end_section": 4, "campus": "01"}}}
	input := JWXKCatalogSearch{OnlineMode: "online", Campus: "浑南校区", TimeSlot: &JWXKTimeSlot{Weekday: 2, Section: 4}}
	if !matchesJWXKCatalog(course, input) {
		t.Fatal("meeting campus not considered")
	}
	input.TimeSlot.Section = 5
	if matchesJWXKCatalog(course, input) {
		t.Fatal("nonoverlapping section included")
	}
	input.TimeSlot = nil
	input.OnlineMode = "offline"
	if matchesJWXKCatalog(course, input) {
		t.Fatal("online course in offline filter")
	}
}

func TestJWXKHalfTermBoundariesAndUnknownWeeks(t *testing.T) {
	for _, test := range []struct {
		name          string
		weeks         [][]int
		first, second bool
	}{
		{"ends in week nine", [][]int{{9}, {1, 3, 5}}, true, false},
		{"starts in week nine", [][]int{{12, 16}, {9}}, false, true},
		{"only week nine", [][]int{{9}}, true, true},
		{"split across break", [][]int{{1, 8}, {10, 14}}, false, false},
		{"partly unknown", [][]int{{1, 8}, {}}, false, false},
		{"not scheduled", nil, false, false},
	} {
		meetings := []map[string]any{}
		for _, weeks := range test.weeks {
			meetings = append(meetings, map[string]any{"weeks": weeks})
		}
		course := map[string]any{"schedules": meetings}
		encoded, _ := json.Marshal(course)
		var archived map[string]any
		if err := json.Unmarshal(encoded, &archived); err != nil {
			t.Fatal(err)
		}
		for _, row := range []map[string]any{course, archived} {
			for half, expected := range map[string]bool{"first_half": test.first, "second_half": test.second} {
				input := JWXKCatalogSearch{OnlineMode: "all", SpecialFilters: []string{half}}
				if matchesJWXKCatalog(row, input) != expected {
					t.Fatal(test.name, half, row)
				}
			}
		}
	}
}

func TestJWXKCatalogFiltersBeforeGroupingAndCreditPagination(t *testing.T) {
	rows := []map[string]any{}
	for index, credits := range []string{"2.5", "", "0", "10", "3"} {
		code := fmt.Sprintf("C%d", index)
		classes := []map[string]any{}
		for _, section := range []int{1, 3, 11} {
			classes = append(classes, map[string]any{
				"JXBID": fmt.Sprintf("%s-%d", code, section),
				"SKSJ":  []map[string]any{{"SKZCMC": "9-16周", "SKXQ": 1, "KSJC": section, "JSJC": section + 1}},
			})
		}
		row := map[string]any{"KCH": code, "KCM": code, "XF": credits, "KSLX": "02", "tcList": classes}
		if index == 4 {
			row["KSLX"] = "01"
		}
		rows = append(rows, row)
	}
	requester := serviceRequestFunc(func(_ context.Context, req campus.ServiceRequest) ([]byte, error) {
		switch req.Path {
		case "/xsxk/web/now":
			return []byte(`{"code":200,"data":{"currentTime":1794800000000}}`), nil
		case "/xsxk/elective/clazz/list":
			var body map[string]any
			json.Unmarshal(req.JSON, &body)
			if Number(body["pageNumber"]) != 1 || Number(body["pageSize"]) != 50 || body["credit_order"] != nil || body["special_filters"] != nil || body["exam_type"] != nil {
				t.Fatal(body)
			}
			return json.Marshal(map[string]any{"code": 200, "data": map[string]any{"total": len(rows), "rows": rows}})
		default:
			return []byte(`{"code":200,"data":{"student":{"electiveBatchList":[{"code":"round","name":"选课","typeCode":"02","clazzTypeList":["FANKC"]}]}}}`), nil
		}
	})
	input := JWXKCatalogSearch{Batch: "round", Scope: "FANKC", Size: 2, OnlineMode: "all", ExamType: "考查", SpecialFilters: []string{"second_half", "no_first", "no_twelfth"}}
	for order, want := range map[string][]string{"asc": {"C2", "C0", "C3", "C1"}, "desc": {"C3", "C0", "C2", "C1"}} {
		input.CreditOrder = order
		var saved []map[string]any
		for input.Page = 1; input.Page <= 2; input.Page++ {
			result, err := SearchJWXKCatalog(context.Background(), requester, "direct", input)
			if err != nil || result["total"] != 4 {
				t.Fatal(err, result)
			}
			groups := result["groups"].([]map[string]any)
			if len(groups) != 2 {
				t.Fatal(groups)
			}
			for i, group := range groups {
				if group["course_code"] != want[(input.Page-1)*2+i] || group["class_count"] != 1 {
					t.Fatal(order, input.Page, group)
				}
				saved = append(saved, group["classes"].([]map[string]any)...)
			}
		}
		input.Page = 1
		archived := QueryJWXKArchive(saved, input)
		if archived["total"] != 4 || archived["groups"].([]map[string]any)[0]["course_code"] != want[0] {
			t.Fatal(archived)
		}
	}
}

func TestJWXKCatalogFilterValidation(t *testing.T) {
	input := JWXKCatalogSearch{Batch: "r", Scope: "ALL", Page: 1, Size: 20, OnlineMode: "all", TimeSlot: &JWXKTimeSlot{Weekday: 7, Section: 12}}
	if !input.Valid() {
		t.Fatal("section 12 is valid")
	}
	input.TimeSlot.Section = 13
	if input.Valid() {
		t.Fatal("section 13 accepted")
	}
	input.TimeSlot = nil
	for _, filters := range []map[string]string{{"KSJC": "13"}, {"JSJC": "30"}, {"KSJC": "5", "JSJC": "4"}} {
		input.Filters = filters
		if input.Valid() {
			t.Fatal(filters)
		}
	}
	input.Filters = nil
	for _, filters := range [][]string{{"first_half", "second_half"}, {"unsupported"}} {
		input.SpecialFilters = filters
		if input.Valid() {
			t.Fatal(filters)
		}
	}
}

func TestJWXKCatalogScansBeforeLocalPagination(t *testing.T) {
	for _, oversized := range []bool{false, true} {
		reads := 0
		requester := serviceRequestFunc(func(_ context.Context, input campus.ServiceRequest) ([]byte, error) {
			if input.Path == "/xsxk/web/now" {
				return []byte(`{"code":200,"data":{"currentTime":1794800000000}}`), nil
			}
			if input.Path != "/xsxk/elective/clazz/list" {
				return []byte(`{"code":200,"data":{"student":{"electiveBatchList":[{"code":"round","name":"测试轮次","typeCode":"02","clazzTypeList":["FANKC"]}]}}}`), nil
			}
			reads++
			var body map[string]any
			json.Unmarshal(input.JSON, &body)
			if int(Number(body["pageNumber"])) != reads || Number(body["pageSize"]) != 50 {
				t.Fatal(body)
			}
			total, count := 51, 50
			if oversized {
				total = 3001
			} else if reads == 2 {
				count = 1
			}
			rows := []map[string]any{}
			for index := 0; index < count; index++ {
				name := "普通课程"
				if reads == 2 && index == 0 {
					name = "在线式课程"
				}
				rows = append(rows, map[string]any{"KCH": fmt.Sprintf("C%d-%d", reads, index), "JXBID": fmt.Sprintf("T%d-%d", reads, index), "KCM": name})
			}
			return json.Marshal(map[string]any{"code": 200, "data": map[string]any{"total": total, "rows": rows}})
		})
		result, err := SearchJWXKCatalog(context.Background(), requester, "direct", JWXKCatalogSearch{Batch: "round", Scope: "FANKC", Page: 1, Size: 1, OnlineMode: "online"})
		if oversized {
			if err == nil || result != nil || reads != 60 {
				t.Fatal("truncated catalog reported as complete", result, err, reads)
			}
		} else if err != nil || reads != 2 || result["total"] != 1 || len(result["groups"].([]map[string]any)) != 1 {
			t.Fatal(result, err, reads)
		}
	}
}
