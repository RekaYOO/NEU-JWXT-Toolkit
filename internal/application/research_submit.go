package application

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

type journalUploader interface {
	UploadResearchJournal(context.Context, string, string, []byte) ([]byte, error)
}

type journalSubmission struct {
	Revision     int64 `json:"revision"`
	Week         int   `json:"week"`
	deferRefresh bool
}

type researchAttachmentOperation struct {
	State          string `json:"state"`
	AttachmentHash string `json:"attachment_hash"`
	DocumentHash   string `json:"document_hash,omitempty"`
}

func (api *API) readAttachmentOperation(ctx context.Context, session store.Session, key string) (researchAttachmentOperation, int64, error) {
	var op researchAttachmentOperation
	doc, err := api.database.Read(ctx, session.Account, "research-operations", key)
	if errors.Is(err, store.ErrMissing) {
		return op, 0, nil
	}
	if err != nil {
		return op, 0, err
	}
	if doc.Deleted || json.Unmarshal(doc.Payload, &op) != nil {
		return op, 0, store.ErrConflict
	}
	return op, doc.Revision, nil
}

func (api *API) saveAttachmentOperation(ctx context.Context, session store.Session, key string, revision int64, op researchAttachmentOperation) (int64, error) {
	encoded, _ := json.Marshal(op)
	doc, err := api.database.SaveForSession(ctx, session, "research-operations", key, encoded, revision, false)
	return doc.Revision, err
}

func (api *API) submitJournal(response http.ResponseWriter, request *http.Request) {
	session, ok := api.requireSession(response, request)
	if !ok {
		return
	}
	runtime := api.outlineRuntime(response, request)
	if runtime == nil {
		return
	}
	var input journalSubmission
	if !decodeJSON(response, request, &input) {
		return
	}
	input.deferRefresh = request.URL.Query().Get("defer_refresh") == "true"
	batch, id := request.PathValue("batch"), request.PathValue("record_id")
	if batch == "local" || !academic.ValidEvaluationID(batch) || !academic.ValidEvaluationID(id) || input.Week < 1 || input.Week > maxJournalWeeks || input.Revision <= 0 {
		writeJSON(response, 422, map[string]string{"detail": "请先关联已确认课题并选择有效周次"})
		return
	}
	var result map[string]any
	ctx, cancel := context.WithCancel(request.Context())
	defer cancel()
	stop := context.AfterFunc(runtime.Context, cancel)
	defer stop()
	err := api.resources.documentWorkStep(ctx, session, func() error {
		if api.accounts.Runtime(session) != runtime {
			return store.ErrAccess
		}
		var err error
		result, err = api.sendJournal(ctx, runtime, session, batch, id, input)
		return err
	})
	if err != nil {
		api.resourceError(response, err)
		return
	}
	writeJSON(response, 200, result)
}

func journalFields(w journalWeek) map[string]string {
	stamp := func(v string) string { return strings.Replace(v, "T", " ", 1) + ":00" }
	return map[string]string{"KYXLKSSJ": stamp(w.Start), "KYXLJSSJ": stamp(w.End), "JSZDKSSJ": stamp(w.MentorStart), "JSZDJSSJ": stamp(w.MentorEnd), "XLNR": w.formContent()}
}

// EMAP uses a 32-character ID plus a random decimal suffix for the scope.
func newResearchScope() (string, error) {
	var random [17]byte
	if _, err := rand.Read(random[:]); err != nil {
		return "", err
	}
	return fmt.Sprintf("%x%d", random[:16], int(random[16])%100), nil
}

func attachmentDigest(token string) string {
	digest := sha256.Sum256([]byte(token))
	return hex.EncodeToString(digest[:])
}

func journalInWeek(rows []map[string]any, first time.Time, w journalWeek, expectedHash string) string {
	last := first.AddDate(0, 0, 7)
	stamp := func(value any) string {
		return strings.TrimSuffix(strings.Replace(academic.Text(value), " ", "T", 1), ":00.000")
	}
	matched := ""
	for _, row := range rows {
		raw := academic.Text(row["start_at"])
		if len(raw) < 10 {
			return "conflict"
		}
		date, err := time.Parse(time.DateOnly, raw[:10])
		if err != nil {
			return "conflict"
		}
		if date.Before(first) || !date.Before(last) {
			continue
		}
		if matched != "" {
			return "conflict"
		}
		attachment := academic.Text(row["attachment"])
		if attachment == "" || expectedHash != "" && expectedHash != attachmentDigest(attachment) {
			return "conflict"
		}
		for key, want := range map[string]string{"start_at": w.Start, "end_at": w.End, "mentor_start_at": w.MentorStart, "mentor_end_at": w.MentorEnd} {
			actual := stamp(row[key])
			if actual != want && actual != want+":00" {
				return "conflict"
			}
		}
		if strings.ReplaceAll(academic.Text(row["content"]), "\r\n", "\n") != strings.ReplaceAll(w.formContent(), "\r\n", "\n") {
			return "conflict"
		}
		matched = "confirmed"
	}
	return matched
}

func journalStopped(state, stage string) map[string]any {
	reason := map[string]string{
		"closed":      "学校尚未开放或已关闭该时段，开放后可重新确认。",
		"unavailable": "学校接口暂不可用，请核对开放时间与权限。",
		"rejected":    "学校拒绝了本次操作，请核对填写要求。",
		"paused":      "教务登录或请求频率受限，请稍后核对。",
		"unknown":     "结果尚未确认，请先核对教务记录。",
		"conflict":    "同周已有不同记录或数据不完整，请核对教务记录。",
	}[state]
	return researchOutcome(state, stage+" · "+reason+"草稿已保留。")
}

func (api *API) sendJournal(ctx context.Context, runtime *Runtime, session store.Session, batch, id string, input journalSubmission) (map[string]any, error) {
	uploader, ok := runtime.Client.(journalUploader)
	if !ok {
		return journalStopped("unavailable", "附件上传"), nil
	}
	key := researchFavoriteKey(batch, id)
	doc, err := api.database.Read(ctx, session.Account, researchBooks, key)
	if err != nil {
		return nil, err
	}
	var book researchBook
	if doc.Deleted || doc.Revision != input.Revision || json.Unmarshal(doc.Payload, &book) != nil || book.Account != session.Account || book.validate() != nil {
		return nil, store.ErrConflict
	}
	if input.Week > len(book.Weeks) {
		return researchOutcome("not_sent", "周次超出记录本范围"), nil
	}
	w := book.Weeks[input.Week-1]
	if !w.Complete {
		return researchOutcome("not_sent", "请先标记本周完成"), nil
	}
	for _, field := range []string{book.Name, book.College, book.Major, book.Mentor} {
		if strings.TrimSpace(field) == "" {
			return researchOutcome("not_sent", "请先补齐封面信息"), nil
		}
	}
	topics, err := academic.FetchResearchConfirmed(ctx, runtime, batch)
	if err != nil {
		return journalStopped("unavailable", "课题核对"), nil
	}
	eligible := false
	for _, topic := range topics {
		if academic.Text(topic["record_id"]) == id {
			mentor := academic.Text(topic["advisor_name"])
			eligible = mentor == "" || mentor == book.Mentor
		}
	}
	if !eligible {
		return researchOutcome("not_sent", "请核对已确认课题和指导教师，草稿已保留"), nil
	}
	date, _ := time.Parse(time.DateOnly, w.Start[:10])
	sunday := date.AddDate(0, 0, -int(date.Weekday()))
	// The actual Sunday identifies the same operation across schedule edits.
	operationKey := "journal-" + researchFavoriteKey(key, sunday.Format(time.DateOnly))
	op, opRevision, err := api.readAttachmentOperation(ctx, session, operationKey)
	if err != nil {
		return nil, err
	}
	rows, err := academic.FetchResearchJournals(ctx, runtime, id)
	if err != nil {
		return journalStopped("unavailable", "记录核对"), nil
	}
	switch journalInWeek(rows, sunday, w, op.AttachmentHash) {
	case "confirmed":
		return researchOutcome("confirmed", "教务已有相同记录，已跳过"), nil
	case "conflict":
		return journalStopped("conflict", "记录核对"), nil
	}
	if op.State == "pending" || op.State == "confirmed" {
		return journalStopped("unknown", "上次保存"), nil
	}
	// Local autosave stays independent of network slots. A new revision
	// during the preflight invalidates the user's earlier confirmation.
	current, err := api.database.Read(ctx, session.Account, researchBooks, key)
	if err != nil || current.Revision != input.Revision || current.Deleted {
		return nil, store.ErrConflict
	}
	file, err := book.wordFile(journalToday(), []journalWeek{w})
	if err != nil {
		return nil, err
	}
	scope, err := newResearchScope()
	if err != nil {
		return nil, err
	}
	token := scope + "1"
	body, uploadErr := uploader.UploadResearchJournal(ctx, scope, fmt.Sprintf("科研训练记录表-第%02d周.docx", input.Week), file)
	if state := academic.ResearchUploadResult(body, uploadErr); state != "confirmed" {
		return journalStopped(state, "附件上传"), nil
	}
	if ctx.Err() != nil || api.accounts.Runtime(session) != runtime {
		return nil, store.ErrAccess
	}
	current, err = api.database.Read(ctx, session.Account, researchBooks, key)
	if err != nil || current.Revision != input.Revision || current.Deleted {
		return nil, store.ErrConflict
	}
	// Only the form save can create a journal. Persist intent before sending it.
	op = researchAttachmentOperation{State: "pending", AttachmentHash: attachmentDigest(token)}
	opRevision, err = api.saveAttachmentOperation(ctx, session, operationKey, opRevision, op)
	if err != nil {
		return nil, err
	}
	state := academic.SaveResearchJournal(ctx, runtime, id, token, journalFields(w))
	if state == "confirmed" || state == "unknown" {
		rows, err = academic.FetchResearchJournals(ctx, runtime, id)
		if err == nil && journalInWeek(rows, sunday, w, op.AttachmentHash) == "confirmed" {
			op.State = "confirmed"
		} else {
			return journalStopped("unknown", "记录保存"), nil
		}
	} else {
		op = researchAttachmentOperation{State: "rejected"}
	}
	persist, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
	defer cancel()
	if _, err = api.saveAttachmentOperation(persist, session, operationKey, opRevision, op); err != nil {
		return journalStopped("unknown", "记录核验"), nil
	}
	if op.State == "confirmed" {
		// A batch refreshes the catalog once when it stops. Mark each write
		// stale immediately so an interrupted batch is caught on the next read.
		if input.deferRefresh {
			_ = api.database.InvalidateCache(persist, session, "research-training", "default")
		} else {
			api.invalidateResearchMutation(persist, runtime, session)
		}
		return researchOutcome("confirmed", "已核验教务记录和附件"), nil
	}
	return journalStopped(state, "记录保存"), nil
}
