# qoder-proxy-api

[![CI](https://github.com/ggbdpq/qoder-proxy-api/actions/workflows/ci.yml/badge.svg?branch=develop)](https://github.com/ggbdpq/qoder-proxy-api/actions/workflows/ci.yml) ![Node](https://img.shields.io/badge/node-%E2%89%A524.21-339933?logo=node.js&logoColor=white) ![dependencies](https://img.shields.io/badge/runtime%20dependencies-0-brightgreen) ![License](https://img.shields.io/badge/license-MIT-blue)

本地多 Provider 协议网关：下游暴露 OpenAI Chat / Responses 与 Anthropic Messages 兼容 API（支持流式），上游适配三条互相隔离的 Qoder 链路。

> **定位声明**：个人学习研究用途。Gateway / CLI 链路涉及客户端私有协议，行为随官方客户端升级可能失效；与 Qoder 官方无任何关联。请遵守 Qoder 服务条款，自行保管令牌。不实现账号池、额度共享或限流绕过。

## What is qoder-proxy-api

它解决的问题：**把三个异构的 Qoder 上游统一成一套标准的 OpenAI / Anthropic 兼容 API**，让 Claude Code、CC Switch、OpenAI SDK 等客户端无需感知上游差异。

- 下游协议 ↔ 内部语言 ↔ 上游 Provider 三层解耦：协议适配器只消费 Canonical Event，Provider 适配器只产出 Canonical Event，两者互不感知（依赖方向由 CI 强制）。
- 显式模型路由把别名映射到 `{ provider, model }`。未命中时直通默认 Provider，失败不换路。
- 无凭证 demo 和离线测试覆盖本地 HTTP、协议转换与故障处理。实际服务兼容性另见验证矩阵。

Windows 10 x64 可用 [NSH 控制台](docs/desktop/PHASE1.md) 追踪离线请求。默认使用 TS，托管演示可在空闲时[切换 Go](docs/desktop/PHASE2.md)。[测试记录](docs/desktop/PHASE3.md) 列出了证据范围与未完成验证项。

## Architecture

```text
OpenAI Chat / Responses / Anthropic Messages
            │  协议适配器（只消费 Canonical Event）
            ▼
   Canonical Request / Event  ←—— Provider Contract
            │
            ▼
     Provider Registry + 显式模型路由
      /           |              Gateway      CLI        Cloud Agents
（默认）   （qodercli 子进程）  （官方 PAT + Cloud API）
```

### Design Decisions

- **为什么需要 Canonical Contract，而不是做三个直接转换器？** 三个上游的事件形状、认证方式、错误语义完全不同；先归一到 Canonical Event，下游序列化器只需消费一种语言，新增 Provider 时也不碰协议层（adapter boundary 由 `scripts/architectureCheck.ts` 在 CI 强制）。
- **别人如何确认没有伪造兼容？** 协议形状由 characterization golden 与 provider 合同套件锁定，fixtures 是真实 SSE 抓包，`pnpm test` 离线可复现；每个能力声明的证据指针见 [docs/06-测试与验证矩阵](docs/06-测试与验证矩阵.md)。
- **未来增加第四 Provider 怎么做？** 实现 `QoderProvider` 合同（capabilities / listModels / stream），注册进 Registry，加一条显式路由——协议层与 server 层零改动。Provider 私有协议细节不离开各自目录。

## Quick Demo（无凭证，30 秒）

```bash
pnpm install && pnpm demo
```

从工作区根目录运行，使用 Node 24.21+ 和 pnpm 12.6.0。演示用随机回环端口、本地 fake 和 `apps/gateway/test/fixtures` 中的样本。它按顺序打印下列请求和原始帧，三路完成才退出 0。任一路 HTTP 或流内失败都退出 1。

| 客户端别名 | 目标与响应中的 `model` | 本例完整输出的标志 |
| --- | --- | --- |
| `demo-gateway` | gateway → `auto` | Chat 返回 `Hello`，`finish_reason=stop` 后有 `[DONE]` |
| `demo-cli` | cli → `demo` | Responses 返回 `Hello, CLI`，`response.completed` 后有 `[DONE]` |
| `demo-cloud` | cloudAgents → `demo` | Messages 返回 `Hello, world`，`message_delta` 后有 `message_stop` |

**接入排查**　先用别名查 `QODER_MODEL_ROUTES` 和启动时注册的 Provider。响应中的模型名可能跨 Provider 重名。遇到 400，检查目标模型和 tools 等能力。模型列表变短时看本地 `[models]` 提示。HTTP 200 仍可能包含错误，Chat 的 `[DONE]` 只表示传输结束。遇到 `error`、`response.failed` 或缺少成功终态，请丢弃未完成的工具调用。详见 [路由](docs/04-模型路由.md) 和 [断流与取消](docs/05-sse-错误-abort-usage.md)。

## Compatibility Matrix

|          | `gateway`（默认）                       | `cli`                        | `cloudAgents`                   |
| -------- | --------------------------------------- | ---------------------------- | ------------------------------- |
| 上游     | Qoder Client Gateway 私有协议           | 本地 `qodercli` 子进程       | Cloud Agents 官方 API           |
| 认证     | `QODER_GATEWAY_PAT` → jobToken → Bearer | 复用 `qodercli login` 登录态 | `QODER_ACCESS_TOKEN`（PAT/SAT） |
| 流式     | SSE（原生）                             | stream-json（JSONL）         | SSE                             |
| Tools    | OpenAI 风格原生通道（未真机验证）       | 显式不支持                   | 显式不支持                      |
| Thinking | `reasoning_content`（未真机验证）       | reasoning part               | 显式不支持                      |
| 模型     | 动态目录 + 兜底表                       | CLI model level              | `QODER_MODEL_MAP` 别名          |
| 成熟度   | **实验性**（协议可能漂移）             | 本轮仅用 fake CLI            | 本轮为 fixture，真机记录限 v0.1 |

各能力的验证分级（verified / fixture verified / experimental / unverified）与逐格证据索引见 [docs/06-测试与验证矩阵](docs/06-测试与验证矩阵.md)。三条链路的账号体系、额度来源、模型语义完全隔离：**没有 Provider 自动 fallback**，失败直接返回清晰错误。

## 下游接口（三条链路共用）

- `GET /v1/models`：统一 Model Registry 聚合各 Provider 的模型。
- `POST /v1/chat/completions`：OpenAI Chat，支持 `stream: true`。
- `POST /v1/responses`：OpenAI Responses，支持 `stream: true`。
- `POST /v1/messages`：Anthropic Messages，供 CC Switch / Claude Code 使用。
- `GET /health`：脱敏配置预览（不出 secret）。

鉴权：配置了 `PROXY_API_KEY` 时，下游请求必须带 `Authorization: Bearer <key>`。`PROXY_API_KEY` 与 Qoder 凭证永久分离，互不复用。

## 运行与配置

```bash
npm start                    # gateway（默认；需要 QODER_GATEWAY_PAT）
npm run start:cli            # qodercli 子进程
npm run start:cloud-agents   # Cloud Agents
```

以上命令从根目录转发到 `apps/gateway`，配置文件放在该包的 `.env`。每个启动项只注册选定的 Provider。默认监听 `http://127.0.0.1:8320`（`HOST`/`PORT` 可覆盖）。

- **gateway**：`QODER_GATEWAY_PAT` 必填（缺失 fail fast）；模型名用动态目录 display name，缺省走 `is_default` 项。**实验性**：协议形状级验证（假上游 + 差分 golden），未真实账号端到端验证；协议漂移时首先怀疑 tools / thinking。
- **cli**：前置 `qodercli login`；每次请求独立子进程，不经 shell；Windows npm shim 限制见 [docs/02-三-provider-链路](docs/02-三-provider-链路.md)。
- **cloudAgents**：`QODER_ACCESS_TOKEN` + `QODER_AGENT_ID` + `QODER_ENVIRONMENT_ID`；`npm run setup:cloudAgents` 可自动初始化；多模型用 `QODER_MODEL_MAP`。会话复用与归档语义见 docs/02。
- 环境变量全表与配置细节：[docs/02-三-provider-链路](docs/02-三-provider-链路.md)。

## 显式模型路由

```bash
QODER_MODEL_ROUTES='{
  "qoder-cc":    {"provider": "cloudAgents", "model": "qoder-cc"},
  "qoder-cli-u": {"provider": "cli",         "model": "ultimate"},
  "qoder-qwen":  {"provider": "gateway",     "model": "Qwen3.7-Max"}
}'
```

规则与语义（含 server 层应用点）：[docs/04-模型路由](docs/04-模型路由.md)。

## Testing

```bash
pnpm test
```

根目录执行离线测试，包含 characterization、Provider 合同、协议 golden、差分校验、故障注入与路由集成。只跑六种客户端组合与能力拒绝可用 `node --test apps/gateway/test/server/sdk.test.ts`。默认不运行 live smoke。

## Limitations

- Gateway 全链路 **experimental**：协议逆向而来，随时漂移；tools / thinking 未真机验证。
- Gateway 目录失败时可能显示旧缓存或静态表。目录可见不保证推理可用。
- Cloud 旧协议可能把非 JSON delta 当作正文，显式错误消息也可能含内部信息。避免直接转存原始流。详见 [兼容边界](docs/06-测试与验证矩阵.md)。
- 不实现：账号池、额度共享、限流绕过、多租户、数据库、Web 控制台。

完整分级与证据：[docs/06-测试与验证矩阵](docs/06-测试与验证矩阵.md)。

## Docs

架构、协议适配、路由语义、流与错误、验证矩阵、提交约定：[docs/00-架构总览](docs/00-架构总览与依赖方向.md) 起 8 篇（v0.2.2 校准）。版本变更史：[CHANGELOG](CHANGELOG.md)。提交与分支约定见 docs/07。

## License

[MIT](LICENSE) © 2026 ggbdpq
