package main

import (
	"os"
	"runtime"
	"strings"
	"testing"

	"golang.org/x/sys/unix"
)

func TestReadUpdateRequest(t *testing.T) {
	const request = `{"id":"0123456789abcdef0123456789abcdef","version":"2.5.10"}`
	padded := request + strings.Repeat(" ", 255-len(request))
	result, err := readRequest(strings.NewReader(padded + "\n"))
	if err != nil || result["version"] != "2.5.10" {
		t.Fatal(result, err)
	}
	for _, input := range []string{request, padded + " \n", strings.Replace(request, "2.5.10", "../2", 1) + "\n", strings.Replace(request, "abcdef", "?", 1) + "\n", strings.TrimSuffix(request, "}") + `,"path":"/tmp"}` + "\n"} {
		if _, err := readRequest(strings.NewReader(input)); err == nil {
			t.Errorf("accepted %q", input)
		}
	}
}

func TestMaintenanceState(t *testing.T) {
	valid := []byte(`{"pending":null,"activate":"txn-123","previous":"txn-123"}`)
	if s, err := decodeState(valid); err != nil || s["activate"] == nil {
		t.Fatal(s, err)
	}
	for _, raw := range []string{"null", `{"previous":"../other"}`, `{"pending":"txn-a","activate":"txn-b"}`} {
		if _, err := decodeState([]byte(raw)); err == nil {
			t.Errorf("accepted %s", raw)
		}
	}
}

func TestMirrorURL(t *testing.T) {
	if u, err := mirrorURL("https://mirror.test/get"); err != nil || u.Host != "mirror.test" {
		t.Fatal(u, err)
	}
	for _, invalid := range []string{"http://example.test", "https://user@example.test", "https://example.test:80", "https://example.test/a?b", "https://example.test/a b", "https://example.test/a\tb"} {
		if _, err := mirrorURL(invalid); err == nil {
			t.Errorf("accepted %q", invalid)
		}
	}
}

func TestProgramPermissionsUnderPrivateUmask(t *testing.T) {
	if runtime.GOARCH != "amd64" {
		t.Skip("installer requires amd64")
	}
	dir := t.TempDir()
	mask := unix.Umask(0077)
	defer unix.Umask(mask)
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	if err = copyRegular(executable, dir+"/toolbox", 512<<20, 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.Mkdir(dir+"/frontend", 0700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"install.sh", "frontend/index.html"} {
		if err = os.WriteFile(dir+"/"+name, []byte("test"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err = prepareProgram(dir); err != nil {
		t.Fatal(err)
	}
	for path, mode := range map[string]os.FileMode{"": 0755, "/toolbox": 0755, "/frontend": 0755, "/frontend/index.html": 0644, "/install.sh": 0755} {
		info, err := os.Stat(dir + path)
		if err != nil || info.Mode().Perm() != mode {
			t.Errorf("%q: %v %v", path, info, err)
		}
	}
	if err = os.WriteFile(dir+"/toolbox", []byte("bad"), 0600); err != nil {
		t.Fatal(err)
	}
	if prepareProgram(dir) == nil {
		t.Fatal("accepted invalid binary")
	}
}

func TestLegacySnapshotIsolation(t *testing.T) {
	source := t.TempDir()
	stage := t.TempDir()
	for _, name := range []string{"config.json", "session.json", "system_mail_config.json"} {
		if err := os.WriteFile(source+"/"+name, []byte("{}"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := snapshot(source, stage, "20990001", "", false); err != nil {
		t.Fatal(err)
	}
	if !exists(stage+"/config.json") || exists(stage+"/session.json") || exists(stage+"/system_mail_config.json") {
		t.Fatal("unexpected file selection")
	}
	if err := os.Symlink(stage, source+"/成绩"); err != nil {
		t.Fatal(err)
	}
	if snapshot(source, t.TempDir(), "20990001", "", false) == nil {
		t.Fatal("followed symlink")
	}
}
