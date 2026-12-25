package academic

import (
	"context"
	"regexp"
	"strings"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/campus"
)

// 专用性质字段保留教务原文。只有从标题和标签推断时才使用 timetableNaturePattern。
func timetableNature(values ...any) string {
	for _, value := range values {
		raw, _ := value.(string)
		label := strings.TrimSpace(raw)
		switch label {
		case "01":
			return "必修"
		case "02":
			return "选修"
		}
		if strings.Trim(label, "0123456789") != "" {
			return label
		}
	}
	return ""
}

// A blank class denotes a plan entry. Enrollment and snapshot matches must
// include the teaching class: two classes of the same course can differ.
type timetableNatureKey struct{ code, class string }
type TimetableNatures map[timetableNatureKey]string

func (index TimetableNatures) add(code, class, label string) {
	if code == "" || label == "" {
		return
	}
	key := timetableNatureKey{code, class}
	if previous, exists := index[key]; exists && previous != label {
		label = "" // Keep an ambiguous match ambiguous, regardless of row order.
	}
	index[key] = label
}

var planTermName = regexp.MustCompile(`^(\d{4})[-–—－](\d{4})(?:学年)?([秋春])季?(?:学期)?$`)

// 旧课业报告的选课学期可能只有中文显示名。
func planTermCode(value string) string {
	value = strings.Join(strings.Fields(value), "")
	match := planTermName.FindStringSubmatch(value)
	if match == nil {
		return value
	}
	semester := "1"
	if match[3] == "春" {
		semester = "2"
	}
	return match[1] + "-" + match[2] + "-" + semester
}

func TimetablePlanNatures(report map[string]any, term string) TimetableNatures {
	index := TimetableNatures{}
	visitReportCourses(report, func(row map[string]any) {
		if planTermCode(firstText(row["select_term_code"], row["term_code"])) == term {
			index.add(Text(row["course_code"]), "", timetableNature(row["course_nature"]))
		}
	})
	return index
}

func FetchEnrollmentNatures(ctx context.Context, requester Requester, term, account string) (TimetableNatures, error) {
	rows, err := fetchOfficialEnrollmentRows(ctx, requester, term)
	if err != nil {
		return nil, err
	}
	index := TimetableNatures{}
	for _, row := range rows {
		for _, key := range []string{"XH", "studentId"} {
			if id := strings.TrimSpace(Text(row[key])); id != "" && id != account {
				return nil, &campus.Error{Code: "ACADEMIC_IDENTITY_MISMATCH", Message: "选课记录与当前账号不一致"}
			}
		}
		if class := Text(row["JXBID"]); class != "" && firstText(row["XNXQDM"], term) == term {
			index.add(Text(row["KCH"]), class, timetableNature(row["KCXZDM_DISPLAY"], row["KCXZ_DISPLAY"], row["KCXZDM"]))
		}
	}
	return index, nil
}

func TimetableClassNatures(payload map[string]any) TimetableNatures {
	index := TimetableNatures{}
	for _, course := range reportRowsOf(payload["courses"]) {
		if class := Text(course["teaching_class_id"]); class != "" {
			index.add(Text(course["course_code"]), class, timetableNature(course["course_nature"]))
		}
	}
	return index
}

// Fill only missing properties. Return whether any identifiable class still
// needs a lookup. Laboratory entries use [实] and a parent-project-group code.
func (index TimetableNatures) Fill(payload map[string]any) bool {
	missing := false
	for _, course := range reportRowsOf(payload["courses"]) {
		code := Text(course["course_code"])
		if code == "" || Text(course["course_nature"]) != "" {
			continue
		}
		class := Text(course["teaching_class_id"])
		label, found := index[timetableNatureKey{code, class}]
		if !found {
			label, found = index[timetableNatureKey{code, ""}]
		}
		if !found && strings.HasPrefix(Text(course["course_name"]), "[实]") {
			parts := strings.Split(code, "-")
			if len(parts) == 3 && parts[1] != "" && parts[2] != "" {
				label = index[timetableNatureKey{parts[0], ""}]
			}
		}
		if label != "" {
			course["course_nature"] = label
		} else {
			missing = true
		}
	}
	return missing
}
