package plugins

import (
	"os/exec"
	"syscall"
)

func configureWorker(command *exec.Cmd) {
	command.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: 0x08000000}
}
