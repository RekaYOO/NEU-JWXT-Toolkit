package application

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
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
