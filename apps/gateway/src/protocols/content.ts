import type { CanonicalContentPart, CanonicalMessage } from "../core/request.ts";
import { textOf } from "../core/request.ts";

export function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

export function withExtras<T extends CanonicalContentPart>(
  part: T,
  rec: Record<string, unknown>,
): T {
  if (rec.cache_control === undefined) return part;
  return { ...part, providerExtras: { cache_control: rec.cache_control } };
}

// 纯文本沿用字符串格式，含缓存标记的文本保留块边界。
export function collapse(parts: CanonicalContentPart[]): CanonicalMessage["content"] | undefined {
  if (!parts.length) return undefined;
  if (parts.every((part) => part.type === "text" && !part.providerExtras))
    return textOf({ content: parts });
  return parts;
}

export function hasInput(message: CanonicalMessage): boolean {
  const { content } = message;
  if (typeof content === "string") return !!content.trim();
  return content.some((part) =>
    part.type === "text" ? !!part.text.trim() : part.type !== "thinking",
  );
}
