package application

import (
	"context"
	"encoding/json"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

func TestMissingPolicyCodesOnlyRequestsUnresolvedCoursesOnce(t *testing.T) {
	scores := []academic.Score{{Code: "B2"}, {Code: "A1"}, {Code: "A1"}, {Code: "EXCLUDED"}, {Code: "KNOWN"}, {Code: "INLINE", GradingScale: "百分制"}, {Code: ""}}
	policy := map[string]any{"general_elective_codes": []string{"EXCLUDED"}, "grading_scales": map[string]string{"KNOWN": "两级制"}}
	if got := strings.Join(missingPolicyCodes(scores, policy), ","); got != "A1,B2" {
		t.Fatalf("unexpected missing courses: %s", got)
	}
}

func TestSavingModernPolicyWarmsOnlyMissingInputs(t *testing.T) {
	api, handler := testApplication(t, "local-single")
	cookie := loginCookie(t, handler, "20240001")
	ctx := context.Background()
	session, err := api.database.Session(ctx, cookie.Value)
	if err != nil {
		t.Fatal(err)
	}
	scores := json.RawMessage(`{"scores":[{"code":"A1"},{"code":"A1"},{"code":"B2","grading_scale":"百分制"}]}`)
	if _, err := api.database.CommitCache(ctx, session, store.CacheEntry{Resource: "scores", Variant: "default", Payload: scores, Revision: "scores-1", SchemaVersion: 1}, "test", nil); err != nil {
		t.Fatal(err)
	}
	for _, resource := range []string{"academic-report", "course-outline-metadata"} {
		api.resources.Register(resource, ResourceSpec{TTL: time.Hour, Fetch: func(context.Context, *Runtime, string) (json.RawMessage, json.RawMessage, error) {
			return json.RawMessage(`{"grading_scale":"五级制"}`), nil, nil
		}})
	}
	response := apiRequest(handler, "PUT", "/api/gpa-policy", `{"mode":"through_2024"}`, cookie)
	if response.Code != 200 {
		t.Fatal(response.Body.String())
	}
	api.warmCachedScoreDetails(session)
	api.afterScoresRefresh(session, scores, "tracking")
	api.resources.mutex.Lock()
	var legacyJobs int
	for _, job := range api.resources.jobs {
		if job.Reason == "gpa_context" {
			legacyJobs++
		}
	}
	api.resources.mutex.Unlock()
	if legacyJobs != 0 {
		t.Fatalf("legacy policy scheduled %d GPA refresh jobs", legacyJobs)
	}
	response = apiRequest(handler, "PUT", "/api/gpa-policy", `{"mode":"from_2025"}`, cookie)
	if response.Code != 200 {
		t.Fatal(response.Body.String())
	}
	api.resources.mutex.Lock()
	var jobs []*CacheJob
	for _, job := range api.resources.jobs {
		if job.Reason == "gpa_context" {
			jobs = append(jobs, job)
		}
	}
	api.resources.mutex.Unlock()
	if len(jobs) != 2 {
		t.Fatalf("expected a report and one missing course, got %d jobs", len(jobs))
	}
	for _, job := range jobs {
		select {
		case <-job.done:
		case <-time.After(5 * time.Second):
			t.Fatal("policy refresh timed out")
		}
	}
	for resource, variant := range map[string]string{"academic-report": "default", "course-outline-metadata": "course:A1"} {
		if _, err := api.database.ReadCache(ctx, session, resource, variant); err != nil {
			t.Fatal(resource, variant, err)
		}
	}
	api.warmCachedScoreDetails(session)
	api.afterScoresRefresh(session, scores, "tracking")
	api.resources.mutex.Lock()
	defer api.resources.mutex.Unlock()
	count := 0
	for _, job := range api.resources.jobs {
		if job.Reason == "gpa_context" {
			count++
		}
	}
	if count != len(jobs) {
		t.Fatalf("fresh inputs created %d extra GPA refresh jobs", count-len(jobs))
	}
}

func TestScoresPolicyAndCachedReportHTTP(t *testing.T) {
	api, handler := testApplication(t, "local-single")
	cookie := loginCookie(t, handler, "20250001")
	session, err := api.database.Session(context.Background(), cookie.Value)
	if err != nil {
		t.Fatal(err)
	}
	scores := academic.Scores{Scores: []academic.Score{{Name: "必修", Code: "REQ", Credit: 4, GPA: 4, Term: "2025-1", DetailRef: "secret-reference"}, {Name: "选修", Code: "GEN", Credit: 2, GPA: 5, Term: "2025-1"}, {Name: "两级", Code: "PASS", Credit: 1, GPA: 4, Term: "2025-1", GradingScale: "两级制"}, {Name: "挂科", Code: "FAIL", Credit: 2, GPA: 0, Term: "2025-1"}}}
	rank := 42
	scores.OfficialMajorRank = &rank
	payload, _ := json.Marshal(scores)
	report := json.RawMessage(`{"student_id":"20250001","categories":[{"name":"通识类","children":[{"name":"通识选修类","courses":[{"course_code":"GEN"}],"children":[]}]}],"credit_summary":{"total_required":9}}`)
	for _, entry := range []store.CacheEntry{{Resource: "scores", Variant: "default", Payload: payload, Revision: "scores-1", SchemaVersion: 1}, {Resource: "academic-report", Variant: "default", Payload: report, Revision: "report-1", SchemaVersion: 1}} {
		if _, err := api.database.CommitCache(context.Background(), session, entry, "test", nil); err != nil {
			t.Fatal(err)
		}
	}
	response := apiRequest(handler, "GET", "/api/scores/cache", "", cookie)
	var result map[string]any
	if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil || response.Code != 200 {
		t.Fatalf("cache response: %s %v", response.Body.String(), err)
	}
	if result["calculated_gpa"] != float64(16.0/6.0) || result["official_major_rank"] != float64(rank) || strings.Contains(response.Body.String(), "secret-reference") {
		t.Fatalf("policy/privacy: %s", response.Body.String())
	}
	response = apiRequest(handler, "PUT", "/api/gpa-policy", `{"mode":"through_2024"}`, cookie)
	if response.Code != 200 {
		t.Fatal(response.Body.String())
	}
	response = apiRequest(handler, "GET", "/api/scores/cache", "", cookie)
	if response.Code != 200 || json.Unmarshal(response.Body.Bytes(), &result) != nil || result["calculated_gpa"] != float64(30.0/9.0) {
		t.Fatalf("legacy policy: %s", response.Body.String())
	}
	response = apiRequest(handler, "PUT", "/api/gpa-policy", `{"mode":null}`, cookie)
	if response.Code != 200 {
		t.Fatal(response.Body.String())
	}
	response = apiRequest(handler, "GET", "/api/scores/cache", "", cookie)
	if response.Code != 200 || json.Unmarshal(response.Body.Bytes(), &result) != nil || result["calculated_gpa"] != float64(16.0/6.0) {
		t.Fatalf("restored year default: %s", response.Body.String())
	}
	response = apiRequest(handler, "GET", "/api/scores/by-term", "", cookie)
	var groups []map[string]any
	if err := json.Unmarshal(response.Body.Bytes(), &groups); err != nil || len(groups) != 1 || groups[0]["total_credits"] != float64(9) {
		t.Fatalf("term totals changed with policy: %s %v", response.Body.String(), err)
	}
	response = apiRequest(handler, "GET", "/api/academic-report/cache", "", cookie)
	if response.Code != 200 || !strings.Contains(response.Body.String(), `"total_required":9`) {
		t.Fatalf("report cache: %s", response.Body.String())
	}
	response = apiRequest(handler, "GET", "/api/academic-report/summary", "", cookie)
	if response.Code != 200 || !strings.Contains(response.Body.String(), `"category_summary"`) {
		t.Fatalf("report summary: %s", response.Body.String())
	}
	if response = apiRequest(handler, "GET", "/api/academic-report/cache", "", nil); response.Code != 401 {
		t.Fatal("report accessible without identity")
	}
}

type scoreTeacherClient struct {
	testCampusClient
	reads atomic.Int32
}

func (client *scoreTeacherClient) Request(ctx context.Context, method, target string, form url.Values) ([]byte, error) {
	if strings.HasSuffix(target, "getMyScheduleDetail.do") {
		client.reads.Add(1)
		if form.Get("XNXQDM") == "2025-2026-2" && form.Get("XQDM") == "" && form.Get("ZC") == "" {
			return []byte(`{"code":"0","datas":{"arrangedList":[{"courseCode":"A","teachClassId":"A1","teachers":[{"teacherName":"原任教师"}]}],"practiceList":[{"KCH":"B","SKJS":"实践教师"}]}}`), nil
		}
	}
	return client.testCampusClient.Request(ctx, method, target, form)
}

func TestScoreTeacherSyncAndOfflineRead(t *testing.T) {
	api, handler := testApplication(t, "local-single")
	client := &scoreTeacherClient{}
	api.accounts.factory = func(account string) (CampusClient, error) { client.account = account; return client, nil }
	cookie := loginCookie(t, handler, "20240001")
	ctx := context.Background()
	session, err := api.database.Session(ctx, cookie.Value)
	if err != nil {
		t.Fatal(err)
	}
	scores := json.RawMessage(`{"scores":[
		{"term":"2026-2027-1","code":"A","name":"运筹学","teaching_class_id":"A2","detail_ref":"internal-ref"},
		{"term":"2025-2026-2","code":"A","name":"运筹学"},
		{"term":"2025-2026-2","code":"B"},
		{"term":"2025-2026-1","code":"C","teacher":"成绩页老师"},
		{"term":"2026-2027-1","code":"D"}] }`)
	for _, entry := range []store.CacheEntry{
		{Resource: "scores", Variant: "default", Revision: "r1", Payload: scores},
		{Resource: "timetable-index", Variant: "default", Revision: "i1", Payload: json.RawMessage(`{"current":"2026-2027-1","terms":[{"code":"2025-2026-1"},{"code":"2025-2026-2"},{"code":"2026-2027-1","current":true}]}`)},
		{Resource: "personal-timetable", Variant: "term:2026-2027-1", Revision: "p1", SchemaVersion: 3, Payload: json.RawMessage(`{"term_code":"2026-2027-1","courses":[{"course_code":"A","teaching_class_id":"A2","teachers":["现任教师"]}]}`)},
	} {
		if _, err := api.database.CommitCache(ctx, session, entry, "test", nil); err != nil {
			t.Fatal(err)
		}
	}
	read := func(path string) []academic.Score {
		t.Helper()
		response := apiRequest(handler, "GET", path, "", cookie)
		var result academic.Scores
		if response.Code != 200 || json.Unmarshal(response.Body.Bytes(), &result) != nil || len(result.Scores) != 5 || strings.Contains(response.Body.String(), "internal-ref") || strings.Contains(response.Body.String(), "teaching_class_id") {
			t.Fatal(response.Body.String())
		}
		return result.Scores
	}
	if rows := read("/api/scores/cache"); rows[0].Teacher != "现任教师" || rows[1].Teacher != "" || client.reads.Load() != 0 {
		t.Fatalf("cache-only read: %+v", rows)
	}
	api.warmCachedScoreDetails(session)
	deadline := time.Now().Add(3 * time.Second)
	for {
		if _, err := api.database.ReadCache(ctx, session, "score-teachers", "2025-2026-2"); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("historical schedule not loaded")
		}
		time.Sleep(10 * time.Millisecond)
	}
	api.resources.specs["personal-timetable"].After(session, json.RawMessage(`{"term_code":"2026-2027-1","courses":[{"course_code":"A","teaching_class_id":"A2","teachers":["新教师"]}]}`))
	api.resources.specs["personal-timetable"].After(session, json.RawMessage(`{"term_code":"2026-2027-1","courses":[]}`))
	for _, path := range []string{"/api/scores/cache", "/api/offline/scores"} {
		rows := read(path)
		for i, want := range []string{"新教师", "原任教师", "实践教师", "成绩页老师", ""} {
			if rows[i].Teacher != want {
				t.Errorf("%s row %d: teacher %q, want %q", path, i, rows[i].Teacher, want)
			}
		}
	}
	groups := apiRequest(handler, "GET", "/api/scores/by-term", "", cookie)
	if !strings.Contains(groups.Body.String(), "原任教师") || !strings.Contains(groups.Body.String(), "新教师") || client.reads.Load() != 1 {
		t.Fatalf("unexpected historical reads %d or term groups %s", client.reads.Load(), groups.Body.String())
	}
	entry, err := api.database.ReadCache(ctx, session, "scores", "default")
	if err != nil || entry.Revision != "r1" || string(entry.Payload) != string(scores) {
		t.Fatal("teacher sync changed the scores cache")
	}
}

func TestMobileGradeRevisionOnlyReflectsGrades(t *testing.T) {
	api, handler := testApplication(t, "local-single")
	const path = "/api/mobile/grade-revision"
	if response := apiRequest(handler, "GET", path, "", nil); response.Code != 401 {
		t.Fatalf("grade revision without login: %d", response.Code)
	}
	cookie := loginCookie(t, handler, "20990001")
	ctx := context.Background()
	session, err := api.database.Session(ctx, cookie.Value)
	if err != nil {
		t.Fatal(err)
	}
	read := func() string {
		t.Helper()
		response := apiRequest(handler, "GET", path, "", cookie)
		var data map[string]string
		if response.Code != 200 || json.Unmarshal(response.Body.Bytes(), &data) != nil || len(data) != 1 || response.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("unexpected grade revision: %d %s", response.Code, response.Body.String())
		}
		return data["revision"]
	}
	if read() != "" {
		t.Fatal("missing cache should not have a grade revision")
	}
	commit := func(revision string, fixture academic.Scores) {
		t.Helper()
		payload, err := json.Marshal(fixture)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := api.database.CommitCache(ctx, session, store.CacheEntry{Resource: "scores", Variant: "default", Payload: payload, Revision: revision, SchemaVersion: 1}, "test", nil); err != nil {
			t.Fatal(err)
		}
	}
	fixtures := academic.Scores{Scores: []academic.Score{{Code: "DEMO", Term: "2026-1", Score: "80", GPA: 3}, {Code: "UNPOSTED", Term: "2026-1"}}}
	commit("first", fixtures)
	baseline := read()
	if !strings.HasPrefix(baseline, "v1:") {
		t.Fatalf("missing grade fingerprint: %q", baseline)
	}
	rank := 6
	fixtures.OfficialMajorRank = &rank
	fixtures.Scores[0].Name = "课程展示名称改动"
	fixtures.Scores[0].DetailRef = "test-reference"
	fixtures.Scores[0], fixtures.Scores[1] = fixtures.Scores[1], fixtures.Scores[0]
	commit("presentation-only", fixtures)
	if read() != baseline {
		t.Fatal("rank, detail and display changes must not notify")
	}
	if response := apiRequest(handler, "GET", path+"?details=true", "", nil); response.Code != 401 {
		t.Fatal("grade details accessible without login")
	}
	response := apiRequest(handler, "GET", path+"?details=true", "", cookie)
	var detailed struct {
		Revision string        `json:"revision"`
		Grades   []mobileGrade `json:"grades"`
	}
	if response.Code != 200 || response.Header().Get("Cache-Control") != "no-store" || json.Unmarshal(response.Body.Bytes(), &detailed) != nil || detailed.Revision != baseline || len(detailed.Grades) != 1 {
		t.Fatalf("unexpected opt-in grade details: %d %s", response.Code, response.Body.String())
	}
	if grade := detailed.Grades[0]; len(grade.Key) != 64 || grade.Name != "课程展示名称改动" || grade.Score != "80" || grade.GPA != 3 {
		t.Fatalf("wrong grade details: %+v", grade)
	}
	fixtures.Scores[0].Score = "92"
	commit("new-grade", fixtures)
	if read() == baseline {
		t.Fatal("a new grade must change the mobile revision")
	}
}
