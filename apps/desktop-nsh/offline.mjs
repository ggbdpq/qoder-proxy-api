import http from "node:http";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { createSseParser } from "../gateway/src/sse.ts";

export const paths = ["/v1/chat/completions", "/v1/responses", "/v1/messages"];
export const routes = {
  demo: "echo",
  fail: "fail",
  cut: "cut",
  empty: "empty",
  early: "early",
  slow: "slow",
  tools: "tools",
  length: "length",
  long: "long",
  dense: "dense",
  limit: "limit",
  timeout: "timeout",
};
export async function fakeUpstream() {
  let calls = 0,
    active = 0,
    aborts = 0;
  const server = http.createServer(async (req, res) => {
    const model = req.url.slice(1);
    if (req.method !== "POST" || !Object.values(routes).includes(model))
      return res.writeHead(404).end();
    req.resume();
    calls++;
    active++;
    const controller = new AbortController();
    res.on("close", () => {
      active--;
      if (!res.writableFinished) aborts++;
      controller.abort();
    });
    const wait = (ms) => delay(ms, null, { signal: controller.signal }).catch(() => {});
    if (model === "early" || model === "limit")
      return res.writeHead(model === "limit" ? 429 : 503).end("PRIVATE_CANARY");
    if (model === "empty") return res.end();
    if (model === "timeout") await wait(10000);
    const send = (type, props = {}) => res.write(JSON.stringify({ type, ...props }) + "\r\n");
    res.write("\r\n");
    send("message.start");
    await wait(4);
    if (res.destroyed) return;
    if (model === "tools") send("thinking.delta", { text: "检查" });
    const text = model === "long" ? "长中文回复".repeat(512) : model === "dense" ? "字" : "你好";
    const count = model === "dense" ? 128 : model === "long" ? 16 : 1;
    for (let i = 0; i < count; i++) {
      const line = Buffer.from(JSON.stringify({ type: "text.delta", text }) + "\r\n");
      const split = line.indexOf(Buffer.from(text[0])) + 1;
      res.write(line.subarray(0, split));
      if (!i) await wait(2);
      if (res.destroyed) return;
      if (!res.write(line.subarray(split)))
        await once(res, "drain", { signal: controller.signal }).catch(() => {});
      if (res.destroyed) return;
    }
    if (model === "slow") await wait(15000);
    if (res.destroyed) return;
    if (model === "cut") return res.end();
    if (model === "fail") {
      send("error", { code: "PROVIDER_PROTOCOL_ERROR" });
      return res.end();
    }
    if (model === "tools") {
      for (const index of [1, 0]) {
        send("tool.start", { index, id: "call_" + index, name: "lookup" });
        send("tool.arguments.delta", { index, json: '{"n":' });
      }
      for (const index of [0, 1]) {
        send("tool.arguments.delta", { index, json: index + "}" });
        send("tool.end", { index });
      }
    }
    send("usage", { inputTokens: 7, outputTokens: 3 });
    send("message.end", {
      stopReason: model === "tools" ? "tool_use" : model === "length" ? "length" : "stop",
    });
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    port: server.address().port,
    get calls() {
      return calls;
    },
    get active() {
      return active;
    },
    get aborts() {
      return aborts;
    },
    close: () => server[Symbol.asyncDispose](),
  };
}

export function payload(path, stream, model) {
  return {
    stream,
    model,
    ...(path === paths[1]
      ? { input: "PRIVATE_CANARY" }
      : { messages: [{ role: "user", content: "PRIVATE_CANARY" }] }),
  };
}
export function parseFrames(text) {
  return createSseParser()
    .push(text)
    .map((e) => (e.data === "[DONE]" ? e.data : JSON.parse(e.data)));
}
export async function request(port, path, stream, model, key = "", extra = {}) {
  const r = await fetch("http://127.0.0.1:" + port + path, {
    method: "POST",
    redirect: "error",
    headers: {
      "content-type": "application/json",
      "x-qoder-session-id": "PRIVATE_CANARY",
      ...(key ? { "x-api-key": key } : {}),
    },
    body: JSON.stringify({ ...payload(path, stream, model), ...extra }),
    signal: AbortSignal.timeout(8000),
  });
  if (model === "slow" && r.ok) return r;
  const sse = r.headers.get("content-type")?.includes("text/event-stream");
  return { status: r.status, data: sse ? parseFrames(await r.text()) : await r.json() };
}

export function validate({ status, data }, path, stream, model, expectedText) {
  const failure = ["empty", "early", "limit", "timeout", "fail", "cut"].includes(model);
  if (failure && (!stream || !["cut", "fail"].includes(model))) {
    if (status !== 500 || data.error?.type !== "server_error") throw Error("HTTP_ERROR");
    return;
  }
  if (status !== 200) throw Error("HTTP_" + status);
  const chat = path === paths[0],
    responses = path === paths[1];
  const last = stream ? data.at(-1) : data;
  if (stream && failure) {
    const error = chat
      ? last === "[DONE]" && data.at(-2)?.error
      : responses
        ? last?.type === "response.failed" && last.response.status === "failed"
        : last?.type === "error";
    if (
      !error ||
      data.some(
        (e) =>
          e.type === "response.completed" ||
          e.type === "message_stop" ||
          e.choices?.[0]?.finish_reason,
      )
    )
      throw Error("FALSE_SUCCESS");
    return;
  }
  const reason = model === "tools" ? "tool_use" : model === "length" ? "length" : "stop";
  const finish = chat
    ? reason === "tool_use"
      ? "tool_calls"
      : reason
    : responses
      ? reason === "length"
        ? "incomplete"
        : "completed"
      : { stop: "end_turn", tool_use: "tool_use", length: "max_tokens" }[reason];
  const actual = !stream
    ? chat
      ? data.choices?.[0].finish_reason
      : responses
        ? data.status
        : data.stop_reason
    : chat
      ? data.find((e) => e.choices?.[0]?.finish_reason)?.choices[0].finish_reason
      : responses
        ? data.at(-2)?.response?.status
        : data.at(-2)?.delta?.stop_reason;
  if (
    actual !== finish ||
    (stream &&
      (data.some((e) => e.error || e.type === "response.failed") ||
        (chat || responses ? last !== "[DONE]" : last?.type !== "message_stop") ||
        (responses && data.at(-2)?.type !== "response.completed")))
  )
    throw Error("TERMINAL");
  const text = stream
    ? data
        .map((e) =>
          chat
            ? e.choices?.[0]?.delta?.content
            : responses
              ? e.type === "response.output_text.delta"
                ? e.delta
                : ""
              : e.delta?.text,
        )
        .join("")
    : chat
      ? data.choices[0].message.content
      : responses
        ? data.output_text
        : data.content.find((e) => e.type === "text")?.text;
  if (
    text !==
    (expectedText ??
      (model === "long"
        ? "长中文回复".repeat(8192)
        : model === "dense"
          ? "字".repeat(128)
          : "你好"))
  )
    throw Error("TEXT");
}

export async function verify(port) {
  for (const p of paths)
    for (const stream of [true, false])
      validate(await request(port, p, stream, "demo"), p, stream, "demo");
  for (const [i, m] of ["fail", "cut", "slow"].entries()) {
    const r = await request(port, paths[i], true, m);
    if (m === "slow") await r.body.cancel();
    else validate(r, paths[i], true, m);
  }
}
