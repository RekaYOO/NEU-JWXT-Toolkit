package application

import (
	"context"
	"net/http"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

func (api *API) jwxkWeightBudget(response http.ResponseWriter, request *http.Request) {
	response.Header().Set("Cache-Control", "no-store")
	session, ok := api.requireSession(response, request)
	if !ok {
		return
	}
	var input struct {
		Batch string `json:"batch_code"`
	}
	if !decodeJSON(response, request, &input) {
		return
	}
	if !(academic.JWXKSearch{Batch: input.Batch, Scope: "FANKC", Page: 1, Size: 50}).Valid() {
		writeJSON(response, 422, map[string]string{"detail": "轮次参数无效"})
		return
	}
	runtime := api.outlineRuntime(response, request)
	if runtime == nil {
		return
	}
	mode, _, err := api.jwxkPreference(request.Context(), session)
	if err != nil {
		api.resourceError(response, err)
		return
	}
	if mode == "follow" {
		_, mode = runtime.Client.Status()
	}
	ctx, cancel := context.WithCancel(request.Context())
	defer cancel()
	stop := context.AfterFunc(runtime.Context, cancel)
	defer stop()
	release, err := api.acquireManualWeight(ctx, session)
	if err != nil {
		api.resourceError(response, err)
		return
	}
	payload, err := academic.FetchJWXKWeightBudget(ctx, runtime, mode, input.Batch)
	release()
	if err != nil {
		api.resourceError(response, err)
		return
	}
	api.addWeightMarketStats(ctx, session, input.Batch, payload)
	runtime.rememberWeightBudget(input.Batch, payload, nil)
	writeJSON(response, 200, payload)
}

// 估计只复用本账号同学期同轮次的完整市场，缺失时仍能独立查询余额。
func (api *API) addWeightMarketStats(ctx context.Context, session store.Session, batch string, budget map[string]any) {
	term := academic.Text(budget["term_code"])
	if term == "" {
		return
	}
	_, archive, err := api.readJWXKArchive(ctx, session, batch)
	if err != nil || archive["term_code"] != term || archive["selection_type_code"] != "04" {
		return
	}
	market, _, err := academic.JWXKWeightMarket(completedWeightMarket(archive))
	if err != nil || len(market) == 0 {
		return
	}
	byClass := make(map[string]int, len(market))
	for _, row := range market {
		byClass[row.ID] = row.Bidders
	}
	total, peak := 0, 0
	for _, count := range byClass {
		total += count
		peak = max(peak, count)
	}
	doc, _ := api.database.Read(ctx, session.Account, "settings", "weight-grade-"+term)
	grade, _ := savedWeightGrade(doc)
	budget["market_bidders"], budget["market_peak"], budget["grade_size"] = total, peak, grade
}
