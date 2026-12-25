package application

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/url"
	"strings"
	"testing"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/campus"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

func TestTimetableBootstrapAndPersonalReadAreCacheOnly(t *testing.T) {
	api, handler := testApplication(t, "local-single")
	cookie := loginCookie(t, handler, "20250001")
	session, _ := api.database.Session(context.Background(), cookie.Value)
	for _, entry := range []store.CacheEntry{{Resource: "timetable-index", Variant: "default", SchemaVersion: 1, Revision: "index", Payload: json.RawMessage(`{"terms":[{"code":"2026-2027-1","current":true}],"current":"2026-2027-1"}`)}, {Resource: "personal-timetable", Variant: "term:2026-2027-1", SchemaVersion: 3, Revision: "personal", Payload: json.RawMessage(`{"term_code":"2026-2027-1","campuses":[],"weeks":[],"sections_by_campus":{},"courses":[],"unscheduled":[],"practices":[]}`)}} {
		if _, err := api.database.CommitCache(context.Background(), session, entry, "test", nil); err != nil {
			t.Fatal(err)
		}
	}
	for _, path := range []string{"/api/timetable/bootstrap", "/api/client/bootstrap", "/api/timetable/terms", "/api/timetable/personal?term_code=2026-2027-1"} {
		response := apiRequest(handler, "GET", path, "", cookie)
		if response.Code != 200 || !strings.Contains(response.Body.String(), "2026-2027-1") {
			t.Fatalf("%s: %d %s", path, response.Code, response.Body.String())
		}
	}
	if len(api.resources.jobs) != 0 {
		t.Fatal("fresh snapshot triggered upstream work")
	}
	if response := apiRequest(handler, "GET", "/api/timetable/bootstrap", "", nil); response.Code != 401 {
		t.Fatal("anonymous personal timetable access")
	}
}

func TestPersonalTimetableRefreshResult(t *testing.T) {
	for _, outcome := range []string{"unchanged", "changed", "failed"} {
		t.Run(outcome, func(t *testing.T) {
			api, handler := testApplication(t, "local-single")
			cookie := loginCookie(t, handler, "20250001")
			ctx := context.Background()
			session, _ := api.database.Session(ctx, cookie.Value)
			body := json.RawMessage(`{"term_code":"2026-1","courses":[{"weeks":[16]}]}`)
			entry := store.CacheEntry{Resource: "personal-timetable", Variant: "term:2026-1", SchemaVersion: 3,
				Payload: body, Revision: fmt.Sprintf("v1:%x", sha256.Sum256(body)), PreserveFreshness: true, CheckedAt: "2026-01-01T00:00:00Z"}
			if _, err := api.database.CommitCache(ctx, session, entry, "test", nil); err != nil {
				t.Fatal(err)
			}
			before, _ := api.database.ReadCache(ctx, session, entry.Resource, entry.Variant)
			api.resources.Register(entry.Resource, ResourceSpec{SchemaVersion: 3, TTL: timetableTTL, FetchReason: func(_ context.Context, _ *Runtime, variant, reason string) (json.RawMessage, json.RawMessage, error) {
				if variant != entry.Variant || reason != "manual" {
					t.Errorf("unexpected refresh %s %s", variant, reason)
				}
				switch outcome {
				case "failed":
					return nil, nil, &campus.Error{Code: "SERVICE_RATE_LIMIT", RetryAfterSeconds: 90}
				case "changed":
					return json.RawMessage(`{"term_code":"2026-1","courses":[{"weeks":[16]},{"weeks":[17]}]}`), nil, nil
				default:
					return body, nil, nil
				}
			}})
			path := "/api/timetable/personal?term_code=2026-1&refresh=true"
			response := apiRequest(handler, "GET", path, "", cookie)
			after, err := api.database.ReadCache(ctx, session, entry.Resource, entry.Variant)
			if err != nil {
				t.Fatal(err)
			}
			if outcome == "failed" {
				retry := apiRequest(handler, "GET", path, "", cookie)
				if response.Code != 429 || retry.Code != 429 || after.CheckedAt != before.CheckedAt || after.Revision != before.Revision || string(after.Payload) != string(body) {
					t.Fatalf("failed or throttled refresh passed as successful: %d %d %+v", response.Code, retry.Code, after)
				}
				return
			}
			var result struct {
				Cache struct {
					Checked string `json:"last_checked_at"`
					Saved   string `json:"saved_at"`
				} `json:"cache"`
			}
			if response.Code != 200 || json.Unmarshal(response.Body.Bytes(), &result) != nil || after.CheckedAt == before.CheckedAt || result.Cache.Checked != after.CheckedAt || result.Cache.Saved != after.SavedAt {
				t.Fatalf("missing verification time: %d %s", response.Code, response.Body.String())
			}
			if outcome == "unchanged" && (before.SavedAt != after.SavedAt || before.Revision != after.Revision) {
				t.Fatal("an unchanged verification replaced the content timestamp")
			}
			if outcome == "changed" && (before.Revision == after.Revision || !strings.Contains(response.Body.String(), `"weeks":[17]`)) {
				t.Fatal("refresh lost the additional meeting")
			}
		})
	}
}

type timetableNatureClient struct {
	testCampusClient
	planReads, enrollmentReads int
	limited                    bool
	enrollment                 string
}

func (client *timetableNatureClient) Request(_ context.Context, method, target string, _ url.Values) ([]byte, error) {
	switch {
	case strings.HasSuffix(target, "getMyScheduleDetail.do"), strings.HasSuffix(target, "getScheduleDetail.do"):
		return []byte(`{"code":"0","datas":{"arrangedList":[{"courseName":"甲","courseCode":"A","teachClassId":"a","teachClassName":"合班01-02"},{"courseName":"乙","courseCode":"B","teachClassId":"b"},{"courseName":"乙","courseCode":"B","teachClassId":"other"}]}}`), nil
	case strings.HasSuffix(target, "queryXyzhbx.do"):
		client.planReads++
		if client.limited {
			return nil, &campus.Error{Code: "SERVICE_RATE_LIMIT"}
		}
		return []byte(`{"code":"0","datas":{"queryXyzhbx":{"fanbx":{"children":[{"name":"示例类","checkCourseVOS":[{"courseId":"A","courseName":"甲","courseNature":"01","courseSelectionSchoolYearTermCode":"2026-2027-1"}]}]}}}}`), nil
	case method == "GET" && strings.Contains(target, "cxxsktrw") && strings.Contains(target, "XNXQDM=2026-2027-1"):
		client.enrollmentReads++
		if client.enrollment != "" {
			return []byte(client.enrollment), nil
		}
		return []byte(`{"code":"0","datas":{"cxxsktrw":{"rows":[{"WID":"examplerecord","KCH":"B","JXBID":"b","KCXZDM_DISPLAY":"选修"},{"WID":"otherterm","KCH":"B","JXBID":"other","KCXZDM_DISPLAY":"必修","XNXQDM":"2025-2026-2"}]}}}`), nil
	}
	return nil, fmt.Errorf("unexpected timetable request: %s %s", method, target)
}

func TestTimetableNatureSourcesArePersonalAndReused(t *testing.T) {
	api, handler := testApplication(t, "local-single")
	client := &timetableNatureClient{}
	api.accounts.factory = func(account string) (CampusClient, error) { client.account = account; return client, nil }
	cookie := loginCookie(t, handler, "20250001")
	for _, mode := range []string{"class", "personal", "personal", "teacher", "room"} {
		body := fmt.Sprintf(`{"mode":"%s","term_code":"2026-2027-1","campus_code":"all","target_id":"target"}`, mode)
		response := apiRequest(handler, "POST", "/api/timetable/schedule", body, cookie)
		var result struct {
			Courses []struct {
				Nature  string   `json:"course_nature"`
				Classes []string `json:"classes"`
			} `json:"courses"`
		}
		if response.Code != 200 || json.Unmarshal(response.Body.Bytes(), &result) != nil || len(result.Courses) != 3 {
			t.Fatal(response.Code, response.Body.String())
		}
		wantA, wantB := "", ""
		if mode == "personal" {
			wantA, wantB = "必修", "选修"
		}
		if result.Courses[0].Nature != wantA || result.Courses[1].Nature != wantB || result.Courses[2].Nature != "" || strings.Join(result.Courses[0].Classes, "") != "合班01-02" || strings.Contains(response.Body.String(), "examplerecord") {
			t.Errorf("%s: %s", mode, response.Body.String())
		}
	}
	if client.planReads != 1 || client.enrollmentReads != 1 {
		t.Fatalf("unexpected metadata reads %d/%d", client.planReads, client.enrollmentReads)
	}
}

func TestTimetableNaturePartialPlanAndMixedIdentity(t *testing.T) {
	for _, identity := range []string{`"XH":"20250002"`, `"XH":"20250001","studentId":"20250002"`} {
		api, handler := testApplication(t, "local-single")
		client := &timetableNatureClient{enrollment: `{"code":"0","datas":{"cxxsktrw":{"rows":[
			{"WID":"valid","KCH":"B","JXBID":"b","KCXZDM_DISPLAY":"选修","XH":"20250001"},
			{"WID":"foreign","KCH":"B","JXBID":"other","KCXZDM_DISPLAY":"专业限选",` + identity + `}
		]}}}`}
		api.accounts.factory = func(account string) (CampusClient, error) { client.account = account; return client, nil }
		cookie := loginCookie(t, handler, "20250001")
		ctx := context.Background()
		session, _ := api.database.Session(ctx, cookie.Value)
		report := store.CacheEntry{Resource: "academic-report", Variant: "default", SchemaVersion: 1, Revision: "partial",
			Payload: json.RawMessage(`{"outside_courses":[{"course_code":"C","select_term_code":"2026-2027-1","course_nature":"必修"}]}`)}
		if _, err := api.database.CommitCache(ctx, session, report, "test", nil); err != nil {
			t.Fatal(err)
		}
		for range 2 {
			response := apiRequest(handler, "POST", "/api/timetable/schedule", `{"mode":"personal","term_code":"2026-2027-1","campus_code":"all"}`, cookie)
			var result struct {
				Courses []struct {
					Nature string `json:"course_nature"`
				} `json:"courses"`
			}
			if response.Code != 200 || json.Unmarshal(response.Body.Bytes(), &result) != nil || len(result.Courses) != 3 ||
				result.Courses[0].Nature != "必修" || result.Courses[1].Nature != "" || result.Courses[2].Nature != "" {
				t.Fatal("missing fresh plan label or mixed enrollment identity", response.Body.String())
			}
		}
		if client.planReads != 1 || client.enrollmentReads != 1 {
			t.Fatalf("unexpected metadata reads %d/%d", client.planReads, client.enrollmentReads)
		}
	}
}

func TestTimetableNatureOfflineAndLimited(t *testing.T) {
	api, handler := testApplication(t, "local-single")
	client := &timetableNatureClient{limited: true}
	api.accounts.factory = func(account string) (CampusClient, error) { client.account = account; return client, nil }
	cookie := loginCookie(t, handler, "20250001")
	ctx := context.Background()
	session, _ := api.database.Session(ctx, cookie.Value)
	entry := store.CacheEntry{Resource: "personal-timetable", Variant: "term:2026-2027-1", SchemaVersion: 3, Revision: "old", Payload: json.RawMessage(`{"term_code":"2026-2027-1","courses":[{"course_code":"A","teaching_class_id":"a"},{"course_code":"B","teaching_class_id":"b","course_nature":"选修"}]}`)}
	if _, err := api.database.CommitCache(ctx, session, entry, "test", nil); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		response := apiRequest(handler, "POST", "/api/timetable/schedule", `{"mode":"personal","term_code":"2026-2027-1","campus_code":"all"}`, cookie)
		if response.Code != 200 || strings.Count(response.Body.String(), "选修") != 1 {
			t.Fatal(response.Body.String())
		}
	}
	report := store.CacheEntry{Resource: "academic-report", Variant: "default", SchemaVersion: 1, Revision: "plan", Payload: json.RawMessage(`{"outside_courses":[{"course_code":"A","select_term_code":"2026-2027-1","course_nature":"必修"}]}`)}
	if _, err := api.database.CommitCache(ctx, session, report, "test", nil); err != nil {
		t.Fatal(err)
	}
	response := apiRequest(handler, "GET", "/api/timetable/bootstrap", "", cookie)
	if !strings.Contains(response.Body.String(), "必修") || !strings.Contains(response.Body.String(), "选修") || client.planReads != 1 || client.enrollmentReads != 0 {
		t.Fatalf("unexpected fallback %d/%d %s", client.planReads, client.enrollmentReads, response.Body.String())
	}
}

func TestTimetableAllowedTermsRequireExplicitCurrent(t *testing.T) {
	index := map[string]any{"current": "2026-2027-1", "terms": []map[string]any{{"code": "2025-2026-2"}, {"code": "2026-2027-2"}, {"code": "2026-2027-1", "current": true}}}
	terms := timetableAllowed(index)
	if len(terms) != 2 || terms[0] != "2026-2027-1" || terms[1] != "2026-2027-2" {
		t.Fatal(terms)
	}
	index["current"] = "missing"
	if len(timetableAllowed(index)) != 0 {
		t.Fatal("unconfirmed term allowed")
	}
}
