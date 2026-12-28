package academic

import "slices"

// 使用工作台当前学期的课次，包含尚未保存的方案变动。仅用于本地比较，不进入学校查询参数。
type JWXKCatalogTimeCheck struct {
	Term        string                `json:"term_code"`
	Occupied    []JWXKOccupiedMeeting `json:"occupied"`
	Experiments map[string][]string   `json:"experiments"`
}

type JWXKOccupiedMeeting struct {
	Code  string `json:"course_code"`
	Name  string `json:"course_name"`
	Day   int    `json:"weekday"`
	Start int    `json:"start_section"`
	End   int    `json:"end_section"`
	Weeks []int  `json:"weeks"`
}

func (check *JWXKCatalogTimeCheck) valid() bool {
	if check.Term == "" || len(check.Term) > 64 || check.Occupied == nil || len(check.Occupied) > 2000 || len(check.Experiments) > 2000 {
		return false
	}
	for class, ids := range check.Experiments {
		if class == "" || len(class) > 256 || len(ids) > 128 {
			return false
		}
		for _, id := range ids {
			if id == "" || len(id) > 256 {
				return false
			}
		}
	}
	for _, slot := range check.Occupied {
		if len(slot.Weeks) > 64 || len(slot.Name) > 1024 || len(slot.Code) > 128 || slices.ContainsFunc(slot.Weeks, func(w int) bool { return w < 1 }) {
			return false
		}
	}
	return true
}

func (check *JWXKCatalogTimeCheck) clear(course map[string]any, meetings []map[string]any) bool {
	selected := check.Experiments[Text(course["class_id"])]
	if len(selected) > 0 {
		meetings = slices.Clone(meetings)
		for _, experiment := range jwxkArchiveMeetings(course["experiment_schedules"]) {
			if slices.Contains(selected, Text(experiment["schedule_id"])) {
				meetings = append(meetings, experiment)
			}
		}
	}
	for _, row := range meetings {
		term := Text(row["term_code"])
		if term != "" && term != check.Term || row["recurrence_unknown"] == true || row["parse_status"] == "mismatch" {
			return false
		}
		// 只用已解析的课次。缺周次时不能再从显示文本推定整学期可用。
		weeks, ok := row["weeks"].([]int)
		if !ok {
			weeks = ParseWeeks(row["weeks"], false)
		}
		candidate := SelectionMeeting{
			Code: Text(course["course_code"]), Name: Text(course["course_name"]), Term: check.Term,
			Day: int(Number(row["weekday"])), Weeks: weeks,
			Start: int(Number(row["start_section"])), End: int(Number(row["end_section"])),
		}
		if candidate.End == 0 {
			candidate.End = candidate.Start
		}
		if !catalogTimeKnown(candidate) {
			return false
		}
		for _, slot := range check.Occupied {
			if slot.Day >= 1 && slot.Day <= 7 && slot.Day != candidate.Day {
				continue
			}
			if slot.Start >= 1 && slot.Start <= slot.End && slot.End <= jwxkLastSection && (slot.End < candidate.Start || candidate.End < slot.Start) {
				continue
			}
			occupied := SelectionMeeting{Code: slot.Code, Name: slot.Name, Term: check.Term, Day: slot.Day, Start: slot.Start, End: slot.End, Weeks: slot.Weeks}
			if sameSelectionCourse(occupied, candidate) {
				continue
			}
			if !catalogTimeKnown(occupied) || compareSelectionMeetings(occupied, candidate, "catalog") != nil {
				return false
			}
		}
	}
	return len(meetings) > 0
}

func catalogTimeKnown(meeting SelectionMeeting) bool {
	return len(meeting.Weeks) > 0 && meeting.Day >= 1 && meeting.Day <= 7 && meeting.Start >= 1 && meeting.Start <= meeting.End && meeting.End <= jwxkLastSection
}
