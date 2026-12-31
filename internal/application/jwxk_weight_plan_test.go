package application

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/campus"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

type jwxkWeightPlanClient struct {
	testCampusClient
	missing   bool
	calls     int
	scans     int
	mutations int
}

func (client *jwxkWeightPlanClient) RequestService(ctx context.Context, input campus.ServiceRequest) ([]byte, error) {
	client.calls++
	switch input.Path {
	case "/xsxk/web/now":
		return []byte(`{"code":200,"data":{"currentTime":1794800000000}}`), nil
	case "/xsxk/web/studentInfo", "/xsxk/elective/user":
		return []byte(`{"code":200,"data":{"remainingWeight":20,"totalWeight":20,"student":{"electiveBatchList":[{"code":"round","name":"权重轮次","typeCode":"04","schoolTerm":"2026-2027-1","clazzTypeList":["FANKC"]}]}}}`), nil
	case "/xsxk/elective/clazz/list":
		client.scans++
		bidders := "20"
		if client.missing {
			bidders = "null"
		}
		return []byte(fmt.Sprintf(`{"code":200,"data":{"total":1,"rows":[{"KCH":"CODE","KCM":"课程","JXBID":"class","KRL":10,"YXRS":0,"QZXKRS":%s}]}}`, bidders)), nil
	case "/xsxk/elective/select", "/xsxk/volunteer/select", "/xsxk/volunteer/xgxk/select", "/xsxk/elective/neu/deselect", "/xsxk/elective/batch":
		return []byte(`{"code":200,"data":[]}`), nil
	default:
		if strings.Contains(input.Path, "/add") || strings.Contains(input.Path, "/del") || strings.HasSuffix(input.Path, "/weightAdd") {
			client.mutations++
		}
		return []byte(`{"code":200,"data":[]}`), nil
	}
}

func TestJWXKWeightPlanHTTPRefreshesMarketAndNeverSubmits(t *testing.T) {
	api, handler := testApplication(t, "remote-multi")
	ctx := context.Background()
	api.database.AddAccount(ctx, "student-a")
	client := &jwxkWeightPlanClient{testCampusClient: testCampusClient{account: "student-a"}}
	api.accounts.factory = func(string) (CampusClient, error) { return client, nil }
	cookie := loginCookie(t, handler, "student-a")
	generation, _ := api.database.Generation(ctx, "student-a")
	session := store.Session{Account: "student-a", Generation: generation}
	archive := map[string]any{"archive_id": jwxkArchiveID("round"), "batch_code": "round", "catalog_complete": true, "selection_type_code": "04", "term_code": "2026-2027-1", "courses": []any{}}
	encoded, _ := json.Marshal(archive)
	api.database.SaveForSession(ctx, session, jwxkArchiveNamespace, jwxkArchiveID("round"), encoded, 0, false)
	body := `{"batch_code":"round","term_code":"2026-2027-1","grade_size":7000,"groups":[{"group_id":"g","name":"目标","target_count":1}],"items":[{"class_id":"class","course_code":"CODE","plan_group_id":"g","utility":9}]}`
	endpoint := "/api/course-selection/jwxk/weights/plan"
	response := apiRequest(handler, "POST", endpoint, body, nil)
	if response.Code != 401 || client.calls != 0 {
		t.Fatal(response)
	}
	response = apiRequest(handler, "POST", endpoint, body, cookie)
	if response.Code != 200 || !strings.Contains(response.Body.String(), `"weight":20`) || !strings.Contains(response.Body.String(), `"classification":"COMP"`) || client.mutations != 0 {
		t.Fatal(response, client.calls, client.mutations)
	}
	before := client.calls
	response = apiRequest(handler, "GET", "/api/course-selection/jwxk/weights/config?term_code=2026-2027-1", "", cookie)
	if response.Code != 200 || !strings.Contains(response.Body.String(), `"grade_size":7000`) || client.calls != before {
		t.Fatal(response)
	}
	response = apiRequest(handler, "POST", "/api/course-selection/jwxk/weights/budget", `{"batch_code":"round"}`, cookie)
	if response.Code != 200 || client.calls != before+1 || !strings.Contains(response.Body.String(), `"market_bidders":20`) || !strings.Contains(response.Body.String(), `"grade_size":7000`) || !strings.Contains(response.Body.String(), `"market_peak":20`) {
		t.Fatal("budget should reuse the complete scan without contacting the catalog", response, client.calls)
	}
	otherTerm := map[string]any{"term_code": "2026-2027-2"}
	api.addWeightMarketStats(ctx, session, "round", otherTerm)
	if otherTerm["market_bidders"] != nil {
		t.Fatal("mixed different semesters")
	}
	// 模拟编辑方案后仍在等下一次调度的旧任务，页面必须能给出建议，且不能写回任务。
	task := academic.JWXKAutomationTask{ID: "waiting-task", Status: "waiting", WeightStatus: map[string]any{"phase": "idle"}}
	if err := json.Unmarshal([]byte(body), &task.JWXKAutomationRequest); err != nil {
		t.Fatal(err)
	}
	task.Type = "weight_strategy"
	task.ActiveWeightGroups = []string{"g"}
	task.Groups = append(task.Groups, academic.JWXKPlanGroup{ID: "other", Name: "未参与", Target: 1})
	task.Items = append(task.Items, map[string]any{"class_id": "missing", "course_code": "OTHER", "plan_group_id": "other"})
	encoded, _ = json.Marshal(task)
	saved, err := api.database.SaveForSession(ctx, session, jwxkAutomationTaskNamespace, task.ID, encoded, 0, false)
	if err != nil {
		t.Fatal(err)
	}
	const selected = "/api/course-selection/jwxk/selected?include_market=false"
	const previewRequest = `{"batch_code":"round","preview_task":"waiting-task"}`
	scans := client.scans
	response = apiRequest(handler, "POST", selected, previewRequest, cookie)
	var result struct {
		Preview struct {
			ID       string           `json:"task_id"`
			Revision int64            `json:"revision"`
			Courses  []map[string]any `json:"courses"`
		} `json:"weight_preview"`
	}
	if response.Code != 200 || json.Unmarshal(response.Body.Bytes(), &result) != nil || result.Preview.ID != task.ID ||
		result.Preview.Revision != saved.Revision || len(result.Preview.Courses) != 1 || result.Preview.Courses[0]["weight"] != float64(20) {
		t.Fatal("missing read-only recommendation", response.Body.String())
	}
	response = apiRequest(handler, "POST", selected+"&observe=true", previewRequest, cookie)
	if response.Code != 200 || strings.Contains(response.Body.String(), "weight_preview") || client.scans != scans || client.mutations != 0 {
		t.Fatal("observation triggered a calculation, rescan or write", response)
	}
	after, err := api.database.Read(ctx, session.Account, jwxkAutomationTaskNamespace, task.ID)
	if err != nil || after.Revision != saved.Revision {
		t.Fatal("task changed during preview", err)
	}
	client.missing = true
	response = apiRequest(handler, "POST", endpoint, body, cookie)
	if response.Code != 422 || client.mutations != 0 {
		t.Fatal("missing live market accepted", response)
	}
	response = apiRequest(handler, "POST", "/api/course-selection/jwxk/weights/budget", `{"batch_code":"round"}`, cookie)
	if response.Code != 200 || strings.Contains(response.Body.String(), "market_bidders") || client.mutations != 0 {
		t.Fatal("incomplete market used for manual estimates", response)
	}
	response = apiRequest(handler, "POST", selected, previewRequest, cookie)
	if response.Code != 200 || !strings.Contains(response.Body.String(), "缺少已确认的容量或已投注人数") || strings.Contains(response.Body.String(), "scenario_bids") {
		t.Fatal("incomplete market should preserve roster without a proposal", response)
	}
}

func TestJWXKWeightConfigIsOfflineIsolatedAndMigratesLegacyDefault(t *testing.T) {
	api, handler := testApplication(t, "remote-multi")
	ctx := context.Background()
	for _, account := range []string{"student-a", "student-b"} {
		api.database.AddAccount(ctx, account)
	}
	clients := map[string]*jwxkWeightPlanClient{}
	api.accounts.factory = func(account string) (CampusClient, error) {
		client := &jwxkWeightPlanClient{testCampusClient: testCampusClient{account: account}}
		clients[account] = client
		return client, nil
	}
	cookieA, cookieB := loginCookie(t, handler, "student-a"), loginCookie(t, handler, "student-b")
	generation, _ := api.database.Generation(ctx, "student-a")
	session := store.Session{Account: "student-a", Generation: generation}
	key := "weight-grade-2026-2027-1"
	api.database.SaveForSession(ctx, session, "settings", key, []byte(`{"grade_size":360}`), 0, false)
	clients["student-a"].Close()
	endpoint := "/api/course-selection/jwxk/weights/config?term_code=2026-2027-1"
	response := apiRequest(handler, "GET", endpoint, "", cookieA)
	if response.Code != 200 || !strings.Contains(response.Body.String(), `"grade_size":5000`) || clients["student-a"].calls != 0 {
		t.Fatal(response)
	}
	document, _ := api.database.Read(ctx, session.Account, "settings", key)
	if !strings.Contains(string(document.Payload), `"grade_size":5000`) {
		t.Fatal("legacy default not persisted", document)
	}
	api.database.SaveForSession(ctx, session, "settings", key, []byte(`{"grade_size":360,"explicit":true}`), document.Revision, false)
	response = apiRequest(handler, "GET", endpoint, "", cookieA)
	if response.Code != 200 || !strings.Contains(response.Body.String(), `"grade_size":360`) {
		t.Fatal("explicit size migrated as legacy default", response)
	}
	document, _ = api.database.Read(ctx, session.Account, "settings", key)
	api.database.SaveForSession(ctx, session, "settings", key, []byte(`{"grade_size":8000}`), document.Revision, false)
	response = apiRequest(handler, "GET", endpoint, "", cookieB)
	if response.Code != 200 || !strings.Contains(response.Body.String(), `"grade_size":5000`) {
		t.Fatal("other account observed private preference", response)
	}
	response = apiRequest(handler, "GET", endpoint, "", cookieA)
	if response.Code != 200 || !strings.Contains(response.Body.String(), `"grade_size":8000`) {
		t.Fatal(response)
	}
}
