package application

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/campus"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

// Keep only the optional labels, never an enrollment list or an operation ID.
type timetableNatureLookup struct {
	reading                      chan struct{}
	planExpires, enrolledExpires time.Time
	plan, enrolled               academic.TimetableNatures
}

// Startup, offline reads and old snapshots must not start a school request.
func (api *API) fillCachedPlanNatures(ctx context.Context, session store.Session, term string, payload map[string]any) bool {
	if !academic.TimetableClassNatures(payload).Fill(payload) {
		return false
	}
	entry, err := api.database.ReadCache(ctx, session, "academic-report", "default")
	var report map[string]any
	if err != nil || json.Unmarshal(entry.Payload, &report) != nil {
		return true
	}
	return academic.TimetablePlanNatures(report, term).Fill(payload)
}

func (api *API) fillPersonalNatures(ctx context.Context, runtime *Runtime, term string, payload map[string]any) {
	session := store.Session{Account: runtime.Client.Account(), Generation: runtime.Generation}
	if !api.fillCachedPlanNatures(ctx, session, term, payload) {
		return
	}

	// A timetable is still valid when either optional source is closed or slow.
	value, _ := runtime.timetableNatures.LoadOrStore(term, &timetableNatureLookup{reading: make(chan struct{}, 1)})
	lookup := value.(*timetableNatureLookup)
	if lookup.fill(ctx, runtime, term, payload) {
		entry, err := api.database.ReadCache(ctx, session, "personal-timetable", "term:"+term)
		var previous map[string]any
		if err == nil && json.Unmarshal(entry.Payload, &previous) == nil && previous["term_code"] == term {
			academic.TimetableClassNatures(previous).Fill(payload)
		}
	}
}

func (lookup *timetableNatureLookup) fill(ctx context.Context, runtime *Runtime, term string, payload map[string]any) bool {
	readCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	// 同学期的并发查询共用结果，等待其他请求也计入补查时限。
	select {
	case lookup.reading <- struct{}{}:
		defer func() { <-lookup.reading }()
	case <-readCtx.Done():
		return true
	}
	account := runtime.Client.Account()
	if time.Now().After(lookup.planExpires) {
		report, err := academic.FetchReport(readCtx, runtime, account)
		if err == nil {
			lookup.plan = academic.TimetablePlanNatures(report, term)
			lookup.planExpires = time.Now().Add(30 * time.Minute)
		} else {
			lookup.plan = nil
			lookup.planExpires = time.Now().Add(timetableTTL)
			var failure *campus.Error
			if errors.As(err, &failure) && (failure.Code == "AUTH_EXPIRED" || failure.Code == "SERVICE_RATE_LIMIT" || failure.Code == "ACADEMIC_IDENTITY_MISMATCH") {
				lookup.enrolled = nil
				lookup.enrolledExpires = lookup.planExpires
			}
		}
	}
	if !lookup.plan.Fill(payload) {
		return false
	}
	if time.Now().After(lookup.enrolledExpires) {
		if readCtx.Err() != nil {
			return true
		}
		rows, err := academic.FetchEnrollmentNatures(readCtx, runtime, term, account)
		if err != nil {
			lookup.enrolled = nil
			lookup.enrolledExpires = time.Now().Add(timetableTTL)
		} else {
			lookup.enrolled = rows
			lookup.enrolledExpires = time.Now().Add(30 * time.Minute)
		}
	}
	return lookup.enrolled.Fill(payload)
}
