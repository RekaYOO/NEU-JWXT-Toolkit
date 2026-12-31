package academic

import "strings"

// ScoreTeachers 仅包含一个学期本人正式课表中的课程号、教学班和教师。
type ScoreTeachers map[string]map[string][]string

func teacherNames(value any) []string {
	names, ok := value.([]string)
	if !ok {
		names = listNames(value)
	}
	var result []string
	for _, name := range names {
		for _, part := range listNames(name) {
			switch part {
			case "-", "--", "暂无", "未安排", "待定", "未提供":
				continue
			}
			if strings.Trim(part, "0123456789") != "" {
				result = append(result, part)
			}
		}
	}
	return uniqueJWXK(result)
}

func TimetableScoreTeachers(schedule map[string]any) ScoreTeachers {
	index := ScoreTeachers{}
	for _, section := range []string{"courses", "unscheduled", "practices"} {
		for _, row := range reportRowsOf(schedule[section]) {
			code := strings.ToUpper(strings.TrimSpace(Text(row["course_code"])))
			if code == "" || row["preselected"] == true {
				continue
			}
			class := strings.TrimSpace(Text(row["teaching_class_id"]))
			if index[code] == nil {
				index[code] = map[string][]string{}
			}
			// 保留没有教师的班，避免同课多班被误认为只有一个班。
			names := teacherNames(row["teachers"])
			index[code][class] = uniqueJWXK(append(index[code][class], names...))
		}
	}
	return index
}

func (index ScoreTeachers) Teacher(score Score) string {
	if score.Teacher != "" {
		return score.Teacher
	}
	classes := index[strings.ToUpper(strings.TrimSpace(score.Code))]
	if class := strings.TrimSpace(score.TeachingClassID); class != "" {
		return strings.Join(classes[class], "、")
	}
	if len(classes) == 1 {
		for _, names := range classes {
			return strings.Join(names, "、")
		}
	}
	return ""
}
