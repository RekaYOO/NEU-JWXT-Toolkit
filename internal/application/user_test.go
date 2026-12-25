package application

import (
	"context"
	"encoding/json"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/campus"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

type avatarClient struct {
	*testCampusClient
	unavailable bool
}

func (client *avatarClient) Request(_ context.Context, method, target string, _ url.Values) ([]byte, error) {
	if client.unavailable {
		return nil, &campus.Error{Code: "UPSTREAM_TIMEOUT", Message: "timeout"}
	}
	if method == "POST" && strings.HasSuffix(target, "currentUser.do") {
		return []byte(`{"code":"0","datas":{"userId":"student-a","avatarToken":"photo"}}`), nil
	}
	return []byte("GIF89a-new"), nil
}

func TestAvatarRechecksOnConnectionAndRecoversFromAutomaticFailure(t *testing.T) {
	api, handler := testApplication(t, "local-single")
	client := &avatarClient{testCampusClient: &testCampusClient{account: "student-a"}, unavailable: true}
	api.accounts.factory = func(string) (CampusClient, error) { return client, nil }
	cookie := loginCookie(t, handler, "student-a")
	ctx := context.Background()
	session, _ := api.database.Session(ctx, cookie.Value)
	checked := time.Now().Add(-time.Minute).UTC().Format(time.RFC3339Nano)
	entry := store.CacheEntry{Resource: "avatar", Variant: "default", SchemaVersion: 1, Revision: "previous",
		Payload:           json.RawMessage(`{"image_base64":"R0lGODlh","media_type":"image/gif","token":"photo"}`),
		PreserveFreshness: true, CheckedAt: checked, AttemptedAt: checked}
	if _, err := api.database.CommitCache(ctx, session, entry, "test", nil); err != nil {
		t.Fatal(err)
	}
	preview := api.avatarSnapshot(ctx, session).(map[string]any)
	if preview["stale"] != true || preview["fresh_for_ms"] != int64(0) {
		t.Fatal("an avatar checked before this login should be rechecked")
	}
	submit := func() map[string]any {
		result, err := api.resources.Submit(ctx, session, "avatar", "default", "page_swr", false)
		if err != nil {
			t.Fatal(err)
		}
		return result
	}
	if job := waitTestJob(t, api.resources, session, submit()); job.Status != "failed" {
		t.Fatal(job.Status)
	}
	old := apiRequest(handler, "GET", "/api/user/avatar/cache", "", cookie)
	if old.Body.String() != "GIF89a" || old.Header().Get("X-Cache-Stale") != "true" {
		t.Fatal("missing fallback after failed recheck")
	}
	client.unavailable = false
	updated := apiRequest(handler, "GET", "/api/user/avatar?refresh=true", "", cookie)
	if updated.Body.String() != "GIF89a-new" || updated.Header().Get("X-Avatar-Refresh") != "completed" || updated.Header().Get("X-Cache-Stale") != "false" {
		t.Fatal("manual refresh should fetch new bytes even with the same token", updated.Header())
	}
	if result := submit(); result["status"] != "fresh" {
		t.Fatal("reopening the page should reuse this connection's check", result)
	}
	apiRequest(handler, "PUT", "/api/system-settings/cache", `{"resources":{"avatar":{"enabled":true,"interval_minutes":5}}}`, cookie)
	cached := apiRequest(handler, "GET", "/api/user/avatar/cache", "", cookie)
	remaining, err := strconv.Atoi(cached.Header().Get("X-Cache-Fresh-For-Ms"))
	if err != nil || remaining <= 0 || remaining > 300000 {
		t.Fatal("did not use avatar cache policy", remaining, err)
	}
}

func TestManualAvatarFailureFlagsCachedResponse(t *testing.T) {
	api, handler := testApplication(t, "local-single")
	cookie := loginCookie(t, handler, "student-a")
	session, _ := api.database.Session(context.Background(), cookie.Value)
	entry := store.CacheEntry{Resource: "avatar", Variant: "default", SchemaVersion: 1, Revision: "previous", Payload: json.RawMessage(`{"image_base64":"R0lGODlh","media_type":"image/gif","token":"photo"}`)}
	if _, err := api.database.CommitCache(context.Background(), session, entry, "test", nil); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"failed", "throttled"} {
		response := apiRequest(handler, "GET", "/api/user/avatar?refresh=true", "", cookie)
		if response.Body.String() != "GIF89a" || response.Header().Get("X-Avatar-Refresh") != want {
			t.Fatal("fallback refresh status", want, response.Header())
		}
	}
}

func TestAvatarCacheIdentityAndBootstrap(t *testing.T) {
	api, handler := testApplication(t, "remote-multi")
	for _, account := range []string{"student-a", "student-b"} {
		if err := api.database.AddAccount(context.Background(), account); err != nil {
			t.Fatal(err)
		}
	}
	cookieA := loginCookie(t, handler, "student-a")
	cookieB := loginCookie(t, handler, "student-b")
	session, _ := api.database.Session(context.Background(), cookieA.Value)
	missing := apiRequest(handler, "GET", "/api/user/avatar/cache", "", cookieA)
	if missing.Code != 204 || missing.Header().Get("X-Cache-Miss") != "true" {
		t.Fatal(missing)
	}
	api.resources.mutex.Lock()
	jobs := len(api.resources.jobs)
	api.resources.mutex.Unlock()
	if jobs != 0 {
		t.Fatal("cache-only request started a refresh")
	}
	entry := store.CacheEntry{Resource: "avatar", Variant: "default", SchemaVersion: 1, Revision: "photo-revision", Payload: json.RawMessage(`{"image_base64":"R0lGODlh","media_type":"image/gif","token":"photo"}`)}
	if _, err := api.database.CommitCache(context.Background(), session, entry, "test", nil); err != nil {
		t.Fatal(err)
	}
	response := apiRequest(handler, "GET", "/api/user/avatar/cache", "", cookieA)
	if response.Code != 200 || response.Body.String() != "GIF89a" || response.Header().Get("Content-Type") != "image/gif" || response.Header().Get("X-Avatar-Token") != "photo" || response.Header().Get("Cache-Control") != "no-store" {
		t.Fatal(response)
	}
	bootstrap := apiRequest(handler, "GET", "/api/client/bootstrap", "", cookieA)
	if !strings.Contains(bootstrap.Body.String(), `"image_base64":"R0lGODlh"`) {
		t.Fatal(bootstrap.Body.String())
	}
	if response := apiRequest(handler, "GET", "/api/user/avatar/cache", "", cookieB); response.Code != 204 {
		t.Fatal("cross-account avatar leak")
	}
	if response := apiRequest(handler, "GET", "/api/user/avatar/cache", "", nil); response.Code != 401 {
		t.Fatal("anonymous avatar leak")
	}
	apiRequest(handler, "POST", "/api/logout", "", cookieA)
	if response := apiRequest(handler, "GET", "/api/user/avatar/cache", "", cookieA); response.Code != 401 {
		t.Fatal("logged out avatar leak")
	}
}
