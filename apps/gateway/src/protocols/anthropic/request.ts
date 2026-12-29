// Anthropic Messages 下游请求 → CanonicalRequest。text / image / tool_use / tool_result / thinking 逐块保留。
import type {
  CanonicalContentPart,
  CanonicalMessage,
  CanonicalRequest,
  CanonicalTool,
  ImagePart,
  ThinkingPart,
  ToolCallPart,
  ToolResultPart,
} from "../../core/request.ts";
import type { IncomingBody } from "../../server/http.ts";

import { HttpError } from "../../server/http.ts";
import { asRecord, collapse, withExtras } from "../content.ts";

function toolChoice(value: unknown, tools?: CanonicalTool[]): CanonicalRequest["toolChoice"] {
  if (value == null) return undefined;
  const choice = asRecord(value);
  if (choice?.type === "none" || choice?.type === "auto") return choice.type;
  const name = choice?.name;
  if (choice?.type === "tool" && typeof name === "string" && tools?.some((t) => t.name === name))
    return { name };
  throw new HttpError(400, "tool_choice must select auto, none or a declared tool");
}

export function anthropicToCanonical(body: IncomingBody, model: string): CanonicalRequest {
  const system = collapse(anthropicParts(body.system));
  const thinking = asRecord(body.thinking)?.type;
  const messages: CanonicalMessage[] = [];
  for (const message of body.messages ?? []) {
    if (!message || typeof message !== "object") continue;
    const role =
      String(message.role || "user").toLowerCase() === "assistant" ? "assistant" : "user";
    const parts = anthropicParts(message.content);
    const content = collapse(parts);
    if (content === undefined) continue;
    const canonical: CanonicalMessage = { role, content };
    const calls = parts.filter((part): part is ToolCallPart => part.type === "tool_call");
    if (calls.length)
      canonical.toolCalls = calls.map((call) => ({
        id: call.id,
        name: call.name,
        arguments: call.arguments,
      }));
    messages.push(canonical);
  }
  let tools: CanonicalTool[] | undefined;
  if (Array.isArray(body.tools)) {
    const mapped: CanonicalTool[] = [];
    for (const tool of body.tools) {
      const rec = asRecord(tool);
      if (!rec?.name) continue;
      mapped.push({
        name: rec.name as string,
        description: (rec.description as string | undefined) || undefined,
        inputSchema: (rec.input_schema ?? {}) as Record<string, unknown>,
      });
    }
    tools = mapped.length ? mapped : undefined;
  }
  return {
    model,
    system,
    messages,
    tools,
    toolChoice: toolChoice(body.tool_choice, tools),
    thinkingRequested: thinking === "enabled" || thinking === "adaptive",
    maxTokens: (body.max_tokens as number | undefined) ?? undefined,
    temperature: (body.temperature as number | undefined) ?? undefined,
    metadata: { title: body.metadata?.title || body.title },
  };
}

function anthropicParts(content: unknown): CanonicalContentPart[] {
  if (content == null) return [];
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : [];
  if (!Array.isArray(content)) return [];
  const parts: CanonicalContentPart[] = [];
  for (const block of content) {
    if (typeof block === "string") {
      if (block) parts.push({ type: "text", text: block });
      continue;
    }
    const rec = asRecord(block);
    if (!rec) continue;
    if (rec.type === "text" && typeof rec.text === "string") {
      parts.push(withExtras({ type: "text", text: rec.text }, rec));
      continue;
    }
    if (rec.type === "image") {
      const source = asRecord(rec.source) ?? {};
      const part: ImagePart = { type: "image" };
      if (typeof source.media_type === "string") part.mediaType = source.media_type;
      if (typeof source.data === "string") part.data = source.data;
      if (typeof source.url === "string") part.url = source.url;
      if (!part.url?.trim() && !part.data?.trim())
        throw new HttpError(400, "image requires a URL or base64 data");
      parts.push(withExtras(part, rec));
      continue;
    }
    if (rec.type === "thinking") {
      const part: ThinkingPart = {
        type: "thinking",
        text: typeof rec.thinking === "string" ? rec.thinking : "",
      };
      if (typeof rec.signature === "string") part.signature = rec.signature;
      parts.push(withExtras(part, rec));
      continue;
    }
    if (rec.type === "tool_use") {
      if (
        typeof rec.id !== "string" ||
        !rec.id.trim() ||
        typeof rec.name !== "string" ||
        !rec.name.trim()
      )
        throw new HttpError(400, "tool_use requires id and name");
      const call: ToolCallPart = {
        type: "tool_call",
        id: rec.id,
        name: rec.name,
        arguments: typeof rec.input === "string" ? rec.input : JSON.stringify(rec.input ?? {}),
      };
      parts.push(withExtras(call, rec));
      continue;
    }
    if (rec.type === "tool_result") {
      if (typeof rec.tool_use_id !== "string" || !rec.tool_use_id.trim())
        throw new HttpError(400, "tool_result requires tool_use_id");
      const part: ToolResultPart = {
        type: "tool_result",
        toolCallId: rec.tool_use_id,
        content: toolResultText(rec.content),
      };
      if (rec.is_error === true) part.isError = true;
      parts.push(withExtras(part, rec));
    }
  }
  return parts;
}

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      if (typeof block === "string") return block;
      const rec = asRecord(block);
      return rec?.type === "text" && typeof rec.text === "string" ? rec.text : "";
    })
    .filter(Boolean)
    .join("\n");
}
