package main

import (
	"bufio"
	"bytes"
	_ "embed"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"regexp"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/distribution"
)

const socketUnit = "neu-toolbox-update.socket"

//go:embed neu-toolbox-update.socket
var socketFile []byte

//go:embed neu-toolbox-update@.service
var workerFile []byte

func socketEnabled() bool { return control("is-enabled", "--quiet", socketUnit) == nil }
func configureUpdater(enable bool) error {
	if !enable {
		if !exists(units + socketUnit) {
			return nil
		}
		return control("disable", "--now", socketUnit)
	}
	binary, err := os.ReadFile("/proc/self/exe")
	if err != nil {
		return err
	}
	if err = atomicWrite("/etc/neu-toolbox-updater", binary, 0700); err != nil {
		return err
	}
	if err = atomicWrite(units+socketUnit, socketFile, 0644); err != nil {
		return err
	}
	if err = atomicWrite(units+"neu-toolbox-update@.service", workerFile, 0644); err != nil {
		return err
	}
	if err = control("daemon-reload"); err != nil {
		return err
	}
	return control("enable", "--now", socketUnit)
}

func readRequest(r io.Reader) (map[string]string, error) {
	raw, err := bufio.NewReader(io.LimitReader(r, 257)).ReadBytes('\n')
	var request map[string]string
	if err != nil || len(raw) > 256 || json.Unmarshal(bytes.TrimSpace(raw), &request) != nil ||
		len(request) != 2 || !regexp.MustCompile(`^[0-9a-f]{32}$`).MatchString(request["id"]) || !distribution.Version(request["version"]) {
		return nil, errors.New("更新请求无效")
	}
	return request, nil
}

func worker() error {
	channel, err := net.FileConn(os.Stdin)
	if err != nil {
		return err
	}
	os.Stdin.Close()
	channel.SetReadDeadline(time.Now().Add(5 * time.Second))
	request, err := readRequest(channel)
	channel.Close()
	if err != nil {
		return err
	}
	report := func(state string) error {
		request["state"] = state
		raw, _ := json.Marshal(request)
		return atomicWrite("/run/neu-toolbox-updater/result.json", raw, 0644)
	}
	if err = report("installing"); err != nil {
		return err
	}
	if err = maintain(options{action: "update", worker: true, version: request["version"]}); err != nil {
		return errors.Join(err, report("failed"))
	}
	return report("completed")
}
