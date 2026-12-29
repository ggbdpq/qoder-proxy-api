package providers

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"qpa/core"
	"sync"
	"time"
)

type reply struct {
	ID, Code string
	Event    core.Event
	Done     bool
}
type turn struct {
	events   chan reply
	overflow chan struct{}
}
type Adapter struct {
	name   string
	models []string
	cmd    *exec.Cmd
	pipe   io.WriteCloser
	writer sync.Mutex
	turns  sync.Map
	closed chan struct{}
}

func (a *Adapter) PID() int { return a.cmd.Process.Pid }

func NewAdapter(name string) (*Adapter, error) {
	node, script := os.Getenv("QPA_NODE"), os.Getenv("QPA_ADAPTER")
	if !filepath.IsAbs(node) || !filepath.IsAbs(script) {
		return nil, errors.New("absolute adapter paths required")
	}
	cmd := exec.Command(node, script)
	in, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	lines := bufio.NewScanner(out)
	lines.Buffer(nil, 4<<20)
	timer := time.AfterFunc(5*time.Second, func() { cmd.Process.Kill() })
	var hello struct {
		ProviderID string
		Models     []string
	}
	ok := lines.Scan() && json.Unmarshal(lines.Bytes(), &hello) == nil
	if !timer.Stop() || !ok || hello.ProviderID != name {
		cmd.Process.Kill()
		cmd.Wait()
		return nil, errors.New("adapter handshake failed")
	}
	a := &Adapter{name: name, models: hello.Models, cmd: cmd, pipe: in, closed: make(chan struct{})}
	go a.receive(lines)
	return a, nil
}
func (a *Adapter) receive(lines *bufio.Scanner) {
	defer close(a.closed)
	for lines.Scan() {
		var value reply
		if json.Unmarshal(lines.Bytes(), &value) != nil {
			break
		}
		raw, ok := a.turns.Load(value.ID)
		if !ok {
			continue
		}
		t := raw.(*turn)
		if value.Done {
			close(t.events)
			continue
		}
		select {
		case <-t.overflow:
		case t.events <- value:
		default:
			close(t.overflow)
		}
	}
	a.cmd.Process.Kill()
	a.cmd.Wait()
}
func (a *Adapter) send(m core.Object) error {
	a.writer.Lock()
	defer a.writer.Unlock()
	return json.NewEncoder(a.pipe).Encode(m)
}
func (a *Adapter) Capabilities() core.Capabilities {
	return core.Capabilities{Thinking: a.name == "cli"}
}
func (a *Adapter) ListModels() []string { return a.models }
func (a *Adapter) Dispose() error {
	a.pipe.Close()
	select {
	case <-a.closed:
		return nil
	case <-time.After(5 * time.Second):
		return a.cmd.Process.Kill()
	}
}
func (a *Adapter) Stream(ctx context.Context, r core.Request, emit func(core.Event) error) error {
	t := &turn{events: make(chan reply, 128), overflow: make(chan struct{})}
	a.turns.Store(r.ID, t)
	defer a.turns.Delete(r.ID)
	if ctx.Err() != nil {
		return ctx.Err()
	}
	err := a.send(core.Object{"id": r.ID, "request": r, "session": r.Session})
	if err != nil {
		return err
	}
	cancel, overflow := ctx.Done(), t.overflow
	for {
		select {
		case <-a.closed:
			return io.ErrUnexpectedEOF
		case <-cancel:
			err = ctx.Err()
		case <-overflow:
			err = errors.New("slow consumer")
		case reply, ok := <-t.events:
			if !ok {
				return err
			}
			if err != nil {
				continue
			}
			if reply.Code != "" {
				err = adapterFailure(reply.Code, r.Model)
				continue
			}
			if err = emit(reply.Event); err == nil {
				continue
			}
		}
		// 取消后仍等适配器回收资源再释放在途计数。
		cancel = nil
		overflow = nil
		if e := a.send(core.Object{"id": r.ID, "cancel": true}); e != nil {
			return e
		}
	}
}
func adapterFailure(code, model string) *core.Failure {
	switch code {
	case "MODEL_NOT_FOUND":
		return &core.Failure{Code: code, Status: 400, Message: "unknown model: " + model}
	case "PROVIDER_TIMEOUT":
		return &core.Failure{Code: code, Status: 500, Message: "Qoder request timeout"}
	case "PROVIDER_PROTOCOL_ERROR":
		return core.Protocol("Upstream protocol error")
	default:
		return &core.Failure{Code: "PROVIDER_UNAVAILABLE", Status: 500, Message: "Provider unavailable. Check the selected provider's configuration and connection."}
	}
}
