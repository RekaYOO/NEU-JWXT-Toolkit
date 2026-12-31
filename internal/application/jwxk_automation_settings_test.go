package application

import (
	"context"
	"strings"
	"testing"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

func TestAutomationSettingsAreOfflineAccountAndRoundScoped(t *testing.T) {
	api, handler := testApplication(t, "remote-multi")
	ctx := context.Background()
	clients := map[string]*jwxkSelectedClient{}
	for _, account := range []string{"student-a", "student-b"} {
		api.database.AddAccount(ctx, account)
	}
	api.accounts.factory = func(account string) (CampusClient, error) {
		client := &jwxkSelectedClient{testCampusClient: testCampusClient{account: account}}
		clients[account] = client
		return client, nil
	}
	cookieA, cookieB := loginCookie(t, handler, "student-a"), loginCookie(t, handler, "student-b")
	clients["student-a"].Close()
	endpoint := "/api/course-selection/jwxk/batches/round/automation-settings"
	response := apiRequest(handler, "GET", endpoint, "", nil)
	if response.Code != 401 {
		t.Fatal(response)
	}
	response = apiRequest(handler, "GET", endpoint, "", cookieA)
	if response.Code != 200 || !strings.Contains(response.Body.String(), `"rebalance_seconds":1800`) || !strings.Contains(response.Body.String(), `"smtp_configured":false`) {
		t.Fatal(response)
	}
	response = apiRequest(handler, "PUT", endpoint, `{"strategy_schedule_mode":"final_windows","rebalance_seconds":600,"final_notice_minutes":3,"final_check_minutes":3,"mail_enabled":true,"notify_round_end":true,"over_capacity_ratio":0.5}`, cookieA)
	if response.Code != 200 || !strings.Contains(response.Body.String(), `"notify_round_end":true`) || !strings.Contains(response.Body.String(), `"strategy_schedule_mode":"final_windows"`) {
		t.Fatal(response)
	}
	fresh := NewAPI(api.database, api.accounts, "test")
	generation, _ := api.database.Generation(ctx, "student-a")
	session := store.Session{Account: "student-a", Generation: generation}
	settings, _, err := fresh.readJWXKAutomationSettings(ctx, session, "round")
	if err != nil || !settings.NotifyRoundEnd || settings.RebalanceSeconds != 600 {
		t.Fatal(settings, err)
	}
	response = apiRequest(handler, "GET", endpoint, "", cookieB)
	if response.Code != 200 || !strings.Contains(response.Body.String(), `"mail_enabled":false`) {
		t.Fatal("other account settings leaked", response)
	}
	response = apiRequest(handler, "GET", strings.Replace(endpoint, "/round/", "/another/", 1), "", cookieA)
	if response.Code != 200 || !strings.Contains(response.Body.String(), `"mail_enabled":false`) {
		t.Fatal("other round settings leaked", response)
	}
	for _, payload := range []string{`{"smtp_configured":true}`, `{"rebalance_seconds":30}`, `{"final_notice_latest_time":"invalid"}`, `{"mail_enabled":null}`} {
		response = apiRequest(handler, "PUT", endpoint, payload, cookieA)
		if response.Code != 422 {
			t.Fatal(payload, response)
		}
	}
	response = apiRequest(handler, "PUT", "/api/documents/jwxk-automation-settings/round", `{"data":{"rebalance_seconds":1},"revision":1}`, cookieA)
	if response.Code != 403 {
		t.Fatal("validation bypass", response)
	}
	if clients["student-a"].calls != 0 || clients["student-b"].calls != 0 {
		t.Fatal("settings contacted school")
	}
	api.database.SetEnabled(ctx, "student-a", false)
	if _, _, err := fresh.readJWXKAutomationSettings(ctx, session, "round"); err == nil {
		t.Fatal("revoked session read automation settings")
	}
}

func TestAutomationTemplatesAndRoundOverrides(t *testing.T) {
	api, handler := testApplication(t, "remote-multi")
	ctx := context.Background()
	api.database.AddAccount(ctx, "student-a")
	cookie := loginCookie(t, handler, "student-a")
	generation, _ := api.database.Generation(ctx, "student-a")
	session := store.Session{Account: "student-a", Generation: generation}
	base := "/api/course-selection/jwxk/"
	defaults := base + "automation-defaults/"
	for _, tc := range []struct{ profile, mode, name, interval string }{
		{"grab", "02", "第一轮抢选", "5"}, {"supplement", "02", "第二轮补选", "8"}, {"weight", "04", "权重补选", "13"},
	} {
		if err := api.saveJWXKRounds(ctx, session, map[string]any{"batches": []map[string]any{{"code": tc.profile, "name": tc.name, "selection_type_code": tc.mode}}}); err != nil {
			t.Fatal(err)
		}
		response := apiRequest(handler, "PUT", defaults+tc.profile, `{"vacancy_seconds":`+tc.interval+`,"mail_enabled":true,"notify_round_end":true,"notify_round_report":true}`, cookie)
		if response.Code != 200 {
			t.Fatal(response)
		}
	}
	for batch, interval := range map[string]int{"grab": 5, "supplement": 8, "weight": 13} {
		settings, doc, err := api.readJWXKAutomationSettings(ctx, session, batch)
		if err != nil || settings.VacancySeconds != interval || !settings.NotifyRoundEnd || !settings.NotifyRoundReport || settings.RoundReportEnabledAt == "" || doc.Revision == 0 {
			t.Fatal(batch, settings, err)
		}
	}
	endpoint := base + "batches/weight/automation-settings"
	check := func(method, url, payload, expected string) {
		t.Helper()
		response := apiRequest(handler, method, url, payload, cookie)
		if response.Code != 200 || !strings.Contains(response.Body.String(), expected) {
			t.Fatal(response)
		}
	}
	check("GET", endpoint, "", `"inherited":true`)
	check("GET", endpoint, "", `"profile":"weight_supplement"`)
	check("GET", defaults+"weight_supplement", "", `"inherited":true`)
	check("PUT", defaults+"weight_supplement", `{"rebalance_seconds":2400}`, `"inherited":false`)
	if settings, _, err := api.readJWXKAutomationSettings(ctx, session, "weight"); err != nil || settings.RebalanceSeconds != 2400 {
		t.Fatal("weight supplement must use its own override", settings, err)
	}
	check("GET", defaults+"supplement", "", `"vacancy_seconds":8`)
	check("DELETE", defaults+"weight_supplement", "", `"inherited":true`)
	check("GET", endpoint, "", `"vacancy_seconds":13`)
	before, _, _ := api.readJWXKAutomationSettings(ctx, session, "weight")
	check("PUT", endpoint, `{"mail_enabled":true,"notify_round_report":true,"round_report_enabled_at":"ignored"}`, `"inherited":false`)
	after, _, _ := api.readJWXKAutomationSettings(ctx, session, "weight")
	if before.RoundReportEnabledAt != after.RoundReportEnabledAt {
		t.Fatal("an unrelated override must preserve the server-side activation time")
	}
	check("PUT", endpoint, `{"rebalance_seconds":1200}`, `"inherited":false`)
	check("PUT", defaults+"weight", `{"rebalance_seconds":900}`, `"rebalance_seconds":900`)
	settings, _, err := api.readJWXKAutomationSettings(ctx, session, "weight")
	if err != nil || settings.RebalanceSeconds != 1200 {
		t.Fatal(settings, err)
	}
	check("DELETE", endpoint, "", `"inherited":true`)
	settings, _, err = api.readJWXKAutomationSettings(ctx, session, "weight")
	if err != nil || settings.RebalanceSeconds != 900 {
		t.Fatal(settings, err)
	}
	check("PUT", endpoint, `{"rebalance_seconds":1800}`, `"inherited":false`)
	if apiRequest(handler, "PUT", defaults+"unknown", `{}`, cookie).Code != 422 || apiRequest(handler, "PUT", defaults+"grab", `{"fallback_seconds":0}`, cookie).Code != 422 || apiRequest(handler, "PUT", "/api/documents/jwxk-automation-defaults/grab", `{}`, cookie).Code != 403 {
		t.Fatal("invalid template write accepted")
	}
	api.database.AddAccount(ctx, "student-b")
	other := loginCookie(t, handler, "student-b")
	response := apiRequest(handler, "GET", defaults+"grab", "", other)
	if response.Code != 200 || !strings.Contains(response.Body.String(), `"mail_enabled":false`) {
		t.Fatal(response)
	}
}

func TestWeightTemplateWakesOnlyInheritingTasks(t *testing.T) {
	api, handler, cookie, session, id := weightTaskSetup(t, &weightTaskClient{weightApplyClient: weightApplyClient{weights: map[string]int{"B": 30}}})
	ctx := context.Background()
	if err := api.saveJWXKRounds(ctx, session, map[string]any{"batches": []map[string]any{{"code": "round", "selection_type_code": "04"}}}); err != nil {
		t.Fatal(err)
	}
	wait := func() {
		t.Helper()
		task := readSelectionTask(t, api, session, id)
		task.Status = "waiting"
		task.Execution = map[string]any{"round_active": true}
		task.NextAttempt = "2030-01-01T10:00:00Z"
		if err := api.saveAutomationTask(ctx, session, &task); err != nil {
			t.Fatal(err)
		}
	}
	put := func(path, body string) {
		t.Helper()
		if result := apiRequest(handler, "PUT", "/api/course-selection/jwxk/"+path, body, cookie); result.Code != 200 {
			t.Fatal(result)
		}
	}
	wait()
	put("automation-defaults/weight", `{"rebalance_seconds":600}`)
	if readSelectionTask(t, api, session, id).NextAttempt != "" {
		t.Fatal("template did not rearm the waiting task")
	}
	wait()
	put("automation-defaults/weight_supplement", `{"rebalance_seconds":1200}`)
	if readSelectionTask(t, api, session, id).NextAttempt == "" {
		t.Fatal("supplement settings woke a regular weight round")
	}
	if err := api.saveJWXKRounds(ctx, session, map[string]any{"batches": []map[string]any{{"code": "round", "name": "体育补选", "selection_type_code": "04"}}}); err != nil {
		t.Fatal(err)
	}
	put("automation-defaults/weight", `{"rebalance_seconds":900}`)
	if readSelectionTask(t, api, session, id).NextAttempt == "" {
		t.Fatal("independent supplement followed its parent")
	}
	put("automation-defaults/weight_supplement", `{"rebalance_seconds":1800}`)
	if readSelectionTask(t, api, session, id).NextAttempt != "" {
		t.Fatal("supplement override did not wake its own task")
	}
	put("batches/round/automation-settings", `{"rebalance_seconds":1200}`)
	wait()
	put("automation-defaults/weight", `{"rebalance_seconds":1800}`)
	if readSelectionTask(t, api, session, id).NextAttempt == "" {
		t.Fatal("template changed an independent task")
	}
}

func TestAutomationSettingsReadOnlyMetadataWithoutRuntime(t *testing.T) {
	api, handler := testApplication(t, "remote-multi")
	ctx := context.Background()
	api.database.AddAccount(ctx, "student-a")
	cookie := loginCookie(t, handler, "student-a")
	generation, _ := api.database.Generation(ctx, "student-a")
	session := store.Session{Account: "student-a", Generation: generation}
	api.database.SaveForSession(ctx, session, jwxkRoundNamespace, "round", []byte(`{"code":"round","name":"已结束轮次","term_code":"2026-2027-1","selection_type_code":"04"}`), 0, false)
	api.accounts.Runtime(session).Client.Close()
	response := apiRequest(handler, "GET", "/api/course-selection/jwxk/batches/round/automation-settings", "", cookie)
	if response.Code != 200 || !strings.Contains(response.Body.String(), `"batch_name":"已结束轮次"`) || !strings.Contains(response.Body.String(), `"selection_type_code":"04"`) {
		t.Fatal(response)
	}
}
