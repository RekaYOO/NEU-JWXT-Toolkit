package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/distribution"
	"golang.org/x/mod/semver"
)

func trusted(path string, dir bool, mask os.FileMode) bool {
	i, err := os.Lstat(path)
	return err == nil && i.IsDir() == dir && (dir || i.Mode().IsRegular()) && i.Sys().(*syscall.Stat_t).Uid == 0 && i.Mode()&mask == 0
}

func layout(o *options) error {
	required := map[string]string{
		"FragmentPath": units + unit, "Type": "simple", "User": service, "Group": service,
		"DynamicUser": "no", "WorkingDirectory": app, "EnvironmentFiles": config + " (ignore_errors=no)",
	}
	args := []string{"show", "--all", unit, "--property=ExecStart"}
	for _, key := range strings.Fields("DropInPaths Environment PassEnvironment RootDirectory RootImage BindPaths BindReadOnlyPaths TemporaryFileSystem ExtensionDirectories ExtensionImages ExecStartPre ExecStartPost ExecStop ExecStopPost ExecCondition") {
		required[key] = ""
	}
	for key := range required {
		args = append(args, "--property="+key)
	}
	output, err := systemctl(args...)
	if err != nil {
		return err
	}
	actual := map[string]string{}
	for _, line := range strings.Split(output, "\n") {
		key, value, _ := strings.Cut(line, "=")
		actual[key] = value
	}
	for key, value := range required {
		if actual[key] != value {
			return fmt.Errorf("systemd 配置 %s 已自定义，请手工维护", key)
		}
	}
	command := regexp.MustCompile(`^\{ path=/opt/neu-toolbox/toolbox ; argv\[\]=/opt/neu-toolbox/toolbox --mode (remote-single|remote-multi) --listen 127\.0\.0\.1:([0-9]{1,5}) --data /var/lib/neu-toolbox ; [^{}]+ \}$`).FindStringSubmatch(actual["ExecStart"])
	if command == nil || exists(units+unit+".d") || !trusted(config, false, 0077) {
		return errors.New("服务布局或环境文件权限无效")
	}
	o.port, _ = strconv.Atoi(command[2])
	o.mode = command[1]
	if o.port < 1 || o.port > 65535 {
		return errors.New("端口超出范围")
	}
	env, err := os.ReadFile(config)
	if err != nil {
		return err
	}
	assignment := regexp.MustCompile(`^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$`)
	for _, line := range strings.Split(string(env), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || line[0] == '#' || line[0] == ';' {
			continue
		}
		parts := assignment.FindStringSubmatch(line)
		if parts == nil || parts[1] == "NEU_JWXT_DATA_DIR" || strings.HasSuffix(line, `\`) {
			return errors.New("自动维护要求默认数据目录及单行环境配置")
		}
		v := parts[2]
		if len(v) > 0 && strings.ContainsAny(v[:1], `"'`) && (len(v) < 2 || v[0] != v[len(v)-1] || v[len(v)-2] == '\\') {
			return errors.New("环境配置格式错误")
		}
	}
	manager, err := systemctl("show-environment")
	if err != nil || strings.Contains("\n"+manager, "\nNEU_JWXT_DATA_DIR=") {
		return errors.New("无法确认默认数据目录")
	}
	return nil
}

func toolbox(dir, password string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, "runuser", append([]string{"-u", service, "--", dir + "/toolbox"}, args...)...)
	cmd.Dir = dir
	cmd.Env = []string{"PATH=/usr/sbin:/usr/bin:/sbin:/bin"}
	if password != "" {
		cmd.Env = append(cmd.Env, "NEU_JWXT_BACKUP_PASSWORD="+password)
	}
	out, err := cmd.Output()
	if err != nil {
		return "", fmt.Errorf("维护命令 %s 执行失败: %w", args[0], err)
	}
	return strings.TrimSpace(string(out)), nil
}

func versionOf(dir string) (string, error) {
	if !trusted(dir, true, 0022) || !trusted(dir+"/toolbox", false, 0022) {
		return "", errors.New("程序目录必须由 root 管理")
	}
	version, err := toolbox(dir, "", "--version")
	raw, readErr := os.ReadFile(dir + "/VERSION")
	if err != nil || readErr != nil || !distribution.Version(version) || strings.TrimSpace(string(raw)) != version {
		return "", errors.New("无法验证程序版本")
	}
	return version, nil
}

type state map[string]*string

func (s state) save() error {
	raw, err := json.Marshal(s)
	if err != nil {
		return err
	}
	return atomicWrite(history+"/state.json", raw, 0600)
}

func readState() (state, error) {
	if err := os.MkdirAll(history, 0700); err != nil {
		return nil, err
	}
	if !trusted(history, true, 0077) {
		return nil, errors.New("检查点目录必须仅 root 可读")
	}
	s := state{}
	raw, err := os.ReadFile(history + "/state.json")
	if os.IsNotExist(err) {
		return s, nil
	}
	if err != nil {
		return nil, err
	}
	return decodeState(raw)
}

func decodeState(raw []byte) (state, error) {
	s := state{}
	if json.Unmarshal(raw, &s) != nil || s == nil || s["pending"] != nil && s["activate"] != nil {
		return nil, errors.New("维护状态无效")
	}
	for _, name := range s {
		if name != nil && !regexp.MustCompile(`^txn-[a-zA-Z0-9_-]+$`).MatchString(*name) {
			return nil, errors.New("检查点名称无效")
		}
	}
	return s, nil
}

func withStoppedData(fn func() error) error {
	if err := control("stop", unit); err != nil {
		return err
	}
	info, err := os.Lstat(data)
	if err != nil || !info.IsDir() || exists(data+"/.restore-in-progress") {
		return errors.New("数据目录异常或正恢复")
	}
	file, err := lock(data+"/runtime.lock", 0)
	if err != nil {
		return err
	}
	defer file.Close()
	return fn()
}

func start(o options) error {
	control("reset-failed", unit)
	if err := control("start", unit); err != nil {
		return err
	}
	v, err := versionOf(app)
	if err != nil {
		return err
	}
	return probe(o, v, false)
}

func recoverState(o options, s state) error {
	if transaction := s["pending"]; transaction != nil {
		dir := history + "/" + *transaction
		if err := withStoppedData(func() error {
			if !exists(dir + "/program") {
				return nil
			}
			if exists(app) {
				if err := move(app, dir+"/failed-program"); err != nil {
					return err
				}
			}
			if err := copyDatabase(dir+"/data", data, true); err != nil {
				return err
			}
			return move(dir+"/program", app)
		}); err != nil {
			return err
		}
		if err := start(o); err != nil {
			return err
		}
		s["pending"] = nil
		return s.save()
	}
	if transaction := s["activate"]; transaction != nil {
		next := history + "/" + *transaction + "/next"
		if exists(next) {
			if err := move(next, app); err != nil {
				return err
			}
		}
		if err := os.Remove(app + marker); err != nil && !os.IsNotExist(err) {
			return err
		}
		if err := syncPath(app); err != nil {
			return err
		}
		s["activate"] = nil
		if err := s.save(); err != nil {
			return err
		}
	}
	return start(o)
}

func switchRelease(o options, s state, program, version, restored string, gated bool) error {
	txn, err := os.MkdirTemp(history, "txn-")
	if err != nil {
		return err
	}
	id := filepath.Base(txn)
	if err = os.Mkdir(txn+"/data", 0700); err != nil {
		return err
	}
	if gated {
		if err = exclusive(program+marker, []byte("Waiting for activation\n"), 0644); err != nil {
			return err
		}
	}
	if err = filepath.WalkDir(program, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		return syncPath(path)
	}); err != nil {
		return err
	}
	if err = move(program, txn+"/next"); err != nil {
		return err
	}
	s["pending"] = &id
	if err = s.save(); err != nil {
		return err
	}
	err = withStoppedData(func() error {
		if err := copyDatabase(data, txn+"/data", false); err != nil {
			return err
		}
		if err := move(app, txn+"/program"); err != nil {
			return err
		}
		if restored != "" {
			if err := copyDatabase(restored, data, true); err != nil {
				return err
			}
		}
		if gated {
			return move(txn+"/next", app)
		}
		return nil
	})
	if err == nil && gated {
		if err = control("start", unit); err == nil {
			err = probe(o, version, true)
		}
	}
	if err != nil {
		if rollback := recoverState(o, s); rollback != nil {
			return fmt.Errorf("切换失败，请运行 install.sh recover: %w", errors.Join(err, rollback))
		}
		return fmt.Errorf("已恢复原版: %w", err)
	}
	s["pending"], s["activate"], s["previous"] = nil, &id, &id
	if err = s.save(); err != nil {
		return err
	}
	fmt.Println("上一版检查点", txn)
	return recoverState(o, s)
}

func rollback(o options, s state, stage string) error {
	if s["previous"] == nil {
		return errors.New("没有上一版检查点")
	}
	prev := history + "/" + *s["previous"]
	program := stage + "/program"
	if err := os.CopyFS(program, os.DirFS(prev+"/program")); err != nil {
		return err
	}
	if err := prepareProgram(program); err != nil {
		return err
	}
	if err := os.Remove(program + marker); err != nil && !os.IsNotExist(err) {
		return err
	}
	uid, gid, err := owner()
	if err != nil {
		return err
	}
	work := stage + "/database"
	source := work + "/source"
	if err = os.MkdirAll(source, 0700); err != nil {
		return err
	}
	if err = copyDatabase(prev+"/data", source, true); err != nil {
		return err
	}
	for _, dir := range []string{source, work} {
		if err = os.Chown(dir, uid, gid); err != nil {
			return err
		}
	}
	pwd := secret()
	archive := work + "/rollback.age"
	restored := work + "/restored"
	if _, err = toolbox(program, pwd, "backup", "--data", source, "--file", archive); err != nil {
		return err
	}
	if _, err = toolbox(program, pwd, "restore", "--data", restored, "--file", archive); err != nil {
		return err
	}
	v, err := versionOf(program)
	if err != nil {
		return err
	}
	protocol, _ := toolbox(program, "", "linux-upgrade-protocol")
	return switchRelease(o, s, program, v, restored, protocol == "1")
}

func maintain(o options) error {
	file, err := lock("/run/neu-toolbox-install.lock", os.O_CREATE)
	if err != nil {
		return err
	}
	defer file.Close()
	stage, err := os.MkdirTemp("/opt", ".neu-toolbox-stage-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stage)
	if err = os.Chmod(stage, 0711); err != nil {
		return err
	}
	if o.action == "install" {
		return install(o, stage)
	}
	if err = layout(&o); err != nil {
		return err
	}
	if o.action == "app-updates" {
		return configureUpdater(o.enable)
	}
	s, err := readState()
	if err != nil {
		return err
	}
	if o.action == "recover" {
		return recoverState(o, s)
	}
	if o.action == "status" {
		v, _ := versionOf(app)
		active, err := systemctl("show", "--property=ActiveState", "--value", unit)
		fmt.Println("当前程序版本", v, "服务状态", active)
		for key, value := range s {
			if value != nil {
				fmt.Println(key, history+"/"+*value)
			}
		}
		return err
	}
	if s["pending"] != nil || s["activate"] != nil || exists(app+marker) {
		return errors.New("请先运行 install.sh recover")
	}
	current, err := versionOf(app)
	if err != nil {
		return err
	}
	if o.action == "rollback" {
		return rollback(o, s, stage)
	}
	if o.worker && semver.Compare("v"+o.version, "v"+current) <= 0 {
		return errors.New("客户端仅接受更新版本")
	}
	program, version, err := stageRelease(o, stage)
	if err != nil {
		return err
	}
	switch semver.Compare("v"+version, "v"+current) {
	case -1:
		return errors.New("回退请使用 rollback")
	case 1:
		protocol, err := toolbox(program, "", "linux-upgrade-protocol")
		if err != nil || protocol != "1" {
			return errors.New("候选版本不支持受保护的升级")
		}
		if err = probe(o, current, false); err != nil {
			return err
		}
		if _, err = toolbox(program, "", "check-upgrade", data); err != nil {
			return err
		}
		if err = switchRelease(o, s, program, version, "", true); err != nil {
			return err
		}
	}
	if !o.worker && (o.enable || exists(units+socketUnit)) {
		return configureUpdater(o.enable || socketEnabled())
	}
	return nil
}
