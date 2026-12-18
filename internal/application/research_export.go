package application

import (
	"archive/zip"
	"bytes"
	_ "embed"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"strconv"
	"strings"
	"time"
)

//go:embed research_template.docx
var researchTemplate []byte

func wordText(s string) string {
	var b bytes.Buffer
	xml.EscapeText(&b, []byte(strings.ReplaceAll(s, "\r\n", "\n")))
	return strings.ReplaceAll(b.String(), "&#xA;", "</w:t><w:br/><w:t xml:space=\"preserve\">")
}

func journalDate(value string) string {
	date, _ := time.Parse(time.DateOnly, value[:10])
	return date.Format("2006年1月2日")
}

func journalPeriod(start, end string) string {
	from, _ := time.Parse(journalTime, start)
	until, _ := time.Parse(journalTime, end)
	return from.Format("1月2日 15:04") + " — " + until.Format("1月2日 15:04")
}

// The cover always spans the full schedule. Only the tables are filtered.
func (book researchBook) renderDocument(source, today string, weeks []journalWeek) (string, error) {
	cover, rest, found := strings.Cut(source, "<!--weekly-table-->")
	table, tail, section := strings.Cut(rest, "<w:sectPr")
	if !found || !section {
		return "", errors.New("invalid journal template")
	}
	cover = strings.NewReplacer("{{range}}", book.firstSunday().Format("2006年1月2日")+" 至 "+journalDate(book.lastSaturday()),
		"{{name}}", wordText(book.Name), "{{mentor}}", wordText(book.Mentor), "{{account}}", wordText(book.Account), "{{college}}", wordText(book.College), "{{major}}", wordText(book.Major), "{{today}}", journalDate(today)).Replace(cover)
	var result strings.Builder
	result.WriteString(cover)
	for _, week := range weeks {
		result.WriteString("<w:p><w:r><w:br w:type=\"page\"/></w:r></w:p>")
		result.WriteString(strings.NewReplacer("{{training}}", journalPeriod(week.Start, week.End), "{{guidance}}", journalPeriod(week.MentorStart, week.MentorEnd), "{{content}}", wordText(week.Content)).Replace(table))
	}
	result.WriteString("<w:sectPr" + tail)
	return result.String(), nil
}

func (book researchBook) wordFile(today string, weeks []journalWeek) ([]byte, error) {
	src, err := zip.NewReader(bytes.NewReader(researchTemplate), int64(len(researchTemplate)))
	if err != nil {
		return nil, err
	}
	var output bytes.Buffer
	dest := zip.NewWriter(&output)
	for _, part := range src.File {
		if part.Name != "word/document.xml" {
			if err := dest.Copy(part); err != nil {
				return nil, err
			}
			continue
		}
		body, err := part.Open()
		if err != nil {
			return nil, err
		}
		data, err := io.ReadAll(body)
		body.Close()
		if err != nil {
			return nil, err
		}
		content, err := book.renderDocument(string(data), today, weeks)
		if err != nil {
			return nil, err
		}
		writer, err := dest.Create(part.Name)
		if err != nil {
			return nil, err
		}
		if _, err = io.WriteString(writer, content); err != nil {
			return nil, err
		}
	}
	if err := dest.Close(); err != nil {
		return nil, err
	}
	return output.Bytes(), nil
}

func (book researchBook) weekArchive(weeks []int, today string) ([]byte, error) {
	var output bytes.Buffer
	archive := zip.NewWriter(&output)
	for _, number := range weeks {
		data, err := book.wordFile(today, book.Weeks[number-1:number])
		if err != nil {
			return nil, err
		}
		writer, err := archive.Create(fmt.Sprintf("科研训练记录表-第%02d周.docx", number))
		if err != nil {
			return nil, err
		}
		if _, err = writer.Write(data); err != nil {
			return nil, err
		}
	}
	if err := archive.Close(); err != nil {
		return nil, err
	}
	return output.Bytes(), nil
}

func writeResearchExport(response http.ResponseWriter, book researchBook, selection, today string) {
	var weeks []int
	if selection != "" {
		seen := map[int]bool{}
		for _, value := range strings.Split(selection, ",") {
			number, err := strconv.Atoi(value)
			if err != nil || number < 1 || number > len(book.Weeks) || seen[number] {
				writeJSON(response, 422, map[string]string{"detail": "请选择有效周次"})
				return
			}
			seen[number] = true
			weeks = append(weeks, number)
		}
	}
	filename := "科研训练记录本.docx"
	media := "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
	var data []byte
	var err error
	if len(weeks) > 1 {
		filename, media = "分周科研训练记录表.zip", "application/zip"
		data, err = book.weekArchive(weeks, today)
	} else {
		selected := book.Weeks
		if len(weeks) == 1 {
			filename = fmt.Sprintf("科研训练记录表-第%02d周.docx", weeks[0])
			selected = book.Weeks[weeks[0]-1 : weeks[0]]
		}
		data, err = book.wordFile(today, selected)
	}
	if err != nil {
		writeJSON(response, 500, map[string]string{"detail": "记录本生成失败"})
		return
	}
	response.Header().Set("Content-Type", media)
	response.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": filename}))
	response.Write(data)
}
