package application

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

const researchBooks = "research-books"
const maxJournalWeeks = 104
const journalTime = "2006-01-02T15:04"

type journalSlot struct {
	Day   int    `json:"day"`
	Start string `json:"start"`
	End   string `json:"end"`
}
type journalWeek struct {
	Start           string `json:"start_at"`
	End             string `json:"end_at"`
	MentorStart     string `json:"mentor_start_at"`
	MentorEnd       string `json:"mentor_end_at"`
	Content         string `json:"content"`
	Separate        bool   `json:"separate,omitempty"`
	TrainingContent string `json:"training_content,omitempty"`
	Complete        bool   `json:"complete"`
	Custom          bool   `json:"custom"`
	Revision        int64  `json:"revision"`
}

// Old drafts only have Content and therefore keep sharing it with XLNR.
func (w journalWeek) formContent() string {
	if w.Separate {
		return w.TrainingContent
	}
	return w.Content
}

func (w journalWeek) hasText() bool {
	return w.Content != "" || w.TrainingContent != ""
}

const minSummaryLength = 2500

type researchSummary struct {
	Title   string `json:"title"`
	Content string `json:"content"`
}

func (summary *researchSummary) length() int {
	if summary == nil {
		return 0
	}
	count := 0
	for _, r := range summary.Content {
		if !unicode.IsSpace(r) && !unicode.IsControl(r) && !unicode.In(r, unicode.Cf) {
			count++
		}
	}
	return count
}

type researchBook struct {
	Batch    string           `json:"batch_id,omitempty"`
	Record   string           `json:"record_id,omitempty"`
	Title    string           `json:"title,omitempty"`
	Account  string           `json:"account"`
	Name     string           `json:"name"`
	College  string           `json:"college"`
	Major    string           `json:"major"`
	Mentor   string           `json:"mentor"`
	Anchor   string           `json:"anchor"`
	Training journalSlot      `json:"training"`
	Guidance journalSlot      `json:"guidance"`
	Weeks    []journalWeek    `json:"weeks"`
	Summary  *researchSummary `json:"summary,omitempty"`
}

func journalToday() string { return time.Now().In(time.FixedZone("CST", 8*3600)).Format(time.DateOnly) }

func (slot journalSlot) valid() bool {
	start, err := time.Parse("15:04", slot.Start)
	end, errEnd := time.Parse("15:04", slot.End)
	return slot.Day >= 0 && slot.Day < 7 && err == nil && errEnd == nil && start.Before(end) && len(slot.Start) == 5 && len(slot.End) == 5
}

// Older drafts stored the chosen day itself, including Sundays. Expand the
// cover to the whole week without moving any recorded training sessions.
func (book researchBook) lastSaturday() string {
	anchor, err := time.Parse(time.DateOnly, book.Anchor)
	if err != nil {
		return book.Anchor
	}
	return anchor.AddDate(0, 0, 6-int(anchor.Weekday())).Format(time.DateOnly)
}

func (book researchBook) firstSunday() time.Time {
	anchor, _ := time.Parse(time.DateOnly, book.Anchor)
	return anchor.AddDate(0, 0, -int(anchor.Weekday())-7*(len(book.Weeks)-1))
}

func (book researchBook) validate() error {
	if summary := book.Summary; summary != nil {
		if utf8.RuneCountInString(summary.Title) > 120 || strings.ContainsAny(summary.Title, "\r\n") {
			return errors.New("学习总结标题限一行，最多 120 字")
		}
		if utf8.RuneCountInString(summary.Content) > 50000 {
			return errors.New("学习总结正文最多 50000 字")
		}
	}
	if utf8.RuneCountInString(book.Title) > 300 {
		return errors.New("课题名称最多 300 字")
	}
	anchor, err := time.Parse(time.DateOnly, book.Anchor)
	if err != nil || anchor.Year() < 2000 || len(book.Weeks) < 1 || len(book.Weeks) > maxJournalWeeks || !book.Training.valid() || !book.Guidance.valid() {
		return errors.New("请检查排期日期和每周起止时间")
	}
	for _, value := range []string{book.Name, book.Mentor, book.College, book.Major} {
		if utf8.RuneCountInString(value) > 100 || strings.ContainsAny(value, "\r\n") {
			return errors.New("基础资料每项最多 100 字")
		}
	}
	sunday := book.firstSunday()
	for i, w := range book.Weeks {
		if utf8.RuneCountInString(w.Content) > 1000 || utf8.RuneCountInString(w.TrainingContent) > 1000 {
			return fmt.Errorf("第 %d 周的科研训练情况和教务训练内容各限 1000 字", i+1)
		}
		if w.Complete && (strings.TrimSpace(w.Content) == "" || strings.TrimSpace(w.formContent()) == "") {
			return fmt.Errorf("请补全第 %d 周的科研训练情况和教务训练内容", i+1)
		}
		first := sunday.AddDate(0, 0, 7*i)
		nextSunday := first.AddDate(0, 0, 7)
		for _, value := range []string{w.Start, w.End, w.MentorStart, w.MentorEnd} {
			date, err := time.Parse(journalTime, value)
			if err != nil || date.Format(journalTime) != value || date.Before(first) || !date.Before(nextSunday) {
				return fmt.Errorf("第 %d 周的时间须在本周周日至周六内", i+1)
			}
		}
		if w.Start >= w.End || w.MentorStart >= w.MentorEnd {
			return fmt.Errorf("第 %d 周结束时间须晚于开始时间", i+1)
		}
	}
	return nil
}

func (api *API) researchBookHandler(response http.ResponseWriter, request *http.Request) {
	session, ok := api.requireSession(response, request)
	if !ok {
		return
	}
	ctx := request.Context()
	batch, id := request.PathValue("batch"), request.PathValue("record_id")
	if !academic.ValidEvaluationID(id) || !academic.ValidEvaluationID(batch) {
		writeJSON(response, 422, map[string]string{"detail": "科研批次或确认编号无效"})
		return
	}
	key := researchFavoriteKey(batch, id)
	document, err := api.database.Read(ctx, session.Account, researchBooks, key)
	exists := err == nil
	if exists && document.Deleted {
		api.documentError(response, store.ErrConflict)
		return
	}
	if !exists && !errors.Is(err, store.ErrMissing) {
		api.documentError(response, err)
		return
	}
	var book researchBook
	if exists && (json.Unmarshal(document.Payload, &book) != nil || book.Account != session.Account || len(book.Weeks) < 1 || len(book.Weeks) > maxJournalWeeks) {
		api.documentError(response, store.ErrConflict)
		return
	}
	today := journalToday()
	response.Header().Set("Cache-Control", "no-store")
	if request.Method == "PUT" {
		var input struct {
			Link *struct {
				Batch  string `json:"batch_id"`
				Record string `json:"record_id"`
			} `json:"link,omitempty"`
			Revision int64        `json:"revision"`
			Data     researchBook `json:"data"`
		}
		if !decodeJSON(response, request, &input) {
			return
		}
		if input.Revision != document.Revision || input.Data.Account != session.Account {
			api.documentError(response, store.ErrConflict)
			return
		}
		if input.Link != nil {
			if !exists || batch != "local" || input.Link.Batch == "local" || !academic.ValidEvaluationID(input.Link.Batch) || !academic.ValidEvaluationID(input.Link.Record) {
				api.documentError(response, store.ErrConflict)
				return
			}
			batch, id = input.Link.Batch, input.Link.Record
		}
		input.Data.Batch, input.Data.Record = batch, id
		if (!exists || input.Link != nil) && batch != "local" {
			snapshot, err := api.researchCache(ctx, session)
			if err != nil {
				api.documentError(response, err)
				return
			}
			row := researchRowsByID(snapshot, "confirmed_topics", "record_id")[id]
			rowBatch := academic.Text(row["batch_id"])
			if rowBatch == "" {
				rowBatch = academic.Text(academic.Object(snapshot["batch"])["batch_id"])
			}
			if row == nil || rowBatch != batch {
				writeJSON(response, 409, map[string]string{"detail": "请先刷新已确认课题再创建记录本"})
				return
			}
			input.Data.Title = academic.Text(row["title"])
			if mentor := academic.Text(row["advisor_name"]); mentor != "" {
				input.Data.Mentor = mentor
			}
		}
		// Older clients only send weekly records. Clearing the summary uses an
		// explicit object with empty content, never an omitted field.
		if input.Data.Summary == nil {
			input.Data.Summary = book.Summary
		}
		if err := input.Data.validate(); err != nil {
			writeJSON(response, 422, map[string]string{"detail": err.Error()})
			return
		}
		input.Data.Anchor = input.Data.lastSaturday()
		// Resizing preserves calendar weeks, including their revision history.
		offset := 0
		if exists && len(book.Weeks) != len(input.Data.Weeks) {
			offset = int(input.Data.firstSunday().Sub(book.firstSunday()) / (7 * 24 * time.Hour))
			for i, old := range book.Weeks {
				if (i < offset || i-offset >= len(input.Data.Weeks)) && (old.hasText() || old.Custom || old.Complete) {
					writeJSON(response, 422, map[string]string{"detail": fmt.Sprintf("新排期会移除第 %d 周的记录，请调整周数或截止日", i+1)})
					return
				}
			}
		}
		for i, w := range input.Data.Weeks {
			var previous journalWeek
			if source := i + offset; source >= 0 && source < len(book.Weeks) {
				previous = book.Weeks[source]
			}
			w.Revision = previous.Revision
			if w != previous {
				w.Revision++
			}
			input.Data.Weeks[i] = w
		}
		book = input.Data
		data, err := json.Marshal(book)
		if err != nil {
			api.documentError(response, err)
			return
		}
		if input.Link != nil {
			changes := []store.DocumentChange{
				{Namespace: researchBooks, Key: researchFavoriteKey(batch, id), Payload: data},
				{Namespace: researchBooks, Key: key, Payload: json.RawMessage("{}"), Revision: input.Revision, Deleted: true},
			}
			documents, saveErr := api.database.SaveBatchForSession(ctx, session, changes)
			if saveErr != nil {
				api.documentError(response, saveErr)
				return
			}
			document = documents[0]
		} else {
			document, err = api.database.SaveForSession(ctx, session, researchBooks, key, data, input.Revision, false)
		}
		if err != nil {
			api.documentError(response, err)
			return
		}
	}
	if strings.HasSuffix(request.URL.Path, "/export") {
		if !exists {
			api.documentError(response, store.ErrMissing)
			return
		}
		if request.URL.Query().Get("revision") != fmt.Sprint(document.Revision) {
			api.documentError(response, store.ErrConflict)
			return
		}
		if strings.HasSuffix(request.URL.Path, "/summary/export") {
			writeSummaryExport(response, book)
		} else {
			writeResearchExport(response, book, request.URL.Query().Get("weeks"), today)
		}
		return
	}
	var data any
	if document.Revision > 0 {
		book.Anchor = book.lastSaturday()
		data = book
	}
	defaults := map[string]string{"account": session.Account}
	if !exists && request.Method == "GET" {
		if entry, err := api.database.ReadCache(ctx, session, "academic-report", "default"); err == nil {
			var report map[string]any
			if json.Unmarshal(entry.Payload, &report) == nil {
				defaults["name"] = academic.Text(report["student_name"])
				defaults["major"] = academic.Text(report["major"])
				defaults["college"] = academic.Text(report["college"])
			}
		}
	}
	result := map[string]any{"data": data, "revision": document.Revision, "today": today, "defaults": defaults}
	if request.Method == http.MethodGet && batch != "local" && book.Summary != nil {
		op, _, err := api.readAttachmentOperation(ctx, session, "summary-"+key)
		if err == nil && op.State == "pending" {
			result["summary_pending"] = true
		}
	}
	writeJSON(response, 200, result)
}

func (api *API) listResearchBooks(response http.ResponseWriter, request *http.Request) {
	session, ok := api.requireSession(response, request)
	if !ok {
		return
	}
	documents, err := api.database.ListDocuments(request.Context(), session, researchBooks)
	if err != nil {
		api.documentError(response, err)
		return
	}
	books := []map[string]any{}
	for _, doc := range documents {
		var book researchBook
		if json.Unmarshal(doc.Payload, &book) != nil || book.Account != session.Account || book.Record == "" {
			continue
		}
		completed, drafts := 0, 0
		for _, week := range book.Weeks {
			if week.Complete {
				completed++
			} else if week.hasText() {
				drafts++
			}
		}
		books = append(books, map[string]any{
			"batch_id": book.Batch, "record_id": book.Record, "title": book.Title, "advisor_name": book.Mentor,
			"anchor": book.lastSaturday(), "completed": completed, "drafts": drafts, "week_count": len(book.Weeks),
			"summary_length": book.Summary.length(),
		})
	}
	response.Header().Set("Cache-Control", "no-store")
	writeJSON(response, 200, map[string]any{"books": books})
}
