// Gateway HTTP/SSE 客户端：带 Bearer 签名的 POST + 流式响应。
import { ProviderError, ERROR_CODES, toProviderError } from "../../core/errors.ts";
import { encode } from "./codec.ts";
import type { GatewayAuth, GatewayEndpoints } from "./auth.ts";

export class GatewayClient {
  auth: GatewayAuth;
  endpoints: GatewayEndpoints;
  fetch: typeof globalThis.fetch;
  requestTimeoutMs: number;

  constructor({
    auth,
    endpoints,
    fetchImpl = globalThis.fetch,
    requestTimeoutMs = 600000,
  }: {
    auth?: GatewayAuth;
    endpoints?: GatewayEndpoints;
    fetchImpl?: typeof globalThis.fetch;
    requestTimeoutMs?: number;
  } = {}) {
    // auth/endpoints 缺省即不可用（v0.1 不做兜底）。
    this.auth = auth!;
    this.endpoints = endpoints!;
    this.fetch = fetchImpl;
    this.requestTimeoutMs = requestTimeoutMs;
  }

  async getJson(url: string, { signal }: { signal?: AbortSignal } = {}): Promise<unknown> {
    const session = await this.auth.ensureSession();
    const headers = this.auth.requestHeaders(session, { body: "", fullUrl: url });
    const response = await timedFetch(
      this.fetch,
      url,
      { method: "GET", headers, signal },
      this.requestTimeoutMs,
    );
    if (!response.ok) {
      throw await httpError(response, "gateway request failed");
    }
    try {
      return await response.json();
    } catch (error) {
      throw toProviderError(error, signal);
    }
  }

  // 打开聊天 SSE 流，产出原始 SSE 文本行（每行已去掉 \r\n，空行被跳过）。
  async *openStreamLines(
    url: string,
    jsonBody: unknown,
    { signal }: { signal?: AbortSignal } = {},
  ): AsyncGenerator<string> {
    const session = await this.auth.ensureSession();
    const body = encode(JSON.stringify(jsonBody));
    const headers = this.auth.requestHeaders(session, {
      body,
      fullUrl: url,
      accept: "text/event-stream",
    });
    headers["cache-control"] = "no-cache";

    const response = await timedFetch(
      this.fetch,
      url,
      { method: "POST", headers, body, signal },
      this.requestTimeoutMs,
    );
    if (!response.ok) {
      throw await httpError(response, "gateway chat stream failed");
    }

    const decoder = new TextDecoder();
    let remainder = "";
    // ok 响应的 body 应为已建立的流；上游异常返回空 body 时显式协议错误，
    // 避免 for-await 抛无码 TypeError。
    if (!response.body) {
      throw new ProviderError(
        ERROR_CODES.PROVIDER_PROTOCOL_ERROR,
        "gateway chat stream returned an empty body",
      );
    }
    try {
      // UTF-8 多字节序列不含 CR/LF。只在遇到换行时解码，避免反复扫描整段前缀。
      const pending: Uint8Array[] = [];
      for await (const chunk of response.body) {
        if (!chunk.length) continue;
        if (!chunk.includes(10) && !chunk.includes(13)) {
          pending.push(chunk);
          continue;
        }
        let bytes = chunk;
        if (pending.length) {
          pending.push(chunk);
          bytes = Buffer.concat(pending);
        }
        pending.length = 0;
        const lines = (remainder + decoder.decode(bytes, { stream: true })).split(/\r\n?|\n/);
        remainder = lines.pop() ?? "";
        for (const line of lines) if (line.trim()) yield line;
      }
      const tail = remainder + decoder.decode(pending.length ? Buffer.concat(pending) : undefined);
      if (tail.trim()) yield tail;
    } catch (error) {
      throw toProviderError(error, signal);
    }
  }

  // SSE 行 → 解析后的 data JSON（保持 raw text 以便 normalize 消费）。
  async *streamEvents(
    url: string,
    jsonBody: unknown,
    { signal }: { signal?: AbortSignal } = {},
  ): AsyncGenerator<string> {
    for await (const line of this.openStreamLines(url, jsonBody, { signal })) {
      if (!line.startsWith("data:")) continue;
      yield line;
    }
  }
}

async function timedFetch(
  fetchImpl: typeof globalThis.fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  try {
    return await fetchImpl(url, { ...init, signal });
  } catch (error) {
    throw toProviderError(error, init.signal);
  }
}

async function httpError(response: Response, label: string): Promise<ProviderError> {
  await response.body?.cancel().catch(() => {});
  const code =
    response.status === 401 || response.status === 403
      ? ERROR_CODES.PROVIDER_AUTH_ERROR
      : response.status === 429
        ? ERROR_CODES.PROVIDER_RATE_LIMITED
        : ERROR_CODES.PROVIDER_UNAVAILABLE;
  return new ProviderError(code, `${label}: HTTP ${response.status}`, {
    status: response.status,
  });
}
