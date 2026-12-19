// OpenAI Chat / Responses 下游请求 → CanonicalRequest。
// v0.1 行为保留：image 部件降级为占位文本，无法扁平化的内容丢弃。
import { HttpError } from "../../server/http.ts";
import type { IncomingBody } from "../../server/http.ts";
import type {
  CanonicalMessage,
  CanonicalRequest,
  CanonicalTool,
  CanonicalToolCall,
} from "../../core/request.ts";

// 动态 wire 载荷的统一窄化入口：对象 → Record，其余 → null。
function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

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
  const system: string[] = [];
  const messages: CanonicalMessage[] = [];
  for (const message of body.messages ?? []) {
    if (!message || typeof message !== "object") continue;
    const role = String(message.role || "user").toLowerCase();
    const text = flattenContent(message.content);
    if (role === "assistant" && Array.isArray(message.tool_calls) && message.tool_calls.length) {
      const toolCalls = message.tool_calls.map((value) => {
        const call = asRecord(value);
        return functionCall(call?.id, asRecord(call?.function));
      });
      messages.push({ role, content: text, toolCalls });
      continue;
    }
    if (role === "tool") {
      if (typeof message.tool_call_id !== "string" || !message.tool_call_id.trim())
        throw new HttpError(400, "tool message requires tool_call_id");
      messages.push({ role, content: text, toolCallId: message.tool_call_id });
      continue;
    }
    if (!text) continue;
    if (role === "system" || role === "developer") {
      system.push(text);
      continue;
    }
    messages.push({
      role: role === "assistant" ? "assistant" : "user",
      content: text,
    });
  }
  const tools = mapOpenAiTools(body.tools);
  return {
    model,
    system: system.length ? system.join("\n") : undefined,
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

export function responsesToCanonical(body: IncomingBody, model: string): CanonicalRequest {
  const system: string[] = [];
  const messages: CanonicalMessage[] = [];
  const input = body.input;
  if (typeof input === "string") {
    if (input.trim()) messages.push({ role: "user", content: input });
  } else if (Array.isArray(input)) {
    for (const item of input) {
      const rec = asRecord(item);
      if (typeof item === "string") {
        if (item.trim()) messages.push({ role: "user", content: item });
        continue;
      }
      if (rec?.type === "function_call") {
        const call = functionCall(rec.call_id, rec);
        const last = messages.at(-1);
        if (last?.toolCalls) last.toolCalls.push(call);
        else messages.push({ role: "assistant", content: "", toolCalls: [call] });
        continue;
      }
      if (rec?.type === "function_call_output") {
        if (typeof rec.call_id !== "string" || !rec.call_id.trim())
          throw new HttpError(400, "function_call_output requires call_id");
        messages.push({
          role: "tool",
          content: flattenContent(rec.output),
          toolCallId: rec.call_id,
        });
        continue;
      }
      if (!rec?.role && !rec?.content && !rec?.text) continue;
      const role = String(rec.role || "user").toLowerCase();
      const text = flattenContent(rec.content || rec.text || rec);
      if (!text) continue;
      if (role === "system" || role === "developer" || role === "instructions") {
        system.push(text);
        continue;
      }
      messages.push({ role: role === "assistant" ? "assistant" : "user", content: text });
    }
  }
  if (body.instructions) system.unshift(String(body.instructions));
  const tools = mapResponsesTools(body.tools);
  return {
    model,
    system: system.length ? system.join("\n") : undefined,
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

// v0.1 的 contentToText 语义：text/content 字段优先，image 部件转占位文本。
function flattenContent(content: unknown): string {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        const rec = asRecord(part);
        if (!rec) return "";
        if (typeof rec.text === "string") return rec.text;
        if (typeof rec.content === "string") return rec.content;
        if (rec.type === "image_url") {
          const url = asRecord(rec.image_url)?.url;
          return `[image: ${url || "attached"}]`;
        }
        if (rec.type === "input_image")
          return `[image: ${rec.image_url || rec.file_id || "attached"}]`;
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  const rec = asRecord(content);
  if (typeof rec?.text === "string") return rec.text;
  if (typeof rec?.content === "string") return rec.content;
  return "";
}

export function assertHasText(request: CanonicalRequest, message: string): void {
  const hasMessage = (request.messages ?? []).some((m) => String(m.content).trim());
  if (!hasMessage) {
    throw new HttpError(400, message);
  }
}
