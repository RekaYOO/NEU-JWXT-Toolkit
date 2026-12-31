package application

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

const (
	jwxkAutomationSettingsNamespace = "jwxk-automation-settings"
	jwxkAutomationDefaultsNamespace = "jwxk-automation-defaults"
)

type automationRound struct {
	Name string
	Term string
	Mode string
}

func (round automationRound) profile() string {
	supplement := strings.Contains(round.Name, "补选")
	switch round.Mode {
	case "04":
		if supplement {
			return "weight_supplement"
		}
		return "weight"
	case "02":
		if supplement {
			return "supplement"
		}
		return "grab"
	}
	return ""
}

// 补选是轮次阶段。旧版 supplement 文档只给 02 抢选使用。
func baseAutomationProfile(profile string) string {
	switch profile {
	case "supplement":
		return "grab"
	case "weight_supplement":
		return "weight"
	}
	return ""
}

// 轮次快照很小，后台轮询只读这一轮。旧账号缺少快照时再查归档。
func (api *API) automationRound(ctx context.Context, session store.Session, batch string) (automationRound, error) {
	round, err := api.readJWXKRound(ctx, session, batch)
	if err != nil {
		return automationRound{}, err
	}
	if mode := academic.Text(round["selection_type_code"]); mode != "" {
		return automationRound{academic.Text(round["name"]), academic.Text(round["term_code"]), mode}, nil
	}
	_, archive, err := api.readJWXKArchive(ctx, session, batch)
	return automationRound{academic.Text(archive["batch_name"]), academic.Text(archive["term_code"]), academic.Text(archive["selection_type_code"])}, err
}

func (api *API) automationDocument(ctx context.Context, session store.Session, namespace, key string) (academic.JWXKAutomationSettings, store.Document, error) {
	settings := academic.DefaultJWXKAutomationSettings()
	generation, err := api.database.Generation(ctx, session.Account)
	if err != nil {
		return settings, store.Document{}, err
	}
	if generation != session.Generation {
		return settings, store.Document{}, store.ErrAccess
	}
	document, err := api.database.Read(ctx, session.Account, namespace, key)
	if errors.Is(err, store.ErrMissing) {
		return settings, store.Document{}, nil
	}
	if err != nil || document.Deleted {
		return settings, document, err
	}
	if json.Unmarshal(document.Payload, &settings) != nil || !settings.Valid() {
		return settings, document, store.ErrConflict
	}
	return settings, document, nil
}

func (api *API) automationTemplate(ctx context.Context, session store.Session, profile string) (academic.JWXKAutomationSettings, store.Document, error) {
	settings, doc, err := api.automationDocument(ctx, session, jwxkAutomationDefaultsNamespace, profile)
	if base := baseAutomationProfile(profile); base != "" && err == nil && (doc.Revision == 0 || doc.Deleted) {
		return api.automationDocument(ctx, session, jwxkAutomationDefaultsNamespace, base)
	}
	return settings, doc, err
}

// 任务、提醒和配置页遵循相同的优先级。返回生效文档供旧任务判断是否有用户设置。
func (api *API) readJWXKAutomationSettings(ctx context.Context, session store.Session, batch string) (academic.JWXKAutomationSettings, store.Document, error) {
	settings, doc, err := api.automationDocument(ctx, session, jwxkAutomationSettingsNamespace, batch)
	if err != nil || (doc.Revision > 0 && !doc.Deleted) {
		return settings, doc, err
	}
	round, err := api.automationRound(ctx, session, batch)
	if err != nil || round.profile() == "" {
		return settings, store.Document{}, err
	}
	return api.automationTemplate(ctx, session, round.profile())
}

func (api *API) wakeWaitingWeightTask(ctx context.Context, session store.Session, batch, profile string) error {
	documents, err := api.database.ListDocuments(ctx, session, jwxkAutomationTaskNamespace)
	if err != nil {
		return err
	}
	for _, doc := range documents {
		var task academic.JWXKAutomationTask
		if json.Unmarshal(doc.Payload, &task) != nil || task.Type != "weight_strategy" || (batch != "" && task.Batch != batch) || task.Desired != "running" || task.Status != "waiting" || task.Execution["round_active"] != true || academic.Text(task.Execution["last_error_type"]) != "" {
			continue
		}
		if batch == "" {
			// 修改默认模板时，只有正在继承它的权重轮次需要重新计算执行时刻。
			_, override, err := api.automationDocument(ctx, session, jwxkAutomationSettingsNamespace, task.Batch)
			if err != nil {
				return err
			}
			if override.Revision > 0 && !override.Deleted {
				continue
			}
			round, err := api.automationRound(ctx, session, task.Batch)
			if err != nil {
				return err
			}
			if current := round.profile(); current != profile {
				if baseAutomationProfile(current) != profile {
					continue
				}
				_, custom, err := api.automationDocument(ctx, session, jwxkAutomationDefaultsNamespace, current)
				if err != nil {
					return err
				}
				if custom.Revision > 0 && !custom.Deleted {
					continue
				}
			}
		}
		task.Revision, task.NextAttempt = doc.Revision, ""
		task.ClearWeightSchedule()
		if err := api.saveAutomationTask(ctx, session, &task); err != nil {
			return err
		}
	}
	return nil
}

func (api *API) jwxkAutomationSettings(response http.ResponseWriter, request *http.Request) {
	session, ok := api.requireSession(response, request)
	if !ok {
		return
	}
	ctx := request.Context()
	batch, profile := request.PathValue("batch_code"), request.PathValue("profile")
	template := profile != ""
	namespace, key := jwxkAutomationSettingsNamespace, batch
	if template {
		if baseAutomationProfile(profile) == "" && (request.Method == http.MethodDelete || profile != "grab" && profile != "weight") {
			writeJSON(response, 422, map[string]string{"detail": "自动化模板无效"})
			return
		}
		namespace, key = jwxkAutomationDefaultsNamespace, profile
	} else if !(academic.JWXKSearch{Batch: batch, Scope: "FANKC", Page: 1, Size: 20}).Valid() {
		writeJSON(response, 422, map[string]string{"detail": "轮次参数无效"})
		return
	}
	settings, document, err := api.automationDocument(ctx, session, namespace, key)
	if err != nil {
		api.documentError(response, err)
		return
	}
	var round automationRound
	defaults := academic.DefaultJWXKAutomationSettings()
	inherited := document.Revision == 0 || document.Deleted
	if base := baseAutomationProfile(profile); template && base != "" {
		defaults, _, err = api.automationDocument(ctx, session, jwxkAutomationDefaultsNamespace, base)
	} else if !template {
		round, err = api.automationRound(ctx, session, batch)
		profile = round.profile()
		if err == nil && profile != "" {
			defaults, _, err = api.automationTemplate(ctx, session, profile)
		}
	}
	if err != nil {
		api.documentError(response, err)
		return
	}
	if inherited {
		settings = defaults
	}
	if request.Method != http.MethodGet {
		previous := settings
		inherited = request.Method == http.MethodDelete
		if inherited {
			settings = defaults
		} else {
			settings = academic.DefaultJWXKAutomationSettings()
			if !decodeJSON(response, request, &settings) {
				return
			}
		}
		if !settings.Valid() {
			writeJSON(response, 422, map[string]string{"detail": "自动化时间、间隔或通知阈值无效"})
			return
		}
		timingChanged := previous.StrategyScheduleMode != settings.StrategyScheduleMode || previous.RebalanceSeconds != settings.RebalanceSeconds ||
			previous.ForceFinalRebalance != settings.ForceFinalRebalance || previous.FinalCheckMinutes != settings.FinalCheckMinutes ||
			previous.FinalNoticeMinutes != settings.FinalNoticeMinutes || previous.FinalNoticeLatestEnabled != settings.FinalNoticeLatestEnabled || previous.FinalNoticeLatestTime != settings.FinalNoticeLatestTime
		if timingChanged && (!template || profile == "weight" || profile == "weight_supplement") {
			release, err := api.resources.acquireAccount(request.Context(), session)
			if err != nil {
				api.resourceError(response, err)
				return
			}
			defer release()
			// 暂停或退避中的任务不唤醒。先排入下一次调度，再在同一账号锁内保存设置。
			if err := api.wakeWaitingWeightTask(request.Context(), session, batch, profile); err != nil {
				api.documentError(response, err)
				return
			}
		}
		// 记录连续启用的起点，避免修改间隔等无关选项时丢掉已到期的报告。
		settings.RoundReportEnabledAt = ""
		if jwxkMailEnabled(settings, "round_report") {
			settings.RoundReportEnabledAt = previous.RoundReportEnabledAt
			if settings.RoundReportEnabledAt == "" {
				settings.RoundReportEnabledAt = time.Now().UTC().Format(time.RFC3339Nano)
			}
		}
		encoded, _ := json.Marshal(settings)
		if _, err := api.database.SaveForSession(ctx, session, namespace, key, encoded, document.Revision, inherited); err != nil {
			api.documentError(response, err)
			return
		}
	}
	encoded, _ := json.Marshal(settings)
	var payload map[string]any
	json.Unmarshal(encoded, &payload)
	if !template {
		payload["batch_code"], payload["batch_name"], payload["term_code"], payload["selection_type_code"] = batch, round.Name, round.Term, round.Mode
	}
	if profile != "" && (!template || baseAutomationProfile(profile) != "") {
		payload["profile"], payload["inherited"], payload["defaults"] = profile, inherited, defaults
	}
	mailConfig, err := api.readMailConfig(request.Context(), session)
	if err != nil {
		api.documentError(response, err)
		return
	}
	payload["smtp_configured"], payload["smtp_status"] = mailConfig.Valid(true), "请前往系统设置配置邮件"
	if api.mobile != nil {
		payload["smtp_configured"], payload["smtp_status"] = true, "通过系统通知提醒"
	} else if mailConfig.Valid(true) {
		payload["smtp_status"] = "已配置系统邮件"
	}
	writeJSON(response, 200, payload)
}
