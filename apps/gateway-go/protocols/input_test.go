package protocols

import (
	"qpa/core"
	"testing"
)

func TestSession(t *testing.T) {
	b := M{"metadata": M{"session_id": "b", "qoder_session_id": "a"}, "conversation": M{"id": "c"}, "conversation_id": "d", "user": "e"}
	for _, pair := range []struct{ header, want string }{{header: "override", want: "override"}, {want: "a"}} {
		value, f := Session(pair.header, b)
		if f != nil || value != pair.want {
			t.Fatal(value)
		}
	}
	delete(b, "metadata")
	if value, _ := Session("", b); value != "c" {
		t.Fatal(value)
	}
}
func TestUnsupported(t *testing.T) {
	for _, block := range []string{"input_image", "image", "image_url", "tool_use", "tool_result"} {
		_, err := Parse(Messages, M{"messages": []any{M{"content": []any{M{"type": block}, "hello"}}}}, core.Capabilities{})
		if err == nil {
			t.Fatal(block)
		}
	}
}

func TestToolHistory(t *testing.T) {
	f := M{"name": "lookup", "arguments": "{}"}
	call := M{"type": "function_call", "name": "lookup", "arguments": "{}", "call_id": "a"}
	for path, body := range map[string]M{
		Chat: {"messages": []any{
			M{"role": "assistant", "tool_calls": []any{M{"id": "a", "function": f}}},
			M{"role": "tool", "tool_call_id": "a", "content": "done"},
		}},
		Responses: {"input": []any{call, M{"type": "function_call_output", "call_id": "a", "output": "done"}}},
		Messages: {"messages": []any{
			M{"role": "assistant", "content": []any{M{"type": "tool_use", "id": "a", "name": "lookup", "input": M{}}}},
			M{"role": "user", "content": []any{M{"type": "tool_result", "tool_use_id": "a", "content": "done"}}},
		}},
	} {
		r, err := Parse(path, body, core.Capabilities{Tools: true})
		if err != nil || len(r.Messages) != 2 {
			t.Fatal(path, err)
		}
		if r.Messages[0].Role != "assistant" || r.Messages[1].Role != "tool" {
			t.Fatal(r)
		}
		if r.Messages[0].ToolCalls[0]["id"] != r.Messages[1].ToolCallID || r.Messages[1].Content != "done" {
			t.Fatal(r)
		}
		if _, err := Parse(path, body, core.Capabilities{}); err == nil {
			t.Fatal("silently dropped tools")
		}
	}
}
