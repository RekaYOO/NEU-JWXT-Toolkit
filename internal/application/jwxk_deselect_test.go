package application

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/campus"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

type crossRoundClient struct {
	jwxkMutationClient
	active        string
	selected, bid map[string]any
	missingBids   bool
	weightEnded   bool
	removed       []string
}

func (c *crossRoundClient) RequestService(ctx context.Context, req campus.ServiceRequest) ([]byte, error) {
	var row map[string]any
	switch req.Path {
	case "/xsxk/elective/user", "/xsxk/web/studentInfo":
		if req.Path == "/xsxk/elective/user" {
			c.active = req.Form.Get("batchId")
		}
		end := "2030-01-01 00:00:00"
		if c.weightEnded {
			end = "2026-01-01 00:00:00"
		}
		return []byte(`{"code":200,"data":{"student":{"electiveBatchList":[
			{"code":"grab","name":"抢选","schoolTerm":"term","typeCode":"02","canSelect":"1","beginTime":"2020-01-01 00:00:00","endTime":"2030-01-01 00:00:00","clazzTypeList":["XGKC"]},
			{"code":"weight","name":"权重","schoolTerm":"term","typeCode":"04","canSelect":"1","beginTime":"2020-01-01 00:00:00","endTime":"` + end + `","clazzTypeList":["XGKC"]}
		]}}}`), nil
	case "/xsxk/elective/select":
		row = c.selected
	case "/xsxk/volunteer/xgxk/select":
		if c.missingBids {
			return []byte(`{"code":200,"data":null}`), nil
		}
		row = c.bid
	case "/xsxk/elective/neu/clazz/del":
		source := req.Form.Get("source")
		c.removed = append(c.removed, c.active+":"+source)
		if req.Form.Get("crossBatch") != "1" || req.Form.Get("secretVal") != "fixture" || req.Form.Get("clazzId") != "class" || req.Form.Get("clazzType") != "XGKC" {
			return nil, errors.New("incorrect cross-round form")
		}
		if source == "yxkcyx" {
			c.selected = nil
		} else {
			c.bid = nil
			if c.uncertain {
				c.missingBids = true
				return nil, errors.New("response lost")
			}
		}
		return []byte(`{"code":200}`), nil
	default:
		return c.jwxkMutationClient.RequestService(ctx, req)
	}
	if row == nil {
		return []byte(`{"code":200,"data":[]}`), nil
	}
	return json.Marshal(map[string]any{"code": 200, "data": []map[string]any{row}})
}

func TestJWXKCrossRoundRemovalRechecksPermissionsAndSource(t *testing.T) {
	api, handler := testApplication(t, "remote-multi")
	ctx := context.Background()
	if err := api.database.AddAccount(ctx, "student-a"); err != nil {
		t.Fatal(err)
	}
	c := &crossRoundClient{jwxkMutationClient: jwxkMutationClient{testCampusClient: testCampusClient{account: "student-a"}}}
	api.accounts.factory = func(string) (CampusClient, error) { return c, nil }
	cookie := loginCookie(t, handler, "student-a")
	endpoint := "/api/course-selection/jwxk/courses/deselect"
	row := map[string]any{"JXBID": "class", "KCH": "C1", "electiveBatchCode": "grab", "SFKT": "1", "SFYX": "1", "KRL": 40, "YXRS": 10, "teachingClassType": "XGKC", "secretVal": "fixture"}
	c.selected = row
	drop := `{"batch_code":"weight","class_id":"class","course_code":"C1","record_batch_code":"grab","selection_source":"yxkcyx","confirm_risk":true}`
	for key, value := range map[string]any{"SFKT": "0", "schoolTerm": "past", "secretVal": "", "teachingClassType": "ALLKC", "electiveBatchCode": "changed"} {
		original := row[key]
		row[key] = value
		if res := apiRequest(handler, "POST", endpoint, drop, cookie); res.Code == 200 || len(c.removed) != 0 {
			t.Fatal(key, res, c.removed)
		}
		row[key] = original
	}
	if res := apiRequest(handler, "POST", endpoint, drop, cookie); res.Code != 200 || !strings.Contains(res.Body.String(), `"state":"confirmed"`) || strings.Join(c.removed, ",") != "weight:yxkcyx" {
		t.Fatal(res, c.removed)
	}
}

func TestJWXKCrossRoundBidUsesOriginalLedgerAndPin(t *testing.T) {
	api, handler := testApplication(t, "remote-multi")
	ctx := context.Background()
	if err := api.database.AddAccount(ctx, "student-a"); err != nil {
		t.Fatal(err)
	}
	c := &crossRoundClient{jwxkMutationClient: jwxkMutationClient{testCampusClient: testCampusClient{account: "student-a"}, uncertain: true}}
	api.accounts.factory = func(string) (CampusClient, error) { return c, nil }
	cookie := loginCookie(t, handler, "student-a")
	generation, _ := api.database.Generation(ctx, "student-a")
	session := store.Session{Account: "student-a", Generation: generation}
	app := weightApplication{Term: "term", Phase: "complete", Pinned: map[string]int{"class": 25, "another": 15}}
	if err := api.saveWeightApplication(ctx, session, "weight", &app); err != nil {
		t.Fatal(err)
	}
	endpoint := "/api/course-selection/jwxk/courses/deselect"
	c.bid = map[string]any{"JXBID": "class", "KCH": "C1", "electiveBatchCode": "weight", "SFKT": "1", "TRQZ": 25, "KRL": 40, "QZXKRS": 12, "teachingClassType": "XGKC", "secretVal": "fixture"}
	withdraw := `{"batch_code":"grab","class_id":"class","course_code":"C1","record_batch_code":"weight","selection_source":"xgxkyx","devoted_weight":25,"confirm_risk":true}`
	for _, stale := range []string{strings.Replace(withdraw, "25", "20", 1), strings.Replace(withdraw, "xgxkyx", "fakcyx", 1), strings.Replace(withdraw, "true", "false", 1)} {
		if res := apiRequest(handler, "POST", endpoint, stale, cookie); res.Code == 200 || len(c.removed) > 0 {
			t.Fatal(res, c.removed)
		}
	}
	c.selected = c.bid
	if res := apiRequest(handler, "POST", endpoint, withdraw, cookie); res.Code == 200 || len(c.removed) > 0 {
		t.Fatal("mirror removed", res, c.removed)
	}
	c.selected = nil
	original := strings.Replace(withdraw, "grab", "weight", 1)
	for _, body := range []string{withdraw, original} {
		res := apiRequest(handler, "POST", endpoint, body, cookie)
		if res.Code != 200 || !strings.Contains(res.Body.String(), `"state":"unknown"`) || c.active != "grab" || strings.Join(c.removed, ",") != "grab:xgxkyx" {
			t.Fatal(res, c.removed, c.active)
		}
	}
	if pending, err := api.readWeightApplication(ctx, session, "weight"); err != nil || pending.Pinned["class"] != 25 {
		t.Fatal(pending, err)
	}
	c.missingBids = false
	// 结果恢复后另一工作台的空名单不能解除保护。发起页刷新时无需再点已经消失的课程。
	for _, check := range []struct{ batch, state string }{{"weight", "unknown"}, {"grab", "confirmed"}} {
		list := apiRequest(handler, "POST", "/api/course-selection/jwxk/selected?include_market=false", `{"batch_code":"`+check.batch+`"}`, cookie)
		attempt, err := api.database.SelectionAttempt(ctx, session, jwxkDeselectionKey("weight", "class"))
		if list.Code != 200 || err != nil || attempt.State != check.state || len(c.removed) != 1 {
			t.Fatal(list, attempt, err, c.removed)
		}
	}
	res := apiRequest(handler, "POST", endpoint, original, cookie)
	if res.Code != 200 || !strings.Contains(res.Body.String(), `"state":"confirmed"`) || len(c.removed) != 1 {
		t.Fatal(res, c.removed)
	}
	after, err := api.readWeightApplication(ctx, session, "weight")
	if err != nil || after.Pinned["class"] != 0 || after.Pinned["another"] != 15 || after.Phase != "cancelled" {
		t.Fatal(after, err)
	}
	// 旧请求再次到达时，只核验那次退选。另一门课的新清单仍然有效。
	after.Phase = "complete"
	if err := api.saveWeightApplication(ctx, session, "weight", &after); err != nil {
		t.Fatal(err)
	}
	res = apiRequest(handler, "POST", endpoint, withdraw, cookie)
	current, err := api.readWeightApplication(ctx, session, "weight")
	if err != nil || res.Code != 200 || len(c.removed) != 1 || current.Revision != after.Revision || current.Phase != "complete" {
		t.Fatal(res, current, err)
	}
}

type jwxkRemovalClient struct {
	jwxkMutationClient
	removals         int
	uncertainRemoval bool
	zeroRecord       bool
	batchAlias       bool
}

func (client *jwxkRemovalClient) RequestService(ctx context.Context, input campus.ServiceRequest) ([]byte, error) {
	if input.Path == "/xsxk/elective/select" && client.visible {
		if client.zeroRecord {
			return []byte(`{"code":200,"data":[{"KCH":"C1","JXBID":"class","KRL":0,"YXRS":0,"secretVal":"private","teachingClassType":"XGKC"}]}`), nil
		}
		if client.batchAlias {
			return []byte(`{"code":200,"data":[{"KCH":"C1","JXBID":"class","KRL":10,"YXRS":1,"secretVal":"private","teachingClassType":"XGKC","batchCode":"earlier-round"}]}`), nil
		}
		return []byte(`{"code":200,"data":[{"KCH":"C1","JXBID":"class","KRL":10,"YXRS":1,"secretVal":"private","teachingClassType":"XGKC","electiveBatchCode":"earlier-round"}]}`), nil
	}
	if input.Path == "/xsxk/elective/neu/clazz/del" {
		client.removals++
		if input.ReadOnly || input.Form.Get("source") != "yxkcyx" || input.Form.Get("crossBatch") != "1" || input.Form.Get("secretVal") != "private" {
			return nil, errors.New("wrong drop protocol")
		}
		if client.uncertainRemoval {
			return nil, errors.New("response lost")
		}
		client.visible = false
		return []byte(`{"code":200}`), nil
	}
	return client.jwxkMutationClient.RequestService(ctx, input)
}

func TestJWXKConfirmedRemovalAllowsReselection(t *testing.T) {
	api, handler := testApplication(t, "remote-multi")
	if err := api.database.AddAccount(context.Background(), "student-a"); err != nil {
		t.Fatal(err)
	}
	client := &jwxkRemovalClient{jwxkMutationClient: jwxkMutationClient{testCampusClient: testCampusClient{account: "student-a"}}}
	api.accounts.factory = func(string) (CampusClient, error) { return client, nil }
	cookie := loginCookie(t, handler, "student-a")
	selection := `{"batch_code":"round","teaching_class_type":"XGKC","class_id":"class","course_code":"C1"}`
	removal := `{"batch_code":"round","class_id":"class","selection_source":"yxkcyx"}`
	for cycle := 1; cycle <= 3; cycle++ {
		if cycle == 2 {
			removal = `{"batch_code":"round","class_id":"class","selection_source":"yxkcyx","record_batch_code":"earlier-round","course_code":"C1","confirm_risk":true}`
		}
		response := apiRequest(handler, "POST", "/api/course-selection/jwxk/courses/select", selection, cookie)
		if response.Code != 200 || client.writes != cycle || !strings.Contains(response.Body.String(), `"state":"confirmed"`) {
			t.Fatal(response, client.writes)
		}
		response = apiRequest(handler, "POST", "/api/course-selection/jwxk/courses/deselect", removal, cookie)
		if response.Code != 200 || client.removals != cycle || !strings.Contains(response.Body.String(), `"state":"confirmed"`) {
			t.Fatal(response, client.removals)
		}
	}
}

func TestJWXKRemovalHonorsConfirmedBatchAndCourse(t *testing.T) {
	api, handler := testApplication(t, "remote-multi")
	if err := api.database.AddAccount(context.Background(), "student-a"); err != nil {
		t.Fatal(err)
	}
	client := &jwxkRemovalClient{jwxkMutationClient: jwxkMutationClient{testCampusClient: testCampusClient{account: "student-a"}, visible: true}, batchAlias: true}
	api.accounts.factory = func(string) (CampusClient, error) { return client, nil }
	cookie := loginCookie(t, handler, "student-a")
	endpoint := "/api/course-selection/jwxk/courses/deselect"
	body := `{"batch_code":"round","class_id":"class","selection_source":"yxkcyx","record_batch_code":"earlier-round","course_code":"C1"}`
	for _, stale := range []string{strings.Replace(body, "earlier-round", "round", 1), strings.Replace(body, "C1", "C2", 1)} {
		response := apiRequest(handler, "POST", endpoint, stale, cookie)
		if response.Code == 200 || client.removals != 0 {
			t.Fatal(response, client.removals)
		}
	}
	response := apiRequest(handler, "POST", endpoint, body, cookie)
	if response.Code != 200 || client.removals != 1 || !strings.Contains(response.Body.String(), `"state":"confirmed"`) {
		t.Fatal(response, client.removals)
	}
}

func TestJWXKRemovalRechecksBidBeforeWriting(t *testing.T) {
	api, handler := testApplication(t, "remote-multi")
	if err := api.database.AddAccount(context.Background(), "student-a"); err != nil {
		t.Fatal(err)
	}
	client := &weightApplyClient{testCampusClient: testCampusClient{account: "student-a"}, weights: map[string]int{"A": 25}}
	api.accounts.factory = func(string) (CampusClient, error) { return client, nil }
	cookie := loginCookie(t, handler, "student-a")
	endpoint := "/api/course-selection/jwxk/courses/deselect"
	body := `{"batch_code":"round","class_id":"A","selection_source":"fakcyx","record_batch_code":"","course_code":"A","devoted_weight":15}`
	if res := apiRequest(handler, "POST", endpoint, body, cookie); res.Code == 200 || len(client.writes) > 0 {
		t.Fatal(res, client.writes)
	}
	body = strings.Replace(body, "15", "25", 1)
	if res := apiRequest(handler, "POST", endpoint, body, cookie); res.Code != 200 || strings.Join(client.writes, ",") != "drop:A" {
		t.Fatal(res, client.writes)
	}
}

func TestJWXKUnknownRemovalBlocksReselectUntilVerified(t *testing.T) {
	api, handler := testApplication(t, "remote-multi")
	api.database.AddAccount(context.Background(), "student-a")
	client := &jwxkRemovalClient{jwxkMutationClient: jwxkMutationClient{testCampusClient: testCampusClient{account: "student-a"}, visible: true}, uncertainRemoval: true}
	api.accounts.factory = func(string) (CampusClient, error) { return client, nil }
	cookie := loginCookie(t, handler, "student-a")
	body := `{"batch_code":"round","class_id":"class","selection_source":"yxkcyx"}`
	endpoint := "/api/course-selection/jwxk/courses/deselect"
	if response := apiRequest(handler, "POST", endpoint, body, nil); response.Code != 401 || client.removals != 0 {
		t.Fatal(response)
	}
	response := apiRequest(handler, "POST", endpoint, body, cookie)
	if response.Code != 200 || client.removals != 1 || !strings.Contains(response.Body.String(), `"state":"unknown"`) {
		t.Fatal(response)
	}
	client.visible = false
	response = apiRequest(handler, "POST", "/api/course-selection/jwxk/courses/select", `{"batch_code":"round","teaching_class_type":"XGKC","class_id":"class","course_code":"C1"}`, cookie)
	if response.Code != 200 || client.writes != 0 || !strings.Contains(response.Body.String(), "退课结果尚未确认") {
		t.Fatal(response)
	}
	response = apiRequest(handler, "POST", endpoint, body, cookie)
	if response.Code != 200 || client.removals != 1 || !strings.Contains(response.Body.String(), `"state":"confirmed"`) {
		t.Fatal(response)
	}
}

func TestJWXKRemovalRejectsZeroRecordAndWrongSource(t *testing.T) {
	api, handler := testApplication(t, "remote-multi")
	api.database.AddAccount(context.Background(), "student-a")
	client := &jwxkRemovalClient{jwxkMutationClient: jwxkMutationClient{testCampusClient: testCampusClient{account: "student-a"}, visible: true}, zeroRecord: true}
	api.accounts.factory = func(string) (CampusClient, error) { return client, nil }
	cookie := loginCookie(t, handler, "student-a")
	for _, source := range []string{"yxkcyx", "fakcyx"} {
		response := apiRequest(handler, "POST", "/api/course-selection/jwxk/courses/deselect", `{"batch_code":"round","class_id":"class","selection_source":"`+source+`"}`, cookie)
		if response.Code == 200 || client.removals != 0 {
			t.Fatal(response)
		}
	}
}
