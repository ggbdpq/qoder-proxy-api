package protocols

import (
	"encoding/json"
	"fmt"
	"net/http"
	"qpa/core"
	"sort"
	"strings"
	"time"
)

type M = core.Object

const (
	Chat      = "/v1/chat/completions"
	Responses = "/v1/responses"
	Messages  = "/v1/messages"
)

type tool struct {
	ID, Name, Args string
	Index          int
	Closed         bool
}
type Output struct {
	Writer                 http.ResponseWriter
	Path, Model, ID        string
	Stream, Started, Ended bool
	Input, Output          *int
	text, thinking         strings.Builder
	tools                  map[int]*tool
	block, blockText       string
	index                  int
	pending                []core.Event
}

func New(w http.ResponseWriter, path string, r core.Request, stream bool) *Output {
	prefix := map[string]string{Chat: "chatcmpl", Responses: "resp", Messages: "msg"}[path]
	// 与 TS 的 16 位 wire 后缀同长，实例与管道请求 ID 仍使用完整长度。
	return &Output{Writer: w, Path: path, Model: r.Model, ID: core.ID(prefix)[:len(prefix)+17], Stream: stream,
		tools: map[int]*tool{}, index: -1, pending: []core.Event{}}
}
func JSON(w http.ResponseWriter, status int, value any) error {
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_, err = w.Write(data)
	return err
}

func (o *Output) send(frame M) error {
	var prefix string
	if o.Path == Messages {
		prefix = fmt.Sprintf("event: %s\n", frame["type"])
	}
	data, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	if _, err = fmt.Fprintf(o.Writer, "%sdata: %s\n\n", prefix, data); err != nil {
		return err
	}
	return http.NewResponseController(o.Writer).Flush()
}
func (o *Output) done() error {
	_, err := fmt.Fprint(o.Writer, "data: [DONE]\n\n")
	return err
}
func (o *Output) chat(delta M, finish any) M {
	return M{"id": o.ID, "object": "chat.completion.chunk", "model": o.Model, "created": time.Now().Unix(),
		"choices": []M{{"index": 0, "delta": delta, "finish_reason": finish}}}
}
func (o *Output) response(status string) M {
	r := M{"id": o.ID, "object": "response", "model": o.Model, "status": status}
	if status == "incomplete" {
		r["incomplete_details"] = M{"reason": "max_output_tokens"}
	}
	return r
}
func (o *Output) message(content []M, stop any) M {
	return M{"type": "message", "role": "assistant", "id": o.ID, "model": o.Model,
		"content": content, "stop_sequence": nil, "stop_reason": stop, "usage": o.usage()}
}
func (o *Output) start() error {
	o.Writer.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	o.Writer.Header().Set("Cache-Control", "no-cache, no-transform")
	o.Writer.Header().Set("X-Accel-Buffering", "no")
	switch o.Path {
	case Chat:
		return o.send(o.chat(M{"role": "assistant"}, nil))
	case Responses:
		return o.send(M{"type": "response.created", "response": o.response("in_progress")})
	default:
		return o.send(M{"type": "message_start", "message": o.message([]M{}, nil)})
	}
}
func (o *Output) Fail(f *core.Failure) error {
	if !o.Stream || !o.Started {
		kind := "server_error"
		if f.Status < 500 {
			kind = "invalid_request_error"
		}
		detail := M{"message": f.Message, "type": kind, "code": nil, "param": nil}
		if f.Code == "MODEL_NOT_FOUND" {
			detail["details"] = M{"hint": "Check the alias in QODER_MODEL_ROUTES and the target model in /v1/models."}
		}
		return JSON(o.Writer, f.Status, M{"error": detail})
	}
	switch o.Path {
	case Chat:
		if err := o.send(M{"error": M{"message": f.Message, "code": f.Code, "type": "server_error"}}); err != nil {
			return err
		}
		return o.done()
	case Responses:
		r := o.response("failed")
		r["error"] = M{"message": f.Message, "code": f.Code}
		return o.send(M{"type": "response.failed", "response": r})
	default:
		return o.send(M{"type": "error", "error": M{"type": "api_error", "message": f.Message}})
	}
}

func (o *Output) usage() M {
	var in, out int
	if o.Input != nil {
		in = *o.Input
	}
	if o.Output != nil {
		out = *o.Output
	}
	if o.Path == Chat {
		return M{"prompt_tokens": in, "completion_tokens": out, "total_tokens": in + out}
	}
	u := M{"input_tokens": in, "output_tokens": out}
	if o.Path == Responses {
		u["total_tokens"] = in + out
	}
	return u
}
func (o *Output) Emit(e core.Event) error {
	if !o.Started {
		o.Started = true
		if o.Stream {
			if err := o.start(); err != nil {
				return err
			}
		}
	}
	switch e.Type {
	case "message.start":
		return nil
	case "text.delta":
		if !o.Stream {
			o.text.WriteString(e.Text)
		}
	case "thinking.delta":
		if !o.Stream {
			o.thinking.WriteString(e.Text)
		}
	case "tool.start":
		if o.tools[e.Index] != nil {
			return core.Protocol("duplicate tool")
		}
		o.tools[e.Index] = &tool{ID: e.ID, Name: e.Name, Index: len(o.tools)}
	case "tool.arguments.delta", "tool.end":
		t := o.tools[e.Index]
		if t == nil || t.Closed {
			return core.Protocol("invalid tool sequence")
		}
		if e.Type == "tool.end" {
			t.Closed = true
		} else {
			t.Args += e.JSON
		}
	case "usage":
		if e.InputTokens != nil {
			o.Input = e.InputTokens
		}
		if e.OutputTokens != nil {
			o.Output = e.OutputTokens
		}
		return nil
	case "message.end":
		switch e.StopReason {
		case "stop", "length", "tool_use", "cancelled":
		default:
			return core.Protocol("invalid stop reason")
		}
		for _, t := range o.tools {
			var args M
			if !t.Closed || t.Args != "" && (json.Unmarshal([]byte(t.Args), &args) != nil || args == nil) {
				return core.Protocol("invalid tool arguments")
			}
		}
		o.Ended = true
		return o.finish(e.StopReason)
	default:
		return core.Protocol("invalid event")
	}
	if !o.Stream {
		return nil
	}
	if o.Path == Chat {
		return o.chatEvent(e)
	}
	// 单块协议按首次出现顺序输出，当前工具的后续增量优先于其他块。
	key := blockKey(e, o.tools)
	if strings.HasPrefix(o.block, "tool:") && key != o.block {
		o.pending = append(o.pending, e)
		return nil
	}
	if err := o.blockEvent(key, e); err != nil {
		return err
	}
	for len(o.pending) > 0 {
		i := 0
		if strings.HasPrefix(o.block, "tool:") {
			for i < len(o.pending) && blockKey(o.pending[i], o.tools) != o.block {
				i++
			}
			if i == len(o.pending) {
				break
			}
		}
		next := o.pending[i]
		o.pending = append(o.pending[:i], o.pending[i+1:]...)
		if err := o.blockEvent(blockKey(next, o.tools), next); err != nil {
			return err
		}
	}
	return nil
}
func (o *Output) chatEvent(e core.Event) error {
	d := M{}
	switch e.Type {
	case "text.delta":
		d["content"] = e.Text
	case "thinking.delta":
		d["reasoning_content"] = e.Text
	case "tool.start":
		d["tool_calls"] = []M{{"index": o.tools[e.Index].Index, "id": e.ID, "type": "function", "function": M{"name": e.Name, "arguments": ""}}}
	case "tool.arguments.delta":
		d["tool_calls"] = []M{{"index": o.tools[e.Index].Index, "function": M{"arguments": e.JSON}}}
	default:
		return nil
	}
	return o.send(o.chat(d, nil))
}

func (o *Output) finish(reason string) error {
	stop := "stop"
	if reason == "tool_use" {
		stop = "tool_calls"
	} else if reason == "length" {
		stop = "length"
	}
	if o.Path == Responses {
		stop = "completed"
		if reason == "length" {
			stop = "incomplete"
		}
	}
	if o.Path == Messages {
		stop = map[string]string{"stop": "end_turn", "length": "max_tokens", "tool_calls": "tool_use"}[stop]
	}
	if !o.Stream {
		return JSON(o.Writer, 200, o.aggregate(stop))
	}
	usage := o.Input != nil || o.Output != nil
	switch o.Path {
	case Chat:
		if err := o.send(o.chat(M{}, stop)); err != nil {
			return err
		}
		if usage {
			frame := o.chat(M{}, "stop")
			frame["choices"] = []M{}
			frame["usage"] = o.usage()
			if err := o.send(frame); err != nil {
				return err
			}
		}
	case Responses:
		if o.index < 0 {
			o.block = "text"
			o.index = 0
		}
		if err := o.closeBlock(); err != nil {
			return err
		}
		r := o.response(stop)
		if usage {
			r["usage"] = o.usage()
		}
		if err := o.send(M{"type": "response.completed", "response": r}); err != nil {
			return err
		}
	case Messages:
		if o.index < 0 {
			if err := o.openBlock("text", core.Event{}); err != nil {
				return err
			}
		}
		if err := o.closeBlock(); err != nil {
			return err
		}
		u := o.usage()
		if o.Input == nil {
			delete(u, "input_tokens")
		}
		if err := o.send(M{"type": "message_delta", "delta": M{"stop_reason": stop, "stop_sequence": nil}, "usage": u}); err != nil {
			return err
		}
		return o.send(M{"type": "message_stop"})
	}
	return o.done()
}
func (o *Output) aggregate(stop string) M {
	text, thinking := o.text.String(), o.thinking.String()
	keys := make([]int, 0, len(o.tools))
	for i := range o.tools {
		keys = append(keys, i)
	}
	sort.Ints(keys)
	if o.Path == Chat {
		msg := M{"role": "assistant", "content": text}
		if thinking != "" {
			msg["reasoning_content"] = thinking
		}
		if len(keys) > 0 {
			if text == "" {
				msg["content"] = nil
			}
			calls := []M{}
			for _, i := range keys {
				t := o.tools[i]
				calls = append(calls, M{"id": t.ID, "type": "function", "function": M{"name": t.Name, "arguments": t.Args}})
			}
			msg["tool_calls"] = calls
		}
		r := o.chat(nil, nil)
		r["object"] = "chat.completion"
		r["usage"] = o.usage()
		r["choices"] = []M{{"index": 0, "message": msg, "finish_reason": stop}}
		return r
	}
	content := []M{}
	if o.Path == Messages {
		if thinking != "" {
			content = append(content, M{"type": "thinking", "thinking": thinking, "signature": ""})
		}
		if text != "" || len(keys) == 0 {
			content = append(content, M{"type": "text", "text": text})
		}
		for _, i := range keys {
			t := o.tools[i]
			args := M{}
			if t.Args != "" {
				_ = json.Unmarshal([]byte(t.Args), &args)
			}
			content = append(content, M{"type": "tool_use", "id": t.ID, "name": t.Name, "input": args})
		}
		return o.message(content, stop)
	}
	if thinking != "" {
		content = append(content, reasoning("rs_"+o.ID, thinking))
	}
	if text != "" || len(keys) == 0 {
		content = append(content, M{"id": "msg_" + o.ID, "type": "message", "role": "assistant", "status": "completed",
			"content": []M{{"type": "output_text", "text": text, "annotations": []M{}}}})
	}
	for _, i := range keys {
		t := o.tools[i]
		content = append(content, function(t.ID, t.Name, t.Args, "completed"))
	}
	r := o.response(stop)
	r["created_at"] = time.Now().Unix()
	r["output"] = content
	r["output_text"] = text
	r["usage"] = o.usage()
	return r
}
