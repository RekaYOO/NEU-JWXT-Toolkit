package academic

import (
	"context"
	"net/url"
	"reflect"
	"strings"
	"testing"
)

func TestWeeksPreserveParityExclusionsAndIgnoreMixedNumbers(t *testing.T) {
	for _, fixture := range []struct {
		value  string
		strict bool
		want   []int
	}{{"1-8周(单)，除第3周", false, []int{1, 5, 7}}, {"1-4周(单) 6-10周(双) / 教师2 / A301", true, []int{1, 3, 6, 8, 10}}, {"教室101 教师2", true, []int{}}, {"2,4,6", false, []int{2, 4, 6}}, {"32-35", false, []int{}}} {
		if got := ParseWeeks(fixture.value, fixture.strict); !reflect.DeepEqual(got, fixture.want) {
			t.Fatalf("%s: got %v want %v", fixture.value, got, fixture.want)
		}
	}
}

func TestTimetableScheduleAllModesAndAdditionalCourses(t *testing.T) {
	for _, mode := range []string{"personal", "class", "teacher", "room"} {
		t.Run(mode, func(t *testing.T) {
			requester := requestFunc(func(_ context.Context, _, target string, form url.Values) ([]byte, error) {
				if form.Get("XQDM") != "" || form.Has("ZC") {
					t.Fatal(form)
				}
				if mode != "personal" && (form.Get("CODE") != "target" || form.Get("KBLX") != timetableModes[mode]) {
					t.Fatal(form)
				}
				if mode == "personal" && !strings.Contains(target, "wdkbcx") {
					t.Fatal(target)
				}
				return []byte(`{"code":"0","datas":{"arrangedList":[{"courseName":"测试课程","courseCode":"TEST","teachClassId":"class","dayOfWeek":2,"beginSection":3,"endSection":4,"weeksAndTeachers":"1-8周(单)/教师甲","titleDetail":[{"text":"浑南校区 信息楼301"},{"text":"必修 考试/百分制"}],"tags":[{"text":"理论 预选"}],"color":"url(unsafe)"}],"notArrangeList":[{"courseName":"待排课程","selectionStatus":"预选"}],"practiceList":[{"courseName":"集中实践"}]}}`), nil
			})
			query := TimetableSchedule{TimetableContext: TimetableContext{Mode: mode, Term: "2026-1", Target: "target", Campus: "all"}}
			result, err := FetchTimetableSchedule(context.Background(), requester, query)
			if err != nil {
				t.Fatal(err)
			}
			course := result["courses"].([]map[string]any)[0]
			if !reflect.DeepEqual(course["weeks"], []int{1, 3, 5, 7}) || course["preselected"] != true || course["color"] != "#2563eb" || course["location"] != "浑南校区 信息楼301" || course["grading_scheme"] != "百分制" || course["activity_type"] != "lecture" {
				t.Fatalf("course: %+v", course)
			}
			if !reflect.DeepEqual(course["teachers"], []string{"教师甲"}) || len(result["unscheduled"].([]map[string]any)) != 1 || len(result["practices"].([]map[string]any)) != 1 {
				t.Fatal(result)
			}
			if result["unscheduled"].([]map[string]any)[0]["preselected"] != true {
				t.Fatal("lost preselection on unscheduled course")
			}
			repeated, _ := FetchTimetableSchedule(context.Background(), requester, query)
			if repeated["courses"].([]map[string]any)[0]["meeting_id"] != course["meeting_id"] {
				t.Fatal("unstable meeting identity")
			}
		})
	}
}

func TestTimetableTeachingTargetsAndNature(t *testing.T) {
	for _, test := range []struct {
		row     map[string]any
		classes []string
		nature  string
	}{
		{map[string]any{"teachClassName": "示例2401-02,其他2401", "teachingTarget": "示例2401,示例2402,其他2401", "courseNature": "01"}, []string{"示例2401-02", "其他2401"}, "必修"},
		{map[string]any{"teachClassName": "全校", "tags": []any{"[通识选修]"}}, []string{"全校"}, "通识选修"},
		{map[string]any{"courseNatureName": "专业核心必修", "tags": []any{"选修"}}, []string{}, "专业核心必修"},
		{map[string]any{"KCXZDM_DISPLAY": "专业限选", "KCXZDM": "02"}, []string{}, "专业限选"},
		{map[string]any{"courseNature": "09"}, []string{}, ""},
		{map[string]any{"teachClassName": "", "teachingTarget": "甲班，乙班、甲班", "courseName": "[实]示例课", "tags": []any{"实验", "考查"}}, []string{"甲班", "乙班"}, ""},
		{map[string]any{"classes": []any{map[string]any{"name": "甲班"}}, "KCXZDM": "02"}, []string{"甲班"}, "选修"},
		{map[string]any{"courseName": "选修 设计", "titleDetail": []any{"选修 设计 TEST01", "考试 / 百分制"}, "teachClassId": "opaque"}, []string{}, ""},
	} {
		course := readTimetableEntry(test.row, nil).course
		if !reflect.DeepEqual(course["classes"], test.classes) || course["course_nature"] != test.nature {
			t.Errorf("unexpected class/nature: %+v", course)
		}
	}
}

func TestTimetablePlanNaturesMatchTermAndCourse(t *testing.T) {
	const term = "2026-2027-1"
	plan := func(code, nature, selected string) map[string]any {
		return map[string]any{"course_code": code, "course_nature": nature, "term_code": term, "select_term_code": selected}
	}
	report := map[string]any{"categories": []any{map[string]any{"children": []any{map[string]any{"courses": []any{
		plan("BASE", "必修", term), plan("OLD", "必修", "2025-2026-2"), plan("AMB", "选修", term), plan("AMB", "必修", term),
		plan("LEGACY", "公共任选", "2026–2027学年秋季学期"), plan("NEXT", "专业限选", "2026-2027 学年春季学期"),
	}}}}}, "outside_courses": []map[string]any{plan("OUT", "选修", term)}}
	index := TimetablePlanNatures(report, term)
	for _, test := range []struct{ code, name, initial, want string }{
		{"BASE", "示例课", "", "必修"}, {"OUT", "选课", "", "选修"},
		{"LEGACY", "示例课", "", "公共任选"}, {"NEXT", "示例课", "", ""},
		{"BASE", "示例课", "选修", "选修"}, {"BASE-EXP-001", "[实]示例课", "", "必修"},
		{"OLD", "示例课", "", ""}, {"AMB", "示例课", "", ""}, {"BASE-EXP-001", "另一门课", "", ""},
		{"BASE-EXP", "[实]示例课", "", ""}, {"OTHER", "示例课", "", ""},
	} {
		row := map[string]any{"course_code": test.code, "course_name": test.name, "course_nature": test.initial}
		missing := index.Fill(map[string]any{"courses": []map[string]any{row}})
		if row["course_nature"] != test.want || missing != (test.want == "") {
			t.Errorf("%+v: %v", test, row)
		}
	}
}

func TestTimetableSplitRoomByWeek(t *testing.T) {
	// The summary covers only the first room. Both display formats contain all meetings.
	requester := requestFunc(func(context.Context, string, string, url.Values) ([]byte, error) {
		return []byte(`{"code":"0","datas":{"arrangedList":[{
			"courseName":"示例课","teachClassId":"group","dayOfWeek":4,"beginSection":1,"endSection":2,
			"weeksAndTeachers":"10-16周/教师甲","campusName":"示例校区",
			"titleDetail":["示例课 TEST101","10-16周 教师甲 示例校区 1号B107","17周 教师乙 示例校区 1号A105","考查 / 百分制"],
			"cellDetail":[{"text":"10-16周教师甲  示例校区 1号B107"},{"text":"17周教师乙  示例校区 1号A105"}]
		}]}}`), nil
	})
	for _, mode := range []string{"personal", "class", "teacher", "room"} {
		t.Run(mode, func(t *testing.T) {
			query := TimetableSchedule{TimetableContext: TimetableContext{Mode: mode, Term: "2026-1", Target: "target", Campus: "all"}}
			read := func() []map[string]any {
				t.Helper()
				payload, err := FetchTimetableSchedule(context.Background(), requester, query)
				if err != nil {
					t.Fatal(err)
				}
				return payload["courses"].([]map[string]any)
			}
			courses := read()
			if len(courses) != 1 {
				t.Fatalf("one timetable cell became %d courses", len(courses))
			}
			course := courses[0]
			weeks := []int{10, 11, 12, 13, 14, 15, 16, 17}
			if !reflect.DeepEqual(course["weeks"], weeks) || course["teaching_class_id"] != "group" || course["weekday"] != 4 || course["recurrence_unknown"] != false {
				t.Fatalf("incomplete course: %+v", course)
			}
			parts := course["week_arrangements"].([]map[string]any)
			if len(parts) != 2 || !reflect.DeepEqual(parts[0]["weeks"], weeks[:7]) || !reflect.DeepEqual(parts[1]["weeks"], weeks[7:]) {
				t.Fatalf("bad week mapping: %+v", parts)
			}
			for i, room := range []string{"示例校区 1号B107", "示例校区 1号A105"} {
				week := 16 + i
				query.Week = &week
				weekly := read()
				if len(weekly) != 1 || weekly[0]["meeting_id"] != course["meeting_id"] || !reflect.DeepEqual(weekly[0]["weeks"], weeks) || !reflect.DeepEqual(weekly[0]["week_arrangements"], parts) {
					t.Fatalf("week %d lost full recurrence: %+v", week, weekly)
				}
				teacher := []string{"教师甲", "教师乙"}[i]
				if weekly[0]["location"] != room || !reflect.DeepEqual(weekly[0]["teachers"], []string{teacher}) {
					t.Fatalf("wrong weekly details: %+v", weekly)
				}
			}
			week := 18
			query.Week = &week
			if len(read()) != 0 {
				t.Fatal("course outside its teaching weeks")
			}
		})
	}
}

func TestTimetableRowsForSameClass(t *testing.T) {
	requester := requestFunc(func(context.Context, string, string, url.Values) ([]byte, error) {
		return []byte(`{"code":"0","datas":{"arrangedList":[
			{"courseName":"示例课程","teachClassId":"a","dayOfWeek":4,"beginSection":1,"endSection":2,"weeks":[17],"location":"B102","teacherName":"乙","titleDetail":["17周 乙 B102"]},
			{"courseName":"示例课程","teachClassId":"a","dayOfWeek":2,"beginSection":3,"endSection":4,"weeks":[1,3],"location":"A101"},
			{"courseName":"示例课程","teachClassId":"a","dayOfWeek":4,"beginSection":1,"endSection":2,"weeks":[10,12,14],"location":"A101","teacherName":"甲","titleDetail":["10-14周(双) 甲 A101"]},
			{"courseName":"示例课程","teachClassId":"a","dayOfWeek":4,"beginSection":1,"endSection":2,"weeks":[14,16],"location":"A101","teacherName":"甲","teachClassName":"示例一班","courseNature":"必修"},
			{"courseName":"示例课程","teachClassId":"b","dayOfWeek":4,"beginSection":1,"endSection":2,"weeks":[5],"location":"A101"},
			{"courseName":"示例课程","teachClassId":"b","dayOfWeek":4,"beginSection":1,"endSection":2,"weeks":[5],"location":"C103"},
			{"courseName":"示例课程","teachClassId":"c","dayOfWeek":4,"beginSection":1,"endSection":2,"weeks":[2],"location":"D104"},
			{"courseName":"示例课程","teachClassId":"a","dayOfWeek":4,"beginSection":1,"endSection":2}
		]}}`), nil
	})
	query := TimetableSchedule{TimetableContext: TimetableContext{Mode: "personal", Term: "2026-1", Campus: "all"}}
	payload, err := FetchTimetableSchedule(context.Background(), requester, query)
	if err != nil {
		t.Fatal(err)
	}
	courses := payload["courses"].([]map[string]any)
	if len(courses) != 6 || !reflect.DeepEqual(courses[0]["weeks"], []int{10, 12, 14, 16, 17}) || courses[1]["weekday"] != 2 || courses[5]["recurrence_unknown"] != true {
		t.Fatalf("lost an independent class or slot: %+v", courses)
	}
	if courses[0]["course_nature"] != "必修" || !reflect.DeepEqual(courses[0]["classes"], []string{"示例一班"}) {
		t.Fatal("fields provided by a later row were lost")
	}
	parts := courses[0]["week_arrangements"].([]map[string]any)
	if len(parts) != 2 || parts[0]["location"] != "A101" || parts[1]["location"] != "B102" || len(courses[0]["title_details"].([]string)) != 2 {
		t.Fatalf("lost an arrangement: %+v", courses[0])
	}
}

func TestTimetableCellPeriodsAndSingleSummary(t *testing.T) {
	query := TimetableSchedule{TimetableContext: TimetableContext{Mode: "personal", Term: "2026-1", Campus: "all"}}
	sharedRoom := map[string]any{"weeksAndTeachers": "1-3周/甲", "titleDetail": []any{"1-3周、5-6周 甲 A101"}}
	if got := readTimetableEntry(sharedRoom, nil).project(query); !reflect.DeepEqual(got["weeks"], []int{1, 2, 3, 5, 6}) || got["week_arrangements"] != nil {
		t.Fatalf("same room with a gap: %+v", got)
	}
	row := map[string]any{
		"weeks": "1-8周(单)，除第3周", "teacherName": "甲",
		"titleDetail": []any{"示例课 A123", "1-8周 甲 B107"},
	}
	if course := readTimetableEntry(row, query.Week).project(query); course["location"] != "B107" || !reflect.DeepEqual(course["weeks"], []int{1, 5, 7}) || course["week_arrangements"] != nil {
		t.Fatalf("single summary: %+v", course)
	}
	delete(row, "titleDetail")
	row["cellDetail"] = []any{"1-8周(单)，除第3周甲  示例校区 1号B107", "10-12周(双)甲 示例校区 1号B107", "第17周乙 示例校区 1号A105"}
	course := readTimetableEntry(row, query.Week).project(query)
	parts := course["week_arrangements"].([]map[string]any)
	if len(parts) != 2 || !reflect.DeepEqual(parts[0]["weeks"], []int{1, 5, 7, 10, 12}) || !reflect.DeepEqual(parts[1]["weeks"], []int{17}) {
		t.Fatalf("cell periods: %+v", course)
	}
	meeting := NormalizeScheduleMeeting(course, query.Term, "personal_timetable", nil)
	if !reflect.DeepEqual(meeting.Weeks, []int{1, 5, 7, 10, 12, 17}) {
		t.Fatal("conflict baseline lost part of the course")
	}
	row["cellDetail"] = []any{"1-4周、6-9周，除第8周 教师甲 A101；第10周 教师乙 B102"}
	combined := readTimetableEntry(row, nil).project(query)
	parts = combined["week_arrangements"].([]map[string]any)
	if len(parts) != 2 || parts[0]["location"] != "A101" || parts[1]["location"] != "B102" || !reflect.DeepEqual(parts[0]["weeks"], []int{1, 2, 3, 4, 6, 7, 9}) {
		t.Fatalf("inline periods: %+v", parts)
	}
}

func TestTimetableCourseAndClassIdentity(t *testing.T) {
	makeRow := func(name, code, class string, week int) map[string]any {
		return map[string]any{"courseName": name, "courseCode": code, "teachClassId": class, "weeks": []any{week}, "dayOfWeek": 1, "beginSection": 1}
	}
	rows := []map[string]any{
		makeRow("课程 A", "C1", "a", 1), makeRow("课程A", "c1", "a", 2),
		makeRow("课程B", "C1", "a", 3), makeRow("课程A", "C2", "a", 4), makeRow("课程A", "C1", "b", 5),
		makeRow("课程A", "C1", "", 6), makeRow("课程A", "C1", "", 7),
	}
	courses := timetableCourses(rows, TimetableSchedule{})
	if len(courses) != 6 || !reflect.DeepEqual(courses[0]["weeks"], []int{1, 2}) || courses[4]["id"] == courses[5]["id"] {
		t.Fatal(courses)
	}
}

func TestTimetableStructuredFirstPeriod(t *testing.T) {
	row := map[string]any{
		"weeks": []any{1, 2, 3, 4, 5, 6, 7, 8}, "weeksAndTeachers": "1-8周/甲",
	}
	week := 10
	query := TimetableSchedule{Week: &week}
	want := []int{1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 12, 13, 14}
	for _, periods := range []string{"1-8周,10-14周", "1–8 周、10–14 周"} {
		row["titleDetail"] = []any{periods + " 甲 示例校区 B212"}
		got := timetableCourses([]map[string]any{row}, query)
		if len(got) != 1 || !reflect.DeepEqual(got[0]["weeks"], want) || got[0]["location"] != "示例校区 B212" || got[0]["week_arrangements"] != nil {
			t.Fatal("structured first period lost later weeks", periods, got)
		}
	}
	week = 9
	if got := timetableCourses([]map[string]any{row}, query); len(got) != 0 {
		t.Fatal("gap incorrectly filled", got)
	}
	row["weeks"] = "1-8周(单)，除第3周"
	if got := readTimetableEntry(row, nil).project(TimetableSchedule{}); !reflect.DeepEqual(got["weeks"], []int{1, 5, 7}) {
		t.Fatal("an unrelated range replaced explicit week restrictions", got)
	}
}

func TestTimetableUnknownRecurrenceAndMalformedPayload(t *testing.T) {
	query := TimetableSchedule{TimetableContext: TimetableContext{Mode: "personal", Term: "2026-1", Campus: "all"}}
	course := readTimetableEntry(map[string]any{"courseName": "未知周次"}, query.Week).project(query)
	if course["recurrence_unknown"] != true {
		t.Fatal("unknown weeks treated as free")
	}
	week := 4
	query.Week = &week
	course = readTimetableEntry(map[string]any{"courseName": "当前周"}, query.Week).project(query)
	if !reflect.DeepEqual(course["weeks"], []int{4}) || course["recurrence_unknown"] != false {
		t.Fatal(course)
	}
	for _, body := range []string{`{"code":"0","datas":{}}`, `{"datas":{"arrangedList":null}}`, `{"datas":{"arrangedList":[false]}}`} {
		requester := requestFunc(func(context.Context, string, string, url.Values) ([]byte, error) { return []byte(body), nil })
		if _, err := FetchTimetableSchedule(context.Background(), requester, query); err == nil {
			t.Fatalf("bad response accepted: %s", body)
		}
	}
}
