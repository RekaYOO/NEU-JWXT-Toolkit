package application

import (
	"context"
	"net/http"
	"strconv"
	"strings"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
)

func selectedCourseSearch(batch string, course map[string]any) (academic.JWXKSearch, bool) {
	search := academic.JWXKSearch{
		Batch: batch, Scope: academic.Text(course["teaching_class_type"]),
		Page: 1, Size: 50, Keyword: academic.Text(course["course_code"]),
	}
	return search, search.Keyword != "" && search.Scope != "ALLKC" && search.Valid()
}

func (api *API) jwxkSelected(response http.ResponseWriter, request *http.Request) {
	response.Header().Set("Cache-Control", "no-store")
	session, ok := api.requireSession(response, request)
	if !ok {
		return
	}
	var input struct {
		Batch       string `json:"batch_code"`
		PreviewTask string `json:"preview_task"`
	}
	if !decodeJSON(response, request, &input) {
		return
	}
	if !(academic.JWXKSearch{Batch: input.Batch, Scope: "FANKC", Page: 1, Size: 20}).Valid() {
		writeJSON(response, 422, map[string]string{"detail": "选课轮次无效"})
		return
	}
	includeMarket := true
	if values, exists := request.URL.Query()["include_market"]; exists {
		var err error
		if len(values) == 1 {
			includeMarket, err = strconv.ParseBool(values[0])
		}
		if len(values) != 1 || err != nil {
			writeJSON(response, 422, map[string]string{"detail": "行情刷新参数无效"})
			return
		}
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
	release, err := api.resources.acquireAccount(ctx, session)
	if err != nil {
		api.resourceError(response, err)
		return
	}
	// 前台间隔观察只核对学校名单，不重写目录、处理撤回或触发通知。
	observe := !includeMarket && request.URL.Query().Get("observe") == "true"
	result, err := academic.FetchJWXKSelected(ctx, runtime, mode, input.Batch)
	if err == nil && !observe {
		err = api.reconcileManualRemovals(ctx, runtime, session, input.Batch, result)
	}
	if err == nil && !observe {
		err = api.syncJWXKSelectedSnapshot(ctx, session, input.Batch, result)
	}
	if err == nil && !observe {
		_ = api.observePinnedWeights(ctx, session, input.Batch, result)
	}
	// 仅在打开缺少策略的任务或主动刷新时补算。名单快读和定时观察不追加学校请求。
	var budget map[string]any
	if err == nil && !includeMarket && !observe && input.PreviewTask != "" && result["complete"] == true && result["selection_type_code"] == "04" {
		budget, _ = academic.FetchJWXKWeightBudget(ctx, runtime, mode, input.Batch)
	}
	release()
	if err != nil {
		api.jwxkCatalogError(response, err)
		return
	}
	if budget != nil && budget["term_code"] == result["term_code"] {
		result["weight_preview"] = api.previewWeightTask(ctx, session, input.Batch, input.PreviewTask, result, budget)
	}
	live := map[string]map[string]any{}
	seen := map[string]bool{}
	marketComplete := true
	if includeMarket {
	refresh:
		for _, feed := range []string{"selected", "volunteered", "withdrawal"} {
			for _, course := range result[feed].([]map[string]any) {
				if course["current_batch_record"] != true {
					continue
				}
				search, ok := selectedCourseSearch(input.Batch, course)
				if !ok {
					marketComplete = false
					continue
				}
				key := strings.ToUpper(search.Keyword) + ":" + search.Scope
				if seen[key] {
					continue
				}
				seen[key] = true
				release, err := api.resources.acquireAccount(ctx, session)
				if err != nil {
					marketComplete = false
					break refresh
				}
				page, err := academic.SearchJWXKCourses(ctx, runtime, mode, search)
				release()
				if err != nil {
					marketComplete = false
					break refresh
				}
				for _, current := range page["courses"].([]map[string]any) {
					if academic.Text(current["course_code"]) == search.Keyword {
						live[academic.Text(current["class_id"])] = current
					}
				}
			}
		}
	}
	if ctx.Err() != nil {
		api.resourceError(response, ctx.Err())
		return
	}
	if includeMarket {
		for _, feed := range []string{"selected", "volunteered", "withdrawal"} {
			for _, course := range result[feed].([]map[string]any) {
				if course["current_batch_record"] == true && live[academic.Text(course["class_id"])] == nil {
					marketComplete = false
				}
			}
		}
	}
	academic.EnrichJWXKSelected(result, live)
	result["market_requested"], result["market_complete"] = includeMarket, includeMarket && marketComplete
	writeJSON(response, 200, result)
}
