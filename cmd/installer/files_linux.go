package main

import (
	"crypto/sha256"
	"debug/elf"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"

	"golang.org/x/sys/unix"
)

// Normalize both freshly extracted and restored programs before switching to the service account.
func prepareProgram(dir string) error {
	if err := filepath.WalkDir(dir, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if !entry.IsDir() && !entry.Type().IsRegular() {
			return errors.New("程序包包含特殊文件")
		}
		mode := fs.FileMode(0644)
		if entry.IsDir() || path == dir+"/toolbox" || path == dir+"/install.sh" {
			mode = 0755
		}
		return os.Chmod(path, mode)
	}); err != nil {
		return err
	}
	binary, err := elf.Open(dir + "/toolbox")
	if err != nil {
		return err
	}
	defer binary.Close()
	if binary.Machine != elf.EM_X86_64 || binary.Class != elf.ELFCLASS64 || (binary.Type != elf.ET_EXEC && binary.Type != elf.ET_DYN) {
		return errors.New("需要 Linux amd64 可执行文件")
	}
	return nil
}

func syncPath(name string) error {
	f, err := os.Open(name)
	if err != nil {
		return err
	}
	defer f.Close()
	return f.Sync()
}

func move(from, to string) error {
	if err := unix.Renameat2(unix.AT_FDCWD, from, unix.AT_FDCWD, to, unix.RENAME_NOREPLACE); err != nil {
		return err
	}
	return errors.Join(syncPath(filepath.Dir(from)), syncPath(filepath.Dir(to)))
}

func exclusive(path string, raw []byte, mode fs.FileMode) error {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, mode)
	if err != nil {
		return err
	}
	_, err = f.Write(raw)
	return errors.Join(err, f.Chmod(mode), f.Sync(), f.Close())
}

func atomicWrite(path string, raw []byte, mode fs.FileMode) error {
	tmp := path + "." + secret()
	defer os.Remove(tmp)
	if err := exclusive(tmp, raw, mode); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		return err
	}
	return syncPath(filepath.Dir(path))
}

func owner() (int, int, error) {
	u, err := user.Lookup(service)
	if err != nil {
		return 0, 0, err
	}
	uid, e1 := strconv.Atoi(u.Uid)
	gid, e2 := strconv.Atoi(u.Gid)
	if uid <= 0 || gid <= 0 || e1 != nil || e2 != nil {
		return 0, 0, errors.New("服务用户无效")
	}
	return uid, gid, nil
}

func copyRegular(from, to string, limit int64, perm fs.FileMode) error {
	src, err := os.OpenFile(from, os.O_RDONLY|unix.O_NONBLOCK|unix.O_NOFOLLOW, 0)
	if err != nil {
		return err
	}
	defer src.Close()
	return copyFile(src, to, limit, perm)
}

func copyFile(src *os.File, to string, limit int64, perm fs.FileMode) error {
	info, err := src.Stat()
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || info.Sys().(*syscall.Stat_t).Nlink != 1 || info.Size() > limit || filepath.Base(src.Name()) == "vault.key" && info.Size() != 32 {
		return errors.New("文件类型或大小无效")
	}
	dst, err := os.OpenFile(to, os.O_CREATE|os.O_EXCL|os.O_WRONLY, perm)
	if err != nil {
		return err
	}
	count, err := io.Copy(dst, io.LimitReader(src, info.Size()+1))
	if count != info.Size() {
		err = errors.New("文件在复制期间已变化")
	}
	return errors.Join(err, dst.Chmod(perm), dst.Sync(), dst.Close())
}

func copyDatabase(from, to string, asService bool) error {
	uid, gid, err := owner()
	if err != nil {
		return err
	}
	for i, name := range []string{"toolbox.db", "vault.key", "toolbox.db-wal", "toolbox.db-journal"} {
		tmp := to + "/.stage-" + secret()
		defer os.Remove(tmp)
		err := copyRegular(from+"/"+name, tmp, 1<<42, 0600)
		if i >= 2 && os.IsNotExist(err) {
			if err = os.Remove(to + "/" + name); err != nil && !os.IsNotExist(err) {
				return err
			}
			continue
		}
		if err != nil {
			return err
		}
		if asService {
			if err = os.Chown(tmp, uid, gid); err != nil {
				return err
			}
			if err = syncPath(tmp); err != nil {
				return err
			}
		}
		if err = os.Rename(tmp, to+"/"+name); err != nil {
			return err
		}
	}
	if err = os.Remove(to + "/toolbox.db-shm"); err != nil && !os.IsNotExist(err) {
		return err
	}
	return syncPath(to)
}

func migrate(args []string) error {
	f := flag.NewFlagSet("migrate-legacy", flag.ContinueOnError)
	account := f.String("account", "", "目标账号")
	source := f.String("source", "/var/lib/neu-jwxt-toolkit", "旧版目录")
	destination := f.String("data", data, "目标目录")
	terms := f.String("terms", "", "学期代码列表")
	shared := f.Bool("shared-settings", false, "指定共享设置归属")
	digest := f.String("apply-digest", "", "预览摘要")
	if err := f.Parse(args); err != nil {
		if err == flag.ErrHelp {
			return nil
		}
		return err
	}
	if f.NArg() != 0 || *account == "" || *shared && *terms != "" {
		return errors.New("请检查账号和学期参数")
	}
	canonical := func(path string) (string, error) {
		absolute, err := filepath.Abs(path)
		if err != nil {
			return "", err
		}
		return filepath.EvalSymlinks(absolute)
	}
	src, err := canonical(*source)
	if err != nil {
		return err
	}
	dst, err := canonical(*destination)
	if err != nil {
		return err
	}
	if strings.HasPrefix(src+"/", dst+"/") || strings.HasPrefix(dst+"/", src+"/") || exists(src+"/toolbox.db") {
		return errors.New("旧资料和新数据库必须位于独立目录")
	}
	_, gid, err := owner()
	if err != nil {
		return err
	}
	stage, err := os.MkdirTemp("/var/tmp", "neu-import-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stage)
	if err = snapshot(src, stage, *account, *terms, *shared); err != nil {
		return err
	}
	if err = filepath.WalkDir(stage, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if err = os.Chown(path, 0, gid); err != nil {
			return err
		}
		if d.IsDir() {
			return os.Chmod(path, 0750)
		}
		return os.Chmod(path, 0640)
	}); err != nil {
		return err
	}
	cmd := []string{"-u", service, "--", app + "/toolbox", "import-legacy", "--source", stage, "--data", dst, "--account", *account}
	if *shared {
		cmd = append(cmd, "--shared-settings-owner", *account)
	}
	if *terms != "" {
		cmd = append(cmd, "--terms", *terms)
	}
	if *digest != "" {
		cmd = append(cmd, "--apply-digest", *digest)
	}
	process := exec.Command("runuser", cmd...)
	process.Stdout = os.Stdout
	process.Stderr = os.Stderr
	return process.Run()
}

func snapshot(source, stage, account, terms string, shared bool) error {
	root, err := os.OpenFile(source, unix.O_DIRECTORY|unix.O_NOFOLLOW, 0)
	if err != nil {
		return err
	}
	defer root.Close()
	open := func(name string) (*os.File, error) {
		fd, err := unix.Openat2(int(root.Fd()), name, &unix.OpenHow{Flags: unix.O_RDONLY | unix.O_NONBLOCK | unix.O_CLOEXEC, Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS})
		if err != nil {
			return nil, err
		}
		return os.NewFile(uintptr(fd), name), nil
	}
	hash := func(s string) string { return fmt.Sprintf("%x", sha256.Sum256([]byte(s))) }
	id := hash(account)
	names := []string{"system_mail_config.json", "grade_tracking_config.json", "auth_recovery_config.json"}
	if !shared {
		names = []string{"config.json", "research_training_favorites.json", "course_selection_catalog_history.json", "course_selection_automation_settings.json", "course_selection_tasks.json", "gpa_preferences/" + id + ".json"}
		if terms != "" {
			for _, term := range strings.Split(terms, ",") {
				names = append(names, "timetable_agendas/"+id+"/"+hash(strings.TrimSpace(term))+".json")
			}
		}
		for _, dir := range []string{"成绩", "成绩/gpa_simulations/" + id[:24]} {
			folder, err := open(dir)
			if os.IsNotExist(err) {
				continue
			}
			if err != nil {
				return err
			}
			entries, err := folder.ReadDir(1025)
			folder.Close()
			if err != nil && err != io.EOF {
				return err
			}
			if len(entries) > 1024 {
				return errors.New("旧资料数量超出限制")
			}
			for _, item := range entries {
				if strings.HasSuffix(item.Name(), ".json") {
					names = append(names, dir+"/"+item.Name())
				}
			}
		}
	}
	remaining := int64(256 << 20)
	count := 0
	for _, name := range names {
		file, err := open(name)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return err
		}
		limit := int64(4 << 20)
		if name == "course_selection_catalog_history.json" {
			limit = 128 << 20
		}
		target := filepath.Join(stage, name)
		if err = os.MkdirAll(filepath.Dir(target), 0700); err == nil {
			err = copyFile(file, target, min(limit, remaining), 0600)
		}
		file.Close()
		if err != nil {
			return err
		}
		info, err := os.Stat(target)
		if err != nil {
			return err
		}
		remaining -= info.Size()
		count++
		if count > 1024 {
			return errors.New("旧文件数量超出限制")
		}
	}
	return nil
}
