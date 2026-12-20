package application

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"encoding/xml"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"testing"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

const summaryBookPath = "/api/research-training/books/batch/record"

func summaryXML(t *testing.T, data []byte) string {
	t.Helper()
	archive, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		t.Fatal(err)
	}
	file, err := archive.Open("word/document.xml")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	body, err := io.ReadAll(file)
	if err != nil || xml.Unmarshal(body, new(any)) != nil {
		t.Fatal("invalid summary Word XML")
	}
	return string(body)
}

func TestResearchSummaryDraftAndExport(t *testing.T) {
	_, handler := testApplication(t, "local-single")
	cookie := loginCookie(t, handler, "student")
	const path = "/api/research-training/books/local/paper"
	const offline = "/api/offline/research-training/books/local/paper/summary/export"
	book := exampleBook()
	book.Title = "测试课题"
	book.Summary = &researchSummary{Title: "学习 <总结> & 反思", Content: "　第一段 A&B\r\n\n第二段 <正文>\u200b"}
	if book.Summary.length() != 13 {
		t.Fatal(book.Summary.length())
	}
	body, _ := json.Marshal(map[string]any{"data": book, "revision": 0})
	researchResponse(t, handler, cookie, "PUT", path, string(body))
	if res := apiRequest(handler, "GET", offline+"?revision=0", "", nil); res.Code != http.StatusConflict {
		t.Fatal(res.Code)
	}
	res := apiRequest(handler, "GET", offline+"?revision=1", "", nil)
	if res.Code != 200 || res.Header().Get("Content-Type") != wordMedia {
		t.Fatal(res.Code)
	}
	data := summaryXML(t, res.Body.Bytes())
	for _, wanted := range []string{"学习 &lt;总结&gt; &amp; 反思", "测试课题", book.Name, book.Account, "第一段 A&amp;B</w:t></w:r></w:p><w:p>", "第二段 &lt;正文&gt;"} {
		if !strings.Contains(data, wanted) {
			t.Fatal("missing summary content", wanted)
		}
	}
	for _, excluded := range []string{"{{", "科研训练记录表", "第一周", "<w:tbl>", "w:type=\"page\""} {
		if strings.Contains(data, excluded) {
			t.Fatal("unexpected summary data", excluded)
		}
	}
	// An older client edits the weekly portion and omits the summary field.
	book.Summary = nil
	book.Weeks[1].Content = "新周记录"
	body, _ = json.Marshal(map[string]any{"data": book, "revision": 1})
	updated := researchResponse(t, handler, cookie, "PUT", path, string(body))
	if updated["data"].(map[string]any)["summary"] == nil {
		t.Fatal("summary dropped during weekly edit")
	}
	if next := apiRequest(handler, "GET", offline+"?revision=2", "", nil); !bytes.Equal(next.Body.Bytes(), res.Body.Bytes()) {
		t.Fatal("weekly edit changed the summary")
	}
	if res := apiRequest(handler, "POST", path+"/summary/submit", `{"revision":2}`, cookie); res.Code == 200 {
		t.Fatal("unlinked summary upload")
	}
	if res := apiRequest(handler, "POST", "/api/offline/research-training/books/batch/record/summary/submit", "{}", cookie); res.Code == 200 {
		t.Fatal("offline write")
	}
}

type summaryTestClient struct {
	testCampusClient
	mode, token, attachment string
	uploads, saves          int
	file                    []byte
}

func (c *summaryTestClient) UploadResearchSummary(_ context.Context, scope, filename string, data []byte) ([]byte, error) {
	c.uploads++
	if filename != summaryFilename || !bytes.HasPrefix(data, []byte("PK")) {
		return nil, errors.New("wrong summary file")
	}
	c.token, c.file = scope+"1", data
	if c.mode == "closed" {
		return []byte(`{"success":false,"msg":"尚未开放"}`), nil
	}
	if c.mode == "changed" {
		c.attachment = "another-file"
	}
	return []byte(`{"success":true}`), nil
}

func (c *summaryTestClient) Request(_ context.Context, method, target string, form url.Values) ([]byte, error) {
	switch {
	case strings.HasSuffix(target, "/kyxl/yqrktcxlb.do"):
		row := map[string]any{"WID": "record", "PCWID": "batch", "KTWID": "topic", "YJTM": "示例课题", "ZJS": 0, "XXZJFJ": c.attachment}
		if c.mode == "missing" {
			delete(row, "XXZJFJ")
		}
		return json.Marshal(map[string]any{"code": "0", "datas": map[string]any{"yqrktcxlb": map[string]any{"rows": []any{row}}}})
	case strings.HasSuffix(target, "/kyxlneu/api/kyxl/yqrkt/saveXszjfj.do"):
		c.saves++
		if method != "POST" || len(form) != 2 || form.Get("WID") != "record" || form.Get("XXZJFJ") != c.token || c.token == "" {
			return nil, errors.New("wrong summary form")
		}
		switch c.mode {
		case "rejected":
			return []byte(`{"code":"0","datas":{"saveXszjfj":{"extParams":{"code":"0","msg":"已截止"}}}}`), nil
		case "unknown":
			return nil, errors.New("timeout")
		}
		c.attachment = c.token
		if c.mode == "lost" {
			return nil, errors.New("timeout after save")
		}
		return []byte(`{"code":"0","datas":{"saveXszjfj":{"extParams":{"code":"1"}}}}`), nil
	default:
		return nil, errors.New("route unavailable")
	}
}

func TestResearchSummarySubmission(t *testing.T) {
	for _, tc := range []struct {
		mode, state    string
		uploads, saves int
	}{
		{"missing", "unavailable", 0, 0}, {"short", "not_sent", 0, 0}, {"closed", "closed", 1, 0},
		{"changed", "conflict", 1, 0}, {"rejected", "closed", 1, 1}, {"lost", "confirmed", 1, 1},
		{"unknown", "unknown", 1, 1}, {"success", "confirmed", 1, 1}, {"replace", "confirmed", 1, 1},
	} {
		t.Run(tc.mode, func(t *testing.T) {
			api, handler := testApplication(t, "local-single")
			client := &summaryTestClient{testCampusClient: testCampusClient{account: "student"}, mode: tc.mode}
			if tc.mode == "replace" {
				client.attachment = "already-uploaded"
			}
			api.accounts.factory = func(string) (CampusClient, error) { return client, nil }
			cookie := loginCookie(t, handler, "student")
			ctx := context.Background()
			session, _ := api.database.Session(ctx, cookie.Value)
			payload := json.RawMessage(`{"batch":{"batch_id":"batch"},"confirmed_topics":[{"record_id":"record","title":"示例课题"}]}`)
			if _, err := api.database.CommitCache(ctx, session, store.CacheEntry{Resource: "research-training", Variant: "default", SchemaVersion: 1, Payload: payload, Revision: "r"}, "test", nil); err != nil {
				t.Fatal(err)
			}
			book := exampleBook()
			book.Summary = &researchSummary{Content: strings.Repeat("文", 2500)}
			if tc.mode == "short" {
				book.Summary.Content = strings.Repeat("文", 2499) + " \n　\u200b"
			}
			body, _ := json.Marshal(map[string]any{"revision": 0, "data": book})
			researchResponse(t, handler, cookie, "PUT", summaryBookPath, string(body))
			status := func() map[string]any {
				return researchResponse(t, handler, cookie, "GET", summaryBookPath+"/summary/status?revision=1", "")
			}
			preflight := status()
			if client.uploads != 0 || client.saves != 0 {
				t.Fatal("preflight wrote data")
			}
			if tc.mode == "missing" {
				if preflight["state"] != tc.state {
					t.Fatal(preflight)
				}
				return
			}
			if preflight["state"] != "ready" || preflight["has_attachment"] != (tc.mode == "replace") {
				t.Fatal(preflight)
			}
			submit := func(replace bool) map[string]any {
				body, _ := json.Marshal(map[string]any{"revision": 1, "version": preflight["version"], "replace": replace})
				return researchResponse(t, handler, cookie, "POST", summaryBookPath+"/summary/submit", string(body))
			}
			if tc.mode == "replace" && submit(false)["state"] != "conflict" {
				t.Fatal("silent overwrite")
			}
			if got := submit(tc.mode == "replace"); got["state"] != tc.state {
				t.Fatal(got)
			}
			if tc.state == "unknown" {
				if saved := researchResponse(t, handler, cookie, "GET", summaryBookPath, ""); saved["summary_pending"] != true {
					t.Fatal("reopened draft lost the pending verification")
				}
				if submit(false)["state"] != "unknown" {
					t.Fatal("pending state lost")
				}
				client.attachment = client.token
				if status()["state"] != "confirmed" {
					t.Fatal("verification failed")
				}
				if saved := researchResponse(t, handler, cookie, "GET", summaryBookPath, ""); saved["summary_pending"] == true {
					t.Fatal("verified draft still pending")
				}
			}
			if tc.state == "confirmed" {
				if submit(false)["state"] != "confirmed" {
					t.Fatal("replay not detected")
				}
				download := apiRequest(handler, "GET", summaryBookPath+"/summary/export?revision=1", "", cookie)
				if !bytes.Equal(client.file, download.Body.Bytes()) {
					t.Fatal("export and attachment differ")
				}
			}
			if client.uploads != tc.uploads || client.saves != tc.saves {
				t.Fatal(client.uploads, client.saves)
			}
		})
	}
}
