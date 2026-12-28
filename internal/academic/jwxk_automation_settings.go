package academic

import (
	"bytes"
	"encoding/json"
	"errors"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"
)

type JWXKAutomationSettings struct {
	FallbackSeconds          int     `json:"fallback_seconds"`
	VacancySeconds           int     `json:"vacancy_seconds"`
	StrategyScheduleMode     string  `json:"strategy_schedule_mode"`
	RebalanceSeconds         int     `json:"rebalance_seconds"`
	ForceFinalRebalance      bool    `json:"force_final_rebalance"`
	FinalCheckMinutes        int     `json:"final_check_minutes"`
	FinalNoticeMinutes       int     `json:"final_notice_minutes"`
	FinalNoticeLatestEnabled bool    `json:"final_notice_latest_enabled"`
	FinalNoticeLatestTime    string  `json:"final_notice_latest_time"`
	MailEnabled              bool    `json:"mail_enabled"`
	NotifyRoundStart         bool    `json:"notify_round_start"`
	NotifyRoundEnd           bool    `json:"notify_round_end"`
	NotifyRoundReport        bool    `json:"notify_round_report"`
	RoundReportEnabledAt     string  `json:"round_report_enabled_at,omitempty"`
	NotifyFinalRebalance     bool    `json:"notify_final_rebalance"`
	NotifyWeightAttention    bool    `json:"notify_weight_attention"`
	NotifyPinnedWeight       bool    `json:"notify_pinned_weight"`
	NotifyCapacityTransition bool    `json:"notify_capacity_transition"`
	NotifyOverCapacity       bool    `json:"notify_over_capacity"`
	NotifyUnderfilledWarning bool    `json:"notify_underfilled_warning"`
	NotifyGrabResult         bool    `json:"notify_grab_result"`
	NotifyGrabAttention      bool    `json:"notify_grab_attention"`
	NotifyGrabOverdue        bool    `json:"notify_grab_overdue"`
	NotifyVacancy            bool    `json:"notify_vacancy"`
	OverCapacityRatio        float64 `json:"over_capacity_ratio"`
}

var automationClock = regexp.MustCompile(`^(?:[01][0-9]|2[0-3]):[0-5][0-9]$`)

func DefaultJWXKAutomationSettings() JWXKAutomationSettings {
	return JWXKAutomationSettings{FallbackSeconds: 1, VacancySeconds: DefaultVacancySeconds, StrategyScheduleMode: "interval", RebalanceSeconds: 1800, ForceFinalRebalance: true, FinalCheckMinutes: 3, FinalNoticeMinutes: 5, FinalNoticeLatestTime: "23:00", OverCapacityRatio: 0.2}
}

func (settings *JWXKAutomationSettings) UnmarshalJSON(payload []byte) error {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(payload, &fields); err != nil {
		return err
	}
	if fields == nil {
		return errors.New("automation settings must be an object")
	}
	for _, value := range fields {
		if bytes.Equal(bytes.TrimSpace(value), []byte("null")) {
			return errors.New("automation setting cannot be null")
		}
	}
	type plain JWXKAutomationSettings
	parsed := plain(*settings)
	decoder := json.NewDecoder(bytes.NewReader(payload))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&parsed); err != nil {
		return err
	}
	// 旧版把待核验和超时提醒放在抢选结果中。显式关闭的新选项优先。
	if _, ok := fields["notify_grab_attention"]; !ok {
		parsed.NotifyGrabAttention = parsed.NotifyGrabResult
	}
	if _, ok := fields["notify_grab_overdue"]; !ok {
		parsed.NotifyGrabOverdue = parsed.NotifyGrabResult
	}
	if _, ok := fields["notify_weight_attention"]; !ok {
		parsed.NotifyWeightAttention = parsed.NotifyFinalRebalance
	}
	// 旧版保存了最晚时刻，且临近截止模式始终使用该限制。
	if _, present := fields["final_notice_latest_enabled"]; !present && parsed.StrategyScheduleMode == "final_windows" {
		_, parsed.FinalNoticeLatestEnabled = fields["final_notice_latest_time"]
	}
	*settings = JWXKAutomationSettings(parsed)
	return nil
}

func (settings JWXKAutomationSettings) Valid() bool {
	return settings.FallbackSeconds >= 1 && settings.FallbackSeconds <= 30 && settings.VacancySeconds >= 2 && settings.VacancySeconds <= 300 && (settings.StrategyScheduleMode == "interval" || settings.StrategyScheduleMode == "final_windows") && settings.RebalanceSeconds >= 600 && settings.RebalanceSeconds <= 86400 && settings.FinalCheckMinutes >= 1 && settings.FinalCheckMinutes <= 1440 && settings.FinalNoticeMinutes >= 1 && settings.FinalNoticeMinutes <= 1440 && automationClock.MatchString(settings.FinalNoticeLatestTime) && !math.IsNaN(settings.OverCapacityRatio) && !math.IsInf(settings.OverCapacityRatio, 0) && settings.OverCapacityRatio >= 0 && settings.OverCapacityRatio <= 10
}

func (settings JWXKAutomationSettings) FinalWindows(end time.Time) (time.Time, time.Time, error) {
	if !settings.Valid() || end.IsZero() {
		return time.Time{}, time.Time{}, errors.New("invalid final window settings")
	}
	end = end.In(time.FixedZone("Asia/Shanghai", 8*3600))
	notice := end.Add(-time.Duration(settings.FinalNoticeMinutes) * time.Minute)
	clock := strings.Split(settings.FinalNoticeLatestTime, ":")
	hour, _ := strconv.Atoi(clock[0])
	minute, _ := strconv.Atoi(clock[1])
	latest := time.Date(notice.Year(), notice.Month(), notice.Day(), hour, minute, 0, 0, notice.Location())
	if settings.FinalNoticeLatestEnabled && latest.Before(notice) {
		notice = latest
	}
	return notice, end.Add(-time.Duration(settings.FinalCheckMinutes) * time.Minute), nil
}
