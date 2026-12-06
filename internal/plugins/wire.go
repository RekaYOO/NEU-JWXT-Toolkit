package plugins

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"os/exec"
	"path/filepath"
	"runtime"
	"time"
)

const maxFrame = 24 << 20

type Frame struct {
	Kind string          `json:"kind"`
	Name string          `json:"name,omitempty"`
	Data json.RawMessage `json:"data,omitempty"`
	Code string          `json:"code,omitempty"`
}

func ReadFrame(reader io.Reader) (Frame, error) {
	var frame Frame
	var size uint32
	if err := binary.Read(reader, binary.BigEndian, &size); err != nil {
		return frame, err
	}
	if size == 0 || size > maxFrame {
		return frame, errors.New("插件消息超出大小限制")
	}
	payload := make([]byte, size)
	if _, err := io.ReadFull(reader, payload); err != nil {
		return frame, err
	}
	return frame, json.Unmarshal(payload, &frame)
}

func WriteFrame(writer io.Writer, frame Frame) error {
	payload, err := json.Marshal(frame)
	if err != nil || len(payload) > maxFrame {
		return errors.New("插件消息无法编码或超出大小限制")
	}
	if err := binary.Write(writer, binary.BigEndian, uint32(len(payload))); err != nil {
		return err
	}
	_, err = writer.Write(payload)
	return err
}

type Call func(context.Context, Frame) Frame

func (plugin *Package) Invoke(parent context.Context, operation string, input any, output any, call Call) error {
	return plugin.InvokeStream(parent, operation, input, output, call, nil)
}

func (plugin *Package) InvokeStream(parent context.Context, operation string, input any, output any, call Call, destination io.Writer) error {
	ctx, cancel := plugin.Context(parent)
	defer cancel()
	entry := plugin.Backends[runtime.GOOS+"-"+runtime.GOARCH]
	command := exec.CommandContext(ctx, filepath.Join(plugin.Root, filepath.FromSlash(entry)))
	command.Dir = plugin.Root
	command.Env = []string{}
	command.WaitDelay = time.Second
	configureWorker(command)
	inputPipe, err := command.StdinPipe()
	if err != nil {
		return err
	}
	outputPipe, err := command.StdoutPipe()
	if err != nil {
		return err
	}
	if err := command.Start(); err != nil {
		return errors.New("无法启动插件进程")
	}
	defer func() {
		cancel()
		command.Wait()
	}()
	var streamed int64
	payload, err := json.Marshal(input)
	if err != nil {
		return err
	}
	if err := WriteFrame(inputPipe, Frame{Kind: "invoke", Name: operation, Data: payload}); err != nil {
		return err
	}
	for count := 0; count <= 2000; count++ {
		frame, err := ReadFrame(outputPipe)
		if err != nil {
			return errors.New("插件进程响应无效或已结束")
		}
		switch frame.Kind {
		case "result":
			return json.Unmarshal(frame.Data, output)
		case "chunk":
			var chunk []byte
			if destination == nil || json.Unmarshal(frame.Data, &chunk) != nil || len(chunk) > 1<<20 || streamed+int64(len(chunk)) > 102<<20 {
				return errors.New("插件二进制响应超出大小限制")
			}
			if _, err := destination.Write(chunk); err != nil {
				return err
			}
			streamed += int64(len(chunk))
		case "call":
			reply := Frame{Kind: "return", Code: "CAPABILITY_DENIED"}
			if call != nil && plugin.allows(frame.Name) {
				reply = call(ctx, frame)
				reply.Kind = "return"
			}
			if err := WriteFrame(inputPipe, reply); err != nil {
				return err
			}
		default:
			return errors.New("插件进程协议无效")
		}
	}
	return errors.New("插件进程调用次数超出限制")
}

func (plugin *Package) allows(capability string) bool {
	for _, name := range plugin.Capabilities {
		if name == capability {
			return true
		}
	}
	return false
}

func Check(ctx context.Context, plugin *Package) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	var identity struct {
		ID      string `json:"id"`
		HostAPI int    `json:"host_api"`
	}
	if err := plugin.Invoke(ctx, "describe", nil, &identity, nil); err != nil || identity.ID != plugin.ID || identity.HostAPI != HostAPI {
		return errors.New("插件后端自检失败")
	}
	return nil
}
