package application

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/notifications"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/plugins"
	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

// MobileServer lives for the process lifetime, including foreground service restarts.
type MobileServer struct {
	Port   int
	server *http.Server
	api    *API
}

type mobileState struct {
	allowed func() bool
	jar     *cookiejar.Jar
	legacy  string
	mu      sync.Mutex
	claims  map[string]store.MailEntry
}

func StartMobile(files, token, version string, allowed func() bool) (*MobileServer, error) {
	if len(token) < 48 || allowed == nil || !filepath.IsAbs(files) {
		return nil, store.ErrAccess
	}
	database, err := store.Open(filepath.Join(files, "data-go"))
	if err != nil {
		return nil, err
	}
	accounts, err := NewAccounts(database, "local-single")
	if err != nil {
		database.Close()
		return nil, err
	}
	api := NewInactiveAPI(database, accounts, version)
	api.plugins = plugins.NewPortable(filepath.Join(files, "plugins"))
	jar, _ := cookiejar.New(nil)
	api.mobile = &mobileState{allowed: allowed, jar: jar, legacy: filepath.Join(files, "data"), claims: make(map[string]store.MailEntry)}
	instance := &MobileServer{api: api}
	if err = accounts.ResumeSaved(); err != nil {
		instance.Close()
		return nil, err
	}
	saved, err := database.RestorableAccounts(accounts.context)
	if err != nil {
		instance.Close()
		return nil, err
	}
	if len(saved) == 1 && accounts.Runtime(saved[0]) != nil {
		raw, err := database.ReadSecret(accounts.context, saved[0].Account, "mobile-session")
		if err == nil {
			if session, err := database.Session(accounts.context, string(raw)); err == nil && session.Account == saved[0].Account && session.Generation == saved[0].Generation {
				jar.SetCookies(&url.URL{Scheme: "http", Host: "127.0.0.1", Path: "/"}, []*http.Cookie{{Name: sessionCookie, Value: string(raw), Path: "/"}})
			}
		}
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		instance.Close()
		return nil, err
	}
	router := http.NewServeMux()
	api.Register(router)
	router.HandleFunc("GET /api/mobile/background-state", api.mobileBackground)
	router.HandleFunc("GET /api/mobile/notifications", api.mobileNotifications)
	router.HandleFunc("POST /api/mobile/notifications/{id}/ack", api.mobileAck)
	instance.Port = listener.Addr().(*net.TCPAddr).Port
	instance.server = &http.Server{Handler: api.mobileBoundary(token, api.Boundary(router)), ReadHeaderTimeout: 5 * time.Second, IdleTimeout: time.Minute, MaxHeaderBytes: 32768}
	api.StartBackgroundWork()
	go instance.server.Serve(listener)
	return instance, nil
}

func (s *MobileServer) Close() {
	if s.server != nil {
		s.server.Close()
	}
	s.api.accounts.Close()
	s.api.database.Close()
}

// Native requests share one private session. Cookies never cross the WebView bridge.
type mobileResponse struct {
	http.ResponseWriter
	api    *API
	target *url.URL
}

func (w *mobileResponse) WriteHeader(status int) {
	cookies := (&http.Response{Header: w.Header()}).Cookies()
	w.Header().Del("Set-Cookie")
	for _, cookie := range cookies {
		if cookie.Name != sessionCookie || cookie.Value == "" {
			continue
		}
		ctx := w.api.accounts.context
		if session, err := w.api.database.Session(ctx, cookie.Value); err == nil {
			if err := w.api.database.SaveSecretForSession(ctx, session, "mobile-session", []byte(cookie.Value)); err != nil {
				slog.Warn("mobile session persistence failed")
			}
			w.api.importMobileDocuments(ctx, session)
		}
	}
	w.api.mobile.jar.SetCookies(w.target, cookies)
	w.ResponseWriter.WriteHeader(status)
}

func (api *API) importMobileDocuments(ctx context.Context, session store.Session) {
	// Import a verified account once. Later logins must respect edits and deletions.
	marker := fmt.Sprintf("mobile-import-v1-%x", sha256.Sum256([]byte(session.Account)))
	if _, err := api.database.SiteSetting(ctx, marker); !errors.Is(err, store.ErrMissing) {
		return
	}
	source := api.mobile.legacy
	preview, err := ImportLegacy(ctx, api.database, source, session.Account, "")
	if err == nil && len(preview.Items) > 0 {
		_, err = ImportLegacy(ctx, api.database, source, session.Account, preview.Digest)
	}
	if err == nil {
		err = api.database.InitializeSetting(ctx, marker, []byte("done"))
	}
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		slog.Warn("mobile legacy documents preserved", "stage", "import")
	}
}

func (api *API) mobileBoundary(token string, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if subtle.ConstantTimeCompare([]byte(token), []byte(r.Header.Get("X-NEU-Mobile-Token"))) != 1 {
			writeJSON(w, 403, map[string]string{"detail": "本地请求验证失败"})
			return
		}
		r.Header.Del("X-NEU-Mobile-Token")
		r.Header.Del("Cookie")
		target := &url.URL{Scheme: "http", Host: "127.0.0.1", Path: r.URL.Path}
		for _, c := range api.mobile.jar.Cookies(target) {
			r.AddCookie(c)
		}
		next.ServeHTTP(&mobileResponse{w, api, target}, r)
	})
}

func (api *API) backgroundAllowed() bool { return api.mobile == nil || api.mobile.allowed() }

type mobileTaskKey struct{}

func (api *API) mobileBackground(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	tracking, selection, pending := false, false, false
	if session, err := api.session(r); err == nil {
		config, _, err := api.readGradeTrackingConfig(ctx, session)
		if err != nil {
			api.documentError(w, err)
			return
		}
		tracking = config.Enabled
		tasks, err := api.database.ListDocuments(ctx, session, jwxkAutomationTaskNamespace)
		if err != nil {
			api.documentError(w, err)
			return
		}
		checked := map[[3]string]bool{}
		for _, doc := range tasks {
			var task academic.JWXKAutomationTask
			if json.Unmarshal(doc.Payload, &task) != nil {
				continue
			}
			if task.Desired == "running" {
				selection = true
				break
			}
			scope := [3]string{task.Batch, task.Term, taskSelectionMode(task.Type)}
			if roundReportParticipant(task) && !checked[scope] {
				checked[scope] = true
				round, _, key, err := api.pendingRoundReport(ctx, session, task.Batch)
				if err != nil {
					api.documentError(w, err)
					return
				}
				if key != "" && round.matchesTask(task) {
					selection = true
					break
				}
			}
		}
		if !selection {
			batches, err := api.pinnedRounds(ctx, session)
			if err != nil {
				api.documentError(w, err)
				return
			}
			for _, batch := range batches {
				_, active, err := api.pinnedWatch(ctx, session, batch)
				if err != nil {
					api.documentError(w, err)
					return
				}
				round, _, key, err := api.pendingRoundReport(ctx, session, batch)
				if err != nil {
					api.documentError(w, err)
					return
				}
				if active || key != "" && round.mode == "04" {
					selection = true
					break
				}
			}
		}
		for _, source := range []string{"grade_tracking", "course_selection"} {
			count, err := api.database.PendingMailCount(ctx, session, source)
			if err != nil {
				api.documentError(w, err)
				return
			}
			pending = pending || count > 0
		}
	}
	writeJSON(w, 200, map[string]any{"required": tracking || selection || pending, "reasons": map[string]bool{"grade_tracking": tracking, "course_selection": selection}})
}

func (api *API) mobileNotifications(w http.ResponseWriter, r *http.Request) {
	items := []map[string]any{}
	limit := 50
	if value := r.URL.Query().Get("limit"); value != "" {
		limit, _ = strconv.Atoi(value)
	}
	if limit < 1 || limit > 100 {
		writeJSON(w, 422, map[string]string{"detail": "通知数量无效"})
		return
	}
	ctx := r.Context()
	session, err := api.session(r)
	if err == nil && api.backgroundAllowed() {
		api.mobile.mu.Lock()
		defer api.mobile.mu.Unlock()
		for id, entry := range api.mobile.claims {
			if entry.Session != session {
				delete(api.mobile.claims, id)
			}
		}
		for range limit {
			entry, err := api.database.ClaimMail(ctx, session, time.Now())
			if errors.Is(err, store.ErrMissing) {
				break
			}
			if err != nil {
				api.documentError(w, err)
				return
			}
			var message notifications.MailMessage
			if err := json.Unmarshal(entry.Payload, &message); err != nil {
				api.database.DiscardMail(ctx, session, entry.Source, entry.Dedupe)
				continue
			}
			valid, err := api.mailEntryValid(ctx, entry, &message)
			if err != nil {
				api.documentError(w, err)
				return
			}
			if !valid || (entry.Source != "grade_tracking" && entry.Source != "course_selection") {
				api.database.DiscardMail(ctx, session, entry.Source, entry.Dedupe)
				delete(api.mobile.claims, entry.ID)
				continue
			}
			route := "/course-selection"
			if entry.Source == "grade_tracking" {
				route = "/scores"
			}
			if message.Context["event"] == "auth" {
				route = "/login"
			}
			body := strings.SplitN(message.Body, "\n\n", 2)[0]
			if runes := []rune(body); len(runes) > 240 {
				body = string(runes[:239]) + "…"
			}
			items = append(items, map[string]any{"id": entry.ID, "source": entry.Source, "title": message.Subject, "body": body, "route": route, "template_metadata": map[string]string{"notification_summary": body}})
			api.mobile.claims[entry.ID] = entry
		}
	}
	writeJSON(w, 200, map[string]any{"notifications": items})
}

func (api *API) mobileAck(w http.ResponseWriter, r *http.Request) {
	api.mobile.mu.Lock()
	defer api.mobile.mu.Unlock()
	entry, ok := api.mobile.claims[r.PathValue("id")]
	session, err := api.session(r)
	if !ok || err != nil || session != entry.Session || api.database.FinishMail(r.Context(), entry, true, "", time.Now()) != nil {
		writeJSON(w, 404, map[string]string{"detail": "通知不存在或已处理"})
		return
	}
	delete(api.mobile.claims, entry.ID)
	writeJSON(w, 200, map[string]bool{"success": true})
}
