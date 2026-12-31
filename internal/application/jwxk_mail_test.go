package application

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/campus"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/notifications"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

func setupJWXKMail(t *testing.T) (*API, store.Session, academic.JWXKAutomationTask) {
	t.Helper()
	api, _, _, session, id := selectionTaskSetup(t, &selectionTaskClient{})
	return api, session, enableJWXKTaskMail(t, api, session, id)
}

func enableJWXKTaskMail(t *testing.T, api *API, session store.Session, id string) academic.JWXKAutomationTask {
	t.Helper()
	api.accounts.mutex.Lock()
	api.accounts.mailTick = nil
	api.accounts.mutex.Unlock()
	config := notifications.MailConfig{Host: "smtp.example.invalid", Port: 465, Security: "ssl", From: "from@example.invalid", To: "to@example.invalid"}
	payload, _ := json.Marshal(config)
	if err := api.database.SaveSecretForSession(context.Background(), session, "mail-config", payload); err != nil {
		t.Fatal(err)
	}
	settings := academic.DefaultJWXKAutomationSettings()
	settings.MailEnabled = true
	settings.NotifyGrabResult = true
	payload, _ = json.Marshal(settings)
	if _, err := api.database.SaveForSession(context.Background(), session, jwxkAutomationSettingsNamespace, "round", payload, 0, false); err != nil {
		t.Fatal(err)
	}
	task := readSelectionTask(t, api, session, id)
	task.Status, task.Desired = "waiting", "running"
	return task
}

func TestGrabMailLateSuccessSendsOneReceipt(t *testing.T) {
	api, session, task := setupJWXKMail(t)
	ctx := context.Background()
	settings, document, err := api.readJWXKAutomationSettings(ctx, session, task.Batch)
	if err != nil {
		t.Fatal(err)
	}
	settings.NotifyGrabOverdue, settings.NotifyRoundEnd = true, true
	data, _ := json.Marshal(settings)
	if _, err := api.database.SaveForSession(ctx, session, jwxkAutomationSettingsNamespace, task.Batch, data, document.Revision, false); err != nil {
		t.Fatal(err)
	}
	task.Execution["round_overdue"] = true
	task.Execution["last_completed_at"] = "2026-12-25T05:03:21Z"
	task.Items[0]["course_name"] = "课程<甲>"
	task.Items[0]["schedules"] = []map[string]any{{"weekday": 5, "start_section": 5, "end_section": 6, "week_text": "7–8周", "location": "教学楼 101"}}
	task.PendingSelection = &academic.JWXKSelect{Class: "class", Course: "C1"}
	if grabOverdue(task) {
		t.Fatal("sent overdue during submission verification")
	}
	task.PendingGroup = "g"
	applySelectionTaskResult(&task, academic.JWXKMutationResult{State: "confirmed", Success: true})
	updateGrabProgress(&task, map[string]string{"C1": "class"})
	if task.Status != "success" || grabOverdue(task) {
		t.Fatal("confirmation not effective immediately")
	}
	if err := api.saveAutomationTask(ctx, session, &task); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := api.notifyJWXKTask(ctx, session, task); err != nil {
			t.Fatal(err)
		}
	}
	if n, err := api.database.PendingMailCount(ctx, session, "course_selection"); err != nil || n != 1 {
		t.Fatal(n, err)
	}
	delivered := false
	api.sendMail = func(_ context.Context, _ notifications.MailConfig, msg notifications.MailMessage) error {
		delivered = true
		if msg.Context["event"] != "result" || !strings.Contains(msg.HTML, "课程&lt;甲&gt;") || strings.Contains(msg.HTML, "课程<甲>") || strings.Contains(msg.Body, "还差") {
			t.Fatal(msg)
		}
		for _, want := range []string{"选课成功", "7–8周 · 周五 · 第 5–6 节 · 教学楼 101", "13:03:21"} {
			if !strings.Contains(msg.Body, want) || !strings.Contains(msg.HTML, want) {
				t.Fatal(want, msg)
			}
		}
		return nil
	}
	if err := api.deliverOneMail(ctx, session); err != nil || !delivered {
		t.Fatal(err)
	}
}

func TestJWXKLoginButtonIsAddedOnlyAtDelivery(t *testing.T) {
	api, session, task := setupJWXKMail(t)
	ctx := context.Background()
	settings := []byte(`{"public_base_url":"https://toolbox.example.invalid","link_ttl_hours":3,"epoch":"first"}`)
	if _, err := api.database.SaveForSession(ctx, session, "auth-recovery", "config", settings, 0, false); err != nil {
		t.Fatal(err)
	}
	task.Execution["last_error_type"] = "SERVICE_INTERACTION_REQUIRED"
	task.Execution["last_completed_at"] = time.Now().UTC().Format(time.RFC3339)
	mail := jwxkTaskMail(task, "auth", "选课登录需要恢复")
	if _, err := api.attachRecoveryContext(ctx, session, "jwxk", "course_selection", task.ID, &mail); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(mail.HTML+mail.Body, "/auth-recovery/") {
		t.Fatal("recovery link should not be queued")
	}
	entry := store.MailEntry{Session: session, Source: "course_selection"}
	if err := api.renderRecoveryMail(ctx, entry, &mail); err != nil {
		t.Fatal(err)
	}
	if strings.Count(mail.HTML, "/auth-recovery/") != 1 || !strings.HasSuffix(mail.HTML, mailEnd) || !strings.Contains(mail.Body, "/auth-recovery/") {
		t.Fatal("missing inline recovery action or text fallback")
	}
	if !strings.Contains(mail.HTML, "恢复选课系统登录</a>") || strings.Index(mail.HTML, "/auth-recovery/") > strings.Index(mail.HTML, mailChecked) {
		t.Fatal("recovery action should precede verification footer")
	}
}

func TestGrabMailPartialResultKeepsLongTeacherListInBody(t *testing.T) {
	_, _, task := setupJWXKMail(t)
	task.Groups[0].Target = 2
	task.Items[0]["teacher"] = strings.Repeat("教师姓名、", 55) + "末位教师"
	task.GroupResults["g"] = map[string]any{"success_count": 1, "confirmed_course_codes": []string{"C1"}, "confirmed_class_ids": []string{"class"}, "current_class_id": "class"}
	title, _ := grabMailResult(task)
	mail := jwxkTaskMail(task, "result", title)
	if !mail.Valid() || strings.Count(mail.Body, "末位教师") != 1 || !strings.Contains(mail.Body, "还差 1 门") {
		t.Fatal("partial result should have a valid subject and one complete course description")
	}
}

func TestGrabMailDoesNotReannounceLegacySuccess(t *testing.T) {
	api, session, task := setupJWXKMail(t)
	ctx := context.Background()
	task.Status, task.Desired = "success", "paused"
	task.GroupResults["g"] = map[string]any{"status": "success", "success_count": 1, "confirmed_course_codes": []string{"C1"}}
	if err := api.saveAutomationTask(ctx, session, &task); err != nil {
		t.Fatal(err)
	}
	if err := api.notifyJWXKTask(ctx, session, task); err != nil {
		t.Fatal(err)
	}
	if n, err := api.database.PendingMailCount(ctx, session, "course_selection"); err != nil || n != 0 {
		t.Fatal(n, err)
	}
}

func TestGrabMailConfirmsOnlyActualClassAndDropsStaleAttention(t *testing.T) {
	api, session, task := setupJWXKMail(t)
	ctx := context.Background()
	settings, document, _ := api.readJWXKAutomationSettings(ctx, session, task.Batch)
	settings.NotifyGrabAttention, settings.NotifyRoundEnd = true, true
	payload, _ := json.Marshal(settings)
	if _, err := api.database.SaveForSession(ctx, session, jwxkAutomationSettingsNamespace, task.Batch, payload, document.Revision, false); err != nil {
		t.Fatal(err)
	}
	task.Items[0]["teacher"] = "另一教师"
	task.Items = append(task.Items, map[string]any{"class_id": "b", "class_number": "02班", "course_name": "测试课程", "course_code": "C1", "teacher": "目标教师", "plan_group_id": "g"})
	observe := func() {
		if err := api.saveAutomationTask(ctx, session, &task); err != nil {
			t.Fatal(err)
		}
		if err := api.notifyJWXKTask(ctx, session, task); err != nil {
			t.Fatal(err)
		}
	}
	academic.Object(task.GroupResults["g"])["candidate_status"] = "full"
	observe()
	if n, _ := api.database.PendingMailCount(ctx, session, "course_selection"); n != 0 {
		t.Fatal("full counted as a result")
	}
	task.PendingSelection = &academic.JWXKSelect{Class: "b", Course: "C1"}
	observe()
	observe()
	if n, _ := api.database.PendingMailCount(ctx, session, "course_selection"); n != 1 {
		t.Fatal("repeated alert", n)
	}
	task.PendingSelection = nil
	updateGrabProgress(&task, map[string]string{"C1": "b"})
	observe()
	observe()
	sent := 0
	api.sendMail = func(_ context.Context, _ notifications.MailConfig, msg notifications.MailMessage) error {
		sent++
		if !strings.Contains(msg.Subject, "测试课程 · 02班 · 目标教师") || strings.Contains(msg.Body, "另一教师") || !strings.Contains(msg.Body, "已确认 1 / 1 门") {
			t.Fatal(msg)
		}
		return nil
	}
	if n, err := api.database.PendingMailCount(ctx, session, "course_selection"); err != nil || n != 2 {
		t.Fatal("expected old alert and one new result", n, err)
	}
	for range 2 {
		if err := api.deliverOneMail(ctx, session); err != nil {
			t.Fatal(err)
		}
	}
	if sent != 1 {
		t.Fatal("expected one confirmed result", sent)
	}
}

func TestGrabMailVacancyRequiresFullThenAvailable(t *testing.T) {
	api, session, task := setupJWXKMail(t)
	ctx := context.Background()
	settings, doc, _ := api.readJWXKAutomationSettings(ctx, session, task.Batch)
	settings.NotifyVacancy = true
	payload, _ := json.Marshal(settings)
	if _, err := api.database.SaveForSession(ctx, session, jwxkAutomationSettingsNamespace, task.Batch, payload, doc.Revision, false); err != nil {
		t.Fatal(err)
	}
	for i, n := range []int{9, 10, 10, 9, 8} {
		task.GroupResults["g"] = map[string]any{"current_class_id": "class", "last_participant_snapshot": map[string]any{"capacity": 10, "selected_count": n}}
		if err := api.saveAutomationTask(ctx, session, &task); err != nil {
			t.Fatal(err)
		}
		if err := api.notifyJWXKTask(ctx, session, task); err != nil {
			t.Fatal(err)
		}
		count, _ := api.database.PendingMailCount(ctx, session, "course_selection")
		if (i < 3 && count != 0) || (i >= 3 && count != 1) {
			t.Fatal(i, count)
		}
	}
}

func TestGrabSessionCheckDoesNotConfuseOneFeedWithLogin(t *testing.T) {
	for _, path := range []string{"/xsxk/elective/select", "/xsxk/elective/clazz/list", "/xsxk/elective/check"} {
		t.Run(path, func(t *testing.T) {
			api, session, task := setupJWXKMail(t)
			ctx := context.Background()
			client := api.accounts.Runtime(session).Client.(*selectionTaskClient)
			task.PollingMode = "opening_burst"
			if err := api.saveAutomationTask(ctx, session, &task); err != nil {
				t.Fatal(err)
			}
			profiles := 0
			client.observe = func(req campus.ServiceRequest) ([]byte, error) {
				if req.Path == "/xsxk/web/studentInfo" && req.ReadOnly {
					profiles++
				}
				if req.Path == path {
					return nil, &campus.Error{Code: "SERVICE_AUTH_REQUIRED"}
				}
				return nil, nil
			}
			for attempt := 0; attempt < 2; attempt++ {
				task = runSelectionTaskTick(t, api, session, task.ID)
				next, _ := time.Parse(time.RFC3339Nano, task.NextAttempt)
				if task.Status != "waiting" || task.PendingSelection != nil || client.writes != 0 || task.Execution["last_error_type"] != "JWXK_READ_PENDING" {
					t.Fatal(task.Execution, task.Status, client.writes)
				}
				if attempt == 0 && (profiles != 2 || time.Until(next) > 2*time.Second) || attempt == 1 && time.Until(next) < 14*time.Second {
					t.Fatal("unexpected recovery checks or retry schedule", profiles, time.Until(next))
				}
				if count, err := api.database.PendingMailCount(ctx, session, "course_selection"); err != nil || count != 0 {
					t.Fatal("unnecessary login notification", count, err)
				}
			}
			client.observe = nil
			task = runSelectionTaskTick(t, api, session, task.ID)
			if task.Status != "success" || client.writes != 1 || task.Execution["last_error_type"] != "" {
				t.Fatal("did not resume with the original candidate", task.Status, client.writes)
			}
		})
	}
}

func TestGrabRequiresConfirmedExpiryAndMissingPasswordToRequestLogin(t *testing.T) {
	ctx := context.Background()
	client := &selectionTaskClient{}
	api, handler, cookie, session, id := selectionTaskSetup(t, client)
	task := enableJWXKTaskMail(t, api, session, id)
	if err := api.saveAutomationTask(ctx, session, &task); err != nil {
		t.Fatal(err)
	}
	if err := api.database.DeleteSecret(ctx, session.Account, "campus-session"); err != nil {
		t.Fatal(err)
	}
	for _, confirmed := range []bool{false, true} {
		client.observe = func(req campus.ServiceRequest) ([]byte, error) {
			return nil, &campus.Error{Code: "SERVICE_AUTH_REQUIRED", ConfirmedServiceExpiry: confirmed}
		}
		task = runSelectionTaskTick(t, api, session, id)
		count, err := api.database.PendingMailCount(ctx, session, "course_selection")
		expected := 0
		if confirmed {
			expected = 1
		}
		if err != nil || count != expected || (task.Execution["last_error_type"] == "JWXK_CREDENTIALS_REQUIRED") != confirmed || client.writes != 0 {
			t.Fatal(err, count, task.Execution, client.writes)
		}
	}
	client.observe = nil
	status := apiRequest(handler, "GET", "/api/course-selection/jwxk/status", "", cookie)
	if status.Code != 200 || !strings.Contains(status.Body.String(), `"service_authenticated":true`) {
		t.Fatal(status)
	}
	last, _ := time.Parse(time.RFC3339Nano, task.LastAttempt)
	if api.jwxkTaskDue(session, task, last) || !api.jwxkTaskDue(session, task, last.Add(task.PollInterval())) {
		t.Fatal("restored login must honor the normal task interval")
	}
	task.Execution["last_error_type"] = "SERVICE_RATE_LIMIT"
	if api.jwxkTaskDue(session, task, last.Add(task.PollInterval())) {
		t.Fatal("login bypassed a rate limit")
	}
	api.sendMail = func(context.Context, notifications.MailConfig, notifications.MailMessage) error {
		t.Fatal("queued recovery mail sent after a successful status check")
		return nil
	}
	if err := api.deliverOneMail(ctx, session); err != nil {
		t.Fatal(err)
	}
}

type grabGatewayClient struct {
	*selectionTaskClient
	merges int
}

func (client *grabGatewayClient) AdoptVPNGateway(string, []campus.SavedCookie) error {
	client.merges++
	return nil
}

func TestGrabChallengeDuringConfirmationNeverReplaysSelection(t *testing.T) {
	ctx := context.Background()
	client := &grabGatewayClient{selectionTaskClient: &selectionTaskClient{}}
	api, handler, cookie, session, id := selectionTaskSetup(t, client.selectionTaskClient)
	api.accounts.Runtime(session).Client = client
	task := enableJWXKTaskMail(t, api, session, id)
	if err := api.saveAutomationTask(ctx, session, &task); err != nil {
		t.Fatal(err)
	}
	if _, err := api.database.SaveForSession(ctx, session, "settings", "jwxk", []byte(`{"network_mode":"webvpn"}`), 0, false); err != nil {
		t.Fatal(err)
	}
	challenge := &testVPNClient{testCampusClient: testCampusClient{account: session.Account}}
	starts, calls := 0, 0
	api.vpnFactory = func(string) (VPNClient, error) { starts++; return challenge, nil }
	client.observe = func(req campus.ServiceRequest) ([]byte, error) {
		calls++
		if client.writes == 1 && client.merges == 0 && req.Path == "/xsxk/elective/user" {
			return nil, &campus.Error{Code: "SERVICE_AUTH_REQUIRED", ConfirmedServiceExpiry: true}
		}
		return nil, nil
	}
	task = runSelectionTaskTick(t, api, session, id)
	before := calls
	task = runSelectionTaskTick(t, api, session, id)
	if count, err := api.database.PendingMailCount(ctx, session, "course_selection"); err != nil || count != 1 || starts != 1 || challenge.sends != 0 || before != calls || task.PendingSelection == nil || task.Execution["last_error_type"] != "SERVICE_INTERACTION_REQUIRED" {
		t.Fatal(count, err, task.Execution, starts, challenge.sends, before, calls)
	}
	response := apiRequest(handler, "POST", "/api/webvpn/sms/verify", `{"flow_id":"test-flow","code":"123456"}`, cookie)
	if response.Code != 200 || client.merges != 1 {
		t.Fatal(response.Code, client.merges)
	}
	if !api.jwxkLoginRestored(session, task) {
		t.Fatal("verified login did not clear the pending reminder")
	}
	task = runSelectionTaskTick(t, api, session, id)
	if task.Status != "success" || client.writes != 1 || task.PendingSelection != nil {
		t.Fatal(task.Status, client.writes, task.Execution)
	}
}

func TestJWXKMailAuthTransitionsDeduplicateAndInvalidateOldAlerts(t *testing.T) {
	api, session, task := setupJWXKMail(t)
	ctx := context.Background()
	sends := 0
	api.sendMail = func(ctx context.Context, config notifications.MailConfig, message notifications.MailMessage) error {
		sends++
		if !strings.Contains(message.Body, "恢复选课系统登录") || strings.Contains(message.Body, "已投注人数") {
			t.Fatal(message.Body)
		}
		return nil
	}
	observe := func(kind string) {
		task.Execution["last_error_type"] = kind
		if err := api.saveAutomationTask(ctx, session, &task); err != nil {
			t.Fatal(err)
		}
		if err := api.notifyJWXKTask(ctx, session, task); err != nil {
			t.Fatal(err)
		}
	}
	for _, code := range []string{"SERVICE_AUTH_REQUIRED", "AUTH_REQUIRED", "SERVICE_NOT_SENT", "SERVICE_RECOVERY_PENDING", "JWXK_NOT_IN_SELECTION_ROUND", "SERVICE_RATE_LIMIT"} {
		observe(code)
		if count, _ := api.database.PendingMailCount(ctx, session, "course_selection"); count != 0 {
			t.Fatalf("%s is not a request for manual login", code)
		}
	}
	observe("SERVICE_INTERACTION_REQUIRED")
	observe("SERVICE_INTERACTION_REQUIRED")
	if count, _ := api.database.PendingMailCount(ctx, session, "course_selection"); count != 1 {
		t.Fatal("same auth episode duplicated", count)
	}
	observe("")
	if err := api.deliverOneMail(ctx, session); err != nil {
		t.Fatal(err)
	}
	if sends != 0 {
		t.Fatal("recovered login still sent stale alert")
	}
	observe("WRONG_PASSWORD")
	if err := api.deliverOneMail(ctx, session); err != nil || sends != 1 {
		t.Fatal(err, sends)
	}
	observe("WRONG_PASSWORD")
	if count, _ := api.database.PendingMailCount(ctx, session, "course_selection"); count != 0 {
		t.Fatal("delivered auth episode repeated")
	}
}

func TestClosedRoundQueuedLoginRequiresPendingOperation(t *testing.T) {
	for _, pending := range []bool{false, true} {
		api, session, task := setupJWXKMail(t)
		ctx := context.Background()
		task.Execution["last_error_type"] = "SERVICE_INTERACTION_REQUIRED"
		if err := api.saveAutomationTask(ctx, session, &task); err != nil {
			t.Fatal(err)
		}
		if err := api.notifyJWXKTask(ctx, session, task); err != nil {
			t.Fatal(err)
		}
		if count, _ := api.database.PendingMailCount(ctx, session, "course_selection"); count != 1 {
			t.Fatal(count)
		}
		task.End = time.Now().Add(-time.Minute).Format(time.RFC3339)
		if pending {
			task.PendingSelection = &academic.JWXKSelect{Class: "class", Course: "C1"}
		}
		if err := api.saveAutomationTask(ctx, session, &task); err != nil {
			t.Fatal(err)
		}
		sent := false
		api.sendMail = func(context.Context, notifications.MailConfig, notifications.MailMessage) error {
			sent = true
			return nil
		}
		if err := api.deliverOneMail(ctx, session); err != nil || sent != pending {
			t.Fatal(err, pending, sent)
		}
	}
}

func TestJWXKMailSettingsAndCancellationAreCheckedBeforeDelivery(t *testing.T) {
	for _, cancelled := range []bool{false, true} {
		api, session, task := setupJWXKMail(t)
		ctx := context.Background()
		task.GroupResults["g"] = map[string]any{"status": "success", "success_count": 1, "target_count": 1, "confirmed_course_codes": []string{"C1"}, "message": "官方结果确认"}
		api.saveAutomationTask(ctx, session, &task)
		if err := api.notifyJWXKTask(ctx, session, task); err != nil {
			t.Fatal(err)
		}
		if count, _ := api.database.PendingMailCount(ctx, session, "course_selection"); count != 1 {
			t.Fatal(count)
		}
		if cancelled {
			task.Status, task.Desired = "cancelled", "cancelled"
			api.saveAutomationTask(ctx, session, &task)
		} else {
			settings, document, err := api.readJWXKAutomationSettings(ctx, session, task.Batch)
			if err != nil {
				t.Fatal(err)
			}
			settings.MailEnabled = false
			payload, _ := json.Marshal(settings)
			api.database.SaveForSession(ctx, session, jwxkAutomationSettingsNamespace, task.Batch, payload, document.Revision, false)
		}
		api.sendMail = func(context.Context, notifications.MailConfig, notifications.MailMessage) error {
			t.Fatal("invalidated message sent")
			return nil
		}
		if err := api.deliverOneMail(ctx, session); err != nil {
			t.Fatal(err)
		}
	}
}

func TestOpeningWithNoticeLeadsWithOneAction(t *testing.T) {
	api, session, task := setupJWXKMail(t)
	ctx := context.Background()
	settings, doc, _ := api.readJWXKAutomationSettings(ctx, session, task.Batch)
	settings.NotifyRoundStart, settings.NotifyGrabAttention = true, true
	payload, _ := json.Marshal(settings)
	if _, err := api.database.SaveForSession(ctx, session, jwxkAutomationSettingsNamespace, task.Batch, payload, doc.Revision, false); err != nil {
		t.Fatal(err)
	}
	task.Execution["round_active"], task.Execution["stage_code"] = true, "confirm_notice"
	task.Message = "请先进入选课轮次阅读并确认须知"
	if err := api.saveAutomationTask(ctx, session, &task); err != nil {
		t.Fatal(err)
	}
	if err := api.notifyJWXKTask(ctx, session, task); err != nil {
		t.Fatal(err)
	}
	var sent notifications.MailMessage
	api.sendMail = func(_ context.Context, _ notifications.MailConfig, msg notifications.MailMessage) error {
		sent = msg
		return nil
	}
	if err := api.deliverOneMail(ctx, session); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(sent.Subject, "已开放，请先确认须知") || strings.Count(sent.HTML, "<h1") != 1 || strings.Count(sent.Body, "阅读并确认须知") != 1 || !strings.Contains(sent.Body, task.Groups[0].Name) {
		t.Fatal(sent.Subject, sent.Body)
	}
	if n, _ := api.database.PendingMailCount(ctx, session, "course_selection"); n != 0 {
		t.Fatal(n)
	}
}

func TestSelectionDigestPartialSuccessAndOverdueUseGroupProgress(t *testing.T) {
	_, _, task := setupJWXKMail(t)
	task.Groups[0].Target = 2
	task.Items[0]["course_name"] = "课程甲"
	task.GroupResults["g"] = map[string]any{"success_count": 1, "confirmed_course_codes": []string{"C1"}, "confirmed_class_ids": []string{"class"}}
	title, _ := grabMailResult(task)
	result := jwxkTaskMail(task, "result", title)
	overdue := jwxkTaskMail(task, "overdue", grabOverdueTitle)
	market := marketMail(task, academic.DefaultJWXKAutomationSettings(), "vacancy", jwxkMailMarket{Class: "class", Course: "C1", Capacity: 10, Count: 9})
	for _, events := range [][]notifications.MailMessage{{market, result, overdue}, {overdue, result, market}} {
		msg := selectionDigest(events)
		if !strings.Contains(msg.Subject, "仍有目标待完成") || strings.Count(msg.Body, "课程甲") != 1 || !strings.Contains(msg.Body, "还差 1 门") || strings.Contains(msg.Body, "空位") || strings.Count(msg.HTML, "<h1") != 1 {
			t.Fatal(msg.Body)
		}
	}
}

func TestSelectionDigestCombinesOpeningAndMarketOnlyWithinRound(t *testing.T) {
	api, session, task := setupJWXKMail(t)
	ctx := context.Background()
	settings, doc, _ := api.readJWXKAutomationSettings(ctx, session, task.Batch)
	settings.NotifyRoundStart, settings.NotifyCapacityTransition = true, true
	payload, _ := json.Marshal(settings)
	if _, err := api.database.SaveForSession(ctx, session, jwxkAutomationSettingsNamespace, task.Batch, payload, doc.Revision, false); err != nil {
		t.Fatal(err)
	}
	for _, n := range []int{9, 10} {
		task.Execution["round_active"] = n == 10
		task.GroupResults["g"] = map[string]any{"current_class_id": "class", "last_participant_snapshot": map[string]any{"capacity": 10, "selected_count": n}}
		if err := api.saveAutomationTask(ctx, session, &task); err != nil {
			t.Fatal(err)
		}
		if err := api.notifyJWXKTask(ctx, session, task); err != nil {
			t.Fatal(err)
		}
	}
	sent := 0
	api.sendMail = func(_ context.Context, _ notifications.MailConfig, msg notifications.MailMessage) error {
		sent++
		for _, body := range []string{msg.Body, msg.HTML} {
			if !strings.Contains(body, "轮次已开放") || !strings.Contains(body, "达到容量") || !strings.Contains(msg.Subject, "1 个班达到容量") || strings.Count(msg.HTML, "<h1") != 1 {
				t.Fatal(msg.Subject, body)
			}
		}
		return nil
	}
	if err := api.deliverOneMail(ctx, session); err != nil || sent != 1 {
		t.Fatal(err, sent)
	}
	if n, _ := api.database.PendingMailCount(ctx, session, "course_selection"); n != 0 {
		t.Fatal(n)
	}
}

func TestOpeningUsesCurrentTasksAndDeduplicatesAcrossRecreation(t *testing.T) {
	api, session, task := setupJWXKMail(t)
	ctx := context.Background()
	settings, doc, _ := api.readJWXKAutomationSettings(ctx, session, task.Batch)
	settings.NotifyRoundStart = true
	payload, _ := json.Marshal(settings)
	if _, err := api.database.SaveForSession(ctx, session, jwxkAutomationSettingsNamespace, task.Batch, payload, doc.Revision, false); err != nil {
		t.Fatal(err)
	}
	notify := func(active bool) {
		task.Execution["round_active"] = active
		if err := api.saveAutomationTask(ctx, session, &task); err != nil {
			t.Fatal(err)
		}
		if err := api.notifyJWXKTask(ctx, session, task); err != nil {
			t.Fatal(err)
		}
	}
	notify(true)
	notify(false)
	task.ID, task.Revision = "new-task", 0
	task.Groups[0].Name = "当前组"
	notify(true)
	sent := 0
	api.sendMail = func(_ context.Context, _ notifications.MailConfig, msg notifications.MailMessage) error {
		sent++
		if !strings.Contains(msg.Body, "当前组") || msg.Context["event"] != "round_start" {
			t.Fatal(msg.Body)
		}
		return nil
	}
	if err := api.deliverOneMail(ctx, session); err != nil || sent != 1 {
		t.Fatal(err, sent)
	}
	notify(false)
	notify(true)
	if count, _ := api.database.PendingMailCount(ctx, session, "course_selection"); count != 0 {
		t.Fatal("duplicate round opening", count)
	}
	session.Generation++
	if sent, err := api.database.RoundOpeningRecorded(ctx, session, "open/"+task.Term+"/"+task.Batch); err != nil || !sent {
		t.Fatal("sent opening lost after login", err)
	}
	if sent, err := api.database.RoundOpeningRecorded(ctx, session, "open/other/"+task.Batch); err != nil || sent {
		t.Fatal("opening leaked across terms", err)
	}
}

func TestJWXKCapacityAlertsRequireObservedCrossingAndRecoverBelowThreshold(t *testing.T) {
	api, session, task := setupJWXKMail(t)
	ctx := context.Background()
	settings, document, _ := api.readJWXKAutomationSettings(ctx, session, task.Batch)
	settings.NotifyGrabResult = false
	settings.NotifyCapacityTransition = true
	settings.NotifyOverCapacity = true
	payload, _ := json.Marshal(settings)
	api.database.SaveForSession(ctx, session, jwxkAutomationSettingsNamespace, task.Batch, payload, document.Revision, false)
	observe := func(count any) {
		task.GroupResults["g"] = map[string]any{"current_class_id": "class", "last_participant_snapshot": map[string]any{"capacity": 10, "selected_count": count}}
		if err := api.saveAutomationTask(ctx, session, &task); err != nil {
			t.Fatal(err)
		}
		if err := api.notifyJWXKTask(ctx, session, task); err != nil {
			t.Fatal(err)
		}
	}
	observe(12)
	if count, _ := api.database.PendingMailCount(ctx, session, "course_selection"); count != 0 {
		t.Fatal("initial full snapshot produced crossing alert", count)
	}
	observe(8)
	observe(12)
	observe(13)
	if count, _ := api.database.PendingMailCount(ctx, session, "course_selection"); count != 2 {
		t.Fatal("threshold crossing count", count)
	}
	sends := 0
	api.sendMail = func(ctx context.Context, config notifications.MailConfig, message notifications.MailMessage) error {
		sends++
		if strings.Contains(message.Body, "已投注人数") || strings.Contains(message.Body, "建议") {
			t.Fatal("selection alert exposed weight terminology", message.Body)
		}
		for _, body := range []string{message.Body, message.HTML} {
			if !strings.Contains(body, "已选人数 13 / 容量 10") || !strings.Contains(body, "超额 3 人") || strings.Contains(body, "成功率") {
				t.Fatal("missing current grab figures", body)
			}
		}
		return nil
	}
	if err := api.deliverOneMail(ctx, session); err != nil {
		t.Fatal(err)
	}
	if count, _ := api.database.PendingMailCount(ctx, session, "course_selection"); count != 0 || sends != 1 {
		t.Fatal("crossings were not combined", count, sends)
	}
	observe(8)
	observe(12)
	observe(9)
	observe(13)
	if count, _ := api.database.PendingMailCount(ctx, session, "course_selection"); count != 2 || sends != 1 {
		t.Fatal("new crossing suppressed", count, sends)
	}
	if err := api.deliverOneMail(ctx, session); err != store.ErrMissing {
		t.Fatal("repeated crossing had no cooldown", err)
	}
	observe(8)
	for i := 0; i < 2; i++ {
		entry, err := api.database.ClaimMail(ctx, session, time.Now().Add(11*time.Minute))
		if err != nil {
			t.Fatal(err)
		}
		var msg notifications.MailMessage
		if err := json.Unmarshal(entry.Payload, &msg); err != nil {
			t.Fatal(err)
		}
		if valid, err := api.mailEntryValid(ctx, entry, &msg); err != nil || !valid || !strings.Contains(msg.Body, "反复跨线") || !strings.Contains(msg.Body, "目前已回落") || !strings.Contains(msg.Body, "已选人数 8") {
			t.Fatal(err, msg.Body)
		}
		observe(nil)
		if valid, err := api.mailEntryValid(ctx, entry, &msg); err != nil || valid {
			t.Fatal("unknown count allowed stale threshold alert", err)
		}
		observe(8)
	}
}

func TestJWXKUnderfilledRiskUsesFinalWeightSnapshotAndBoundTargetsOnly(t *testing.T) {
	api, session, task := setupJWXKMail(t)
	ctx := context.Background()
	settings, document, _ := api.readJWXKAutomationSettings(ctx, session, task.Batch)
	settings.NotifyGrabResult = false
	settings.NotifyUnderfilledWarning = true
	payload, _ := json.Marshal(settings)
	api.database.SaveForSession(ctx, session, jwxkAutomationSettingsNamespace, task.Batch, payload, document.Revision, false)
	task.Type = "weight_strategy"
	task.WeightStatus = map[string]any{"active_window": "interval", "last_calculated_at": time.Now().UTC().Format(time.RFC3339Nano), "recommendation": []map[string]any{{"class_id": "class", "course_code": "C1", "current_capacity": 30, "current_participant_count": 9}, {"class_id": "unrelated", "course_code": "PRIVATE_OTHER", "current_capacity": 30, "current_participant_count": 1}}}
	observe := func() {
		api.saveAutomationTask(ctx, session, &task)
		if err := api.notifyJWXKTask(ctx, session, task); err != nil {
			t.Fatal(err)
		}
	}
	observe()
	if count, _ := api.database.PendingMailCount(ctx, session, "course_selection"); count != 0 {
		t.Fatal("risk alert outside final window")
	}
	task.WeightStatus["active_window"] = "final_check"
	observe()
	observe()
	if count, _ := api.database.PendingMailCount(ctx, session, "course_selection"); count != 1 {
		t.Fatal("risk warning duplicated or leaked audience", count)
	}
	sends := 0
	api.sendMail = func(ctx context.Context, config notifications.MailConfig, message notifications.MailMessage) error {
		sends++
		if strings.Contains(message.Body, "PRIVATE_OTHER") || !strings.Contains(message.Body, "不代表官方最终停开决定") {
			t.Fatal(message.Body)
		}
		return nil
	}
	if err := api.deliverOneMail(ctx, session); err != nil || sends != 1 {
		t.Fatal(err, sends)
	}
}

func TestWeightMailExcludesInactiveGroups(t *testing.T) {
	var task academic.JWXKAutomationTask
	task.Type = "weight_strategy"
	task.Groups = []academic.JWXKPlanGroup{{ID: "g", Name: "参与组", Target: 1}, {ID: "other", Name: "保留组", Target: 1}}
	task.ActiveWeightGroups = []string{"g"}
	task.Items = []map[string]any{{"class_id": "A", "course_code": "M", "plan_group_id": "g"}, {"class_id": "B", "course_code": "N", "plan_group_id": "other"}}
	task.WeightStatus = map[string]any{"recommendation": []map[string]any{
		{"class_id": "A", "action": "add", "verified_weight": 20, "current_capacity": 30, "current_participant_count": 35},
		{"class_id": "B", "action": "add", "verified_weight": 40, "current_capacity": 20, "current_participant_count": 23},
	}}
	mail := jwxkTaskMail(task, "strategy", "策略更新")
	for _, body := range []string{mail.Body, mail.HTML} {
		if !strings.Contains(body, "参与组") || strings.Contains(body, "保留组") {
			t.Fatal(body)
		}
	}
	if markets := jwxkTaskMarkets(task); len(markets) != 1 || markets[0].Class != "A" {
		t.Fatal(markets)
	}
}

func TestWeightStrategyMailDistinguishesWithdrawalAndSelection(t *testing.T) {
	var task academic.JWXKAutomationTask
	task.Type = "weight_strategy"
	task.Groups = []academic.JWXKPlanGroup{{ID: "g", Name: "测试组", Target: 1}}
	task.Items = []map[string]any{{"class_id": "A", "course_name": "测试<甲>", "course_code": "M", "plan_group_id": "g"}}
	rec := map[string]any{"class_id": "A", "course_code": "M", "action": "drop", "verified_weight": 0, "current_weight": 30, "withdraw_only": true}
	task.WeightStatus = map[string]any{"recommendation": []map[string]any{rec}, "used": 10, "budget": 40}
	mail := jwxkTaskMail(task, "strategy", "策略更新")
	for _, body := range []string{mail.Body, mail.HTML} {
		if !strings.Contains(body, "已撤回") || !strings.Contains(body, "原投 30 点") || strings.Contains(body, "建议") || strings.Contains(body, "已选中") {
			t.Fatal(body)
		}
	}
	if strings.Contains(mail.HTML, "<甲>") || !strings.Contains(mail.HTML, "&lt;甲&gt;") {
		t.Fatal(mail.HTML)
	}
}
