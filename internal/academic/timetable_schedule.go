package academic

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"maps"
	"net/url"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/campus"
)

type TimetableSchedule struct {
	TimetableContext
	Week *int `json:"week"`
}

func (query TimetableSchedule) Valid() bool {
	return query.TimetableContext.Valid() && query.Campus != "" && (query.Week == nil || *query.Week >= 1 && *query.Week <= 30)
}

func detailTexts(value any) []string {
	result := []string{}
	if rows, ok := value.([]any); ok {
		for _, raw := range rows {
			if object := Object(raw); object != nil {
				raw = object["text"]
			}
			if text := strings.TrimSpace(Text(raw)); text != "" {
				result = append(result, text)
			}
		}
	}
	return result
}

var namesSeparator = regexp.MustCompile(`[,，、;/]`)
var teacherBracket = regexp.MustCompile(`\[[^\]]+\]`)
var safeCourseColor = regexp.MustCompile(`^#[0-9a-fA-F]{6}$`)
var gradingPattern = regexp.MustCompile(`(?:考试|考查)\s*[/／·|]\s*([^\s/／·|]+)`)
var timetableNaturePattern = regexp.MustCompile(`(?:^|[\s/／·|，,；;：:（(])((?:专业|公共|通识|限选|任选)?(?:必修|选修))(?:$|[\s/／·|，,；;）)])`)
var campusLocationPattern = regexp.MustCompile(`([^\s，,]*校区)\s+(.+)$`)
var roomLocationPattern = regexp.MustCompile(`(?:楼|馆|教室|实验室|实验中心|体育场|建筑|信息|\d+号)[^\s，,]*$`)
var shortRoomPattern = regexp.MustCompile(`^[A-Za-z]\d{2,4}$`)

func listNames(value any) []string {
	result := []string{}
	if rows, ok := value.([]any); ok {
		for _, raw := range rows {
			if object := Object(raw); object != nil {
				raw = object["name"]
			}
			if text := strings.TrimSpace(Text(raw)); text != "" {
				result = append(result, text)
			}
		}
	} else {
		for _, part := range namesSeparator.Split(Text(value), -1) {
			if text := strings.TrimSpace(part); text != "" {
				result = append(result, text)
			}
		}
	}
	return result
}
func firstValue(row map[string]any, keys ...string) any {
	for _, key := range keys {
		value := row[key]
		if value == nil || Text(value) == "" {
			continue
		}
		if list, ok := value.([]any); ok && len(list) == 0 {
			continue
		}
		return value
	}
	return nil
}

// kbapp 的 weeksAndTeachers 可能只有第一个上课地点对应的周次。
// 同一格中的多段安排以逐行明细为准，标题和格内文字是同一安排的两种排版。
type timetableSlot struct {
	campus, location, teacher string
}

func timetableLocation(text string, hasWeek bool) (slot timetableSlot) {
	if match := campusLocationPattern.FindStringSubmatchIndex(text); match != nil {
		slot.campus = text[match[2]:match[3]]
		slot.location = slot.campus + " " + text[match[4]:match[5]]
		slot.teacher = strings.TrimSpace(text[:match[0]])
		return slot
	}
	tokens := strings.Fields(text)
	for i := len(tokens) - 1; i >= 0; i-- {
		token := strings.Trim(tokens[i], "，,。；;")
		// 课程代码也可能形如 A123，仅在上课周次明细中识别这种短教室号。
		if roomLocationPattern.MatchString(token) || hasWeek && shortRoomPattern.MatchString(token) {
			slot.location = token
			slot.teacher = strings.Join(tokens[:i], " ")
			break
		}
	}
	return slot
}

type timetableArrangement struct {
	timetableSlot
	weeks []int
}

// 只在确有多段明细时拆分。单段课仍沿用结构化周次中的单双周和排除周。
func timetableArrangements(title, cell []string) []timetableArrangement {
	lines := strings.Join(title, "\n") + "\n" + strings.Join(cell, "\n")
	byWeek := map[int]timetableSlot{}
	periods := 0
	for raw := range strings.SplitSeq(lines, "\n") {
		line := strings.TrimSpace(raw)
		clauses := weekClause.FindAllStringIndex(line, -1)
		if len(clauses) == 0 || clauses[0][0] != 0 {
			continue
		}
		end := clauses[len(clauses)-1][1]
		slot := timetableLocation(strings.Trim(line[end:], " ,，、：:/"), true)
		before := len(byWeek)
		for _, week := range ParseWeeks(line[:end], true) {
			previous, known := byWeek[week]
			if !known || previous.location == "" && slot.location != "" {
				byWeek[week] = slot
			}
		}
		if len(byWeek) > before {
			periods++
		}
	}
	if periods < 2 {
		return nil
	}
	var arrangements []timetableArrangement
	indices := map[timetableSlot]int{}
	for _, week := range slices.Sorted(maps.Keys(byWeek)) {
		slot := byWeek[week]
		i, found := indices[slot]
		if !found {
			i = len(arrangements)
			indices[slot] = i
			arrangements = append(arrangements, timetableArrangement{timetableSlot: slot})
		}
		arrangements[i].weeks = append(arrangements[i].weeks, week)
	}
	return arrangements
}

func defaultTimetableArrangement(row map[string]any, title, cell []string, week *int) timetableArrangement {
	location := firstText(row["location"], row["place"], row["roomName"], row["classroom"], row["JASMC"])
	campusName := firstText(row["campus"], row["campusName"], row["XQMC"])
	if location == "" {
		for _, line := range title {
			slot := timetableLocation(line, weekClause.MatchString(line))
			if slot.location != "" {
				campusName = firstText(campusName, slot.campus)
				location = slot.location
				break
			}
		}
	}
	weeks := ParseWeeks(firstValue(row, "weeks", "weekList", "week_list", "weekText"), false)
	if len(weeks) == 0 {
		weeks = ParseWeeks(row["weeksAndTeachers"], true)
	}
	if len(weeks) == 0 {
		weeks = ParseWeeks(strings.Join(title, " ")+" "+strings.Join(cell, " "), true)
	}
	if len(weeks) == 0 && week != nil {
		weeks = []int{*week}
	}
	return timetableArrangement{timetableSlot: timetableSlot{location: location, campus: campusName}, weeks: weeks}
}

func timetableCourses(row map[string]any, query TimetableSchedule) []map[string]any {
	cell, title, tags := detailTexts(row["cellDetail"]), detailTexts(row["titleDetail"]), detailTexts(row["tags"])
	fallback := "未命名课程"
	if len(cell) > 0 {
		fallback = cell[0]
	}
	name, code, class := firstText(row["courseName"], row["KCM"], row["name"], fallback), firstText(row["courseCode"], row["courseNo"], row["KCH"]), firstText(row["teachClassId"], row["teachingClassId"], row["JXBID"])
	digest := sha256.Sum256([]byte(strings.Join([]string{name, code, class, Text(row["dayOfWeek"]), Text(row["beginSection"]), Text(row["endSection"]), strings.Join(title, "\x1e")}, "\x1f")))
	identifier := firstText(class, hex.EncodeToString(digest[:])[:20])
	lines := append(append(append([]string{}, title...), cell...), tags...)
	text := strings.Join(lines, " ")
	nature := firstText(row["courseNatureName"], row["KCXZDM_DISPLAY"], row["KCXZ_DISPLAY"])
	if nature == "" {
		for _, value := range []any{row["courseNature"], row["KCXZ"]} {
			label := strings.TrimSpace(Text(value))
			if strings.Contains(label, "必修") || strings.Contains(label, "选修") {
				nature = label
				break
			}
		}
	}
	if nature == "" {
		for _, line := range lines {
			if line == name {
				continue
			}
			if match := timetableNaturePattern.FindStringSubmatch(line); len(match) > 1 {
				nature = match[1]
				break
			}
		}
	}
	assessment, grading := "", ""
	for _, label := range []string{"考试", "考查"} {
		if strings.Contains(text, label) {
			assessment = label
			break
		}
	}
	if match := gradingPattern.FindStringSubmatch(text); len(match) > 1 {
		grading = match[1]
	}
	teachers := listNames(firstValue(row, "teachers", "teacherName"))
	if len(teachers) == 0 {
		if rows, ok := row["weeksAndTeachers"].([]any); ok {
			for _, raw := range rows {
				if object := Object(raw); object != nil {
					raw = firstValue(object, "teacherName", "teachers", "name")
				}
				teachers = append(teachers, listNames(raw)...)
			}
		} else {
			parts := strings.Split(Text(row["weeksAndTeachers"]), "/")
			for _, part := range parts {
				if !strings.Contains(part, "周") && !strings.Contains(strings.ToLower(part), "week") {
					teachers = append(teachers, listNames(teacherBracket.ReplaceAllString(part, ""))...)
				}
			}
		}
	}
	unique, seen := []string{}, map[string]bool{}
	for _, teacher := range teachers {
		if !seen[teacher] {
			unique = append(unique, teacher)
			seen[teacher] = true
		}
	}
	teachers = unique
	color := Text(row["color"])
	if !safeCourseColor.MatchString(color) {
		color = "#2563eb"
	}
	activity, label := "other", "课程"
	tagText := strings.ToLower(strings.Join(tags, " "))
	for _, spec := range []struct {
		kind, label string
		words       []string
	}{{"lecture", "理论课", []string{"理论", "讲授", "lecture"}}, {"experiment", "实验课", []string{"实验", "experiment", "lab"}}, {"practice", "实践课", []string{"实践", "实习", "课程设计", "practice"}}, {"physical", "体育课", []string{"体育", "physical"}}} {
		found := false
		for _, word := range spec.words {
			if strings.Contains(tagText, word) {
				found = true
			}
		}
		if found {
			activity, label = spec.kind, spec.label
			break
		}
	}
	arrangements := timetableArrangements(title, cell)
	split := len(arrangements) > 0
	if !split {
		arrangements = []timetableArrangement{defaultTimetableArrangement(row, title, cell, query.Week)}
	}
	meetings := []map[string]any{}
	for _, slot := range arrangements {
		if split && query.Week != nil && !slices.Contains(slot.weeks, *query.Week) {
			continue
		}
		meeting := map[string]any{
			"id": identifier, "course_name": name, "course_code": code, "teaching_class_id": class,
			"weekday":       int(Number(firstValue(row, "dayOfWeek", "SKXQ"))),
			"start_section": int(Number(firstValue(row, "beginSection", "KSJC"))),
			"end_section":   int(Number(firstValue(row, "endSection", "JSJC"))),
			"start_time":    firstText(row["beginTime"], row["KSSJ"]), "end_time": firstText(row["endTime"], row["JSSJ"]),
			"weeks": slot.weeks, "recurrence_unknown": len(slot.weeks) == 0,
			"location": slot.location, "campus": firstText(slot.campus, row["campus"], row["campusName"], row["XQMC"]),
			"teachers": teachers, "classes": listNames(firstValue(row, "classes", "className", "classNames")),
			"course_nature": nature, "assessment_type": assessment, "grading_scheme": grading,
			"cell_details": cell, "title_details": title, "tags": tags,
			"preselected": strings.Contains(strings.Join(tags, " ")+" "+firstText(row["selectionStatus"], row["courseStatus"], row["XKZT_DISPLAY"], row["ZT_DISPLAY"]), "预选"),
			"color":       color, "activity_type": activity, "activity_type_label": label,
		}
		if slot.teacher != "" {
			meeting["teachers"] = listNames(teacherBracket.ReplaceAllString(slot.teacher, ""))
		}
		meeting["meeting_id"] = NormalizeSelectionMeeting(meeting, query.Term, query.Mode+"_timetable").ID
		meetings = append(meetings, meeting)
	}
	return meetings
}

func FetchTimetableSchedule(ctx context.Context, requester Requester, query TimetableSchedule) (map[string]any, error) {
	if !query.Valid() {
		return nil, &campus.Error{Code: "INVALID_TIMETABLE_QUERY", Message: "课表查询条件无效"}
	}
	campusCode := query.Campus
	if campusCode == "all" {
		campusCode = ""
	}
	form := url.Values{"XNXQDM": {query.Term}, "XQDM": {campusCode}}
	path := "kbapp/api/wdkbcx/getMyScheduleDetail.do"
	if query.Week != nil {
		form.Set("ZC", strconv.Itoa(*query.Week))
	}
	if query.Mode != "personal" {
		path = "kbapp/api/qxkbcx/getScheduleDetail.do"
		form.Set("CODE", query.Target)
		form.Set("KBLX", timetableModes[query.Mode])
	}
	body, err := timetablePost(ctx, requester, path, form)
	if err != nil {
		return nil, err
	}
	data := Object(body)
	if nested := Object(data["datas"]); nested != nil {
		data = nested
	}
	hasList := func(node map[string]any) bool {
		for _, key := range []string{"arrangedList", "notArrangeList", "practiceList"} {
			if _, ok := node[key]; ok {
				return true
			}
		}
		return false
	}
	if !hasList(data) {
		keys := []string{}
		for key := range data {
			keys = append(keys, key)
		}
		sort.Strings(keys)
		for _, key := range keys {
			if nested := Object(data[key]); hasList(nested) {
				data = nested
				break
			}
		}
	}
	if !hasList(data) {
		return nil, &campus.Error{Code: "UPSTREAM_RESPONSE_INVALID", Message: "课表响应缺少课程列表"}
	}
	result := map[string]any{"mode": query.Mode, "term_code": query.Term, "campus_code": query.Campus, "target_id": query.Target, "week": query.Week}
	for _, spec := range [][2]string{{"arrangedList", "courses"}, {"notArrangeList", "unscheduled"}, {"practiceList", "practices"}} {
		value, exists := data[spec[0]]
		if exists && value == nil {
			return nil, &campus.Error{Code: "UPSTREAM_RESPONSE_INVALID", Message: "课表课程列表无效"}
		}
		rows, err := reportRows(value)
		if err != nil {
			return nil, err
		}
		courses := []map[string]any{}
		for _, row := range rows {
			if spec[1] == "courses" {
				courses = append(courses, timetableCourses(row, query)...)
			} else {
				details := detailTexts(row["titleDetail"])
				fallback := "未命名课程"
				if spec[1] == "practices" {
					fallback = "未命名实践"
				}
				if len(details) > 0 {
					fallback = details[0]
				}
				courses = append(courses, map[string]any{"course_name": firstText(row["courseName"], row["KCM"], row["name"], fallback), "course_code": firstText(row["courseCode"], row["KCH"]), "details": details})
			}
		}
		result[spec[1]] = courses
	}
	return result, nil
}
