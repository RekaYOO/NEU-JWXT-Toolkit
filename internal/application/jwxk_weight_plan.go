package application

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/campus"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

var weightSolverSlots = make(chan struct{}, 2)

func savedWeightGrade(document store.Document) (int, bool) {
	var payload struct {
		Grade    int  `json:"grade_size"`
		Explicit bool `json:"explicit"`
	}
	if !document.Deleted && json.Unmarshal(document.Payload, &payload) == nil && payload.Grade >= 1 && payload.Grade <= 100000 && (payload.Grade != 360 || payload.Explicit) {
		return payload.Grade, true
	}
	return 5000, false
}

func completedWeightMarket(archive map[string]any) []map[string]any {
	scan := academic.Text(archive["completed_scan_id"])
	if scan == "" || archive["catalog_complete"] != true && archive["sync_status"] != "complete" {
		return nil
	}
	var rows []map[string]any
	for _, row := range jwxkArchiveRows(archive["courses"]) {
		if row["market_scan_id"] == scan {
			rows = append(rows, row)
		}
	}
	if len(rows) != int(academic.Number(archive["completed_course_count"])) {
		return nil
	}
	return rows
}

// 方案编辑会作废旧清单。这里的试算只随名单返回，不覆盖任务、启动扫描或推进执行窗口。
func (api *API) previewWeightTask(ctx context.Context, session store.Session, batch, id string, official, budget map[string]any) map[string]any {
	doc, err := api.database.Read(ctx, session.Account, jwxkAutomationTaskNamespace, id)
	var task academic.JWXKAutomationTask
	if err != nil || doc.Deleted || json.Unmarshal(doc.Payload, &task) != nil || task.Type != "weight_strategy" ||
		task.ID != id || task.Batch != batch || task.Term != official["term_code"] || task.GradeSize == nil ||
		task.WeightScopeLocked() || task.WeightApplication != nil || !task.WeightScopeReady() || task.WeightScanJob != "" ||
		len(jwxkArchiveRows(task.WeightStatus["recommendation"])) > 0 {
		return nil
	}
	switch task.Status {
	case "waiting", "running", "paused", "draft":
	default:
		return nil
	}
	preview := map[string]any{"task_id": id, "revision": doc.Revision}
	_, archive, err := api.readJWXKArchive(ctx, session, batch)
	rows := completedWeightMarket(archive)
	if err != nil || archive["term_code"] != task.Term || archive["selection_type_code"] != "04" || len(rows) == 0 {
		preview["message"] = "缺少本轮完整市场，暂时无法试算"
		return preview
	}
	app, err := api.readWeightApplication(ctx, session, batch)
	if err != nil || app.Revision != 0 && app.Phase != "complete" && app.Phase != "cancelled" {
		return nil
	}
	select {
	case weightSolverSlots <- struct{}{}:
		defer func() { <-weightSolverSlots }()
	default:
		preview["message"] = "模型计算繁忙，稍后可刷新重试"
		return preview
	}
	input := academic.JWXKWeightPlan{JWXKSavedPlan: task.WeightPlan(), GradeSize: *task.GradeSize, WeightLimit: task.WeightLimit, Pinned: app.Pinned}
	plan, err := academic.BuildJWXKWeightPlan(ctx, input, rows, official, budget)
	if err != nil {
		var failure *campus.Error
		if errors.As(err, &failure) {
			preview["message"] = failure.Message
		}
		return preview
	}
	preview["market_at"], preview["courses"], preview["warnings"] = archive["last_sync_at"], plan["courses"], plan["warnings"]
	return preview
}

func (api *API) jwxkWeightConfig(response http.ResponseWriter, request *http.Request) {
	session, ok := api.requireSession(response, request)
	if !ok {
		return
	}
	term := request.URL.Query().Get("term_code")
	if !(academic.TimetableContext{Mode: "personal", Term: term}).Valid() || term == "" {
		writeJSON(response, 422, map[string]string{"detail": "学期参数无效"})
		return
	}
	document, err := api.database.Read(request.Context(), session.Account, "settings", "weight-grade-"+term)
	if err != nil && !errors.Is(err, store.ErrMissing) {
		api.documentError(response, err)
		return
	}
	value, valid := savedWeightGrade(document)
	if err == nil && !document.Deleted && !valid {
		encoded, _ := json.Marshal(map[string]int{"grade_size": value})
		if _, err := api.database.SaveForSession(request.Context(), session, "settings", "weight-grade-"+term, encoded, document.Revision, false); err != nil {
			api.documentError(response, err)
			return
		}
	}
	result := map[string]any{"term_code": term, "grade_size": value}
	if batch := request.URL.Query().Get("batch_code"); batch != "" {
		if !(academic.JWXKSearch{Batch: batch, Scope: "FANKC", Page: 1, Size: 20}).Valid() {
			writeJSON(response, 422, map[string]string{"detail": "轮次参数无效"})
			return
		}
		app, err := api.readWeightApplication(request.Context(), session, batch)
		if err != nil {
			api.documentError(response, err)
			return
		}
		result["pinned"] = app.Pinned
		pending, err := app.pending(term)
		if err != nil {
			api.documentError(response, err)
			return
		}
		result["pending_application"] = pending
	}
	writeJSON(response, 200, result)
}

func (api *API) ensureWeightArchive(ctx context.Context, session store.Session, batch, term string) error {
	document, archive, err := api.readJWXKArchive(ctx, session, batch)
	if err != nil {
		return err
	}
	if document.Deleted {
		return store.ErrMissing
	}
	if archive != nil {
		if archive["term_code"] != term || archive["selection_type_code"] != "04" {
			return store.ErrConflict
		}
		return nil
	}
	encoded, _ := json.Marshal(map[string]any{"archive_id": jwxkArchiveID(batch), "batch_code": batch, "term_code": term, "selection_type_code": "04", "courses": []any{}})
	_, err = api.database.SaveForSession(ctx, session, jwxkArchiveNamespace, jwxkArchiveID(batch), encoded, document.Revision, false)
	return err
}

func (api *API) jwxkWeightPlan(response http.ResponseWriter, request *http.Request) {
	session, ok := api.requireSession(response, request)
	if !ok {
		return
	}
	var input academic.JWXKWeightPlan
	if !decodeJSON(response, request, &input) {
		return
	}
	if !input.Valid() {
		writeJSON(response, 422, map[string]string{"detail": "方案或年级人数无效"})
		return
	}
	runtime := api.outlineRuntime(response, request)
	if runtime == nil {
		return
	}
	ctx, cancel := context.WithCancel(request.Context())
	defer cancel()
	stop := context.AfterFunc(runtime.Context, cancel)
	defer stop()
	mode, _, err := api.jwxkPreference(ctx, session)
	if err != nil {
		api.resourceError(response, err)
		return
	}
	if mode == "follow" {
		_, mode = runtime.Client.Status()
	}
	_, archive, err := api.readJWXKArchive(ctx, session, input.Batch)
	if err != nil {
		api.documentError(response, err)
		return
	}
	if input.HeldOnly && archive == nil {
		// 从已投志愿首次启动测算时先确认轮次，再建立市场归档。
		err = api.resources.documentWorkStep(ctx, session, func() error {
			official, err := academic.FetchJWXKSelected(ctx, runtime, mode, input.Batch)
			if err != nil {
				return err
			}
			if official["complete"] != true || official["selection_type_code"] != "04" || official["term_code"] != input.Term {
				return store.ErrConflict
			}
			return api.ensureWeightArchive(ctx, session, input.Batch, input.Term)
		})
		if err != nil {
			api.resourceError(response, err)
			return
		}
	} else if archive == nil || (!input.HeldOnly && archive["catalog_complete"] != true) || archive["selection_type_code"] != "04" || archive["term_code"] != input.Term {
		writeJSON(response, 409, map[string]string{"detail": "本学期权重轮次完整目录尚未就绪，请稍后再生成策略"})
		return
	}
	id, err := api.resources.startDocumentWork(session, "jwxk-catalog", input.Batch, func(ctx context.Context, runtime *Runtime) error {
		return api.scanJWXKCatalog(ctx, session, runtime, input.Batch, mode)
	})
	if err != nil {
		api.resourceError(response, err)
		return
	}
	job, ok := api.resources.Job(session, id)
	if !ok {
		api.documentError(response, store.ErrMissing)
		return
	}
	select {
	case <-job.done:
	case <-ctx.Done():
		api.resourceError(response, ctx.Err())
		return
	}
	job, _ = api.resources.Job(session, id)
	if job.Status != "completed" {
		writeJSON(response, 409, map[string]string{"detail": "本次市场刷新未完成，暂不能生成策略"})
		return
	}
	release, err := api.resources.acquireAccount(ctx, session)
	if err != nil {
		api.resourceError(response, err)
		return
	}
	defer release()
	_, archive, err = api.readJWXKArchive(ctx, session, input.Batch)
	if err != nil {
		api.documentError(response, err)
		return
	}
	rows := completedWeightMarket(archive)
	if len(rows) == 0 {
		writeJSON(response, 409, map[string]string{"detail": "市场快照已变化或已删除，请重新生成策略"})
		return
	}
	official, err := academic.FetchJWXKSelected(ctx, runtime, mode, input.Batch)
	if err != nil {
		api.resourceError(response, err)
		return
	}
	budget, err := academic.FetchJWXKWeightBudget(ctx, runtime, mode, input.Batch)
	if err != nil {
		api.resourceError(response, err)
		return
	}
	select {
	case weightSolverSlots <- struct{}{}:
		defer func() { <-weightSolverSlots }()
	default:
		writeJSON(response, 429, map[string]string{"detail": "模型计算繁忙，请稍后重试"})
		return
	}
	payload, err := academic.BuildJWXKWeightPlan(ctx, input, rows, official, budget)
	if err != nil {
		api.resourceError(response, err)
		return
	}
	app, err := api.readWeightApplication(ctx, session, input.Batch)
	if err != nil {
		api.documentError(response, err)
		return
	}
	// 同一份市场和官方余额。手动测算可以对照放开固定后的完整方案。
	markPins := func(plan map[string]any) bool {
		hasPins := false
		for _, row := range jwxkArchiveRows(plan["items"]) {
			pinned := app.Pinned[academic.Text(row["current_class_id"])] > 0
			row["was_pinned"] = pinned
			hasPins = hasPins || pinned
		}
		return hasPins
	}
	if markPins(payload) && !input.HeldOnly {
		input.Pinned = app.Pinned
		preserved, err := academic.BuildJWXKWeightPlan(ctx, input, rows, official, budget)
		if err != nil {
			api.resourceError(response, err)
			return
		}
		markPins(preserved)
		preserved["unrestricted"] = payload
		payload = preserved
	}
	if err := api.syncJWXKSelectedSnapshot(ctx, session, input.Batch, official); err != nil {
		api.resourceError(response, err)
		return
	}
	if input.HeldOnly {
		writeJSON(response, 200, payload)
		return
	}
	key := "weight-grade-" + input.Term
	document, err := api.database.Read(ctx, session.Account, "settings", key)
	if err != nil && !errors.Is(err, store.ErrMissing) {
		api.documentError(response, err)
		return
	}
	encoded, _ := json.Marshal(map[string]any{"grade_size": input.GradeSize, "explicit": true})
	if _, err := api.database.SaveForSession(ctx, session, "settings", key, encoded, document.Revision, false); err != nil {
		api.documentError(response, err)
		return
	}
	writeJSON(response, 200, payload)
}
