package protocols

import (
	"fmt"
	"qpa/core"
	"strings"
)

func blockKey(e core.Event, tools map[int]*tool) string {
	switch e.Type {
	case "text.delta":
		return "text"
	case "thinking.delta":
		return "thinking"
	default:
		return "tool:" + tools[e.Index].ID
	}
}
func reasoning(id, text string) M {
	summary := []M{}
	if text != "" {
		summary = append(summary, M{"type": "summary_text", "text": text})
	}
	return M{"id": id, "type": "reasoning", "summary": summary}
}
func function(id, name, args, status string) M {
	return M{"type": "function_call", "id": "fc_" + id, "call_id": id, "name": name, "arguments": args, "status": status}
}
func (o *Output) item(status string) error {
	var item M
	if o.block == "thinking" {
		item = reasoning(fmt.Sprintf("rs_%s_%d", o.ID, o.index), o.blockText)
	} else {
		id := strings.TrimPrefix(o.block, "tool:")
		for _, t := range o.tools {
			if t.ID == id {
				item = function(id, t.Name, o.blockText, status)
				break
			}
		}
	}
	kind := "added"
	if status == "completed" {
		kind = "done"
	}
	return o.send(M{"type": "response.output_item." + kind, "response_id": o.ID, "output_index": o.index, "item": item})
}
func (o *Output) responseBlock(done bool, delta string) error {
	f := M{"response_id": o.ID, "output_index": o.index}
	kind := "delta"
	if done {
		kind = "done"
	} else {
		f["delta"] = delta
	}
	switch o.block {
	case "text":
		id := "msg_" + o.ID
		if o.index > 0 {
			id += fmt.Sprintf("_%d", o.index)
		}
		f["item_id"] = id
		f["content_index"] = 0
		f["type"] = "response.output_text." + kind
	case "thinking":
		f["item_id"] = fmt.Sprintf("rs_%s_%d", o.ID, o.index)
		f["summary_index"] = 0
		f["type"] = "response.reasoning_summary_text." + kind
		if done {
			f["text"] = o.blockText
		}
	default:
		f["item_id"] = "fc_" + strings.TrimPrefix(o.block, "tool:")
		f["type"] = "response.function_call_arguments." + kind
		if done {
			f["arguments"] = o.blockText
		}
	}
	if err := o.send(f); err != nil {
		return err
	}
	if done && o.block != "text" {
		return o.item("completed")
	}
	return nil
}
func (o *Output) closeBlock() error {
	if o.block == "" {
		return nil
	}
	defer func() { o.block = ""; o.blockText = "" }()
	if o.Path == Messages {
		return o.send(M{"type": "content_block_stop", "index": o.index})
	}
	return o.responseBlock(true, "")
}
func (o *Output) openBlock(key string, e core.Event) error {
	if err := o.closeBlock(); err != nil {
		return err
	}
	o.index++
	o.block = key
	if o.Path == Responses {
		if key == "text" {
			return nil
		}
		return o.item("in_progress")
	}
	b := M{"type": "text", "text": ""}
	if key == "thinking" {
		b = M{"type": "thinking", "thinking": "", "signature": ""}
	}
	if e.Type == "tool.start" {
		b = M{"type": "tool_use", "id": e.ID, "name": e.Name, "input": M{}}
	}
	return o.send(M{"type": "content_block_start", "index": o.index, "content_block": b})
}
func (o *Output) blockEvent(key string, e core.Event) error {
	if key != o.block {
		if err := o.openBlock(key, e); err != nil {
			return err
		}
	}
	if e.Type == "tool.start" {
		return nil
	}
	if e.Type == "tool.end" {
		return o.closeBlock()
	}
	if o.Path == Responses {
		value := e.Text + e.JSON
		if key != "text" {
			o.blockText += value
		}
		return o.responseBlock(false, value)
	}
	d := M{"type": "text_delta", "text": e.Text}
	if key == "thinking" {
		d = M{"type": "thinking_delta", "thinking": e.Text}
	}
	if e.Type == "tool.arguments.delta" {
		d = M{"type": "input_json_delta", "partial_json": e.JSON}
	}
	return o.send(M{"type": "content_block_delta", "index": o.index, "delta": d})
}
