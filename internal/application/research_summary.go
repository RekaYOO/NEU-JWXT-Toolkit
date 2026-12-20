package application

import (
	"context"
	"encoding/json"
	"net/http"
	"strconv"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

type summaryUploader interface {
	UploadResearchSummary(context.Context, string, string, []byte) ([]byte, error)
}

type summarySubmission struct {
	Revision int64  `json:"revision"`
	Version  string `json:"version"`
	Replace  bool   `json:"replace"`
}

func (api *API) researchSummaryHandler(response http.ResponseWriter, request *http.Request) {
	session, ok := api.requireSession(response, request)
	if !ok {
		return
	}
	runtime := api.outlineRuntime(response, request)
	if runtime == nil {
		return
	}
	batch, id := request.PathValue("batch"), request.PathValue("record_id")
	var input summarySubmission
	writing := request.Method == http.MethodPost
	if writing {
		if !decodeJSON(response, request, &input) {
			return
		}
	} else {
		input.Revision, _ = strconv.ParseInt(request.URL.Query().Get("revision"), 10, 64)
	}
	if batch == "local" || !academic.ValidEvaluationID(batch) || !academic.ValidEvaluationID(id) || input.Revision <= 0 || writing && len(input.Version) != 64 {
		writeJSON(response, 422, map[string]string{"detail": "请先保存学习总结并核对已确认课题"})
		return
	}
	ctx, cancel := context.WithCancel(request.Context())
	defer cancel()
	stop := context.AfterFunc(runtime.Context, cancel)
	defer stop()
	var result map[string]any
	err := api.resources.documentWorkStep(ctx, session, func() error {
		if api.accounts.Runtime(session) != runtime {
			return store.ErrAccess
		}
		doc, err := api.database.Read(ctx, session.Account, researchBooks, researchFavoriteKey(batch, id))
		if err != nil {
			return err
		}
		var book researchBook
		if doc.Deleted || doc.Revision != input.Revision || json.Unmarshal(doc.Payload, &book) != nil ||
			book.Account != session.Account || book.Batch != batch || book.Record != id || book.validate() != nil {
			return store.ErrConflict
		}
		if writing && book.Summary.length() < minSummaryLength {
			result = researchOutcome("not_sent", "学习总结正文须满 2500 字，空白字符不计入字数。")
			return nil
		}
		result, err = api.checkResearchSummary(ctx, runtime, session, book, input, writing)
		return err
	})
	if err != nil {
		api.resourceError(response, err)
		return
	}
	writeJSON(response, 200, result)
}

// The confirmed-topic WID is the parent of the summary. A weekly journal
// count, the registration topic ID and the journal endpoint are irrelevant.
func summaryTopic(ctx context.Context, runtime *Runtime, book researchBook) (map[string]any, error) {
	rows, err := academic.FetchResearchConfirmed(ctx, runtime, book.Batch)
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		if row["record_id"] != book.Record || row["summary_unavailable"] == true {
			continue
		}
		if title := academic.Text(row["title"]); title != "" && title != book.Title {
			return nil, nil
		}
		return row, nil
	}
	return nil, nil
}

func summaryAttachmentHash(value any) string {
	switch attachment := value.(type) {
	case string:
		if attachment != "" {
			return attachmentDigest(attachment)
		}
	case map[string]any:
		for _, key := range []string{"fileToken", "token"} {
			if token, ok := attachment[key].(string); ok && token != "" {
				return attachmentDigest(token)
			}
		}
	case []any:
		if len(attachment) == 1 {
			return summaryAttachmentHash(attachment[0])
		}
	}
	return ""
}

func summaryVersion(row map[string]any, book researchBook, revision, operationRevision int64) string {
	encoded, _ := json.Marshal([]any{book.Account, book.Batch, book.Record, revision, operationRevision, row["topic_id"], row["attachment"]})
	return attachmentDigest(string(encoded))
}

func (api *API) checkResearchSummary(ctx context.Context, runtime *Runtime, session store.Session, book researchBook, input summarySubmission, writing bool) (map[string]any, error) {
	key := researchFavoriteKey(book.Batch, book.Record)
	opKey := "summary-" + key
	op, opRevision, err := api.readAttachmentOperation(ctx, session, opKey)
	if err != nil {
		return nil, err
	}
	row, err := summaryTopic(ctx, runtime, book)
	if err != nil {
		return nil, err
	}
	if row == nil {
		return researchOutcome("unavailable", "暂时无法核对已确认课题或学习总结附件，请检查课题和开放时间。草稿已保留。"), nil
	}
	// Only the title, byline and body appear in this Word file. Editing a
	// different week must not turn a verified summary into another upload.
	content, _ := json.Marshal([]any{book.Title, book.Name, book.Account, book.Summary})
	documentHash := attachmentDigest(string(content))
	observed := op.AttachmentHash != "" && op.AttachmentHash == summaryAttachmentHash(row["attachment"])
	unknown := researchOutcome("unknown", "学习总结上传结果待核验。请稍后核验教务附件，草稿已保留。")
	confirmed := researchOutcome("confirmed", "教务已收到这份学习总结，附件已核验。")
	if op.State == "pending" {
		if !observed {
			return unknown, nil
		}
		op.State = "confirmed"
		opRevision, err = api.saveAttachmentOperation(ctx, session, opKey, opRevision, op)
		if err != nil {
			return nil, err
		}
		api.invalidateResearchMutation(ctx, runtime, session)
	}
	if observed && op.State == "confirmed" && op.DocumentHash == documentHash {
		return confirmed, nil
	}
	version := summaryVersion(row, book, input.Revision, opRevision)
	replace := row["has_attachment"] == true
	if !writing {
		return map[string]any{"state": "ready", "version": version, "has_attachment": replace}, nil
	}
	changed := researchOutcome("conflict", "教务附件或草稿已变化，请重新核对后再上传。")
	if version != input.Version || replace != input.Replace {
		return changed, nil
	}
	uploader, ok := runtime.Client.(summaryUploader)
	if !ok {
		return journalStopped("unavailable", "学习总结上传"), nil
	}
	file, err := book.summaryWord()
	if err != nil {
		return nil, err
	}
	scope, err := newResearchScope()
	if err != nil {
		return nil, err
	}
	current := func() bool {
		doc, err := api.database.Read(ctx, session.Account, researchBooks, key)
		return err == nil && !doc.Deleted && doc.Revision == input.Revision && api.accounts.Runtime(session) == runtime
	}
	if !current() {
		return nil, store.ErrConflict
	}
	body, uploadErr := uploader.UploadResearchSummary(ctx, scope, summaryFilename, file)
	if state := academic.ResearchUploadResult(body, uploadErr); state != "confirmed" {
		if state == "unknown" {
			return researchOutcome("not_sent", "附件上传中断，学习总结尚未保存到教务。请稍后重试。"), nil
		}
		return journalStopped(state, "学习总结附件"), nil
	}
	// A temporary file has its own new scope. Check for edits in the tool
	// or an external replacement at school before attaching it to the WID.
	latest, err := summaryTopic(ctx, runtime, book)
	if err != nil {
		return nil, err
	}
	if latest == nil || summaryVersion(latest, book, input.Revision, opRevision) != version || !current() {
		return changed, nil
	}
	token := scope + "1"
	op = researchAttachmentOperation{State: "pending", AttachmentHash: attachmentDigest(token), DocumentHash: documentHash}
	opRevision, err = api.saveAttachmentOperation(ctx, session, opKey, opRevision, op)
	if err != nil {
		return nil, err
	}
	state := academic.SaveResearchSummary(ctx, runtime, book.Record, token)
	if state == "confirmed" || state == "unknown" {
		verified, err := summaryTopic(ctx, runtime, book)
		if err != nil || summaryAttachmentHash(verified["attachment"]) != op.AttachmentHash {
			return unknown, nil
		}
		op.State = "confirmed"
	} else {
		op = researchAttachmentOperation{State: "rejected"}
	}
	persist, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
	defer cancel()
	if _, err = api.saveAttachmentOperation(persist, session, opKey, opRevision, op); err != nil {
		return unknown, nil
	}
	if op.State == "confirmed" {
		api.invalidateResearchMutation(persist, runtime, session)
		return confirmed, nil
	}
	return journalStopped(state, "学习总结保存"), nil
}
