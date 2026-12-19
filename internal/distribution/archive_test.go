package distribution

import (
	"archive/tar"
	"archive/zip"
	"compress/gzip"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestManifestMatchesTargetVersion(t *testing.T) {
	const version = "2.5.10"
	asset := Asset{Name: Prefix(version, "linux") + ".tar.gz", Size: 42, SHA256: strings.Repeat("a", 64)}
	m := Manifest{Schema: 1, Version: version, Runtime: "go-web", Assets: map[string]Asset{"linux-amd64": asset}}
	raw, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = Parse(raw, version, "linux"); err != nil {
		t.Fatal(err)
	}
	if _, err = Parse(raw, "2.5.9", "linux"); err == nil {
		t.Fatal("accepted different version")
	}
	if _, err = Parse(raw, version, "windows"); err == nil {
		t.Fatal("accepted missing platform")
	}
	for _, invalid := range []Asset{
		{Name: "other.tar.gz", Size: asset.Size, SHA256: asset.SHA256},
		{Name: asset.Name, Size: MaxSize + 1, SHA256: asset.SHA256},
		{Name: asset.Name, Size: asset.Size, SHA256: "invalid"},
	} {
		m.Assets["linux-amd64"] = invalid
		raw, _ = json.Marshal(m)
		if _, err = Parse(raw, "", "linux"); err == nil {
			t.Errorf("accepted %+v", invalid)
		}
	}
	for _, v := range []string{"1", "1.2", "v1.2.3", "../1.2.3", "1.2.03"} {
		if Version(v) {
			t.Errorf("accepted %q", v)
		}
	}
}

func TestSensitiveFilesExcluded(t *testing.T) {
	for _, name := range []string{"../outside", "file:stream", "a\\b", "data/one", "root/.env.local", "cache.db-wal", "toolbox.db-shm", "vault.key", "test.py", "a.whl", "frontend/a.map", "config.json", "research_training_favorites.json", "session.pkl"} {
		if SafeName(name) {
			t.Errorf("accepted %q", name)
		}
	}
}

func TestExtractLinux(t *testing.T) {
	const version = "2.5.10"
	prefix := Prefix(version, "linux") + "/"
	for _, tc := range []struct {
		name, extra string
		kind        byte
		ok          bool
	}{
		{"valid", "install.sh", tar.TypeReg, true},
		{"outside", "../other", tar.TypeReg, false},
		{"duplicate", "toolbox", tar.TypeReg, false},
		{"case-collision", "version", tar.TypeReg, false},
		{"link", "link", tar.TypeSymlink, false},
		{"private", "data-go/private", tar.TypeReg, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			file := filepath.Join(root, "release.tar.gz")
			f, err := os.Create(file)
			if err != nil {
				t.Fatal(err)
			}
			gz := gzip.NewWriter(f)
			tw := tar.NewWriter(gz)
			add := func(name, content string, kind byte) {
				t.Helper()
				if err := tw.WriteHeader(&tar.Header{Name: prefix + name, Typeflag: kind, Size: int64(len(content)), Mode: 0777}); err != nil {
					t.Fatal(err)
				}
				if content != "" {
					if _, err := tw.Write([]byte(content)); err != nil {
						t.Fatal(err)
					}
				}
			}
			add("VERSION", version+"\n", tar.TypeReg)
			add("toolbox", "program", tar.TypeReg)
			add("frontend/build/index.html", "document", tar.TypeReg)
			add(tc.extra, "", tc.kind)
			if err = tw.Close(); err != nil {
				t.Fatal(err)
			}
			if err = gz.Close(); err != nil {
				t.Fatal(err)
			}
			if err = f.Close(); err != nil {
				t.Fatal(err)
			}
			dir, err := Extract(file, root, "linux", version)
			if (err == nil) != tc.ok {
				t.Fatalf("unexpected result %v", err)
			}
			if !tc.ok {
				return
			}
			content, err := os.ReadFile(filepath.Join(dir, "toolbox"))
			if err != nil || string(content) != "program" {
				t.Fatal(err, string(content))
			}
			if _, err = Extract(file, root, "linux", version); err == nil {
				t.Fatal("overwrote existing release")
			}
		})
	}
}

func TestWindowsVersionMismatch(t *testing.T) {
	root := t.TempDir()
	name := filepath.Join(root, "release.zip")
	file, err := os.Create(name)
	if err != nil {
		t.Fatal(err)
	}
	z := zip.NewWriter(file)
	for key, body := range map[string]string{"VERSION": "2.5.8\n", "toolbox.exe": "MZ", "frontend/build/index.html": "index"} {
		entry, err := z.Create(Prefix("2.5.9", "windows") + "/" + key)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = entry.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	if err = z.Close(); err != nil {
		t.Fatal(err)
	}
	if err = file.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err = Extract(name, root, "windows", "2.5.9"); err == nil {
		t.Fatal("accepted incorrect VERSION")
	}
}
