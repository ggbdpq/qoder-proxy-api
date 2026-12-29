package providers

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"qpa/core"
	"regexp"
	"time"
)

type Offline struct {
	URL    string
	Client http.Client
}

func (p *Offline) Capabilities() core.Capabilities {
	return core.Capabilities{Tools: true, Thinking: true}
}

func NewOffline(port int) *Offline {
	return &Offline{
		URL:    fmt.Sprintf("http://127.0.0.1:%d/", port),
		Client: http.Client{Timeout: 3 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }},
	}
}
func (p *Offline) ListModels() []string { return []string{"echo"} }
func (p *Offline) Dispose() error       { p.Client.CloseIdleConnections(); return nil }

var allowed = regexp.MustCompile("^[a-z]+$")

func (p *Offline) Stream(ctx context.Context, r core.Request, emit func(core.Event) error) error {
	model := r.Model
	if model == "default" {
		model = "echo"
	}
	unknown := &core.Failure{Code: "MODEL_NOT_FOUND", Message: "unknown model: " + model, Status: 400}
	if !allowed.MatchString(model) {
		return unknown
	}
	req, err := http.NewRequestWithContext(ctx, "POST", p.URL+model, nil)
	if err != nil {
		return err
	}
	res, err := p.Client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode == 404 {
		return unknown
	}
	if res.StatusCode != 200 {
		return &core.Failure{Code: "PROVIDER_UNAVAILABLE", Message: fmt.Sprintf("Qoder HTTP %d", res.StatusCode), Status: 500}
	}
	reader := bufio.NewReader(res.Body)
	if _, peekErr := reader.Peek(1); peekErr == nil {
		if err := emit(core.Event{Type: "firstByte"}); err != nil {
			return err
		}
	}
	scanner := bufio.NewScanner(reader)
	scanner.Buffer(nil, 2<<20)
	for scanner.Scan() {
		if len(scanner.Bytes()) == 0 {
			continue
		}
		var event core.Event
		if json.Unmarshal(scanner.Bytes(), &event) != nil {
			return core.Protocol("invalid upstream event")
		}
		if event.Type == "error" {
			return core.Protocol("offline failure")
		}
		if err := emit(event); err != nil {
			return err
		}
		if event.Type == "message.end" {
			return nil
		}
	}
	return scanner.Err()
}
