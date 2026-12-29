package server

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"qpa/core"
	"qpa/protocols"
	"qpa/routing"
)

type Server struct {
	Provider      core.Provider
	Router        routing.Router
	Key, Instance string
	Port          int
	Log           *Log
	mu            sync.Mutex
	active        int
	draining      bool
}

func (s *Server) StopIfIdle() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.active != 0 {
		return false
	}
	s.draining = true
	return true
}
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	if s.draining {
		s.mu.Unlock()
		w.WriteHeader(503)
		return
	}
	s.active++
	s.mu.Unlock()
	defer func() { s.mu.Lock(); s.active--; s.mu.Unlock() }()
	h := w.Header()
	h.Set("X-Qpa-Instance", s.Instance)
	h.Set("Access-Control-Allow-Origin", "*")
	h.Set("Access-Control-Allow-Methods", "GET,POST,OPTIONS")
	h.Set("Access-Control-Allow-Headers", "authorization,content-type,x-qoder-session-id,x-api-key,anthropic-version,anthropic-beta")
	if r.Method == "OPTIONS" {
		w.WriteHeader(204)
		return
	}
	path := r.URL.Path
	if r.Method == "GET" && path == "/health" {
		protocols.JSON(w, 200, M{"ok": true, "config": M{"host": "127.0.0.1", "port": s.Port}})
		return
	}
	listing := r.Method == "GET" && (path == "/models" || path == "/v1/models")
	o := &protocols.Output{Writer: w}
	if !listing {
		supported := path == protocols.Chat || path == protocols.Messages || path == protocols.Responses
		if r.Method != "POST" || !supported {
			protocols.JSON(w, 404, M{"error": M{"message": "route not found: " + r.Method + " " + path, "type": "not_found_error", "param": nil, "code": nil}})
			return
		}
	}
	tr := trace{log: s.Log, start: time.Now(), id: core.ID("req"), path: path}
	outcome, code := "ok", ""
	if !listing && s.Log != nil {
		defer func() {
			if r.Context().Err() != nil {
				outcome, code = "cancelled", "PROVIDER_ABORTED"
			}
			tr.end(outcome, code, o.Input, o.Output)
		}()
	}
	fail := func(f *core.Failure) {
		outcome = "error"
		if !o.Stream || !o.Started {
			tr.httpStatus = f.Status
		}
		if code == "" {
			code = f.Code
		}
		if err := o.Fail(f); err != nil {
			outcome, code = "cancelled", "PROVIDER_ABORTED"
		}
	}
	if !s.authorized(r) {
		fail(&core.Failure{Code: "HTTP_401", Message: "invalid or missing bearer token", Status: 401})
		return
	}
	if listing {
		models := []M{}
		for _, id := range s.Provider.ListModels() {
			models = append(models, M{"id": id, "object": "model", "created": time.Now().Unix(), "owned_by": "qoder-proxy-api"})
		}
		protocols.JSON(w, 200, M{"object": "list", "data": models})
		return
	}
	b, f := readBody(w, r)
	if f != nil {
		fail(f)
		return
	}
	model, _ := b["model"].(string)
	alias := strings.TrimSpace(model)
	if alias == "" {
		alias = "default"
	}
	_, explicit := s.Router.Routes[alias]
	tr.stream = b["stream"] == true
	if explicit {
		tr.begin(safe(alias))
	} else {
		tr.begin("…")
	}
	m, f := s.Router.Resolve(alias)
	if f != nil {
		fail(f)
		return
	}
	tr.decide(m, explicit)
	session, f := protocols.Session(r.Header.Get("X-Qoder-Session-Id"), b)
	if f != nil {
		fail(f)
		return
	}
	req, f := protocols.Parse(path, b, s.Provider.Capabilities())
	if f != nil {
		fail(f)
		return
	}
	req.ID = tr.id
	req.Session = session
	req.Model = m.Model
	o = protocols.New(w, path, req, b["stream"] == true)
	tr.add("upstream.attempt", M{"attempt": 1})
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	err := s.Provider.Stream(ctx, req, func(e core.Event) error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		tr.event(e)
		if e.Type == "firstByte" {
			return nil
		}
		if e.StopReason == "cancelled" {
			outcome, code = "cancelled", "PROVIDER_ABORTED"
		}
		_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(30 * time.Second))
		return o.Emit(e)
	})
	if o.Ended || (o.Stream && o.Started) {
		tr.httpStatus = http.StatusOK
	}
	if ctx.Err() != nil || o.Ended {
		if err != nil {
			outcome, code = "cancelled", "PROVIDER_ABORTED"
		}
		return
	}
	switch {
	case err == nil:
		code = "MISSING_END"
		f = core.Protocol("upstream ended without message.end")
	case errors.As(err, &f):
		code = f.Code
	case os.IsTimeout(err):
		code = "PROVIDER_TIMEOUT"
		f = &core.Failure{Code: code, Status: 500, Message: "Qoder request timeout"}
	default:
		code = "PROVIDER_UNAVAILABLE"
		f = &core.Failure{Code: code, Status: 500, Message: "Provider unavailable. Check the selected provider's configuration and connection."}
	}
	tr.add("upstream.failed", M{"code": code, "reroutable": false})
	fail(f)
}
func (s *Server) authorized(r *http.Request) bool {
	if s.Key == "" {
		return true
	}
	token := r.Header.Get("X-Api-Key")
	if auth := r.Header.Get("Authorization"); auth != "" {
		scheme, value, ok := strings.Cut(auth, " ")
		if !ok || !strings.EqualFold(scheme, "Bearer") {
			return false
		}
		token = strings.TrimLeft(value, " ")
	}
	return subtle.ConstantTimeCompare([]byte(token), []byte(s.Key)) == 1
}
func readBody(w http.ResponseWriter, r *http.Request) (M, *core.Failure) {
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 2<<20))
	if err != nil {
		return nil, &core.Failure{Code: "HTTP_413", Message: "request body too large", Status: 413}
	}
	b := M{}
	if strings.TrimSpace(string(raw)) == "" {
		return b, nil
	}
	if !json.Valid(raw) {
		return nil, core.Invalid("invalid JSON body")
	}
	if json.Unmarshal(raw, &b) != nil || b == nil {
		return nil, core.Invalid("JSON body must be an object")
	}
	if _, ok := b["stream"].(bool); !ok && b["stream"] != nil {
		return nil, core.Invalid("stream must be boolean")
	}
	if _, ok := b["model"].(string); !ok && b["model"] != nil {
		return nil, core.Invalid("model must be a string")
	}
	if _, ok := b["messages"].([]any); !ok && b["messages"] != nil {
		return nil, core.Invalid("messages must be an array")
	}
	return b, nil
}
