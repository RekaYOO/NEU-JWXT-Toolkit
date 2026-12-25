package academic

import "testing"

func TestReportExplicitPassFlagTakesPriority(t *testing.T) {
	for _, row := range []map[string]any{
		{"courseName": "示例课", "status": "01", "passed": false},
		{"KCM": "示例课", "ZT_DISPLAY": "已通过", "SFJG_DISPLAY": "否"},
	} {
		course := reportCourse(row, nil, "")
		if course["is_passed"] != false || course["status"] != "未修读" || course["status_display"] != "未修读" {
			t.Fatal("explicit negative pass flag disagrees with course status", course)
		}
	}
	if course := reportCourse(map[string]any{"courseName": "示例课", "status": "01"}, nil, ""); course["is_passed"] != true {
		t.Fatal("missing pass flag must fall back to status", course)
	}
}

func TestReportSelectionsFollowOfficialStatusAcrossTerms(t *testing.T) {
	const current = "2026-2027-1"
	const next = "2026-2027-2"
	row := func(code, term string) map[string]any {
		return map[string]any{"courseName": "同名课程", "courseId": code, "credit": 2, "status": "03", "courseSelectionSchoolYearTermCode": term}
	}
	passed := row("done", next)
	passed["passed"] = true
	root := map[string]any{"fanbx": map[string]any{"children": []any{
		map[string]any{"name": "必修", "creditsRequired": 8, "checkCourseVOS": []any{
			row("active", current), row("future", next), passed,
		}},
	}}, "fawbx": []any{row("other", next)}}
	report, err := normalizeReport(root, "20250001")
	if err != nil {
		t.Fatal(err)
	}
	courses := reportRowsOf(reportRowsOf(report["categories"])[0]["courses"])
	for _, course := range []map[string]any{courses[0], courses[1], reportRowsOf(report["outside_courses"])[0]} {
		if course["is_selected"] != true || course["status_display"] != "已选课" || course["is_planned"] != false {
			t.Fatal("official selection was lost", course)
		}
	}
	if courses[2]["is_passed"] != true || courses[2]["is_selected"] != false || courses[2]["status"] != "通过" {
		t.Fatal("passed courses take precedence", courses[2])
	}
	summary := Object(report["credit_summary"])
	if summary["total_passed"] != 2.0 || summary["total_selected"] != 4.0 || summary["total_remaining"] != 2.0 {
		t.Fatal(summary)
	}
}

func TestReportElectivesInLegacyAndModernLists(t *testing.T) {
	course := map[string]any{"KCM": "示例通识", "KCH": "E1", "XF": 2, "CJXNXQDM": "2026-2027-1", "SFJG_DISPLAY": "是"}
	category := map[string]any{"name": "通识选修", "creditsRequired": 2, "data": []any{course}}
	root := map[string]any{"fanbx": map[string]any{"children": []any{category}}}
	for _, modern := range []bool{false, true} {
		if modern {
			category["checkCourseVOS"] = []any{map[string]any{"courseId": "E1", "courseName": "示例通识", "credit": 2, "passed": true, "pointSchoolYearTermCode": "2026-2027-1"}}
		}
		report, err := normalizeReport(root, "20240001")
		if err != nil {
			t.Fatal(err)
		}
		courses := reportRowsOf(reportRowsOf(report["categories"])[0]["courses"])
		if len(courses) != 1 || courses[0]["score_term_code"] != "2026-2027-1" || courses[0]["course_nature"] != "选修" || Object(report["credit_summary"])["total_passed"] != 2.0 {
			t.Fatal("elective dropped or double counted", courses)
		}
	}
}

func TestReportFutureLegacyStatusAndTermName(t *testing.T) {
	legacy := []any{
		map[string]any{"KCH": "legacy-current", "ZT": "03", "XKXNXQDM_DISPLAY": "2026–2027学年秋季学期", "XF": 1},
		map[string]any{"KCH": "legacy-next", "ZT_DISPLAY": "已选课", "XKXNXQDM_DISPLAY": "2026-2027 学年春季学期", "XF": 2},
		map[string]any{"KCH": "legacy-done", "ZT": "01", "CJXNXQDM_DISPLAY": "2026-2027秋季学期", "XF": 1},
	}
	root := map[string]any{"fanbx": map[string]any{"children": []any{
		map[string]any{"name": "必修", "creditsRequired": 4, "data": legacy, "passed": true},
		map[string]any{"name": "替代认定", "creditsRequired": 1, "passed": true},
	}}}
	report, err := normalizeReport(root, "20250001")
	if err != nil {
		t.Fatal(err)
	}
	categories := reportRowsOf(report["categories"])
	rows := reportRowsOf(categories[0]["courses"])
	if rows[0]["is_selected"] != true || rows[1]["is_selected"] != true || rows[2]["is_passed"] != true {
		t.Fatal(rows)
	}
	if categories[0]["is_completed"] != true || categories[0]["remaining_credits"] != 0.0 || categories[1]["is_completed"] != true {
		t.Fatal("future credits or unrelated official approval changed", categories)
	}
}

func TestReportSelectedElectiveCountsTowardMinimum(t *testing.T) {
	root := map[string]any{"fanbx": map[string]any{"children": []any{
		map[string]any{"name": "通识选修", "creditsRequired": 8, "children": []any{
			map[string]any{"name": "科学", "creditsRequired": 2, "checkCourseVOS": []any{
				map[string]any{"courseId": "sci", "credit": 8, "passed": true},
			}},
			map[string]any{"name": "艺术", "creditsRequired": 2, "checkCourseVOS": []any{
				map[string]any{"courseId": "art", "credit": 2, "status": "03", "courseSelectionSchoolYearTermCode": "2026-2027-2"},
			}},
		}},
	}}}
	report, err := normalizeReport(root, "20250001")
	if err != nil {
		t.Fatal(err)
	}
	parent := reportRowsOf(report["categories"])[0]
	child := reportRowsOf(parent["children"])[1]
	if parent["earned_credits"] != 8.0 || parent["is_completed"] != true || child["selected_credits"] != 2.0 || child["remaining_credits"] != 0.0 {
		t.Fatal("selected elective counts toward the child minimum while the parent remains capped", parent)
	}
}
