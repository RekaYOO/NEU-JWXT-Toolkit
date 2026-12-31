package main

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/plugins"
)

func TestDisplayUsesServerDeadline(t *testing.T) {
	now := time.UnixMilli(1800000000000)
	for _, test := range []struct {
		expiry string
		status string
		ms     int64
	}{
		{"1800000020", "ready", 20000},
		{`"1800000017500"`, "ready", 17500},
		{"1800000999", "ready", 120000},
		{"null", "ready", 10000},
		{"1800000000", "expired", 0},
		{"-3", "unavailable", 0},
		{`"unknown"`, "unavailable", 0},
	} {
		raw := json.RawMessage(`{"qrCode":"demo","qrInvalidTime":` + test.expiry + `}`)
		got := forDisplay(plugins.Frame{Data: raw}, now)
		if got.Status != test.status || got.RefreshMS != test.ms || (got.Value == "demo") != (test.status == "ready") {
			t.Errorf("unexpected display state for %s", test.expiry)
		}
		if forDisplay(plugins.Frame{Code: "SERVICE_AUTH_REQUIRED", Data: raw}, now).Value != "" {
			t.Fatal("login failure retained previous value")
		}
	}
}
