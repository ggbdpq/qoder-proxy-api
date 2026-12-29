// OpenAI Chat / Responses 下游请求 → CanonicalRequest。
import { HttpError } from "../../server/http.ts";
import type { IncomingBody } from "../../server/http.ts";
import {
  textOf,
  type CanonicalContentPart,
  type CanonicalMessage,
  type CanonicalRequest,
  type CanonicalTool,
  type CanonicalToolCall,
} from "../../core/request.ts";
import { asRecord, collapse, hasInput, withExtras } from "../content.ts";

function functionCall(id: unknown, fn: Record<string, unknown> | null): CanonicalToolCall {
  if (
    typeof id !== "string" ||
    !id.trim() ||
    typeof fn?.name !== "string" ||
    !fn.name.trim() ||
    typeof fn.arguments !== "string"
  ) {
    throw new HttpError(400, "function call requires an id, name and argument string");
  }
  return { id, name: fn.name, arguments: fn.arguments };
}

function toolChoice(value: unknown, tools?: CanonicalTool[]): CanonicalRequest["toolChoice"] {
  if (value == null || value === "none" || value === "auto") return value ?? undefined;
  const choice = asRecord(value);
  const name = asRecord(choice?.function)?.name ?? choice?.name;
  if (
    choice?.type === "function" &&
    typeof name === "string" &&
    tools?.some((t) => t.name === name)
  )
    return { name };
  throw new HttpError(400, "tool_choice must be auto, none or a declared function");
}

function reasoningEffort(value: unknown): CanonicalRequest["reasoningEffort"] {
  if (value == null || value === "none") return undefined;
  if (value === "low" || value === "medium" || value === "high" || value === "max") return value;
  throw new HttpError(400, "unsupported reasoning effort, use low, medium, high or max");
}

export function chatToCanonical(body: IncomingBody, model: string): CanonicalRequest {
  if (body.n != null && body.n !== 1) throw new HttpError(400, "only n=1 is supported");
  const system: CanonicalContentPart[] = [];
  const messages: CanonicalMessage[] = [];
  for (const message of body.messages ?? []) {
    if (!message || typeof message !== "object") continue;
    const role = String(message.role || "user").toLowerCase();
    const parts = openAiParts(message.content);
    if (role === "system" || role === "developer") {
      system.push(...parts);
      continue;
    }
    if (role === "assistant" && Array.isArray(message.tool_calls) && message.tool_calls.length) {
      const toolCalls = message.tool_calls.map((value) => {
        const call = asRecord(value);
        return functionCall(call?.id, asRecord(call?.function));
      });
      for (const call of toolCalls) parts.push({ type: "tool_call", ...call });
      messages.push({ role, content: parts, toolCalls });
      continue;
    }
    if (role === "tool") {
      if (typeof message.tool_call_id !== "string" || !message.tool_call_id.trim())
        throw new HttpError(400, "tool message requires tool_call_id");
      messages.push(toolResult(message.tool_call_id, textOf({ content: parts })));
      continue;
    }
    const content = collapse(parts);
    if (content) messages.push({ role: role === "assistant" ? "assistant" : "user", content });
  }
  const tools = mapOpenAiTools(body.tools);
  return {
    model,
    system: collapse(system),
    messages,
    tools,
    toolChoice: toolChoice(body.tool_choice, tools),
    reasoningEffort: reasoningEffort(body.reasoning_effort),
    maxTokens: (body.max_tokens as number | undefined) ?? undefined,
    temperature: (body.temperature as number | undefined) ?? undefined,
    metadata: { title: body.metadata?.title || body.title },
  };
}

// OpenAI function tools → CanonicalTool；非 function 类型原样丢弃（无消费方）。
function mapOpenAiTools(tools: unknown): CanonicalTool[] | undefined {
  if (!Array.isArray(tools)) return undefined;
  const mapped: CanonicalTool[] = [];
  for (const tool of tools) {
    const rec = asRecord(tool);
    const fn = asRecord(rec?.function);
    if (rec?.type !== "function" || !fn?.name) continue;
    mapped.push({
      name: fn.name as string,
      description: (fn.description as string | undefined) || undefined,
      inputSchema: (fn.parameters ?? {}) as Record<string, unknown>,
    });
  }
  return mapped.length ? mapped : undefined;
}

function toolResult(toolCallId: string, content: string): CanonicalMessage {
  return { role: "tool", toolCallId, content: [{ type: "tool_result", toolCallId, content }] };
}

export function responsesToCanonical(body: IncomingBody, model: string): CanonicalRequest {
  if (body.previous_response_id != null && body.previous_response_id !== "") {
    throw new HttpError(
      400,
      "previous_response_id is not supported; send the full input each turn",
    );
  }
  const system: CanonicalContentPart[] = [];
  if (body.instructions) system.push({ type: "text", text: String(body.instructions) });
  const messages: CanonicalMessage[] = [];
  const input = typeof body.input === "string" ? [body.input] : body.input;
  if (Array.isArray(input)) {
    for (const item of input) {
      if (typeof item === "string") {
        if (item.trim()) messages.push({ role: "user", content: item });
        continue;
      }
      const rec = asRecord(item);
      if (!rec) continue;
      if (rec.type === "function_call") {
        const call = functionCall(rec.call_id, rec);
        const block = withExtras({ type: "tool_call", ...call } as const, rec);
        const last = messages.at(-1);
        if (last?.toolCalls && Array.isArray(last.content)) {
          last.toolCalls.push(call);
          last.content.push(block);
        } else messages.push({ role: "assistant", content: [block], toolCalls: [call] });
        continue;
      }
      if (rec.type === "function_call_output") {
        if (typeof rec.call_id !== "string" || !rec.call_id.trim())
          throw new HttpError(400, "function_call_output requires call_id");
        const output = Array.isArray(rec.output)
          ? textOf({ content: openAiParts(rec.output) })
          : typeof rec.output === "string"
            ? rec.output
            : JSON.stringify(rec.output ?? "");
        messages.push(toolResult(rec.call_id, output));
        continue;
      }
      if (rec.type === "reasoning") {
        const text = (Array.isArray(rec.summary) ? rec.summary : [])
          .map((item) => asRecord(item)?.text)
          .filter((item) => typeof item === "string")
          .join("");
        messages.push({
          role: "assistant",
          content: [withExtras({ type: "thinking", text }, rec)],
        });
        continue;
      }
      const role = String(rec.role || "user").toLowerCase();
      const parts = openAiParts(rec.content ?? rec);
      if (role === "system" || role === "developer" || role === "instructions") {
        system.push(...parts);
        continue;
      }
      const content = collapse(parts);
      if (content) messages.push({ role: role === "assistant" ? "assistant" : "user", content });
    }
  }
  const tools = mapResponsesTools(body.tools);
  return {
    model,
    system: collapse(system),
    messages,
    tools: tools?.length ? tools : undefined,
    toolChoice: toolChoice(body.tool_choice, tools),
    reasoningEffort: reasoningEffort(asRecord(body.reasoning)?.effort),
    maxTokens: (body.max_output_tokens as number | undefined) ?? undefined,
    temperature: (body.temperature as number | undefined) ?? undefined,
    metadata: { title: body.metadata?.title || body.title },
  };
}

// Responses 的 function tools 顶层平铺（name/parameters），与 chat 的嵌套结构不同。
function mapResponsesTools(tools: unknown): CanonicalTool[] {
  if (!Array.isArray(tools)) return [];
  const mapped: CanonicalTool[] = [];
  for (const tool of tools) {
    const rec = asRecord(tool);
    if (!rec?.name || rec.type !== "function") continue;
    mapped.push({
      name: rec.name as string,
      description: (rec.description as string | undefined) || undefined,
      inputSchema: (rec.parameters ?? {}) as Record<string, unknown>,
    });
  }
  return mapped;
}

function openAiParts(content: unknown): CanonicalContentPart[] {
  const parts: CanonicalContentPart[] = [];
  for (const item of Array.isArray(content) ? content : [content]) {
    if (typeof item === "string") {
      if (item) parts.push({ type: "text", text: item });
      continue;
    }
    const rec = asRecord(item);
    if (!rec) continue;
    if (rec.type === "image_url" || rec.type === "input_image") {
      const url =
        rec.type === "image_url" ? asRecord(rec.image_url)?.url : (rec.image_url ?? rec.file_id);
      if (typeof url !== "string" || !url.trim())
        throw new HttpError(400, "image requires a URL or file ID");
      parts.push(withExtras({ type: "image", url }, rec));
      continue;
    }
    const text = typeof rec.text === "string" ? rec.text : rec.content;
    if (typeof text === "string" && text) parts.push(withExtras({ type: "text", text }, rec));
  }
  return parts;
}

export function assertHasText(request: CanonicalRequest, message: string): void {
  if (!request.messages.some(hasInput)) throw new HttpError(400, message);
}
