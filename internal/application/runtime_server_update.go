package application

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"net"
	"net/http"
	"os"
	"time"
)

type systemdUpdater struct {
	socket string
	result string
}

type serverUpdateRequest struct {
	ID      string `json:"id"`
	Version string `json:"version"`
}

type serverUpdateResult struct {
	serverUpdateRequest
	State string `json:"state"`
}

func (api *API) EnableSystemdUpdates() {
	api.serverUpdater = &systemdUpdater{
		socket: "/run/neu-toolbox-update.sock",
		result: "/run/neu-toolbox-updater/result.json",
	}
}

func (api *API) serverUpdaterAvailable() bool {
	if api.serverUpdater == nil || api.accounts.mode == "local-single" {
		return false
	}
	info, err := os.Lstat(api.serverUpdater.socket)
	return err == nil && info.Mode()&os.ModeSocket != 0
}

func activeServerUpdate(job *runtimeUpdateJob) bool {
	return job != nil && job.TargetVersion != "" && (job.State == "requested" || job.State == "installing")
}

func (api *API) refreshServerUpdateLocked() {
	checker := &api.releaseChecker
	job := checker.job
	if !activeServerUpdate(job) {
		return
	}
	previous := *job
	var result serverUpdateResult
	if api.serverUpdater != nil {
		payload, err := os.ReadFile(api.serverUpdater.result)
		if err != nil || len(payload) > 1024 || json.Unmarshal(payload, &result) != nil || result.ID != job.ID || result.Version != job.TargetVersion {
			result = serverUpdateResult{}
		}
	}
	switch {
	case result.State == "completed" && api.version == job.TargetVersion:
		job.State, job.Message = "completed", "新版服务已通过健康检查"
	case result.State == "failed":
		job.State, job.Message = "failed", "服务端升级失败"
		job.Error = "可在服务器运行 install.sh status，并查看 neu-toolbox-update@* 的 systemd 日志。"
	case result.State == "installing" && job.State == "requested":
		job.State, job.Message = "installing", "正在下载、校验并切换服务端版本"
	default:
		updated, err := time.Parse(time.RFC3339Nano, job.Updated)
		limit := time.Minute
		if job.State == "installing" {
			limit = 21 * time.Minute
		}
		if err == nil && time.Since(updated) <= limit {
			return
		}
		job.State, job.Message = "install_unknown", "未收到升级结果，请核对运行版本和服务器维护日志"
	}
	if err := api.persistUpdateJobLocked(); err != nil {
		*job = previous
	}
}

func (api *API) applyServerUpdate(response http.ResponseWriter, request *http.Request) {
	response.Header().Set("Cache-Control", "no-store")
	if api.accounts.mode == "local-single" || !api.mayManageUpdates(request) {
		writeJSON(response, 403, map[string]string{"detail": "服务端更新需要管理员身份"})
		return
	}
	var input struct {
		Version string `json:"version"`
	}
	if !decodeJSON(response, request, &input) {
		return
	}
	checker := &api.releaseChecker
	checker.mutex.Lock()
	defer checker.mutex.Unlock()
	api.refreshServerUpdateLocked()
	if activeServerUpdate(checker.job) {
		if checker.job.TargetVersion == input.Version {
			writeJSON(response, 202, *checker.job)
		} else {
			writeJSON(response, 409, map[string]string{"detail": "已有服务端升级正在进行"})
		}
		return
	}
	if !api.serverUpdaterAvailable() || checker.directory == "" {
		writeJSON(response, 409, map[string]string{"detail": "服务端更新器未启用，请查看部署说明"})
		return
	}
	if checker.job != nil && (checker.job.State == "downloading" || checker.job.State == "verifying") {
		writeJSON(response, 409, map[string]string{"detail": "已有更新下载正在进行"})
		return
	}
	if checker.latest == nil || checker.failure != nil || time.Since(checker.checked) > 10*time.Minute || checker.latest.Version != input.Version {
		writeJSON(response, 409, map[string]string{"detail": "请重新检查并确认要升级的版本"})
		return
	}
	comparison, err := compareReleaseVersions(input.Version, api.version)
	if err != nil || comparison <= 0 {
		writeJSON(response, 409, map[string]string{"detail": "没有适用当前服务端的新版本"})
		return
	}
	identifier := make([]byte, 16)
	if _, err := rand.Read(identifier); err != nil {
		writeJSON(response, 503, map[string]string{"detail": "无法创建升级任务"})
		return
	}
	job := runtimeUpdateJob{ID: hex.EncodeToString(identifier), TargetVersion: input.Version, State: "requested", Message: "正在提交给服务端更新器"}
	previous := checker.job
	checker.job = &job
	if err := api.persistUpdateJobLocked(); err != nil {
		checker.job = previous
		writeJSON(response, 409, map[string]string{"detail": "无法保存升级任务"})
		return
	}
	connection, err := net.DialTimeout("unix", api.serverUpdater.socket, 2*time.Second)
	if err != nil {
		job.State, job.Message = "failed", "无法连接服务端更新器"
		_ = api.persistUpdateJobLocked()
		writeJSON(response, 503, map[string]string{"detail": job.Message})
		return
	}
	defer connection.Close()
	_ = connection.SetWriteDeadline(time.Now().Add(2 * time.Second))
	if err := json.NewEncoder(connection).Encode(serverUpdateRequest{ID: job.ID, Version: job.TargetVersion}); err != nil {
		writeJSON(response, 503, map[string]string{"detail": "无法确认升级请求是否已送达，请检查任务状态"})
		return
	}
	writeJSON(response, 202, job)
}
