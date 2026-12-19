//go:build android && cgo

package main

// int background_allowed(void);
import "C"

import (
	"os"
	"path/filepath"
	"sync"
	_ "time/tzdata"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/application"
)

var runtimeLock sync.Mutex
var server *application.MobileServer

//export startBackend
func startBackend(directory, token, version *C.char) C.int {
	runtimeLock.Lock()
	defer runtimeLock.Unlock()
	if server == nil {
		files := C.GoString(directory)
		if err := os.Setenv("TMPDIR", filepath.Join(files, "data-go")); err != nil {
			return 0
		}
		instance, err := application.StartMobile(files, C.GoString(token), C.GoString(version), func() bool { return C.background_allowed() != 0 })
		if err != nil {
			return 0
		}
		server = instance
	}
	return C.int(server.Port)
}

func main() {}
