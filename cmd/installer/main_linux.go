package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"os/user"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/distribution"
	"golang.org/x/sys/unix"
)

const (
	app     = "/opt/neu-toolbox"
	data    = "/var/lib/neu-toolbox"
	unit    = "neu-toolbox.service"
	units   = "/etc/systemd/system/"
	config  = "/etc/neu-toolbox.env"
	service = "neu-toolbox"
	history = "/opt/.neu-toolbox-upgrades"
	marker  = "/.upgrade-pending"
)

type options struct {
	action, origin, admin, mode, archive, manifest, version string
	port                                                    int
	worker, enable, restore                                 bool
}

func main() {
	// The bootstrap and systemd worker set 0077. Service files must be readable by the service account.
	unix.Umask(0022)
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(args []string) error {
	var o options
	if len(args) == 0 || strings.HasPrefix(args[0], "-") && args[0] != "-h" && args[0] != "--help" {
		args = append([]string{"install"}, args...)
	}
	if args[0] == "--help" || args[0] == "-h" {
		fmt.Println("install.sh install|update|rollback --restore-data|status|recover|app-updates enable/disable|migrate-legacy")
		return nil
	}
	o.action = args[0]
	args = args[1:]
	if len(args) == 1 && (args[0] == "--help" || args[0] == "-h") {
		switch o.action {
		case "app-updates":
			fmt.Println("install.sh app-updates enable|disable")
			return nil
		case "migrate-legacy":
			return migrate(args)
		}
	} else if runtime.GOARCH != "amd64" || os.Geteuid() != 0 {
		return errors.New("请使用 sudo 在 Linux amd64 主机运行")
	}
	if o.action == "migrate-legacy" {
		return migrate(args)
	}
	if o.action == "app-update-worker" && len(args) == 0 {
		return worker()
	}
	fs := flag.NewFlagSet(o.action, flag.ContinueOnError)
	if o.action == "install" || o.action == "update" {
		fs.StringVar(&o.version, "version", "", "指定发行版本")
		fs.StringVar(&o.archive, "archive", "", "离线归档")
		fs.StringVar(&o.manifest, "manifest", "", "配套发行清单")
	}
	switch o.action {
	case "install":
		fs.StringVar(&o.origin, "origin", "", "公开 HTTPS 地址")
		fs.StringVar(&o.admin, "admin-account", "", "管理员学号")
		fs.StringVar(&o.mode, "mode", "remote-multi", "remote-single 或 remote-multi")
		fs.IntVar(&o.port, "port", 0, "回环端口")
	case "update":
		fs.BoolVar(&o.enable, "enable-app-updates", false, "刷新客户端升级组件")
	case "rollback":
		fs.BoolVar(&o.restore, "restore-data", false, "确认恢复检查点数据")
	case "recover", "status":
	case "app-updates":
		if len(args) != 1 || args[0] != "enable" && args[0] != "disable" {
			return errors.New("请指定 enable 或 disable")
		}
		o.enable = args[0] == "enable"
		args = nil
	default:
		return errors.New("未知维护命令")
	}
	if err := fs.Parse(args); err != nil {
		if err == flag.ErrHelp {
			return nil
		}
		return err
	}
	o.version = strings.TrimPrefix(o.version, "v")
	if fs.NArg() != 0 || o.action == "rollback" && !o.restore || o.version != "" && !distribution.Version(o.version) || (o.manifest == "") != (o.archive == "") {
		return errors.New("参数无效，请检查发行版本、离线文件或回退确认参数")
	}
	if o.action == "install" {
		reader := bufio.NewReader(os.Stdin)
		if o.origin == "" {
			fmt.Print("公开 HTTPS 地址 > ")
			line, _ := reader.ReadString('\n')
			o.origin = strings.TrimSpace(line)
		}
		if o.admin == "" {
			fmt.Print("默认管理员学号 > ")
			line, _ := reader.ReadString('\n')
			o.admin = strings.TrimSpace(line)
		}
		origin, err := url.Parse(o.origin)
		if err != nil || origin.Hostname() == "" || !regexp.MustCompile(`^https://[a-zA-Z0-9.\[\]:-]+/?$`).MatchString(o.origin) {
			return errors.New("公开地址无效")
		}
		if origin.Port() != "" {
			port, err := strconv.Atoi(origin.Port())
			if err != nil || port < 1 || port > 65535 {
				return errors.New("公开端口无效")
			}
		}
		if !regexp.MustCompile(`^[0-9]{1,64}$`).MatchString(o.admin) || o.mode != "remote-single" && o.mode != "remote-multi" || o.port < 0 || o.port > 65535 {
			return errors.New("请检查管理员学号、部署模式和端口")
		}
	}
	return maintain(o)
}

func secret() string {
	raw := make([]byte, 32)
	rand.Read(raw)
	return base64.RawURLEncoding.EncodeToString(raw)
}

func systemctl(args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "systemctl", args...).Output()
	if err != nil {
		return "", fmt.Errorf("systemctl %s: %w", args[0], err)
	}
	return strings.TrimSpace(string(out)), nil
}

func control(args ...string) error { _, err := systemctl(args...); return err }
func exists(path string) bool      { _, err := os.Lstat(path); return !os.IsNotExist(err) }
func lock(path string, flags int) (*os.File, error) {
	f, err := os.OpenFile(path, os.O_RDWR|unix.O_NOFOLLOW|unix.O_NONBLOCK|flags, 0600)
	if err != nil {
		return nil, err
	}
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || unix.Flock(int(f.Fd()), unix.LOCK_EX|unix.LOCK_NB) != nil {
		f.Close()
		return nil, errors.New("已有运行或维护进程占用数据")
	}
	return f, nil
}

func probe(o options, version string, gated bool) error {
	client := &http.Client{Transport: &http.Transport{}, Timeout: 2 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	defer client.CloseIdleConnections()
	get := func(path string, status int) (map[string]any, bool) {
		response, err := client.Get(fmt.Sprintf("http://127.0.0.1:%d%s", o.port, path))
		if err != nil {
			return nil, false
		}
		defer response.Body.Close()
		if response.StatusCode != status {
			return nil, false
		}
		if path == "/" {
			return nil, strings.Contains(response.Header.Get("Content-Type"), "text/html")
		}
		if path == "/api/access/status" {
			return nil, true
		}
		var body map[string]any
		err = json.NewDecoder(io.LimitReader(response.Body, 16384)).Decode(&body)
		return body, err == nil
	}
	gate := 200
	if gated {
		gate = 503
	}
	for until := time.Now().Add(35 * time.Second); time.Now().Before(until); time.Sleep(250 * time.Millisecond) {
		health, ok := get("/api/health", 200)
		if !ok {
			continue
		}
		if health["backend"] != "go" || health["version"] != version || health["deployment_mode"] != o.mode {
			return errors.New("健康检查的程序版本或部署模式不匹配")
		}
		status, ok := get("/api/status", 401)
		if !ok || status["code"] != "ACCESS_REQUIRED" {
			return errors.New("匿名保护检查失败")
		}
		if _, ok = get("/", 200); !ok {
			continue
		}
		if _, ok = get("/api/access/status", gate); ok {
			return nil
		}
	}
	return errors.New("服务启动或升级保护检查超时")
}

func install(o options, stage string) error {
	state, err := systemctl("show", "--property=LoadState", "--value", "neu-jwxt-toolkit.service")
	if err != nil {
		return err
	}
	legacy := state != "not-found"
	if o.port == 0 {
		o.port = 8000
		if legacy {
			o.port = 18000
		}
	}
	check := func() error {
		state, err := systemctl("show", "--property=LoadState", "--value", unit)
		if err != nil || state != "not-found" || exists(app) || exists(data) || exists(config) || exists(units+unit) || exists(units+unit+".d") {
			return errors.New("已有服务或数据，请使用 update 或 recover")
		}
		listener, err := net.Listen("tcp4", fmt.Sprintf("127.0.0.1:%d", o.port))
		if err != nil {
			return err
		}
		return listener.Close()
	}
	if err := check(); err != nil {
		return err
	}
	program, version, err := stageRelease(o, stage)
	if err != nil {
		return err
	}
	raw, err := os.ReadFile(program + "/" + unit)
	if err != nil {
		return err
	}
	command := "ExecStart=" + app + "/toolbox --mode remote-multi --listen 127.0.0.1:8000 --data " + data + "\n"
	if strings.Count(string(raw), command) != 1 {
		return errors.New("安装包服务配置无效")
	}
	content := strings.Replace(string(raw), command, strings.NewReplacer("remote-multi", o.mode, ":8000", ":"+strconv.Itoa(o.port)).Replace(command), 1)
	if err := check(); err != nil {
		return err
	}
	if _, err = user.Lookup(service); err != nil {
		if err = exec.Command("useradd", "--system", "--user-group", "--no-create-home", "--shell", "/usr/sbin/nologin", service).Run(); err != nil {
			return err
		}
	}
	if err = move(program, app); err != nil {
		return err
	}
	env := fmt.Sprintf("NEU_JWXT_PUBLIC_ORIGIN=%s\nNEU_JWXT_ACCESS_PASSWORD=%s\nNEU_JWXT_ADMIN_ACCOUNT=%s\n", o.origin, secret(), o.admin)
	if err = exclusive(config, []byte(env), 0600); err != nil {
		return err
	}
	if err = exclusive(units+unit, []byte(content), 0644); err != nil {
		return err
	}
	if err = control("daemon-reload"); err == nil {
		err = control("start", unit)
	}
	if err == nil {
		err = probe(o, version, false)
	}
	if err != nil {
		control("stop", unit)
		return err
	}
	if !legacy {
		if err = control("enable", unit); err != nil {
			return err
		}
	} else {
		fmt.Println("检测到旧服务，新版已试运行，验收后可启用开机启动。")
	}
	if err = configureUpdater(true); err != nil {
		fmt.Fprintln(os.Stderr, "客户端更新器启用失败，可运行 install.sh app-updates enable", err)
	}
	fmt.Printf("Go %s 已启动，反向代理地址 127.0.0.1:%d。首次访问密码保存在 %s。\n", version, o.port, config)
	return nil
}
