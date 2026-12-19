// Anthropic Messages 下游请求 → CanonicalRequest。
// 工具历史保留调用关系，其余内容延续 v0.1 的文本转换。
import { HttpError } from "../../server/http.ts";
import type { CanonicalMessage, CanonicalRequest, CanonicalTool } from "../../core/request.ts";
import type { IncomingBody } from "../../server/http.ts";

// 动态 wire 载荷的统一窄化入口：对象 → Record，其余 → null。
function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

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
  const system = flattenBlocks(body.system);
  const thinking = asRecord(body.thinking)?.type;
  const messages: CanonicalMessage[] = [];
  for (const message of body.messages ?? []) {
    if (!message || typeof message !== "object") continue;
    const role =
      String(message.role || "user").toLowerCase() === "assistant" ? "assistant" : "user";
    const text = flattenBlocks(message.content);
    if (Array.isArray(message.content)) {
      const blocks = message.content.map(asRecord);
      if (role === "assistant") {
        const toolCalls = blocks.flatMap((block) => {
          if (block?.type !== "tool_use") return [];
          if (
            typeof block.id !== "string" ||
            !block.id.trim() ||
            typeof block.name !== "string" ||
            !block.name.trim()
          )
            throw new HttpError(400, "tool_use requires id and name");
          return [{ id: block.id, name: block.name, arguments: JSON.stringify(block.input ?? {}) }];
        });
        if (toolCalls.length) {
          messages.push({ role, content: text, toolCalls });
          continue;
        }
      } else {
        for (const block of blocks) {
          if (block?.type !== "tool_result") continue;
          if (typeof block.tool_use_id !== "string" || !block.tool_use_id.trim())
            throw new HttpError(400, "tool_result requires tool_use_id");
          messages.push({
            role: "tool",
            toolCallId: block.tool_use_id,
            content: flattenBlocks(block.content),
          });
        }
      }
    }
    if (!text) continue;
    messages.push({ role, content: text });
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
    system: system || undefined,
    messages,
    tools,
    toolChoice: toolChoice(body.tool_choice, tools),
    thinkingRequested: thinking === "enabled" || thinking === "adaptive",
    maxTokens: (body.max_tokens as number | undefined) ?? undefined,
    temperature: (body.temperature as number | undefined) ?? undefined,
    metadata: { title: body.metadata?.title || body.title },
  };
}

function flattenBlocks(content: unknown): string {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === "string") return block;
        const rec = asRecord(block);
        if (!rec) return "";
        if (rec.type === "text" && typeof rec.text === "string") return rec.text;
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}
