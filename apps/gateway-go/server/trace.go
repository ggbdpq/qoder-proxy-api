package server

import (
	"maps"
	"qpa/core"
	"qpa/routing"
	"regexp"
	"strings"
	"sync"
	"time"
)

type M = core.Object

const capacity = 2048

type Log struct {
	mu     sync.Mutex
	ring   [capacity]M
	seq    int
	counts map[string]int
}

func NewLog() *Log {
	return &Log{counts: map[string]int{"active": 0, "ok": 0, "cancelled": 0, "error": 0}}
}
func (l *Log) Snapshot(after int, instance string) M {
	l.mu.Lock()
	defer l.mu.Unlock()
	start := max(l.seq-capacity, after)
	events := []M{}
	for i := start; i < l.seq; i++ {
		events = append(events, l.ring[i%capacity])
	}
	return M{"instance": instance, "seq": l.seq, "gap": start > after, "events": events, "counts": maps.Clone(l.counts)}
}

type trace struct {
	log           *Log
	id, path      string
	start         time.Time
	member        *routing.Member
	started, text bool
	stream        bool
	stopReason    string
	httpStatus    int
}

func (t *trace) ms() int64 { return time.Since(t.start).Milliseconds() }
func (t *trace) add(kind string, e M) {
	l := t.log
	if l == nil {
		return
	}
	e["requestId"] = t.id
	e["type"] = kind
	e["at"] = time.Now().UnixMilli()
	if t.member != nil && kind != "route.decision" {
		e["member"] = t.member
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if kind == "request.start" {
		l.counts["active"]++
		e["at"] = t.start.UnixMilli()
	}
	if kind == "request.end" {
		l.counts["active"]--
		l.counts[e["outcome"].(string)]++
	}
	l.ring[l.seq%capacity] = e
	l.seq++
	e["seq"] = l.seq
}

var display = regexp.MustCompile(`^[\pL\pN._:/-]{1,80}$`)

func safe(value string) string {
	if !display.MatchString(value) {
		return "…"
	}
	return value
}
func (t *trace) begin(alias string) {
	if t.started {
		return
	}
	t.started = true
	e := M{"agent": "", "alias": alias, "groupId": nil, "protocol": t.path}
	if alias != "" {
		e["stream"] = t.stream
	}
	t.add("request.start", e)
}
func (t *trace) decide(m routing.Member, explicit bool) {
	reason := "alias"
	if !explicit {
		m.Model = "…"
		reason = "default"
	}
	m.Model = safe(m.Model)
	t.member = &m
	candidates := []M{{"model": m.Model, "providerId": m.Provider, "reason": reason, "state": "ready"}}
	t.add("route.decision", M{"strategy": "direct", "candidates": candidates})
}
func (t *trace) event(e core.Event) {
	if e.Type == "message.end" {
		switch e.StopReason {
		case "stop", "length", "tool_use", "cancelled":
			t.stopReason = e.StopReason
		}
	}
	if e.Type == "firstByte" {
		t.add("upstream.firstByte", M{"ms": t.ms()})
	}
	if !t.text && e.Type == "text.delta" && strings.TrimSpace(e.Text) != "" {
		t.text = true
		t.add("upstream.firstText", M{"ms": t.ms()})
	}
}
func (t *trace) end(outcome, code string, in, out *int) {
	t.begin("")
	e := M{"outcome": outcome, "member": t.member, "ms": t.ms(), "reroutes": 0}
	if t.stopReason != "" {
		e["stopReason"] = t.stopReason
	}
	if t.httpStatus != 0 {
		e["httpStatus"] = t.httpStatus
	}
	if code != "" {
		e["errorCode"] = code
	}
	usage := M{}
	if in != nil {
		usage["inputTokens"] = *in
	}
	if out != nil {
		usage["outputTokens"] = *out
	}
	if len(usage) > 0 {
		e["usage"] = usage
	}
	t.add("request.end", e)
}
