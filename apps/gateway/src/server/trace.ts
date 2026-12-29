import type { RouteEventBus, MemberRef } from "../routing/routeEvents.ts";
import { STOP_REASONS, type MessageEndEvent, type ProviderEvent } from "../core/events.ts";
import { ERROR_CODES, type ProviderError } from "../core/errors.ts";
import { wireId } from "./http.ts";

// 只有配置中的公开名称可进观测通道。直通的 model 是任意客户端文本。
function label(value: string) {
  return /^[\p{L}\p{N}._:/-]{1,80}$/u.test(value) ? value : "…";
}

export function traceRequest(bus: RouteEventBus, protocol: string) {
  const requestId = wireId("req");
  const at = Date.now();
  const start = performance.now();
  const ms = () => Math.round(performance.now() - start);
  let member: MemberRef | null = null;
  let started = false,
    firstByte = false,
    firstText = false,
    ended = false;
  let errorCode: string | undefined;
  let stopReason: MessageEndEvent["stopReason"] | undefined;
  let usage: { inputTokens?: number; outputTokens?: number } | undefined;
  function begin(alias = "", stream?: boolean) {
    if (started) return;
    started = true;
    bus.emit({
      type: "request.start",
      requestId,
      at,
      alias: alias && label(alias),
      agent: "",
      groupId: null,
      protocol,
      stream,
    });
  }
  return {
    requestId,
    begin,
    decide(route: MemberRef, explicit: boolean) {
      member = { providerId: label(route.providerId), model: explicit ? label(route.model) : "…" };
      bus.emit({
        type: "route.decision",
        requestId,
        at: Date.now(),
        strategy: "direct",
        candidates: [{ ...member, state: "ready", reason: explicit ? "alias" : "default" }],
      });
    },
    attempt() {
      if (member)
        bus.emit({ type: "upstream.attempt", requestId, at: Date.now(), member, attempt: 1 });
    },
    onFirstByte() {
      if (!member || firstByte || ended) return;
      firstByte = true;
      bus.emit({ type: "upstream.firstByte", requestId, at: Date.now(), member, ms: ms() });
    },
    event(e: ProviderEvent) {
      if (e.type === "text.delta" && !firstText && member && e.text?.trim()) {
        firstText = true;
        bus.emit({ type: "upstream.firstText", requestId, at: Date.now(), member, ms: ms() });
      }
      if (e.type === "usage") {
        usage ??= {};
        if (Number.isSafeInteger(e.inputTokens)) usage.inputTokens = e.inputTokens;
        if (Number.isSafeInteger(e.outputTokens)) usage.outputTokens = e.outputTokens;
      }
      if (e.type === "message.end" && STOP_REASONS.has(e.stopReason)) {
        stopReason = e.stopReason;
        if (stopReason === "cancelled") errorCode = ERROR_CODES.PROVIDER_ABORTED;
      }
    },
    fail(error: ProviderError, missing: boolean) {
      errorCode = missing
        ? "MISSING_END"
        : Object.hasOwn(ERROR_CODES, error.code)
          ? error.code
          : "PROVIDER_UNAVAILABLE";
      if (member && errorCode !== ERROR_CODES.PROVIDER_ABORTED)
        bus.emit({
          type: "upstream.failed",
          requestId,
          at: Date.now(),
          member,
          code: errorCode,
          status: error.status,
          reroutable: false,
        });
    },
    end(aborted: boolean, code?: string, httpStatus?: number) {
      if (ended) return;
      ended = true;
      begin();
      errorCode ??= code;
      const cancelled = aborted || errorCode === ERROR_CODES.PROVIDER_ABORTED;
      bus.emit({
        type: "request.end",
        requestId,
        at: Date.now(),
        member,
        ms: ms(),
        reroutes: 0,
        usage,
        stopReason,
        httpStatus,
        errorCode: cancelled ? "PROVIDER_ABORTED" : errorCode,
        outcome: cancelled ? "cancelled" : errorCode ? "error" : "ok",
      });
    },
  };
}
export type Trace = ReturnType<typeof traceRequest>;
