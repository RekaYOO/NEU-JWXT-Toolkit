// Command check-debian runs the packaged service in a disposable QEMU guest.
package main

import (
	"bytes"
	_ "embed"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"time"
)

//go:embed verify.sh
var verify []byte

//go:embed reboot.sh
var reboot []byte

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run() error {
	kvm := flag.Bool("kvm", false, "use KVM")
	fixture := flag.String("selection-test", "", "selection fixture")
	docker := flag.String("docker-engine", "", "docker distribution")
	bases := flag.String("docker-bases", "", "base images")
	source := flag.String("docker-source-tar", "", "docker source archive")
	flag.Parse()
	if flag.NArg() != 3 || *source != "" && *bases == "" || *bases != "" && *docker == "" {
		return errors.New("expected qemu image archive and matching Docker inputs")
	}
	root, err := os.MkdirTemp("", "neu-guest-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(root)
	dir := root + "/share"
	if err = os.Mkdir(dir, 0700); err != nil {
		return err
	}
	for name, script := range map[string][]byte{"verify.sh": verify, "reboot.sh": reboot} {
		if err = os.WriteFile(dir+"/"+name, bytes.ReplaceAll(script, []byte("\r\n"), []byte("\n")), 0600); err != nil {
			return err
		}
	}
	for name, path := range map[string]string{"bundle.tgz": flag.Arg(2), "selection.test": *fixture, "engine.tgz": *docker, "bases.tar": *bases, "source.tar": *source, "docker.sh": "tools/check_docker_guest.sh"} {
		if path == "" {
			continue
		}
		src, err := os.Open(path)
		if err != nil {
			return err
		}
		dst, err := os.Create(dir + "/" + name)
		if err != nil {
			src.Close()
			return err
		}
		_, err = io.Copy(dst, src)
		if err = errors.Join(err, src.Close(), dst.Close()); err != nil {
			return err
		}
	}
	listener, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		return err
	}
	defer listener.Close()
	accel, cpu, memory, nic := "tcg", "max", "1024", "none"
	if *kvm {
		accel, cpu = "kvm", "host"
	}
	if *source != "" {
		memory, nic = "3072", "user,model=virtio"
	}
	args := []string{"-accel", accel, "-cpu", cpu, "-m", memory, "-drive", "file=" + flag.Arg(1) + ",format=qcow2,if=none,id=guestos,snapshot=on", "-device", "virtio-blk-pci,drive=guestos,bootindex=1", "-drive", "file=fat:ro:" + dir + ",format=raw,if=none,id=bundle,readonly=on", "-device", "virtio-blk-pci,drive=bundle,serial=toolboxbundle", "-nic", nic, "-display", "none", "-serial", "tcp:" + listener.Addr().String(), "-monitor", "none"}
	if *source != "" {
		disk := root + "/docker.qcow2"
		if err = exec.Command(filepath.Join(filepath.Dir(flag.Arg(0)), "qemu-img"), "create", "-f", "qcow2", disk, "24G").Run(); err != nil {
			return err
		}
		args = append(args, "-drive", "file="+disk+",format=qcow2,if=none,id=dockerdata", "-device", "virtio-blk-pci,drive=dockerdata,serial=toolboxscratch")
	}
	cmd := exec.Command(flag.Arg(0), args...)
	cmd.Stderr = os.Stderr
	if err = cmd.Start(); err != nil {
		return err
	}
	defer func() { cmd.Process.Kill(); cmd.Wait() }()
	listener.SetDeadline(time.Now().Add(30 * time.Second))
	conn, err := listener.Accept()
	if err != nil {
		return err
	}
	defer conn.Close()
	type step struct {
		marker, send string
		seconds      int
	}
	steps := []step{{"login:", "root", 180}, {"# ", `mkdir -p /mnt/bundle; disk=/dev/disk/by-id/virtio-toolboxbundle; (mount -o ro "$disk-part1" /mnt/bundle || mount -o ro "$disk" /mnt/bundle) && test -f /mnt/bundle/bundle.tgz && echo BUNDLE_""READY`, 180}}
	if *docker != "" {
		done := "TOOLBOX_CONTAINER_OK"
		if *source != "" {
			done = "TOOLBOX_BUILD_OK"
		}
		steps = append(steps, step{"BUNDLE_READY", "sh /mnt/bundle/docker.sh", 30}, step{done, "", 3600})
	} else {
		steps = append(steps, step{"BUNDLE_READY", "sh /mnt/bundle/verify.sh", 30}, step{"TOOLBOX_SYSTEMD_OK", "systemctl reboot", 180}, step{"login:", "root", 180}, step{"# ", "sh /root/reboot-check.sh", 180}, step{"TOOLBOX_REBOOT_OK", "", 360})
	}
	buf := make([]byte, 4096)
	var recent []byte
	for _, step := range steps {
		conn.SetDeadline(time.Now().Add(time.Duration(step.seconds) * time.Second))
		for !bytes.Contains(recent, []byte(step.marker)) {
			n, err := conn.Read(buf)
			if err != nil {
				return fmt.Errorf("waiting for %s: %w", step.marker, err)
			}
			recent = append(recent, buf[:n]...)
			recent = recent[max(0, len(recent)-8192):]
			if bytes.Contains(recent, []byte("TOOLBOX_BUILD_FAILED")) {
				return errors.New("guest build failed")
			}
		}
		recent = nil
		if step.send != "" {
			if _, err = io.WriteString(conn, step.send+"\r"); err != nil {
				return err
			}
		}
	}
	return nil
}
