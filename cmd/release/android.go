package main

import (
	"archive/zip"
	"bytes"
	"debug/elf"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/distribution"
)

func sdkTool(tool string, args ...string) (string, error) {
	sdk := os.Getenv("ANDROID_HOME")
	if sdk == "" {
		sdk = os.Getenv("ANDROID_SDK_ROOT")
	}
	candidates, err := filepath.Glob(filepath.Join(sdk, "build-tools", "*", tool+"*"))
	if err != nil {
		return "", err
	}
	for i := len(candidates) - 1; i >= 0; i-- {
		p := candidates[i]
		if base := filepath.Base(p); base == tool || base == tool+".exe" || base == tool+".bat" {
			out, err := exec.Command(p, args...).CombinedOutput()
			if err != nil {
				return "", fmt.Errorf("%s: %w %s", tool, err, out)
			}
			return string(out), nil
		}
	}
	return "", fmt.Errorf("missing Android SDK tool %s", tool)
}

func nativeLibrary(raw []byte, abi string, backend bool) error {
	f, err := elf.NewFile(bytes.NewReader(raw))
	if err != nil {
		return err
	}
	defer f.Close()
	machine := map[string]elf.Machine{"arm64-v8a": elf.EM_AARCH64, "x86_64": elf.EM_X86_64}[abi]
	if f.Class != elf.ELFCLASS64 || f.Data != elf.ELFDATA2LSB || f.Machine != machine || machine == 0 {
		return errors.New("unexpected ELF architecture")
	}
	loads := 0
	for _, p := range f.Progs {
		if p.Type == elf.PT_LOAD {
			loads++
			if p.Align < 16384 || p.Align&(p.Align-1) != 0 || p.Vaddr%p.Align != p.Off%p.Align {
				return errors.New("not aligned to 16 KiB")
			}
		}
	}
	if loads == 0 {
		return errors.New("no loadable segments")
	}
	if backend {
		symbols, err := f.DynamicSymbols()
		if err != nil {
			return err
		}
		for _, s := range symbols {
			if s.Name == "Java_io_github_rekayoo_neujwxt_local_LocalBackendService_startBackend" {
				return nil
			}
		}
		return errors.New("missing Go JNI entry point")
	}
	return nil
}

func checkAPK(file, kind, version, code, abi string, debug bool) (string, error) {
	badging, err := sdkTool("aapt", "dump", "badging", file)
	if err != nil {
		return "", err
	}
	id := "io.github.rekayoo.neujwxt." + kind
	if abi == "x86_64" {
		id += ".test"
		version += "-x86-test"
	}
	if debug {
		id += ".debug"
	}
	packageInfo := fmt.Sprintf("package: name='%s' versionCode='%s' versionName='%s'", id, code, version)
	if !strings.Contains(badging, packageInfo) || !strings.Contains(badging, "sdkVersion:'24'") || strings.Contains(badging, "application-debuggable") != debug {
		return "", fmt.Errorf("wrong package metadata for %s", file)
	}
	z, err := zip.OpenReader(file)
	if err != nil {
		return "", err
	}
	defer z.Close()
	seen := map[string]bool{}
	backend := "lib/" + abi + "/libneutoolbox.so"
	for _, entry := range z.File {
		name := entry.Name
		if !distribution.SafeName(strings.TrimSuffix(name, "/")) || seen[name] || strings.Contains(name, "chaquopy") || strings.Contains(name, "libpython") || strings.HasSuffix(name, ".zip") {
			return "", fmt.Errorf("forbidden APK member %s", name)
		}
		seen[name] = true
		if strings.HasSuffix(name, ".so") {
			if !strings.HasPrefix(name, "lib/"+abi+"/") || entry.UncompressedSize64 > 128<<20 {
				return "", fmt.Errorf("unexpected library %s", name)
			}
			f, err := entry.Open()
			if err != nil {
				return "", err
			}
			raw, err := io.ReadAll(f)
			f.Close()
			if err != nil {
				return "", err
			}
			if err = nativeLibrary(raw, abi, name == backend); err != nil {
				return "", fmt.Errorf("%s: %w", name, err)
			}
		}
	}
	if seen[backend] != (kind == "local") || !seen["assets/index.html"] || !seen["assets/licenses/LICENSE"] || !seen["assets/licenses/THIRD_PARTY_NOTICE.md"] {
		return "", fmt.Errorf("missing or unexpected payload in %s", file)
	}
	if _, err = sdkTool("zipalign", "-c", "-P", "16", "4", file); err != nil {
		return "", err
	}
	signature, err := sdkTool("apksigner", "verify", "--verbose", "--print-certs", file)
	if err != nil {
		return "", err
	}
	match := regexp.MustCompile(`(?i)certificate SHA-256 digest:\s*([0-9a-f]{64})`).FindStringSubmatch(signature)
	if match == nil {
		return "", errors.New("no signing certificate")
	}
	return match[1], nil
}

func android(args []string) error {
	f := flag.NewFlagSet("android", flag.ContinueOnError)
	version := f.String("version", "", "version name")
	code := f.String("version-code", "", "Android version code")
	abi := f.String("abi", "arm64-v8a", "native ABI")
	debug := f.Bool("debug", false, "verify debug builds")
	if err := f.Parse(args); err != nil {
		return err
	}
	if f.NArg() != 2 {
		return errors.New("specify client and local APKs")
	}
	client, err := checkAPK(f.Arg(0), "client", *version, *code, *abi, *debug)
	if err != nil {
		return err
	}
	local, err := checkAPK(f.Arg(1), "local", *version, *code, *abi, *debug)
	if err != nil {
		return err
	}
	if client != local {
		return errors.New("signing certificate mismatch")
	}
	fmt.Println("Verified Android packages", *abi)
	return nil
}
