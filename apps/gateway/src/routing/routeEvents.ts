// 路由事件：网关"正在做的决定"。控制台路由页、用量统计、日志都只消费这一种语言。
// 事件里只放路由元数据：不放 prompt、回复正文、工具参数、Key、上游原始错误正文。
// 消费方使用实例标识和 seq 续读。慢订阅者各自推进游标，不单独排队。

export type MemberRef = { providerId: string; model: string };
export type CandidateState = "ready" | "resting" | "skipped";

export type RouteEvent =
  | {
      type: "request.start";
      requestId: string;
      at: number;
      agent: string;
      alias: string;
      groupId: string | null;
      protocol: string;
      stream?: boolean;
    }
  | {
      type: "route.decision";
      requestId: string;
      at: number;
      strategy: "ordered" | "smart" | "direct";
      candidates: Array<MemberRef & { state: CandidateState; reason: string; restUntil?: number }>;
    }
  | { type: "upstream.attempt"; requestId: string; at: number; member: MemberRef; attempt: number }
  | { type: "upstream.firstByte"; requestId: string; at: number; member: MemberRef; ms: number }
  | { type: "upstream.firstText"; requestId: string; at: number; member: MemberRef; ms: number }
  | {
      type: "upstream.failed";
      requestId: string;
      at: number;
      member: MemberRef;
      code: string;
      status?: number;
      restUntil?: number;
      reroutable: boolean;
    }
  | {
      type: "reroute";
      requestId: string;
      at: number;
      from: MemberRef;
      to: MemberRef;
      reason: string;
    }
  | {
      type: "request.end";
      requestId: string;
      at: number;
      outcome: "ok" | "error" | "cancelled";
      member: MemberRef | null;
      ms: number;
      reroutes: number;
      errorCode?: string;
      httpStatus?: number;
      stopReason?: "stop" | "length" | "tool_use" | "cancelled";
      usage?: { inputTokens?: number; outputTokens?: number };
    };

export type SequencedRouteEvent = RouteEvent & { seq: number };
export type RouteEventListener = (event: SequencedRouteEvent) => void;

// 总线给每条事件加进程内单调递增的 seq；订阅方异常不得影响数据面。
export interface RouteEventBus {
  emit(event: RouteEvent): void;
  since(seq: number): SequencedRouteEvent[];
  subscribe(listener: RouteEventListener): () => void;
}

export function createRouteEventBus(capacity = 2048) {
  if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 65536)
    throw RangeError("capacity");
  const ring: SequencedRouteEvent[] = [];
  const subscribers = new Set<() => void>();
  let seq = 0;
  const counts = { active: 0, ok: 0, error: 0, cancelled: 0 };
  function since(after: number) {
    const events = [];
    for (let n = Math.max(after, seq - capacity); n < seq; n++)
      events.push(structuredClone(ring[n % capacity]));
    return events;
  }
  return {
    emit(event: RouteEvent) {
      if (event.type === "request.start") counts.active++;
      if (event.type === "request.end") {
        counts.active--;
        counts[event.outcome]++;
      }
      ring[seq % capacity] = { ...event, seq: seq + 1 };
      seq++;
      for (const notify of subscribers) notify();
    },
    since,
    snapshot(after: number) {
      return { seq, gap: after < seq - capacity, counts: { ...counts }, events: since(after) };
    },
    subscribe(listener: RouteEventListener) {
      let cursor = seq;
      let pending = false;
      function notify() {
        if (pending) return;
        pending = true;
        setImmediate(async () => {
          while (subscribers.has(notify) && cursor < seq) {
            cursor = Math.max(cursor, seq - capacity);
            const event = structuredClone(ring[cursor++ % capacity]);
            try {
              await listener(event);
            } catch {
              /* 订阅异常不影响请求 */
            }
          }
          pending = false;
        });
      }
      subscribers.add(notify);
      return () => {
        subscribers.delete(notify);
      };
    },
  };
}
