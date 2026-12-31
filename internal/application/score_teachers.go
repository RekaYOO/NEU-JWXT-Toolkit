package application

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"sort"
	"strings"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

// 老版本没有教师索引，离线也能直接从已保存的全学期个人课表中匹配。
func (api *API) cachedScoreTeachers(ctx context.Context, session store.Session, term string) academic.ScoreTeachers {
	var teachers academic.ScoreTeachers
	if entry, err := api.database.ReadCache(ctx, session, "score-teachers", term); err == nil && json.Unmarshal(entry.Payload, &teachers) == nil {
		return teachers
	}
	entry, err := api.database.ReadCache(ctx, session, "personal-timetable", "term:"+term)
	var schedule map[string]any
	if err != nil || json.Unmarshal(entry.Payload, &schedule) != nil || schedule["term_code"] != term {
		return nil
	}
	return academic.TimetableScoreTeachers(schedule)
}

// 成绩可能晚于排课公布。课表不再列出这门课时保留已记录的教师；换班则以新班为准。
func (api *API) scoreTeacherSnapshot(ctx context.Context, session store.Session, schedule map[string]any) academic.ScoreTeachers {
	term := academic.Text(schedule["term_code"])
	next := academic.TimetableScoreTeachers(schedule)
	for code, classes := range api.cachedScoreTeachers(ctx, session, term) {
		if next[code] == nil {
			next[code] = classes
			continue
		}
		for class, names := range next[code] {
			if len(names) == 0 {
				next[code][class] = classes[class]
			}
		}
	}
	return next
}

func (api *API) rememberScoreTeachers(ctx context.Context, session store.Session, schedule map[string]any) {
	term := academic.Text(schedule["term_code"])
	if term == "" {
		return
	}
	teachers := api.scoreTeacherSnapshot(ctx, session, schedule)
	if len(teachers) == 0 {
		return
	}
	payload, err := json.Marshal(teachers)
	if err != nil {
		return
	}
	digest := sha256.Sum256(payload)
	revision := "v1:" + hex.EncodeToString(digest[:])
	previous, err := api.database.ReadCache(ctx, session, "score-teachers", term)
	if err == nil && previous.Revision == revision {
		return
	}
	api.database.CommitCache(ctx, session, store.CacheEntry{
		Resource: "score-teachers", Variant: term, SchemaVersion: 1, Payload: payload, Revision: revision,
	}, "personal-timetable", nil)
}

func (api *API) displayScores(ctx context.Context, session store.Session, scores academic.Scores) []academic.Score {
	rows := scores.Semantic().Scores
	byTerm := map[string]academic.ScoreTeachers{}
	for i, score := range scores.Scores {
		term := strings.TrimSpace(score.Term)
		if _, ok := byTerm[term]; !ok && term != "" && score.Code != "" && score.Teacher == "" {
			byTerm[term] = api.cachedScoreTeachers(ctx, session, term)
		}
		rows[i].Teacher = byTerm[term].Teacher(score)
	}
	return rows
}

func (api *API) registerScoreTeacherResource() {
	api.resources.Register("score-teachers", ResourceSpec{
		RecoverRead: api.recoverPrimaryRead, TTL: 30 * 24 * time.Hour, Offline: true,
		Fetch: func(ctx context.Context, runtime *Runtime, term string) (json.RawMessage, json.RawMessage, error) {
			schedule, err := academic.FetchTimetableSchedule(ctx, runtime, academic.TimetableSchedule{
				TimetableContext: academic.TimetableContext{Mode: "personal", Term: term, Campus: "all"},
			})
			if err != nil {
				return nil, nil, err
			}
			session := store.Session{Account: runtime.Client.Account(), Generation: runtime.Generation}
			encoded, err := json.Marshal(api.scoreTeacherSnapshot(ctx, session, schedule))
			return encoded, nil, err
		},
	})
}

// 首次直接进入成绩页时可能还没有课表索引。以本人的成绩学期为准，逐学期补齐。
func (api *API) warmScoreTeachers(session store.Session, scores academic.Scores) {
	api.resources.startDocumentWork(session, "score-teacher-backfill", "default", func(ctx context.Context, _ *Runtime) error {
		missing := map[string]bool{}
		for _, score := range api.displayScores(ctx, session, scores) {
			term := strings.TrimSpace(score.Term)
			if score.Code != "" && score.Teacher == "" && (academic.TimetableContext{Mode: "personal", Term: term}).Valid() {
				missing[term] = true
			}
		}
		// 已经由个人课表维护的学期无需再向学校发送一次相同查询。
		var index map[string]any
		if entry, err := api.database.ReadCache(ctx, session, "timetable-index", "default"); err == nil && json.Unmarshal(entry.Payload, &index) == nil {
			for _, term := range timetableAllowed(index) {
				if _, err := api.database.ReadCache(ctx, session, "personal-timetable", "term:"+term); err == nil {
					delete(missing, term)
				}
			}
		}
		terms := make([]string, 0, len(missing))
		for term := range missing {
			terms = append(terms, term)
		}
		sort.Sort(sort.Reverse(sort.StringSlice(terms)))
		for _, term := range terms {
			result, err := api.resources.Submit(ctx, session, "score-teachers", term, "score_backfill", false)
			if err != nil {
				return err
			}
			id, _ := result["job_id"].(string)
			if job, ok := api.resources.Job(session, id); ok {
				select {
				case <-job.done:
				case <-ctx.Done():
					return ctx.Err()
				}
				if done, ok := api.resources.Job(session, id); !ok || done.Status != "completed" {
					return nil
				}
			}
		}
		return nil
	})
}
