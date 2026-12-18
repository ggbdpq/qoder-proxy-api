// Canonical Event：三条 Provider 链路的统一内部事件语言。
// Provider normalize 层负责把各自的私有 SSE/JSONL 事件蒸馏成这里的事件；
// OpenAI / Anthropic 序列化层只消费这里的事件。

import type { ProviderError } from "./errors.ts";

export interface MessageStartEvent {
  type: "message.start";
  id?: string;
}

export interface TextDeltaEvent {
  type: "text.delta";
  text: string;
}

export interface ThinkingDeltaEvent {
  type: "thinking.delta";
  text: string;
}

export interface ToolStartEvent {
  type: "tool.start";
  index: number;
  id: string;
  name: string;
}

export interface ToolArgumentsDeltaEvent {
  type: "tool.arguments.delta";
  index: number;
  json: string;
}

export interface ToolEndEvent {
  type: "tool.end";
  index: number;
}

export interface UsageEvent {
  type: "usage";
  inputTokens?: number;
  outputTokens?: number;
}

export interface MessageEndEvent {
  type: "message.end";
  stopReason: "stop" | "tool_use" | "length" | "cancelled";
}

export interface ErrorEvent {
  type: "error";
  error: ProviderError;
}

export type ProviderEvent =
  | MessageStartEvent
  | TextDeltaEvent
  | ThinkingDeltaEvent
  | ToolStartEvent
  | ToolArgumentsDeltaEvent
  | ToolEndEvent
  | UsageEvent
  | MessageEndEvent
  | ErrorEvent;

export const PROVIDER_EVENT_TYPES = new Set([
  "message.start",
  "text.delta",
  "thinking.delta",
  "tool.start",
  "tool.arguments.delta",
  "tool.end",
  "usage",
  "message.end",
  "error",
]);

export const STOP_REASONS = new Set(["stop", "tool_use", "length", "cancelled"]);

// 单块协议不能交错写两个工具的参数。第一路实时输出，重叠的块按首次出现顺序缓存。
export async function* serialBlocks(
  events: AsyncIterable<ProviderEvent>,
): AsyncGenerator<ProviderEvent> {
  let active: number | undefined;
  const blocks = new Set<ProviderEvent[]>();
  const tools = new Map<number, ProviderEvent[]>();
  for await (const event of events) {
    if (event.type === "error") {
      yield event;
      return;
    }
    if (event.type === "tool.start") {
      if (active === undefined) active = event.index;
      else {
        const block = [event];
        tools.set(event.index, block);
        blocks.add(block);
        continue;
      }
    }
    if (event.type === "tool.arguments.delta" || event.type === "tool.end") {
      const pending = tools.get(event.index);
      if (pending) {
        pending.push(event);
        continue;
      }
    }
    if (active !== undefined && (event.type === "text.delta" || event.type === "thinking.delta")) {
      blocks.add([event]);
      continue;
    }
    if (event.type === "tool.end" && event.index === active) {
      yield event;
      active = undefined;
      // 后续工具可能仍有参数，等各自结束后再写出。
      for (const block of blocks) {
        blocks.delete(block);
        const start = block[0];
        if (start.type === "tool.start") {
          tools.delete(start.index);
          if (block.at(-1)?.type !== "tool.end") active = start.index;
        }
        yield* block;
        if (active !== undefined) break;
      }
      continue;
    }
    yield event;
  }
  for (const block of blocks) yield* block;
}
