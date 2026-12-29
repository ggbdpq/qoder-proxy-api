package protocols

import (
	"encoding/json"
	"fmt"
	"qpa/core"
	"strings"
)

func str(v any) string { s, _ := v.(string); return s }
func obj(v any) M      { m, _ := v.(M); return m }
func list(v any) []any { a, _ := v.([]any); return a }
func Session(header string, b M) (string, *core.Failure) {
	meta := obj(b["metadata"])
	conv := b["conversation"]
	if id, ok := obj(conv)["id"]; ok {
		conv = id
	}
	candidates := []any{header, meta["qoder_session_id"], meta["session_id"], conv, b["conversation_id"], b["user"]}
	for _, v := range candidates {
		switch key := v.(type) {
		case nil:
			continue
		case string:
			if key != "" {
				return strings.TrimSpace(key), nil
			}
		case float64:
			if key != 0 {
				return fmt.Sprint(key), nil
			}
		case bool:
			if key {
				return "", core.Invalid("invalid session key")
			}
		default:
			return "", core.Invalid("invalid session key")
		}
	}
	return "", nil
}
func content(value any) (string, *core.Failure) {
	if s, ok := value.(string); ok {
		return s, nil
	}
	parts := list(value)
	if obj(value) != nil {
		parts = []any{value}
	}
	result := []string{}
	for _, p := range parts {
		m := obj(p)
		switch m["type"] {
		case "image", "image_url", "input_image":
			return "", core.Invalid("provider does not support vision; remove image content or switch provider")
		case "tool_use", "tool_result", "function_call", "function_call_output":
			return "", unsupported()
		}
		s := str(p)
		if s == "" {
			s = str(m["text"])
		}
		if s == "" {
			s = str(m["content"])
		}
		if s != "" {
			result = append(result, s)
		}
	}
	return strings.Join(result, "\n"), nil
}
func unsupported() *core.Failure {
	return &core.Failure{Status: 400, Code: "UNSUPPORTED_CAPABILITY",
		Message: "provider does not support tools; remove tools and tool history or switch provider"}
}

func history(path string, m M, caps core.Capabilities) ([]core.Message, *core.Failure) {
	items := []core.Message{}
	role := strings.ToLower(str(m["role"]))
	blocks := []any{}
	switch path {
	case Chat:
		blocks = list(m["tool_calls"])
		if role == "tool" {
			blocks = []any{m}
		}
	case Responses:
		if m["type"] == "function_call" || m["type"] == "function_call_output" {
			blocks = []any{m}
		}
	case Messages:
		for _, b := range list(m["content"]) {
			if obj(b)["type"] == "tool_use" || obj(b)["type"] == "tool_result" {
				blocks = append(blocks, b)
			}
		}
	}
	if len(blocks) == 0 {
		return items, nil
	}
	if !caps.Tools {
		return items, unsupported()
	}
	calls := []M{}
	for _, b := range blocks {
		block := obj(b)
		var id string
		var result any
		switch {
		case role == "tool":
			id = str(block["tool_call_id"])
			result = block["content"]
		case block["type"] == "tool_result":
			id = str(block["tool_use_id"])
			result = block["content"]
		case block["type"] == "function_call_output":
			id = str(block["call_id"])
			result = block["output"]
		default:
			id = str(block["id"])
			fn := block
			if path == Chat {
				fn = obj(block["function"])
			}
			if path == Responses {
				id = str(block["call_id"])
			}
			args, ok := fn["arguments"].(string)
			if path == Messages {
				input := fn["input"]
				if input == nil {
					input = M{}
				}
				raw, err := json.Marshal(input)
				args, ok = string(raw), err == nil
			}
			name := str(fn["name"])
			if !ok || strings.TrimSpace(name) == "" || strings.TrimSpace(id) == "" {
				return items, core.Invalid("function call requires an id, name and argument string")
			}
			calls = append(calls, M{"id": id, "name": name, "arguments": args})
			continue
		}
		if strings.TrimSpace(id) == "" {
			return items, core.Invalid("tool result requires a call id")
		}
		text, err := content(result)
		if err != nil {
			return items, err
		}
		items = append(items, core.Message{Role: "tool", Content: text, ToolCallID: id})
	}
	value := m["content"]
	if path == Messages {
		parts := []any{}
		for _, b := range list(value) {
			if obj(b)["type"] != "tool_use" && obj(b)["type"] != "tool_result" {
				parts = append(parts, b)
			}
		}
		value = parts
	}
	text, err := content(value)
	if err != nil {
		return items, err
	}
	if len(calls) > 0 {
		items = append(items, core.Message{Role: "assistant", Content: text, ToolCalls: calls})
	} else if path == Messages && text != "" {
		items = append(items, core.Message{Role: "user", Content: text})
	}
	return items, nil
}

func Parse(path string, b M, caps core.Capabilities) (core.Request, *core.Failure) {
	r := core.Request{Messages: []core.Message{}, Tools: []M{}}
	maxTokens := b["max_tokens"]
	if path == Responses {
		maxTokens = b["max_output_tokens"]
	}
	if n, ok := maxTokens.(float64); ok {
		r.MaxTokens = &n
	}
	if n, ok := b["temperature"].(float64); ok {
		r.Temperature = &n
	}
	msgs := list(b["messages"])
	var system string
	var err *core.Failure
	missing := "messages must contain at least one text message"
	switch path {
	case Chat:
		if b["n"] != nil && b["n"] != float64(1) {
			return r, core.Invalid("only n=1 is supported")
		}
		r.Reasoning = str(b["reasoning_effort"])
	case Responses:
		if id := b["previous_response_id"]; id != nil && id != "" {
			return r, core.Invalid("previous_response_id is not supported; send the full input each turn")
		}
		missing = "input must contain text"
		system = str(b["instructions"])
		msgs = list(b["input"])
		if text, ok := b["input"].(string); ok {
			msgs = []any{text}
		}
		r.Reasoning = str(obj(b["reasoning"])["effort"])
	case Messages:
		missing = "messages must contain text"
		system, err = content(b["system"])
		if err != nil {
			return r, err
		}
		t := obj(b["thinking"])["type"]
		r.Thinking = t == "enabled" || t == "adaptive"
	}
	switch r.Reasoning {
	case "none":
		r.Reasoning = ""
	case "", "low", "medium", "high", "max":
	default:
		return r, core.Invalid("unsupported reasoning effort, use low, medium, high or max")
	}
	if !caps.Thinking && (r.Reasoning != "" || r.Thinking) {
		return r, core.Invalid("provider does not support thinking; remove the reasoning or thinking option or switch provider")
	}
	for _, item := range msgs {
		m := obj(item)
		role := strings.ToLower(str(m["role"]))
		items, failure := history(path, m, caps)
		if failure != nil {
			return r, failure
		}
		if len(items) > 0 {
			r.Messages = append(r.Messages, items...)
			continue
		}
		value := m["content"]
		if path == Responses && value == nil {
			value = item
		}
		text, f := content(value)
		if f != nil {
			return r, f
		}
		if text == "" {
			continue
		}
		switch role {
		case "system", "developer", "instructions":
			if system != "" {
				system += "\n"
			}
			system += text
			continue
		case "assistant":
		default:
			role = "user"
		}
		r.Messages = append(r.Messages, core.Message{Role: role, Content: text})
	}
	hasText := false
	for _, m := range r.Messages {
		if strings.TrimSpace(m.Content) != "" {
			hasText = true
			break
		}
	}
	if !hasText {
		return r, core.Invalid(missing)
	}
	r.System = system
	if title := str(obj(b["metadata"])["title"]); title != "" {
		r.Metadata = M{"title": title}
	} else if title := str(b["title"]); title != "" {
		r.Metadata = M{"title": title}
	}
	if !caps.Tools && len(list(b["tools"])) > 0 {
		return r, unsupported()
	}
	for _, raw := range list(b["tools"]) {
		m := obj(raw)
		if path == Chat {
			m = obj(m["function"])
		}
		if name := str(m["name"]); name != "" {
			schema := m["parameters"]
			if path == Messages {
				schema = m["input_schema"]
			}
			if schema == nil {
				schema = M{}
			}
			r.Tools = append(r.Tools, M{"name": name, "inputSchema": schema, "description": m["description"]})
		}
	}
	if choice := b["tool_choice"]; choice != nil {
		kind := str(choice)
		if kind == "" {
			kind = str(obj(choice)["type"])
		}
		if kind == "none" || kind == "auto" {
			r.ToolChoice = kind
			return r, nil
		}
		name := str(obj(choice)["name"])
		if path == Chat {
			name = str(obj(obj(choice)["function"])["name"])
		}
		expected := "function"
		if path == Messages {
			expected = "tool"
		}
		for _, tool := range r.Tools {
			if kind == expected && tool["name"] == name {
				r.ToolChoice = M{"name": name}
				return r, nil
			}
		}
		return r, core.Invalid("tool_choice must be auto, none or a declared function")
	}
	return r, nil
}
