package application

import (
	"context"
	"errors"
	"net/http"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

func (api *API) jwxkCatalogError(response http.ResponseWriter, err error) {
	if errors.Is(err, store.ErrConflict) {
		writeJSON(response, http.StatusConflict, map[string]string{"detail": "课程目录缓存已变化，请刷新目录后重试"})
		return
	}
	api.resourceError(response, err)
}

func (api *API) jwxkCatalogSearch(response http.ResponseWriter, request *http.Request) {
	response.Header().Set("Cache-Control", "no-store")
	session, ok := api.requireSession(response, request)
	if !ok {
		return
	}
	input := academic.JWXKCatalogSearch{Page: 1, Size: 20, Scope: "ALL", OnlineMode: "all"}
	if !decodeJSON(response, request, &input) {
		return
	}
	if !input.Valid() {
		writeJSON(response, 422, map[string]string{"detail": "目录查询参数无效"})
		return
	}
	// 时间筛选取决于当前课表和未保存的方案，按需从轮次归档投影，不持久化每份组合。
	key := ""
	if input.TimeCheck == nil {
		key = jwxkQueryKey(input)
	}
	if input.LocalOnly {
		archiveDocument, archive, err := api.readJWXKArchive(request.Context(), session, input.Batch)
		if err != nil {
			api.resourceError(response, err)
			return
		}
		if archive != nil && jwxkArchiveSupports(input) && (input.TimeCheck == nil || archive["catalog_complete"] == true && archive["term_code"] == input.TimeCheck.Term) {
			result := academic.QueryJWXKArchive(jwxkArchiveRows(archive["courses"]), input)
			result["scope_options"] = archive["scope_options"]
			result["catalog_complete"] = archive["catalog_complete"] == true
			result["sync_status"] = archive["sync_status"]
			result["snapshot_revision"], result["snapshot_updated_at"] = archiveDocument.Revision, archiveDocument.Updated
			writeJSON(response, 200, result)
			return
		}
		document, snapshot, err := api.jwxkQuerySnapshot(request.Context(), session, key)
		if err != nil {
			api.resourceError(response, err)
			return
		}
		if snapshot != nil {
			snapshot["cache_hit"], snapshot["data_source"] = true, "local"
			snapshot["snapshot_revision"], snapshot["snapshot_updated_at"] = document.Revision, document.Updated
			writeJSON(response, 200, snapshot)
			return
		}
		writeJSON(response, 200, map[string]any{"total": 0, "groups": []any{}, "scope": input.Scope, "scope_options": []any{}, "cache_hit": false, "data_source": "local", "sync_status": "", "catalog_complete": false})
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
	release, err := api.resources.acquireAccount(ctx, session)
	if err != nil {
		api.resourceError(response, err)
		return
	}
	defer release()
	// 已选名单和资格核验也会更新同一目录。排到执行时再取快照版本，保留对读取期间删除的冲突检查。
	document, _, err := api.jwxkQuerySnapshot(ctx, session, key)
	if err != nil {
		api.resourceError(response, err)
		return
	}
	archiveDocument, archive, err := api.readJWXKArchive(ctx, session, input.Batch)
	if err != nil {
		api.resourceError(response, err)
		return
	}
	payload, err := academic.SearchJWXKCatalog(ctx, runtime, mode, input)
	if err != nil {
		api.resourceError(response, err)
		return
	}
	if input.TimeCheck == nil {
		if err := api.saveJWXKQuerySnapshot(ctx, session, key, payload, document.Revision); err != nil {
			api.jwxkCatalogError(response, err)
			return
		}
	}
	if err := api.mergeJWXKArchive(ctx, session, input.Batch, archiveDocument, archive, payload); err != nil {
		api.jwxkCatalogError(response, err)
		return
	}
	_, currentArchive, err := api.readJWXKArchive(ctx, session, input.Batch)
	if err != nil {
		api.documentError(response, err)
		return
	}
	if currentArchive != nil {
		if input.TimeCheck == nil && jwxkArchiveSupports(input) && (currentArchive["catalog_complete"] == true || len(jwxkArchiveRows(payload["groups"])) == 0) {
			archived := academic.QueryJWXKArchive(jwxkArchiveRows(currentArchive["courses"]), input)
			payload["groups"], payload["total"] = archived["groups"], archived["total"]
		}
		payload["catalog_complete"], payload["sync_status"] = currentArchive["catalog_complete"] == true, currentArchive["sync_status"]
	}
	if job, err := api.scheduleJWXKScan(ctx, session, input.Batch, mode); err == nil && job != "" {
		payload["sync_status"], payload["sync_job_id"] = "queued", job
	}
	writeJSON(response, 200, payload)
}
