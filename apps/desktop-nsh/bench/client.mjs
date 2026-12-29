import { setTimeout as delay } from "node:timers/promises";
import { createSseParser } from "../../gateway/src/sse.ts";
import { paths, payload, validate } from "../offline.mjs";

export async function measure(port, job, index) {
  const start = performance.now();
  const { path, workload, stream } = job;
  const cloud = workload === "queue" || workload === "parallel";
  const model = cloud
    ? "bot"
    : workload === "cancel"
      ? "slow"
      : workload === "read"
        ? "long"
        : workload;
  const row = { index, at: start, status: 0, bytes: 0, ok: false };
  const elapsed = () => performance.now() - start;
  try {
    const body = payload(path, stream, model);
    if (cloud) body.user = workload === "queue" ? "same" : "independent-" + index;
    const res = await fetch("http://127.0.0.1:" + port + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(12000),
    });
    row.headers = elapsed();
    row.status = res.status;
    const sse = res.headers.get("content-type")?.includes("text/event-stream");
    const frames = [],
      decoder = new TextDecoder(),
      parser = createSseParser();
    let text = "";
    for await (const chunk of res.body) {
      row.firstByte ??= elapsed();
      row.bytes += chunk.length;
      const str = decoder.decode(chunk, { stream: true });
      if (!sse) {
        text += str;
        continue;
      }
      for (const { data } of parser.push(str)) {
        const f = data === "[DONE]" ? data : JSON.parse(data);
        frames.push(f);
        const delta = f.choices?.[0]?.delta;
        const content =
          delta?.content || f.delta?.text || (f.type === "response.output_text.delta" && f.delta);
        if (content) row.firstText ??= elapsed();
        if (
          content ||
          delta?.tool_calls?.length ||
          f.delta?.partial_json ||
          f.type === "response.function_call_arguments.delta"
        )
          row.firstDelta ??= elapsed();
        if (
          f.type === "message_stop" ||
          f.type === "response.completed" ||
          f.choices?.[0]?.finish_reason
        )
          row.terminal = elapsed();
      }
      if (workload === "cancel" && row.firstText != null) {
        row.cancelAt = elapsed();
        break;
      }
      if (workload === "read") await delay(10);
    }
    row.release = elapsed();
    if (row.cancelAt != null) {
      row.expected = "cancelled";
      return row;
    }
    const data = sse ? frames : JSON.parse(text + decoder.decode());
    if (!sse) row.terminal = row.release;
    validate({ data, status: row.status }, path, stream, model, cloud ? "Hello, world" : undefined);
    if (["empty", "early", "limit", "timeout", "fail", "cut"].includes(model))
      row.expected = "error";
    else {
      if (stream && (!row.firstText || !row.terminal)) throw Error("incomplete");
      if (!cloud) {
        const u = stream
          ? path === paths[0]
            ? data.at(-2)?.usage
            : path === paths[1]
              ? data.at(-2)?.response?.usage
              : data.at(-2)?.usage
          : data.usage;
        if (
          (u?.input_tokens ?? u?.prompt_tokens) !== 7 ||
          (u?.output_tokens ?? u?.completion_tokens) !== 3
        )
          throw Error("usage");
      }
      row.ok = true;
    }
  } catch (error) {
    row.failure = error.name === "TimeoutError" ? "timeout" : "protocol_or_transport";
  } finally {
    row.release ??= elapsed();
  }
  return row;
}
