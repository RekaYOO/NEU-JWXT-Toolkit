package store

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"time"
)

func (instance *Store) ObserveMailEvent(ctx context.Context, session Session, source, scope, signature string, payload json.RawMessage) (bool, error) {
	return instance.observeMailEvent(ctx, session, source, scope, signature, payload, true, 0)
}

func (instance *Store) ObserveMailTransition(ctx context.Context, session Session, source, scope, signature string, payload json.RawMessage) (bool, error) {
	return instance.observeMailEvent(ctx, session, source, scope, signature, payload, false, 0)
}

// ObserveMarketTransition 以最近一次成功投递为窗口起点，反复跨线只保留最新一封待发提醒。
func (instance *Store) ObserveMarketTransition(ctx context.Context, session Session, source, scope, signature string, payload json.RawMessage, interval time.Duration) (bool, error) {
	return instance.observeMailEvent(ctx, session, source, scope, signature, payload, false, interval)
}

func (instance *Store) observeMailEvent(ctx context.Context, session Session, source, scope, signature string, payload json.RawMessage, notifyInitial bool, interval time.Duration) (bool, error) {
	if source == "" || len(source) > 64 || scope == "" || len(scope) > 400 || signature == "" || len(signature) > 128 || len(payload) > 1024*1024 {
		return false, errors.New("invalid notification event")
	}
	transaction, err := instance.database.BeginTx(ctx, nil)
	if err != nil {
		return false, err
	}
	defer transaction.Rollback()
	var generation int64
	if err := transaction.QueryRowContext(ctx, "SELECT generation FROM accounts WHERE id=? AND enabled=1", session.Account).Scan(&generation); err != nil || generation != session.Generation {
		return false, ErrAccess
	}
	var previous string
	var revision int64
	err = transaction.QueryRowContext(ctx, `SELECT signature,revision FROM mail_events WHERE account_id=? AND generation=? AND source=? AND scope=?`, session.Account, session.Generation, source, scope).Scan(&previous, &revision)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return false, err
	}
	if previous == signature {
		return false, nil
	}
	if revision == 0 && !notifyInitial {
		payload = nil
	}
	revision++
	if _, err := transaction.ExecContext(ctx, `INSERT INTO mail_events(account_id,generation,source,scope,signature,revision) VALUES(?,?,?,?,?,?)
	 ON CONFLICT(account_id,generation,source,scope) DO UPDATE SET signature=excluded.signature,revision=excluded.revision`, session.Account, session.Generation, source, scope, signature, revision); err != nil {
		return false, err
	}
	now := time.Now().UnixMilli()
	due := now
	if interval > 0 {
		// dedupe_key 为 scope:版本号。使用半开区间进行精确的前缀查询，不解释通配符。
		args := []any{session.Account, session.Generation, source, scope + ":", scope + ";", scope}
		const match = ` WHERE account_id=? AND generation=? AND source=? AND dedupe_key>=? AND dedupe_key<? AND instr(substr(dedupe_key,length(?)+2),':')=0`
		// 二次跨线已进入汇总窗口时保留通知。发送前按最新人数标注是否回落。
		if len(payload) == 0 && signature == "under" {
			err = transaction.QueryRowContext(ctx, `SELECT payload FROM mail_outbox`+match+` AND state='queued' AND json_extract(CAST(payload AS TEXT),'$.repeated')=1 LIMIT 1`, args...).Scan(&payload)
			if err != nil && !errors.Is(err, sql.ErrNoRows) {
				return false, err
			}
		}
		if _, err := transaction.ExecContext(ctx, `UPDATE mail_outbox SET state='cancelled',payload='{}'`+match+` AND state='queued'`, args...); err != nil {
			return false, err
		}
		var sent int64
		if err := transaction.QueryRowContext(ctx, `SELECT coalesce(max(sent_at),0) FROM mail_outbox`+match+` AND state='sent'`, args...).Scan(&sent); err != nil {
			return false, err
		}
		// 由异常点数或名单缺失恢复到可观察人数的状态时，优先报告恢复。
		if !strings.HasPrefix(signature, "market/") || strings.HasPrefix(previous, "market/") {
			due = max(due, sent+interval.Milliseconds())
		}
	}
	if len(payload) > 0 {
		var fields map[string]json.RawMessage
		if json.Unmarshal(payload, &fields) != nil || fields == nil {
			return false, errors.New("invalid notification payload")
		}
		if due > now {
			fields["repeated"] = json.RawMessage("true")
		}
		fields["event_scope"], _ = json.Marshal(scope)
		fields["event_revision"], _ = json.Marshal(revision)
		payload, err = json.Marshal(fields)
		if err != nil {
			return false, err
		}
		dedupe := scope + ":" + strconv.FormatInt(revision, 10)
		encoded, _ := json.Marshal([]any{session.Account, session.Generation, source, dedupe})
		digest := sha256.Sum256(encoded)

		if _, err := transaction.ExecContext(ctx, `INSERT INTO mail_outbox(id,account_id,generation,source,dedupe_key,payload,next_attempt,created_at) VALUES(?,?,?,?,?,?,?,?)`, hex.EncodeToString(digest[:]), session.Account, session.Generation, source, dedupe, []byte(payload), due, now); err != nil {
			return false, err
		}
	}
	return len(payload) > 0, transaction.Commit()
}

func (instance *Store) MailEventCurrent(ctx context.Context, session Session, source, scope string, revision int64) (bool, error) {
	var current int64
	err := instance.database.QueryRowContext(ctx, `SELECT revision FROM mail_events WHERE account_id=? AND generation=? AND source=? AND scope=?`, session.Account, session.Generation, source, scope).Scan(&current)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return current == revision, err
}
