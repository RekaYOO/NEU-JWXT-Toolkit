package application

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"encoding/xml"
	"io"
	"strings"
	"testing"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

const journalWeeks = 14

func exampleBook() researchBook {
	book := researchBook{Account: "student", Name: "示例学生", Major: "示例专业", College: "示例学院", Mentor: "示例导师", Anchor: "2024-03-02", Training: journalSlot{2, "14:00", "17:00"}, Guidance: journalSlot{2, "14:00", "15:00"}}
	for i := 0; i < journalWeeks; i++ {
		date := time.Date(2024, 2, 27, 0, 0, 0, 0, time.UTC).AddDate(0, 0, 7*(i-journalWeeks+1)).Format(time.DateOnly)
		book.Weeks = append(book.Weeks, journalWeek{Start: date + "T14:00", End: date + "T17:00", MentorStart: date + "T14:00", MentorEnd: date + "T15:00"})
	}
	book.Weeks[0].Content = "第一周 A & B\n详细内容"
	book.Weeks[2].Content = "第三周 <正文>"
	return book
}

func TestResearchBookDraftAndExport(t *testing.T) {
	api, handler := testApplication(t, "local-single")
	cookie := loginCookie(t, handler, "student")
	ctx := context.Background()
	session, _ := api.database.Session(ctx, cookie.Value)
	payload := json.RawMessage(`{"batch":{"batch_id":"batch"},"confirmed_topics":[{"record_id":"record","batch_id":"batch"}]}`)
	_, err := api.database.CommitCache(ctx, session, store.CacheEntry{Resource: "research-training", Variant: "default", SchemaVersion: 1, Payload: payload, Revision: "r"}, "test", nil)
	if err != nil {
		t.Fatal(err)
	}
	const path = "/api/research-training/books/batch/record"
	book := exampleBook()
	body, _ := json.Marshal(map[string]any{"data": book, "revision": 0})
	saved := researchResponse(t, handler, cookie, "PUT", path, string(body))
	if saved["revision"] != float64(1) {
		t.Fatal(saved)
	}
	if res := apiRequest(handler, "PUT", path, string(body), cookie); res.Code != 409 {
		t.Fatal(res.Code)
	}
	if res := apiRequest(handler, "PUT", "/api/documents/research-books/fake", string(body), cookie); res.Code != 403 {
		t.Fatal(res.Code)
	}
	offline := "/api/offline/research-training/books/batch/record"
	reread := researchResponse(t, handler, cookie, "GET", offline, "")
	if reread["revision"] != float64(1) {
		t.Fatal(reread)
	}
	for _, selection := range []string{"", "1", "1,3"} {
		result := apiRequest(handler, "GET", offline+"/export?revision=1&weeks="+selection, "", cookie)
		if result.Code != 200 {
			t.Fatal(result.Code, result.Body.String())
		}
		archive, err := zip.NewReader(bytes.NewReader(result.Body.Bytes()), int64(result.Body.Len()))
		if err != nil {
			t.Fatal(err)
		}
		if selection == "1,3" {
			if len(archive.File) != 2 {
				t.Fatal("wrong number of files")
			}
			continue
		}
		file, err := archive.Open("word/document.xml")
		if err != nil {
			t.Fatal(err)
		}
		content, err := io.ReadAll(file)
		file.Close()
		if err != nil || xml.Unmarshal(content, new(any)) != nil {
			t.Fatal("invalid XML")
		}
		raw := string(content)
		count := journalWeeks
		if selection != "" {
			count = 1
		}
		if strings.Count(raw, "<w:tbl>") != count || strings.Contains(raw, "{{") || !strings.Contains(raw, "A &amp; B</w:t><w:br/>") || strings.Contains(raw, "第三周") != (selection == "") {
			t.Fatal("incorrect Word data", selection)
		}
	}
}

func TestResearchDraftSurvivesReopenAndCacheLoss(t *testing.T) {
	directory := t.TempDir()
	const path = "/api/research-training/books/batch/record"
	for _, phase := range []string{"save", "resume", "verify"} {
		if !t.Run(phase, func(t *testing.T) {
			api, handler := testApplicationAt(t, "local-single", directory)
			cookie := loginCookie(t, handler, "student")
			ctx := context.Background()
			session, err := api.database.Session(ctx, cookie.Value)
			if err != nil {
				t.Fatal(err)
			}
			if phase == "save" {
				payload := json.RawMessage(`{"confirmed_topics":[{"record_id":"record","batch_id":"batch"}]}`)
				_, err = api.database.CommitCache(ctx, session, store.CacheEntry{Resource: "research-training", Variant: "default", SchemaVersion: 1, Payload: payload, Revision: "r"}, "test", nil)
				if err != nil {
					t.Fatal(err)
				}
				body, _ := json.Marshal(map[string]any{"data": exampleBook(), "revision": 0})
				researchResponse(t, handler, cookie, "PUT", path, string(body))
				if _, _, err := api.resources.Delete(ctx, session, "research-training", "default"); err != nil {
					t.Fatal(err)
				}
				return
			}
			current := researchResponse(t, handler, cookie, "GET", path, "")
			encoded, _ := json.Marshal(current["data"])
			var book researchBook
			if json.Unmarshal(encoded, &book) != nil || len(book.Weeks) != 14 || book.Weeks[0].Content != exampleBook().Weeks[0].Content {
				t.Fatal("draft lost")
			}
			if phase == "resume" {
				book.Weeks[2].Content += "续写"
				book.Weeks[2].Complete = true
				body, _ := json.Marshal(map[string]any{"data": book, "revision": current["revision"]})
				researchResponse(t, handler, cookie, "PUT", path, string(body))
				return
			}
			if book.Weeks[2].Revision != 2 || book.Weeks[0].Revision != 1 || !book.Weeks[2].Complete || !strings.HasSuffix(book.Weeks[2].Content, "续写") {
				t.Fatal("week revision lost")
			}
		}) {
			return
		}
	}
}

func TestStandaloneBookOfflineWithoutCache(t *testing.T) {
	_, handler := testApplication(t, "local-single")
	cookie := loginCookie(t, handler, "student")
	body, _ := json.Marshal(map[string]any{"data": exampleBook(), "revision": 0})
	researchResponse(t, handler, cookie, "PUT", "/api/research-training/books/local/draft", string(body))
	status := researchResponse(t, handler, nil, "GET", "/api/offline/status", "")
	if status["has_research"] != true || status["available"] != true || status["username"] != "student" {
		t.Fatal(status)
	}
	const path = "/api/offline/research-training/books"
	list := researchResponse(t, handler, nil, "GET", path, "")
	if len(list["books"].([]any)) != 1 {
		t.Fatal(list)
	}
	if res := apiRequest(handler, "GET", path+"/local/draft/export?revision=1", "", nil); res.Code != 200 {
		t.Fatal(res.Code)
	}
	if res := apiRequest(handler, "PUT", path+"/local/draft", string(body), nil); res.Code == 200 {
		t.Fatal("offline write")
	}
}

func TestResearchBookLinkConflictAndIsolation(t *testing.T) {
	api, handler := testApplication(t, "remote-multi")
	ctx := context.Background()
	for _, account := range []string{"student", "other"} {
		if err := api.database.AddAccount(ctx, account); err != nil {
			t.Fatal(err)
		}
	}
	cookie := loginCookie(t, handler, "student")
	other := loginCookie(t, handler, "other")
	session, _ := api.database.Session(ctx, cookie.Value)
	payload := json.RawMessage(`{"confirmed_topics":[{"record_id":"record","batch_id":"batch"}]}`)
	_, err := api.database.CommitCache(ctx, session, store.CacheEntry{Resource: "research-training", Variant: "default", SchemaVersion: 1, Payload: payload, Revision: "r"}, "test", nil)
	if err != nil {
		t.Fatal(err)
	}
	const path = "/api/research-training/books/"
	book := exampleBook()
	for _, key := range []string{"local/draft", "batch/record"} {
		book.Weeks[0].Content = key
		body, _ := json.Marshal(map[string]any{"data": book, "revision": 0})
		researchResponse(t, handler, cookie, "PUT", path+key, string(body))
		if res := researchResponse(t, handler, other, "GET", path+key, ""); res["data"] != nil {
			t.Fatal("account leak")
		}
	}
	body, _ := json.Marshal(map[string]any{"data": exampleBook(), "revision": 1, "link": map[string]string{"batch_id": "batch", "record_id": "record"}})
	if res := apiRequest(handler, "PUT", path+"local/draft", string(body), cookie); res.Code != 409 {
		t.Fatal(res.Code)
	}
	for _, key := range []string{"local/draft", "batch/record"} {
		res := researchResponse(t, handler, cookie, "GET", path+key, "")
		data := res["data"].(map[string]any)
		first := data["weeks"].([]any)[0].(map[string]any)
		if res["revision"] != float64(1) || first["content"] != key {
			t.Fatal("book overwritten")
		}
	}
}

func TestResearchBookResizingAndExport(t *testing.T) {
	_, handler := testApplication(t, "local-single")
	cookie := loginCookie(t, handler, "student")
	const path = "/api/research-training/books/local/short"
	book := exampleBook()
	book.Weeks = book.Weeks[2:]
	save := func(revision int) string {
		body, _ := json.Marshal(map[string]any{"data": book, "revision": revision})
		return string(body)
	}
	researchResponse(t, handler, cookie, "PUT", path, save(0))
	book.Weeks = book.Weeks[1:]
	if response := apiRequest(handler, "PUT", path, save(1), cookie); response.Code != 422 {
		t.Fatal("removed a written week", response.Code)
	}
	book = exampleBook()
	saved := researchResponse(t, handler, cookie, "PUT", path, save(1))
	data := saved["data"].(map[string]any)
	shifted := data["weeks"].([]any)[2].(map[string]any)
	if shifted["revision"] != float64(1) {
		t.Fatal("calendar week history lost")
	}
	for i := range book.Weeks {
		book.Weeks[i].Content = ""
	}
	researchResponse(t, handler, cookie, "PUT", path, save(2))
	book.Weeks = book.Weeks[13:]
	researchResponse(t, handler, cookie, "PUT", path, save(3))
	list := researchResponse(t, handler, cookie, "GET", "/api/research-training/books", "")
	if list["books"].([]any)[0].(map[string]any)["week_count"] != float64(1) {
		t.Fatal(list)
	}
	if res := apiRequest(handler, "GET", path+"/export?revision=4&weeks=2", "", cookie); res.Code != 422 {
		t.Fatal(res.Code)
	}
	if res := apiRequest(handler, "GET", path+"/export?revision=4", "", cookie); res.Code != 200 {
		t.Fatal(res.Code)
	}
}

func TestJournalCoverFollowsWeekRange(t *testing.T) {
	book := exampleBook()
	book.Anchor = "2024-02-29"
	book.Weeks[0].Separate = true
	book.Weeks[0].TrainingContent = "仅用于教务"
	book.Weeks[0].Complete = true
	if err := book.validate(); err != nil {
		t.Fatal(err)
	}
	const want = "2023年11月26日 至 2024年3月2日"
	for _, weeks := range [][]journalWeek{book.Weeks, book.Weeks[:1], book.Weeks[13:]} {
		xml, err := book.renderDocument("{{range}}<!--weekly-table-->{{content}}<w:sectPr/>", "2024-01-01", weeks)
		if err != nil || !strings.HasPrefix(xml, want) || strings.Contains(xml, "仅用于教务") || strings.Contains(xml, "第一周") != (weeks[0].Content != "") {
			t.Fatal(xml, err)
		}
	}
	book.Weeks[0].TrainingContent = ""
	if book.validate() == nil {
		t.Fatal("missing separate training content")
	}
}

func TestResearchSingleWeekSundayAnchor(t *testing.T) {
	book := exampleBook()
	book.Anchor = "2024-02-25"
	book.Weeks = book.Weeks[13:]
	week := &book.Weeks[0]
	week.Start = "2024-02-25T00:00"
	week.End = "2024-03-02T23:59"
	if err := book.validate(); err != nil {
		t.Fatal(err)
	}
	if book.firstSunday().Format(time.DateOnly) != book.Anchor || book.lastSaturday() != "2024-03-02" {
		t.Fatal("incomplete leap week")
	}
	week.MentorEnd = "2024-03-03T00:00"
	if book.validate() == nil {
		t.Fatal("accepted the next Sunday")
	}
}

func TestResearchBookValidation(t *testing.T) {
	b := exampleBook()
	b.Weeks = nil
	if b.validate() == nil {
		t.Fatal("accepted empty book")
	}
	b.Weeks = make([]journalWeek, maxJournalWeeks+1)
	if b.validate() == nil {
		t.Fatal("accepted oversized book")
	}
	b = exampleBook()
	if err := b.validate(); err != nil {
		t.Fatal(err)
	}
	future := exampleBook()
	future.Anchor = "2094-03-03"
	for i := range future.Weeks {
		date := future.firstSunday().AddDate(0, 0, i*7).Format(time.DateOnly)
		future.Weeks[i] = journalWeek{Start: date + "T10:00", End: date + "T12:00", MentorStart: date + "T11:00", MentorEnd: date + "T11:30"}
	}
	if err := future.validate(); err != nil {
		t.Fatal(err)
	}
	b.Weeks[0].Content = strings.Repeat("文", 1001)
	if b.validate() == nil {
		t.Fatal("accepted oversized week")
	}
	b.Weeks[0] = b.Weeks[1]
	if b.validate() == nil {
		t.Fatal("accepted wrong week")
	}
}
