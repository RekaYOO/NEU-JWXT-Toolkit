package academic

import (
	"context"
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

var namesSeparator = regexp.MustCompile(`[,，、;；/]`)
var teacherBracket = regexp.MustCompile(`\[[^\]]+\]`)
var safeCourseColor = regexp.MustCompile(`^#[0-9a-fA-F]{6}$`)
var gradingPattern = regexp.MustCompile(`(?:考试|考查)\s*[/／·|]\s*([^\s/／·|]+)`)
var timetableNaturePattern = regexp.MustCompile(`(?:^|[\s/／·|，,；;：:（(【\[])((?:专业|公共|通识|限选|任选)?(?:必修|选修))(?:课程?)?(?:$|[\s/／·|，,；;）)】\]])`)
var campusLocationPattern = regexp.MustCompile(`([^\s，,]*校区)\s+(.+)$`)
var roomLocationPattern = regexp.MustCompile(`(?:楼|馆|教室|实验室|实验中心|体育场|建筑|信息|\d+号)[^\s，,]*$`)
var shortRoomPattern = regexp.MustCompile(`^[A-Za-z]\d{2,4}$`)

func listNames(value any) []string {
	result := []string{}
	if rows, ok := value.([]any); ok {
		for _, raw := range rows {
			if object := Object(raw); object != nil {
				raw = firstText(object["name"], object["className"], object["BJMC"], object["teacherName"], object["text"])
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

// 只在确有多段明细时按周取地点和教师。单段课仍沿用结构化周次中的单双周和排除周。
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
		// 同一行可连写多个地点。连续列举的周次和“除第 N 周”仍属于同一段。
		start := 0
		for i, clause := range clauses {
			next := len(line)
			if i+1 < len(clauses) {
				next = clauses[i+1][0]
			}
			detail := strings.Trim(line[clause[1]:next], " ,，、：:/;；")
			if next < len(line) && (detail == "" || detail == "除" || detail == "不含") {
				continue
			}
			slot := timetableLocation(detail, true)
			before := len(byWeek)
			for _, week := range ParseWeeks(line[start:clause[1]], true) {
				previous, known := byWeek[week]
				if !known || previous.location == "" && slot.location != "" {
					byWeek[week] = slot
				}
			}
			if len(byWeek) > before {
				periods++
			}
			start = next
		}
	}
	if periods < 2 {
		return nil
	}
	return groupTimetableWeeks(byWeek)
}

func groupTimetableWeeks(byWeek map[int]timetableSlot) []timetableArrangement {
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
	// 结构化周次和摘要都可能只列出同一地点的首段。精确匹配首段再补全，保留单双周和排除周。
	if len(weeks) > 0 {
		for _, line := range slices.Concat(title, cell) {
			clauses := weekClause.FindAllStringIndex(line, -1)
			if len(clauses) > 1 && clauses[0][0] == 0 && slices.Equal(weeks, ParseWeeks(line[:clauses[0][1]], true)) {
				weeks = ParseWeeks(line[:clauses[len(clauses)-1][1]], true)
				break
			}
		}
	} else {
		weeks = ParseWeeks(strings.Join(title, " ")+" "+strings.Join(cell, " "), true)
	}
	if len(weeks) == 0 && week != nil {
		weeks = []int{*week}
	}
	return timetableArrangement{timetableSlot: timetableSlot{location: location, campus: campusName}, weeks: weeks}
}

// kbapp uses the short teaching-class name in the cell. Lab sessions often
// omit it and carry only the individual target classes, never the class ID.
func timetableClasses(row map[string]any) []string {
	for _, key := range []string{"teachClassName", "teachingClassName", "classes", "className", "classNames", "teachingTarget"} {
		if names := listNames(row[key]); len(names) != 0 {
			return uniqueJWXK(names)
		}
	}
	return []string{}
}

type timetableEntry struct {
	course map[string]any
	parts  []timetableArrangement
}

func timetablePreselected(row map[string]any, tags []string) bool {
	status := firstText(row["selectionStatus"], row["courseStatus"], row["XKZT_DISPLAY"], row["ZT_DISPLAY"])
	return strings.Contains(strings.Join(tags, " ")+" "+status, "预选")
}

func readTimetableEntry(row map[string]any, week *int) timetableEntry {
	cell, title, tags := detailTexts(row["cellDetail"]), detailTexts(row["titleDetail"]), detailTexts(row["tags"])
	fallback := "未命名课程"
	if len(cell) > 0 {
		fallback = cell[0]
	}
	name, code, class := firstText(row["courseName"], row["KCM"], row["name"], fallback), firstText(row["courseCode"], row["courseNo"], row["KCH"]), firstText(row["teachClassId"], row["teachingClassId"], row["JXBID"])
	lines := append(append(append([]string{}, title...), cell...), tags...)
	text := strings.Join(lines, " ")
	nature := timetableNature(row["courseNatureName"], row["KCXZDM_DISPLAY"], row["KCXZ_DISPLAY"], row["courseNature"], row["KCXZDM"], row["KCXZ"])
	if nature == "" {
		for _, line := range lines {
			if strings.Contains(line, name) {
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
	teachers := listNames(firstValue(row, "teachers", "teacherName", "SKJS"))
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
	teacherNames := strings.Join(uniqueJWXK(teachers), "、")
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
	if len(arrangements) == 0 {
		arrangements = []timetableArrangement{defaultTimetableArrangement(row, title, cell, week)}
	}
	for i := range arrangements {
		slot := &arrangements[i]
		slot.campus = firstText(slot.campus, row["campus"], row["campusName"], row["XQMC"])
		slot.teacher = firstText(teacherBracket.ReplaceAllString(slot.teacher, ""), teacherNames)
	}
	course := map[string]any{
		"id": class, "course_name": name, "course_code": code, "teaching_class_id": class,
		"weekday":       int(Number(firstValue(row, "dayOfWeek", "SKXQ"))),
		"start_section": int(Number(firstValue(row, "beginSection", "KSJC"))),
		"end_section":   int(Number(firstValue(row, "endSection", "JSJC"))),
		"start_time":    firstText(row["beginTime"], row["KSSJ"]), "end_time": firstText(row["endTime"], row["JSSJ"]),
		"classes":       timetableClasses(row),
		"course_nature": nature, "assessment_type": assessment, "grading_scheme": grading,
		"cell_details": cell, "title_details": title, "tags": tags,
		"preselected": timetablePreselected(row, tags),
		"color":       color, "activity_type": activity, "activity_type_label": label,
	}
	return timetableEntry{course: course, parts: arrangements}
}

// 只有同一教学班、同一时段的安排才可合并。相同周有不同安排可能代表分组教学。
func combineTimetableEntries(entries []timetableEntry) []timetableEntry {
	if len(entries) < 2 {
		return entries
	}
	byWeek := map[int]timetableSlot{}
	for _, entry := range entries {
		for _, part := range entry.parts {
			for _, week := range part.weeks {
				if previous, exists := byWeek[week]; exists && previous != part.timetableSlot {
					return entries
				}
				byWeek[week] = part.timetableSlot
			}
		}
	}
	course := entries[0].course
	for _, key := range []string{"course_nature", "assessment_type", "grading_scheme"} {
		for _, entry := range entries {
			if value := Text(entry.course[key]); value != "" {
				course[key] = value
				break
			}
		}
	}
	for _, key := range []string{"cell_details", "title_details", "classes", "tags"} {
		var all []string
		for _, entry := range entries {
			all = append(all, entry.course[key].([]string)...)
		}
		course[key] = uniqueJWXK(all)
	}
	return []timetableEntry{{course: course, parts: groupTimetableWeeks(byWeek)}}
}

// 先用完整周次确定课次标识，再按查询周展示地点和教师。
func (entry timetableEntry) project(query TimetableSchedule) map[string]any {
	course := entry.course
	weeks := []int{}
	var locations, campuses, allTeachers []string
	var selected map[string]any
	var parts []map[string]any
	for _, slot := range entry.parts {
		names := listNames(slot.teacher)
		weeks = append(weeks, slot.weeks...)
		locations = append(locations, slot.location)
		campuses = append(campuses, slot.campus)
		allTeachers = append(allTeachers, names...)
		if len(entry.parts) > 1 {
			part := map[string]any{"weeks": slot.weeks, "location": slot.location, "campus": slot.campus, "teachers": names}
			parts = append(parts, part)
			if query.Week != nil && slices.Contains(slot.weeks, *query.Week) {
				selected = part
			}
		}
	}
	if query.Week != nil && len(weeks) > 0 && !slices.Contains(weeks, *query.Week) {
		return nil
	}
	slices.Sort(weeks)
	course["weeks"], course["recurrence_unknown"] = weeks, len(weeks) == 0
	course["location"] = strings.Join(uniqueJWXK(locations), " / ")
	course["campus"] = strings.Join(uniqueJWXK(campuses), " / ")
	course["teachers"] = uniqueJWXK(allTeachers)
	course["meeting_id"] = NormalizeSelectionMeeting(course, query.Term, query.Mode+"_timetable").ID
	if course["id"] == "" {
		// 缺教学班时用含实际周次和地点的课次标识，避免不同的无标题记录共用一个 ID。
		course["id"] = course["meeting_id"]
	}
	if len(parts) > 1 {
		course["week_arrangements"] = parts
		if selected != nil {
			course["location"], course["campus"], course["teachers"] = selected["location"], selected["campus"], selected["teachers"]
		}
	}
	return course
}

func timetableCourses(rows []map[string]any, query TimetableSchedule) []map[string]any {
	type slotKey struct {
		code, name, class, activity, startTime, endTime string
		day, start, end                                 int
		preselected                                     bool
	}
	indices := map[slotKey]int{}
	var groups [][]timetableEntry
	for _, row := range rows {
		entry := readTimetableEntry(row, query.Week)
		course := entry.course
		key := slotKey{
			code:  strings.ToUpper(strings.TrimSpace(Text(course["course_code"]))),
			name:  strings.Join(strings.Fields(Text(course["course_name"])), ""),
			class: strings.TrimSpace(Text(course["teaching_class_id"])),
			day:   course["weekday"].(int), start: course["start_section"].(int), end: course["end_section"].(int),
			startTime: Text(course["start_time"]), endTime: Text(course["end_time"]),
			activity: Text(course["activity_type"]), preselected: course["preselected"] == true,
		}
		if key.class != "" && key.day > 0 && key.start > 0 && len(entry.parts[0].weeks) > 0 {
			if index, exists := indices[key]; exists {
				groups[index] = append(groups[index], entry)
				continue
			}
			indices[key] = len(groups)
		}
		groups = append(groups, []timetableEntry{entry})
	}
	courses := []map[string]any{}
	for _, group := range groups {
		for _, entry := range combineTimetableEntries(group) {
			if course := entry.project(query); course != nil {
				courses = append(courses, course)
			}
		}
	}
	return courses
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
		if spec[1] == "courses" {
			result[spec[1]] = timetableCourses(rows, query)
			continue
		}
		courses := []map[string]any{}
		for _, row := range rows {
			details := detailTexts(row["titleDetail"])
			fallback := "未命名课程"
			if spec[1] == "practices" {
				fallback = "未命名实践"
			}
			if len(details) > 0 {
				fallback = details[0]
			}
			course := map[string]any{
				"course_name": firstText(row["courseName"], row["KCM"], row["name"], fallback),
				"course_code": firstText(row["courseCode"], row["courseNo"], row["KCH"]),
				"preselected": timetablePreselected(row, detailTexts(row["tags"])), "details": details,
			}
			if class := firstText(row["teachClassId"], row["teachingClassId"], row["JXBID"]); class != "" {
				course["teaching_class_id"] = class
			}
			if teachers := teacherNames(firstValue(row, "teachers", "teacherName", "SKJS")); len(teachers) > 0 {
				course["teachers"] = teachers
			}
			courses = append(courses, course)
		}
		result[spec[1]] = courses
	}
	TimetableClassNatures(result).Fill(result)
	return result, nil
}
