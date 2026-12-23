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
				return []byte(`{"code":"0","datas":{"arrangedList":[{"courseName":"测试课程","courseCode":"TEST","teachClassId":"class","dayOfWeek":2,"beginSection":3,"endSection":4,"weeksAndTeachers":"1-8周(单)/教师甲","titleDetail":[{"text":"浑南校区 信息楼301"},{"text":"必修 考试/百分制"}],"tags":[{"text":"理论 预选"}],"color":"url(unsafe)"}],"notArrangeList":[{"courseName":"待排课程"}],"practiceList":[{"courseName":"集中实践"}]}}`), nil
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
			repeated, _ := FetchTimetableSchedule(context.Background(), requester, query)
			if repeated["courses"].([]map[string]any)[0]["meeting_id"] != course["meeting_id"] {
				t.Fatal("unstable meeting identity")
			}
		})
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
			if len(courses) != 2 {
				t.Fatalf("expected two arrangements, got %d", len(courses))
			}
			first, last := courses[0], courses[1]
			if !reflect.DeepEqual(first["weeks"], []int{10, 11, 12, 13, 14, 15, 16}) || first["location"] != "示例校区 1号B107" || !reflect.DeepEqual(first["teachers"], []string{"教师甲"}) {
				t.Fatalf("first arrangement: %+v", first)
			}
			if !reflect.DeepEqual(last["weeks"], []int{17}) || last["location"] != "示例校区 1号A105" || !reflect.DeepEqual(last["teachers"], []string{"教师乙"}) || last["weekday"] != 4 {
				t.Fatalf("last arrangement: %+v", last)
			}
			if first["teaching_class_id"] != last["teaching_class_id"] || first["meeting_id"] == last["meeting_id"] || last["recurrence_unknown"] != false {
				t.Fatal("each arrangement needs a separate meeting under the same class")
			}
			week := 17
			query.Week = &week
			if weekly := read(); len(weekly) != 1 || weekly[0]["meeting_id"] != last["meeting_id"] {
				t.Fatalf("weekly query: %+v", weekly)
			}
		})
	}
}

func TestTimetableCellPeriodsAndSingleSummary(t *testing.T) {
	query := TimetableSchedule{TimetableContext: TimetableContext{Mode: "personal", Term: "2026-1", Campus: "all"}}
	row := map[string]any{
		"weeks": "1-8周(单)，除第3周", "teacherName": "甲",
		"titleDetail": []any{"示例课 A123", "1-8周 甲 B107"},
	}
	if meetings := timetableCourses(row, query); len(meetings) != 1 || meetings[0]["location"] != "B107" || !reflect.DeepEqual(meetings[0]["weeks"], []int{1, 5, 7}) {
		t.Fatalf("single summary: %+v", meetings)
	}
	delete(row, "titleDetail")
	row["cellDetail"] = []any{"1-8周(单)，除第3周甲  示例校区 1号B107", "10-12周(双)甲 示例校区 1号B107", "第17周乙 示例校区 1号A105"}
	meetings := timetableCourses(row, query)
	if len(meetings) != 2 || !reflect.DeepEqual(meetings[0]["weeks"], []int{1, 5, 7, 10, 12}) || !reflect.DeepEqual(meetings[1]["weeks"], []int{17}) {
		t.Fatalf("cell periods: %+v", meetings)
	}
	first := NormalizeScheduleMeeting(meetings[0], query.Term, "personal_timetable", nil)
	last := NormalizeScheduleMeeting(meetings[1], query.Term, "personal_timetable", nil)
	if !reflect.DeepEqual(last.Weeks, []int{17}) || first.ID == last.ID {
		t.Fatal("conflict baseline lost the last meeting")
	}
}

func TestTimetableUnknownRecurrenceAndMalformedPayload(t *testing.T) {
	query := TimetableSchedule{TimetableContext: TimetableContext{Mode: "personal", Term: "2026-1", Campus: "all"}}
	course := timetableCourses(map[string]any{"courseName": "未知周次"}, query)[0]
	if course["recurrence_unknown"] != true {
		t.Fatal("unknown weeks treated as free")
	}
	week := 4
	query.Week = &week
	course = timetableCourses(map[string]any{"courseName": "当前周"}, query)[0]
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
