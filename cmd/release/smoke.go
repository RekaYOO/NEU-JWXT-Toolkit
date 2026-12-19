package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/store"
)

type smoke struct{ binary, root, version, mode, dir, access string }

func (s smoke) command(ctx context.Context, args ...string) *exec.Cmd {
	c := exec.CommandContext(ctx, s.binary, args...)
	c.Dir = s.root
	for _, env := range os.Environ() {
		if !strings.HasPrefix(strings.ToUpper(env), "NEU_JWXT_") {
			c.Env = append(c.Env, env)
		}
	}
	c.Env = append(c.Env, "NEU_JWXT_DATA_DIR="+s.dir)
	if s.mode != "local-single" {
		c.Env = append(c.Env, "NEU_JWXT_PUBLIC_ORIGIN=https://toolbox.example.invalid", "NEU_JWXT_ACCESS_PASSWORD="+s.access)
	}
	return c
}

func (s smoke) run(password string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	cmd := s.command(ctx, args...)
	if password != "" {
		cmd.Env = append(cmd.Env, "NEU_JWXT_BACKUP_PASSWORD="+password)
	}
	out, err := cmd.Output()
	return strings.TrimSpace(string(out)), err
}

func smokeBundle(bundle, root, version string) error {
	program := filepath.Join(bundle, "toolbox")
	if runtime.GOOS == "windows" {
		program += ".exe"
	}
	s := smoke{binary: program, root: root, version: version, mode: "local-single", dir: root + "/local"}
	if v, err := s.run("", "--version"); err != nil || v != version {
		return errors.New("version check failed")
	}
	if _, err := os.Stat(s.dir); !os.IsNotExist(err) {
		return errors.New("version command modified data")
	}
	if err := s.cycle("", ""); err != nil {
		return err
	}
	password, archive, restored := rand.Text(), root+"/test.age", root+"/restored"
	if _, err := s.run(password, "backup", "--data", s.dir, "--file", archive); err != nil {
		return fmt.Errorf("backup: %w", err)
	}
	if _, err := s.run(password, "restore", "--data", restored, "--file", archive); err != nil {
		return fmt.Errorf("restore: %w", err)
	}
	raw, err := os.ReadFile(archive)
	if err != nil || len(raw) < 10 {
		return errors.New("invalid backup")
	}
	raw[len(raw)-1] ^= 1
	if err = os.WriteFile(archive+".bad", raw, 0600); err != nil {
		return err
	}
	for _, trial := range [][3]string{{password, restored, archive}, {rand.Text(), root + "/wrong", archive}, {password, root + "/damaged", archive + ".bad"}} {
		if _, err := s.run(trial[0], "restore", "--data", trial[1], "--file", trial[2]); err == nil {
			return errors.New("invalid restore accepted")
		}
	}
	s.dir = restored
	if err = s.migrationChecks(); err != nil {
		return err
	}
	if err = s.cycle("", ""); err != nil {
		return err
	}
	for _, mode := range []string{"remote-single", "remote-multi"} {
		s.mode = mode
		s.dir = root + "/" + mode
		s.access = "short"
		if _, err = s.run("", "--init-only", "--mode", mode); err == nil {
			return errors.New("weak access password accepted")
		}
		access := rand.Text()
		s.access = access
		if err = s.cycle(access, ""); err != nil {
			return err
		}
		db, err := store.Open(s.dir)
		if err != nil {
			return err
		}
		ctx := context.Background()
		if err = db.AddAccount(ctx, "20990002"); err != nil {
			db.Close()
			return err
		}
		token, err := db.CreateSession(ctx, "20990002", time.Hour)
		db.Close()
		if err != nil {
			return err
		}
		s.access = ""
		for _, other := range []string{"remote-single", "remote-multi", "local-single"} {
			if mode != other {
				if _, err = s.run("", "--init-only", "--mode", other); err == nil {
					return errors.New("deployment mismatch accepted")
				}
			}
		}
		if err = s.cycle(access, token); err != nil {
			return err
		}
	}
	return nil
}

func (s smoke) migrationChecks() error {
	for _, schema := range []int{7, 10} {
		fixture := s
		fixture.dir = fmt.Sprintf("%s/upgrade-%d", s.root, schema)
		if err := os.CopyFS(fixture.dir, os.DirFS(s.dir)); err != nil {
			return err
		}
		db, err := sql.Open("sqlite", fixture.dir+"/toolbox.db")
		if err != nil {
			return err
		}
		if _, err = db.Exec(fmt.Sprintf("DROP TABLE diagnostic_logs; PRAGMA user_version=%d", schema)); err != nil {
			db.Close()
			return err
		}
		db.Close()
		if schema == 10 {
			if err = os.WriteFile(fixture.dir+"/vault.key", []byte("incomplete"), 0600); err != nil {
				return err
			}
		}
		if _, err = fixture.run("", "--init-only", "--data", fixture.dir); err == nil {
			return errors.New("unsafe migration accepted")
		}
		db, err = sql.Open("sqlite", fixture.dir+"/toolbox.db")
		if err != nil {
			return err
		}
		var current, count int
		err = db.QueryRow("SELECT user_version,(SELECT count(*) FROM sqlite_master WHERE name='diagnostic_logs') FROM pragma_user_version").Scan(&current, &count)
		db.Close()
		if err != nil || current != schema || count != 0 {
			return errors.New("partial migration")
		}
		if schema == 10 {
			key, err := os.ReadFile(s.dir + "/vault.key")
			if err != nil {
				return err
			}
			if err = os.WriteFile(fixture.dir+"/vault.key", key, 0600); err != nil {
				return err
			}
			if _, err = fixture.run("", "--init-only", "--data", fixture.dir); err != nil {
				return fmt.Errorf("migration retry: %w", err)
			}
		}
	}
	db, err := store.Open(s.dir)
	if err != nil {
		return err
	}
	err = db.AddAccount(context.Background(), "20990001")
	db.Close()
	if err != nil {
		return err
	}
	source := s.root + "/legacy"
	if err = os.MkdirAll(source+"/成绩", 0700); err != nil {
		return err
	}
	if err = os.WriteFile(source+"/成绩/fixture.json", []byte(`{"courses":[],"export_info":{"exported_by":"20990001"}}`), 0600); err != nil {
		return err
	}
	args := []string{"import-legacy", "--source", source, "--data", s.dir, "--account", "20990001"}
	for i, expected := range []int{0, 1, 0} {
		out, err := s.run("", args...)
		var report struct {
			Digest  string
			Applied int
		}
		if err != nil || json.Unmarshal([]byte(out), &report) != nil || report.Applied != expected || len(report.Digest) != 64 {
			return fmt.Errorf("legacy import step %d failed", i)
		}
		if i == 0 {
			args = append(args, "--apply-digest", report.Digest)
		}
	}
	return nil
}

func (s smoke) cycle(access, school string) error {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return err
	}
	addr := listener.Addr().String()
	listener.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	cmd := s.command(ctx, "--listen", addr, "--mode", s.mode, "--tray=false", "--open-browser=false")
	if err = cmd.Start(); err != nil {
		return err
	}
	defer func() {
		if cmd.ProcessState == nil {
			cmd.Process.Kill()
			cmd.Wait()
		}
	}()
	client := &http.Client{Timeout: 4 * time.Second, Transport: &http.Transport{}}
	defer client.CloseIdleConnections()
	base := "http://" + addr
	var health map[string]any
	for until := time.Now().Add(20 * time.Second); time.Now().Before(until); time.Sleep(100 * time.Millisecond) {
		res, err := client.Get(base + "/api/health")
		if err != nil {
			continue
		}
		err = json.NewDecoder(res.Body).Decode(&health)
		res.Body.Close()
		if err != nil {
			return err
		}
		break
	}
	if health["backend"] != "go" || health["version"] != s.version || health["mobile_api_version"] != float64(1) || health["deployment_mode"] != s.mode {
		return fmt.Errorf("%s health check failed", s.mode)
	}
	request := func(path, method, payload, cookie string, want int) (*http.Response, []byte, error) {
		req, err := http.NewRequest(method, base+path, strings.NewReader(payload))
		if err != nil {
			return nil, nil, err
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Cookie", cookie)
		if path == "/api/runtime/shutdown" {
			token, _ := health["shutdown_token"].(string)
			if len(token) != 64 {
				return nil, nil, errors.New("no shutdown token")
			}
			req.Header.Set("X-NEU-Shutdown-Token", token)
			req.Header.Set("Origin", base)
		}
		res, err := client.Do(req)
		if err != nil {
			return nil, nil, err
		}
		defer res.Body.Close()
		if res.StatusCode != want {
			return nil, nil, fmt.Errorf("%s %s expected %d, received %d", s.mode, path, want, res.StatusCode)
		}
		raw, err := io.ReadAll(res.Body)
		return res, raw, err
	}
	if _, raw, err := request("/", "GET", "", "", 200); err != nil || !bytes.Contains(raw, []byte(`id="root"`)) {
		return errors.New("missing web client")
	}
	if access == "" {
		if _, _, err = request("/api/runtime/shutdown", "POST", "", "", 200); err != nil {
			return err
		}
		return cmd.Wait()
	}
	if health["shutdown_token"] != nil {
		return errors.New("remote shutdown token exposed")
	}
	if _, raw, err := request("/api/admin/accounts", "GET", "", "", 401); err != nil || !bytes.Contains(raw, []byte("ACCESS_REQUIRED")) {
		return errors.New("missing site protection")
	}
	body, _ := json.Marshal(map[string]string{"password": access})
	res, _, err := request("/api/access/login", "POST", string(body), "", 200)
	if err != nil {
		return err
	}
	cookies := res.Cookies()
	if len(cookies) != 1 {
		return errors.New("invalid login cookies")
	}
	c := cookies[0]
	if c.Name != "neu_jwxt_access" || !c.Secure || !c.HttpOnly || c.SameSite != http.SameSiteLaxMode || c.Path != "/" || c.Domain != "" || c.MaxAge != 7*24*3600 {
		return errors.New("unexpected cookie policy")
	}
	cookie := c.Name + "=" + c.Value
	if _, raw, err := request("/api/admin/accounts", "GET", "", cookie, 401); err != nil || !bytes.Contains(raw, []byte("ADMIN_REQUIRED")) {
		return errors.New("missing admin protection")
	}
	if school != "" {
		cookie += "; neu_toolbox_session=" + school
		if _, _, err = request("/api/admin/accounts", "GET", "", cookie, 200); err != nil {
			return err
		}
		if s.mode == "remote-single" {
			if _, _, err = request("/api/admin/accounts", "POST", `{"account":"20990001"}`, cookie, 409); err != nil {
				return err
			}
		}
		if _, _, err = request("/api/logout", "POST", "", cookie, 200); err != nil {
			return err
		}
		if _, _, err = request("/api/admin/accounts", "GET", "", cookie, 401); err != nil {
			return err
		}
	}
	return nil
}
