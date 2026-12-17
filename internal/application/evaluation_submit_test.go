package application

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/campus"
)

type evaluationWriteClient struct {
	testCampusClient
	writes          int
	unknown         bool
	notSent         bool
	completed       bool
	second          bool
	applyAfterReads int
	readbackReads   int
	cancel          context.CancelFunc
	last            json.RawMessage
}

func (client *evaluationWriteClient) EvaluationRequest(_ context.Context, path string, body json.RawMessage) ([]byte, error) {
	if strings.HasSuffix(path, "saveJdp") {
		if client.notSent {
			return nil, &campus.Error{Code: "EVALUATION_NOT_SENT", Message: "connection not established"}
		}
		client.writes++
		client.last = append(json.RawMessage{}, body...)
		if client.cancel != nil {
			client.cancel()
		}
		if client.unknown || (client.applyAfterReads > 0 && client.writes == 1) {
			return nil, errors.New("lost response")
		}
		client.completed = true
		return []byte(`"success"`), nil
	}
	if strings.HasSuffix(path, "findCycle") {
		return []byte(`[{"value":"2025-2026-2","isdefault":1}]`), nil
	}
	if strings.HasSuffix(path, "findJdpXqByTaskid") {
		if client.applyAfterReads > 0 && client.writes == 1 {
			client.readbackReads++
			client.completed = client.readbackReads >= client.applyAfterReads
		}
		status := "1"
		if client.completed {
			status = "0"
		}
		rows := []any{map[string]any{"taskid": "task", "xspjid": "record", "issubmit": status, "iskpj": "0", "kcsxcode": "01", "pjrid": client.account, "kcmc": "测试课程"}}
		if client.second {
			rows = append(rows, map[string]any{"taskid": "task", "xspjid": "second", "issubmit": "1", "iskpj": "0", "kcsxcode": "04", "pjrid": client.account})
		}
		return json.Marshal(map[string]any{"rowCount": len(rows), "items": rows})
	}
	if strings.Contains(path, "getTasklib/") {
		return []byte(`[{"id":"theory","kclbcode":"01"},{"id":"general","kclbcode":"04"}]`), nil
	}
	return []byte(`{"zbdffs":"1","sfkqzbqz":"1","list":[{"zbid":"first","evaltype":1,"sfbt":1,"fz":100,"weight":25,"leveljson":[{"level":"5","weight":90,"djremak":"90分"},{"level":"6","weight":100}]},{"zbid":"second","evaltype":1,"sfbt":1,"fz":100,"weight":75,"leveljson":[{"level":"5","weight":90},{"level":"6","weight":100}]},{"zbid":"textbook","evaltype":1,"sfbt":1,"fz":100,"weight":0,"leveljson":[{"level":"5","weight":0},{"level":"6","weight":0},{"level":"不清楚/无教材","weight":0}]},{"zbid":"text","evaltype":2}]}`), nil
}

func setupEvaluationWrite(t *testing.T) (*API, http.Handler, *evaluationWriteClient, *http.Cookie) {
	t.Helper()
	api, handler := testApplication(t, "local-single")
	client := &evaluationWriteClient{testCampusClient: testCampusClient{account: "student-a"}}
	api.accounts.factory = func(string) (CampusClient, error) { return client, nil }
	cookie := loginCookie(t, handler, "student-a")
	return api, handler, client, cookie
}

func TestEvaluationPreviewAndSubmitOnlyOnce(t *testing.T) {
	api, handler, client, cookie := setupEvaluationWrite(t)
	response := apiRequest(handler, "POST", "/api/evaluation/submit", `{"task_id":"task","xspjid":"record","text_results":{"text":"private feedback"}}`, cookie)
	if response.Code != 200 || !strings.Contains(response.Body.String(), `"dry_run":true`) || client.writes != 0 || strings.Contains(response.Body.String(), "private feedback") {
		t.Fatal(response)
	}
	session, _ := api.database.Session(context.Background(), cookie.Value)
	key := evaluationOperationKey("2025-2026-2", "task", "record")
	if _, err := api.database.EvaluationAttempt(context.Background(), session, key); err == nil {
		t.Fatal("preview created an attempt")
	}
	for attempt := 0; attempt < 2; attempt++ {
		response := apiRequest(handler, "POST", "/api/evaluation/submit", `{"task_id":"task","xspjid":"record","dry_run":false,"text_results":{"text":"private feedback"}}`, cookie)
		if response.Code != 200 || !strings.Contains(response.Body.String(), `"success":true`) || strings.Contains(response.Body.String(), "private feedback") {
			t.Fatal(response)
		}
	}
	if client.writes != 1 || !strings.Contains(string(client.last), "private feedback") || !strings.Contains(string(client.last), `"libid":"theory"`) || !strings.Contains(string(client.last), `"zpf":97.5`) {
		t.Fatal("unexpected write count, feedback, library or weighted total")
	}
}

func TestEvaluationOfficialNamedOptionCanBeSubmittedExplicitly(t *testing.T) {
	_, handler, client, cookie := setupEvaluationWrite(t)
	response := apiRequest(handler, "POST", "/api/evaluation/submit", `{"task_id":"task","xspjid":"record","strategy":"custom","dry_run":false,"custom_scores":{"first":5,"second":6,"textbook":"不清楚/无教材"}}`, cookie)
	if response.Code != 200 || client.writes != 1 || !strings.Contains(string(client.last), `"dfdj":"不清楚/无教材"`) || !strings.Contains(string(client.last), `"zpf":97.5`) {
		t.Fatal("official named option or total changed")
	}
}

func TestEvaluationUnknownBlocksReplayUntilOfficialConfirmation(t *testing.T) {
	_, handler, client, cookie := setupEvaluationWrite(t)
	client.unknown = true
	for attempt := 0; attempt < 2; attempt++ {
		response := apiRequest(handler, "POST", "/api/evaluation/submit", `{"task_id":"task","xspjid":"record","dry_run":false}`, cookie)
		if response.Code != 200 || !strings.Contains(response.Body.String(), `"unknown":true`) {
			t.Fatal(response)
		}
		if attempt == 0 && (!strings.Contains(response.Body.String(), "提交连接中断，未取得完整回执") || strings.Contains(response.Body.String(), "lost response")) {
			t.Fatal("expected sanitized receipt diagnosis", response)
		}
	}
	if client.writes != 1 {
		t.Fatal("unknown write repeated")
	}
	client.completed = true
	response := apiRequest(handler, "POST", "/api/evaluation/submit", `{"task_id":"task","xspjid":"record","dry_run":false}`, cookie)
	if response.Code != 200 || !strings.Contains(response.Body.String(), `"success":true`) || client.writes != 1 {
		t.Fatal("official confirmation not recovered")
	}
}

func TestEvaluationConfirmedNotSentCanRetryAfterRecovery(t *testing.T) {
	_, handler, client, cookie := setupEvaluationWrite(t)
	client.notSent = true
	response := apiRequest(handler, "POST", "/api/evaluation/submit", `{"task_id":"task","xspjid":"record","dry_run":false}`, cookie)
	if response.Code != 200 || client.writes != 0 || !strings.Contains(response.Body.String(), `"state":"not_sent"`) {
		t.Fatal(response)
	}
	client.notSent = false
	response = apiRequest(handler, "POST", "/api/evaluation/submit", `{"task_id":"task","xspjid":"record","dry_run":false}`, cookie)
	if response.Code != 200 || client.writes != 1 || !strings.Contains(response.Body.String(), `"success":true`) {
		t.Fatal(response)
	}
}

func TestEvaluationBatchStopsAfterUnknownAndRejectsForeignSelection(t *testing.T) {
	_, handler, client, cookie := setupEvaluationWrite(t)
	client.unknown = true
	client.second = true
	response := apiRequest(handler, "POST", "/api/evaluation/batch", `{"task_id":"task","xspjids":["foreign"],"dry_run":false,"delay":0}`, cookie)
	if response.Code != 422 || client.writes != 0 {
		t.Fatal("foreign selection dispatched")
	}
	response = apiRequest(handler, "POST", "/api/evaluation/batch", `{"task_id":"task","xspjids":["record","second"],"dry_run":false,"delay":0}`, cookie)
	if response.Code != 200 || client.writes != 1 || !strings.Contains(response.Body.String(), `"remaining_count":1`) || !strings.Contains(response.Body.String(), `"stopped":true`) {
		t.Fatal(response)
	}
}

func TestEvaluationBatchContinuesAfterReadBackConfirmsLostReceipt(t *testing.T) {
	api, handler, client, cookie := setupEvaluationWrite(t)
	client.applyAfterReads = 2
	client.second = true
	response := apiRequest(handler, "POST", "/api/evaluation/batch", `{"task_id":"task","xspjids":["record","second"],"dry_run":false,"delay":0}`, cookie)
	if response.Code != 200 || client.writes != 2 || !strings.Contains(response.Body.String(), `"success_count":2`) || !strings.Contains(response.Body.String(), `"stopped":false`) {
		t.Fatal(response)
	}
	session, err := api.database.Session(context.Background(), cookie.Value)
	if err != nil {
		t.Fatal(err)
	}
	attempt, err := api.database.EvaluationAttempt(context.Background(), session, evaluationOperationKey("2025-2026-2", "task", "record"))
	if err != nil || attempt.State != "confirmed" || attempt.Attempt != 1 {
		t.Fatalf("expected the original attempt to become confirmed: %+v, %v", attempt, err)
	}
}

func TestEvaluationSubmitReportsReadBackConfirmationWithoutResending(t *testing.T) {
	_, handler, client, cookie := setupEvaluationWrite(t)
	client.applyAfterReads = 1
	response := apiRequest(handler, "POST", "/api/evaluation/submit", `{"task_id":"task","xspjid":"record","dry_run":false}`, cookie)
	if response.Code != 200 || client.writes != 1 || client.readbackReads != 1 || !strings.Contains(response.Body.String(), `"state":"confirmed"`) || !strings.Contains(response.Body.String(), "学校评教记录已确认提交") {
		t.Fatal(response)
	}
}

func TestEvaluationBatchRuntimeCancellationStopsLaterCourses(t *testing.T) {
	api, handler, client, cookie := setupEvaluationWrite(t)
	client.second = true
	session, _ := api.database.Session(context.Background(), cookie.Value)
	client.cancel = api.accounts.Runtime(session).Cancel
	response := apiRequest(handler, "POST", "/api/evaluation/batch", `{"task_id":"task","dry_run":false,"delay":0}`, cookie)
	if response.Code != 200 || client.writes != 1 || !strings.Contains(response.Body.String(), `"remaining_count":1`) ||
		!strings.Contains(response.Body.String(), `"stopped":true`) || !strings.Contains(response.Body.String(), `"success_count":1`) ||
		strings.Contains(response.Body.String(), `"xspjid":"second"`) {
		t.Fatal(response)
	}
}

func TestEvaluationWriteValidation(t *testing.T) {
	_, handler, client, cookie := setupEvaluationWrite(t)
	for _, body := range []string{`{"task_id":"task","xspjid":"record","unexpected":true}`, `{"task_id":"task","xspjid":"record","custom_scores":{"first":7}}`, `{"task_id":"task","xspjid":"record","strategy":"custom","custom_scores":{"foreign":5},"dry_run":false}`} {
		response := apiRequest(handler, "POST", "/api/evaluation/submit", body, cookie)
		if response.Code != 422 || client.writes != 0 {
			t.Fatal(response)
		}
	}
}
