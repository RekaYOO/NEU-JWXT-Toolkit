package application

import (
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

const catalogFinalWindow = 2 * time.Minute

// 新校时优先。轮次已从学校列表消失时，仍使用归档中的截止时间。
func catalogDeadline(runtime *Runtime, batch string, end time.Time) (time.Time, time.Time) {
	now := time.Now()
	if runtime != nil {
		if s := runtime.jwxkSchedule.Load(); s != nil {
			now = s.schoolTime.Add(now.Sub(s.sampledAt))
			if updated := s.rounds[batch].end; !updated.IsZero() {
				end = updated
			}
		}
	}
	return end, now
}

// 只解释已有数据。末次全量刷新必须有可信的完成时间。
func lastSchoolSync(archive map[string]any) time.Time {
	field := academic.Text(archive["last_sync_school_at"])
	if field == "" {
		field = academic.Text(archive["last_sync_at"])
	}
	last, _ := time.Parse(time.RFC3339Nano, field)
	return last
}

func archiveStatus(runtime *Runtime, archive map[string]any) {
	if archive["archived"] == true {
		return
	}
	batch := academic.Text(archive["batch_code"])
	end, now := catalogDeadline(runtime, batch, roundWindow(archive).end)
	if end.IsZero() || now.Before(end) {
		return
	}
	archive["archived"] = true
	archive["final_refresh_status"] = "unavailable"
	delete(archive, "final_refresh_at")
	last := lastSchoolSync(archive)
	if archive["catalog_complete"] == true && !last.Before(end.Add(-catalogFinalWindow)) && !last.After(end) {
		archive["final_refresh_status"], archive["final_refresh_at"] = "complete", last.UTC().Format(time.RFC3339)
	}
}

// 只检查本次登录内已记录的目录。与手动、自动测算共用同一个全目录任务。
func (api *API) refreshClosingCatalogs(session store.Session) {
	runtime := api.accounts.Runtime(session)
	if runtime == nil {
		return
	}
	runtime.catalogDeadlines.Range(func(key, value any) bool {
		batch := key.(string)
		end, now := catalogDeadline(runtime, batch, value.(time.Time))
		if end.Sub(now) > catalogFinalWindow {
			return true
		}
		if !runtime.catalogDeadlines.CompareAndDelete(key, value) || !now.Before(end) {
			return true
		}
		mode, _, err := api.jwxkPreference(runtime.Context, session)
		if err != nil {
			return true
		}
		if mode == "follow" {
			_, mode = runtime.Client.Status()
		}
		api.scheduleJWXKScan(runtime.Context, session, batch, mode)
		return true
	})
}
