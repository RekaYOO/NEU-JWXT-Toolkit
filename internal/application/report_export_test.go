package application

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/csv"
	"encoding/json"
	"errors"
	"io"
	"net/url"
	"strings"
	"testing"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

type reportTermClient struct {
	testCampusClient
	termReads, enrollmentReads int
	lookupUnavailable          bool
}

func (c *reportTermClient) Request(_ context.Context, _, target string, _ url.Values) ([]byte, error) {
	switch {
	case strings.HasSuffix(target, "queryXyzhbx.do"):
		return []byte(`{"code":"0","datas":{"queryXyzhbx":{"fanbx":{"children":[{"name":"必修","creditsRequired":6,"checkCourseVOS":[
			{"courseId":"now","credit":2,"courseSelectionSchoolYearTermCode":"2026-2027-1","status":"03"},
			{"courseId":"future","credit":2,"courseSelectionSchoolYearTermCode":"2026-2027-2","status":"03"},
			{"courseId":"suggested","credit":2,"schoolYearTerms":"2026-2027-2","status":"04"}]}]}}}}`), nil
	case strings.HasSuffix(target, "cxmrxnxq.do"):
		c.termReads++
		if c.lookupUnavailable {
			return nil, errors.New("calendar unavailable")
		}
		return []byte(`{"code":"0","datas":{"cxmrxnxq":"2026-2027-1"}}`), nil
	case strings.Contains(target, "cxxsktrw.do"):
		c.enrollmentReads++
	}
	return nil, errors.New("unexpected request")
}

func TestAcademicReportUsesOfficialSelections(t *testing.T) {
	api, handler := testApplication(t, "local-single")
	client := &reportTermClient{}
	api.accounts.factory = func(account string) (CampusClient, error) { client.account = account; return client, nil }
	cookie := loginCookie(t, handler, "20250001")
	ctx := context.Background()
	session, err := api.database.Session(ctx, cookie.Value)
	if err != nil {
		t.Fatal(err)
	}
	index := store.CacheEntry{Resource: "timetable-index", Variant: "default", Revision: "terms", SchemaVersion: 1, Payload: json.RawMessage(`{"current":"2026-2027-1","terms":[{"code":"2026-2027-1","current":true}]}`)}
	legacy := store.CacheEntry{Resource: "academic-report", Variant: "default", Revision: "original", SchemaVersion: 1, Payload: json.RawMessage(`{"categories":[{"required_credits":2,"courses":[{"course_code":"future","is_selected":true,"credit":2,"select_term_code":"2026-2027-2"}]}]}`)}
	for _, entry := range []store.CacheEntry{index, legacy} {
		if _, err := api.database.CommitCache(ctx, session, entry, "test", nil); err != nil {
			t.Fatal(err)
		}
	}
	response := apiRequest(handler, "GET", "/api/academic-report/cache", "", cookie)
	if !strings.Contains(response.Body.String(), `"current_term_code":"2026-2027-1"`) || !strings.Contains(response.Body.String(), `"is_selected":true`) || client.termReads != 0 || client.enrollmentReads != 0 {
		t.Fatal("adding the cached term must preserve selections", response.Body.String())
	}
	response = apiRequest(handler, "GET", "/api/academic-report?refresh=true", "", cookie)
	result, err := academic.Decode(response.Body.Bytes())
	if err != nil || result["current_term_code"] != "2026-2027-1" || client.termReads != 0 || client.enrollmentReads != 0 || academic.Number(academic.Object(result["credit_summary"])["total_selected"]) != 4 {
		t.Fatal("report selections must only depend on the official report", response.Body.String(), client.termReads, client.enrollmentReads)
	}
	response = apiRequest(handler, "GET", "/api/academic-report/summary", "", cookie)
	if !strings.Contains(response.Body.String(), `"total_selected":4`) || client.enrollmentReads != 0 {
		t.Fatal(response.Body.String())
	}
}

func TestAcademicReportRepairsProvisionalCache(t *testing.T) {
	api, handler := testApplication(t, "local-single")
	cookie := loginCookie(t, handler, "20250003")
	ctx := context.Background()
	session, err := api.database.Session(ctx, cookie.Value)
	if err != nil {
		t.Fatal(err)
	}
	const snapshot = `{"current_term_code":"2026-2027-1","credit_summary":{"total_required":2,"total_selected":0},
		"categories":[{"required_credits":2,"earned_credits":0,"is_completed":false,"courses":[
			{"course_code":"future","credit":2,"select_term_code":"2026-2027-2","status":"待确认","status_display":"待确认","is_selected":false,"is_planned":true,"is_passed":false},
			{"course_code":"suggested","credit":1,"status":"未修读","is_planned":true,"is_selected":false}]}],
		"outside_courses":[{"course_code":"outside","credit":1,"status":"待确认","status_display":"待确认","is_selected":false,"is_planned":true,"is_passed":false}]}`
	entry := store.CacheEntry{Resource: "academic-report", Variant: "default", Revision: "provisional", SchemaVersion: 1, Payload: json.RawMessage(snapshot)}
	if _, err := api.database.CommitCache(ctx, session, entry, "test", nil); err != nil {
		t.Fatal(err)
	}
	response := apiRequest(handler, "GET", "/api/academic-report/cache", "", cookie)
	body := response.Body.String()
	if strings.Count(body, `"status":"已选课"`) != 2 || strings.Count(body, `"is_selected":true`) != 2 || !strings.Contains(body, `"status":"未修读"`) || !strings.Contains(body, `"total_selected":2`) || !strings.Contains(body, `"is_completed":true`) {
		t.Fatal("cached selections or totals not restored", body)
	}
	response = apiRequest(handler, "GET", "/api/academic-report/summary", "", cookie)
	if !strings.Contains(response.Body.String(), `"total_selected":2`) || !strings.Contains(response.Body.String(), `"remaining_credits":0`) {
		t.Fatal(response.Body.String())
	}
	stored, err := api.database.ReadCache(ctx, session, "academic-report", "default")
	if err != nil || stored.Revision != entry.Revision || !bytes.Contains(stored.Payload, []byte("待确认")) {
		t.Fatal("reading the old snapshot changed the stored report", err)
	}
	if response := apiRequest(handler, "POST", "/api/logout", "", cookie); response.Code != 200 {
		t.Fatal(response.Body.String())
	}
	offline := apiRequest(handler, "GET", "/api/offline/academic-report", "", nil)
	if strings.Count(offline.Body.String(), `"status":"已选课"`) != 2 || !strings.Contains(offline.Body.String(), `"total_selected":2`) {
		t.Fatal("offline report disagrees with cached selections", offline.Body.String())
	}
}

func TestAcademicReportWithoutIndexFallsBackToCachedTerm(t *testing.T) {
	api, handler := testApplication(t, "local-single")
	client := &reportTermClient{}
	api.accounts.factory = func(account string) (CampusClient, error) { client.account = account; return client, nil }
	cookie := loginCookie(t, handler, "20250002")
	ctx := context.Background()
	session, err := api.database.Session(ctx, cookie.Value)
	if err != nil {
		t.Fatal(err)
	}
	response := apiRequest(handler, "GET", "/api/academic-report?refresh=true", "", cookie)
	if !strings.Contains(response.Body.String(), `"current_term_code":"2026-2027-1"`) || client.termReads != 1 || client.enrollmentReads != 0 {
		t.Fatal("unexpected current term lookup", response.Body.String(), client.termReads, client.enrollmentReads)
	}
	client.lookupUnavailable = true
	report, err := api.fetchAcademicReport(ctx, api.accounts.Runtime(session))
	if err != nil || report["current_term_code"] != "2026-2027-1" || client.termReads != 2 || client.enrollmentReads != 0 || academic.Number(academic.Object(report["credit_summary"])["total_selected"]) != 4 {
		t.Fatal("calendar failure affected the report", err, report)
	}
}

type exportFixtureClient struct{ testCampusClient }

type revokedExportClient struct {
	exportFixtureClient
	revoke func() error
}

func (client *revokedExportClient) Request(ctx context.Context, method, target string, form url.Values) ([]byte, error) {
	data, err := client.exportFixtureClient.Request(ctx, method, target, form)
	if err != nil {
		return nil, err
	}
	return data, client.revoke()
}

func TestReportExportWithRevokedSessionSendsNoAttachment(t *testing.T) {
	api, handler := testApplication(t, "remote-multi")
	ctx := context.Background()
	if err := api.database.AddAccount(ctx, "20250001"); err != nil {
		t.Fatal(err)
	}
	client := &revokedExportClient{}
	client.account = "20250001"
	api.accounts.factory = func(string) (CampusClient, error) { return client, nil }
	cookie := loginCookie(t, handler, client.account)
	client.revoke = func() error { return api.database.RevokeSession(ctx, cookie.Value) }
	response := apiRequest(handler, "GET", "/api/academic-report/export", "", cookie)
	if response.Code == 200 || response.Header().Get("Content-Disposition") != "" || bytes.HasPrefix(response.Body.Bytes(), []byte("PK")) {
		t.Fatal("revoked session received attachment", response.Code)
	}
}

func (client *exportFixtureClient) Request(_ context.Context, method, target string, form url.Values) ([]byte, error) {
	if method != "POST" || !strings.HasSuffix(target, "/queryXyzhbx.do") || form.Get("fromPage") != "grxyjcbg" {
		return nil, errors.New("unexpected synthetic request")
	}
	return []byte(`{"code":"0","datas":{"queryXyzhbx":{"officialOnly":"保留原值","fanbx":{"name":"合成方案","children":[{"name":"必修","checkCourseVOS":[{"courseName":"=样例,课程","courseId":"IN","studentId":"20250001","credit":2,"passed":true}]}]},"fawbx":[{"courseName":"方案外","courseId":"OUT","status":"03","courseSelectionSchoolYearTermCode":"2026-2027-2"}]}}}`), nil
}

func TestReportExportHTTPArchive(t *testing.T) {
	api, handler := testApplication(t, "remote-multi")
	if err := api.database.AddAccount(context.Background(), "20250001"); err != nil {
		t.Fatal(err)
	}
	api.accounts.factory = func(account string) (CampusClient, error) {
		return &exportFixtureClient{testCampusClient{account: account}}, nil
	}
	const endpoint = "/api/academic-report/export"
	if anonymous := apiRequest(handler, "GET", endpoint, "", nil); anonymous.Code != 401 {
		t.Fatal(anonymous.Code)
	}
	response := apiRequest(handler, "GET", endpoint, "", loginCookie(t, handler, "20250001"))
	if response.Code != 200 || response.Header().Get("Content-Type") != "application/zip" || response.Header().Get("Cache-Control") != "no-store" {
		t.Fatal(response.Code, response.Body.String())
	}
	archive, err := zip.NewReader(bytes.NewReader(response.Body.Bytes()), int64(response.Body.Len()))
	if err != nil {
		t.Fatal(err)
	}
	expected := map[string]string{"academic_report_basic.csv": "合成方案", "academic_report_categories.csv": "必修", "academic_report_courses.csv": "'=样例,课程", "academic_report_outside.csv": "OUT", "academic_report_full.json": "保留原值"}
	for _, file := range archive.File {
		want, ok := expected[file.Name]
		if !ok {
			t.Fatal("unexpected entry", file.Name)
		}
		delete(expected, file.Name)
		reader, err := file.Open()
		if err != nil {
			t.Fatal(err)
		}
		data, err := io.ReadAll(reader)
		reader.Close()
		if err != nil {
			t.Fatal(err)
		}
		if strings.HasSuffix(file.Name, ".json") {
			var raw map[string]any
			if json.Unmarshal(data, &raw) != nil || raw["officialOnly"] != want {
				t.Fatal(file.Name)
			}
			continue
		}
		if !bytes.HasPrefix(data, []byte{0xef, 0xbb, 0xbf}) {
			t.Fatal("missing BOM", file.Name)
		}
		rows, err := csv.NewReader(bytes.NewReader(data[3:])).ReadAll()
		if err != nil || len(rows) != 2 {
			t.Fatal(file.Name, rows, err)
		}
		if file.Name == "academic_report_outside.csv" && rows[1][6] != "已选课" {
			t.Fatal("export lost the official status", rows[1])
		}
		found := false
		for _, field := range rows[1] {
			if field == want {
				found = true
			}
		}
		if !found {
			t.Fatal(file.Name, rows)
		}
	}
	if len(expected) != 0 {
		t.Fatal("missing entries", expected)
	}
}
