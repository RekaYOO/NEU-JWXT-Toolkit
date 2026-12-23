package application

import (
	"context"
	"encoding/json"
	"errors"
	"net/url"
	"strings"
	"testing"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/campus"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

type journalTestClient struct {
	testCampusClient
	mode                   string
	uploadCount, saveCount int
	token                  string
	row                    map[string]any
}

func (c *journalTestClient) UploadResearchJournal(_ context.Context, scope, filename string, content []byte) ([]byte, error) {
	c.uploadCount++
	if !strings.HasSuffix(filename, ".docx") || !strings.HasPrefix(string(content), "PK") {
		return nil, errors.New("expected Word attachment")
	}
	c.token = scope + "1"
	if c.mode == "closed" {
		return []byte(`{"success":false,"msg":"尚未开放"}`), nil
	}
	return []byte(`{"success":true}`), nil
}

func (c *journalTestClient) Request(_ context.Context, method, target string, form url.Values) ([]byte, error) {
	switch {
	case strings.HasSuffix(target, "yqrktcxlb.do"):
		if c.mode == "missing" {
			return nil, errors.New("not available")
		}
		return []byte(`{"code":"0","datas":{"yqrktcxlb":{"rows":[{"WID":"record","PCWID":"batch"}]}}}`), nil
	case strings.HasSuffix(target, "xszjcxlb.do"):
		rows := []any{}
		if c.row != nil {
			rows = append(rows, c.row)
		}
		return json.Marshal(map[string]any{"code": "0", "datas": map[string]any{"xszjcxlb": map[string]any{"totalSize": len(rows), "rows": rows}}})
	case strings.HasSuffix(target, "saveXszj.do"):
		c.saveCount++
		if method != "POST" || form.Get("BMWID") != "record" || form.Get("FJ") != c.token || form.Get("WID") != "" {
			return nil, errors.New("form mismatch")
		}
		if c.mode == "paused" {
			return nil, &campus.Error{Code: "SERVICE_RATE_LIMIT"}
		}
		if c.mode == "rejected" {
			return []byte(`{"code":"1","msg":"已截止"}`), nil
		}
		if c.mode == "unknown" {
			return nil, errors.New("lost")
		}
		c.row = map[string]any{"WID": "journal"}
		for _, key := range []string{"BMWID", "FJ", "XLNR", "KYXLKSSJ", "KYXLJSSJ", "JSZDKSSJ", "JSZDJSSJ"} {
			c.row[key] = form.Get(key)
		}
		if c.mode == "lost" {
			return nil, errors.New("lost")
		}
		return []byte(`{"code":"0"}`), nil
	}
	return nil, errors.New("unavailable")
}

func TestJournalSubmissionChecksBeforeWriting(t *testing.T) {
	for _, tc := range []struct {
		mode, state    string
		uploads, saves int
	}{
		{"missing", "unavailable", 0, 0},
		{"closed", "closed", 1, 0},
		{"rejected", "closed", 1, 1},
		{"paused", "paused", 2, 2},
		{"unknown", "unknown", 1, 1},
		{"lost", "confirmed", 1, 1},
		{"batch", "confirmed", 1, 1},
		{"success", "confirmed", 1, 1},
	} {
		t.Run(tc.mode, func(t *testing.T) {
			api, handler := testApplication(t, "local-single")
			client := &journalTestClient{testCampusClient: testCampusClient{account: "student"}, mode: tc.mode}
			api.accounts.factory = func(string) (CampusClient, error) { return client, nil }
			cookie := loginCookie(t, handler, "student")
			ctx := context.Background()
			session, _ := api.database.Session(ctx, cookie.Value)
			book := exampleBook()
			book.Weeks[0].Complete = true
			if tc.mode == "success" {
				book.Weeks[0].Separate = true
				book.Weeks[0].TrainingContent = "另填教务训练内容"
			}
			body, _ := json.Marshal(map[string]any{"revision": 0, "data": book})
			const draft = "/api/research-training/books/local/my-draft"
			researchResponse(t, handler, cookie, "PUT", draft, string(body))
			list := researchResponse(t, handler, cookie, "GET", "/api/research-training/books", "")
			if len(list["books"].([]any)) != 1 {
				t.Fatal("missing standalone draft")
			}
			payload := json.RawMessage(`{"batch":{"batch_id":"batch"},"confirmed_topics":[{"record_id":"record","batch_id":"batch"}]}`)
			_, err := api.database.CommitCache(ctx, session, store.CacheEntry{Resource: "research-training", Variant: "default", SchemaVersion: 1, Payload: payload, Revision: "r"}, "test", nil)
			if err != nil {
				t.Fatal(err)
			}
			body, _ = json.Marshal(map[string]any{"revision": 1, "data": book, "link": map[string]any{"batch_id": "batch", "record_id": "record"}})
			researchResponse(t, handler, cookie, "PUT", draft, string(body))
			path := "/api/research-training/books/batch/record/submit"
			if tc.mode == "batch" {
				path += "?defer_refresh=true"
			}
			submit := func() map[string]any {
				return researchResponse(t, handler, cookie, "POST", path, `{"revision":1,"week":1}`)
			}
			if result := submit(); result["state"] != tc.state {
				t.Fatal(result)
			}
			if tc.mode == "batch" {
				entry, err := api.database.ReadCache(ctx, session, "research-training", "default")
				if err != nil || !entry.Invalidated {
					t.Fatal("interrupted batch must leave stale cache", err)
				}
				api.resources.mutex.Lock()
				for _, job := range api.resources.jobs {
					if job.Resource == "research-training" && job.Reason == "research.mutation" {
						t.Error("unexpected catalog refresh during batch")
					}
				}
				api.resources.mutex.Unlock()
			}
			if tc.state == "paused" {
				client.mode = "success"
				if result := submit(); result["state"] != "confirmed" {
					t.Fatal(result)
				}
			}
			if tc.state == "confirmed" || tc.state == "unknown" {
				if result := submit(); result["state"] != tc.state {
					t.Fatal(result)
				}
			}
			if tc.state == "confirmed" && client.row["XLNR"] != book.Weeks[0].formContent() {
				t.Fatal("wrong form content")
			}
			if client.uploadCount != tc.uploads || client.saveCount != tc.saves {
				t.Fatal(client.uploadCount, client.saveCount)
			}
		})
	}
}
