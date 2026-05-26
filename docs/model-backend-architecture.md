# Model Backend Architecture

`win2claude` is now a Claude Code to Windsurf upstream Connect proxy.

The retained architecture has two layers:

1. Anthropic HTTP protocol layer
   - parses `/v1/messages`
   - validates Anthropic fields into canonical IR
   - classifies request fields as native/mapped, local-only, or unsupported
   - renders Anthropic JSON and SSE responses
   - rejects unsupported request fields explicitly, then applies response stop enforcement, assistant prefill trimming, and tool-use validation

2. Windsurf Connect pool backend
   - owns Windsurf account selection
   - owns upstream Connect transport to `server.self-serve.windsurf.com`
   - translates canonical IR to `GetChatMessage`
   - translates `GetChatMessage` response frames back to Anthropic message/SSE

The old local editor/runtime route was intentionally removed. The project now supports only the upstream Connect route.

## 请求边界术语

Anthropic 协议层是唯一的请求入口边界。每个字段离开这一层时，必须处在下面三种状态之一：

- `native/mapped`：字段语义已经确认，代理支持它，可以进入 IR 和后端渲染。
- `local-only`：parser 为了兼容 Claude Code 接受这个字段，记录一条明确 mapping，然后在后端执行前删除。Windsurf 不能收到它。
- `unsupported`：parser 在后端执行前直接返回 HTTP `400`。

`top-level` 指 `/v1/messages` 请求体最外层的直接字段，例如 `body.context_management`。`block-level` 指 system block、message content block、tool declaration 里的嵌套字段，例如 `body.system[0].cache_control`、`body.messages[0].content[0].cache_control`、`body.tools[0].cache_control`。

当前 local-only 的 Anthropic 字段是 `metadata`、`context_management`、`cache_control`、`output_config` 外壳、`output_config.format`、`output_format`。其中 `cache_control` 既可以出现在 top-level，也可以出现在 block-level；每一处都会被接受、标记为 local-only，并在构造 Windsurf backend body 前删除。`output_config.format` / `output_format` 是 Anthropic 结构化输出提示，目前没有抓包确认到 Windsurf 的对应强制字段，所以只接受并剥离，不承诺输出格式一定生效。

`output_config.effort` 不是静默剥离字段。Claude Code 源码会把模型功率写进 `body.output_config.effort`，取值是 `low`、`medium`、`high`、`xhigh`、`max`。Windsurf 抓包和 `WindsurfAPI/src/models.js` 证明 Opus 4.7 的功率体现在模型 UID 后缀上，所以 parser 会把 `effort` 放进 IR，Windsurf backend 再把 `claude-opus-4-7 + effort` 映射到 `claude-opus-4-7-low|medium|high|xhigh|max`。`output_config` 这个 JSON wrapper 本身仍然不会发给 Windsurf。

## Backend Contract

Backends live under `src/backends/`.

Required shape:

```js
{
  name: 'backend-name',
  health() {},
  async listModels({ incomingHeaders }) {},
  async messages({ body, ir, incomingHeaders, requestId }) {},
}
```

Optional account-management shape for dashboard support:

```js
{
  async listAccounts({ incomingHeaders }) {},
  async addAccount(input, { incomingHeaders }) {},
  async removeAccount(id, { incomingHeaders }) {},
  async probeAccount(id, { incomingHeaders }) {},
  async probeAllAccounts({ incomingHeaders }) {},
  async refreshCredits(id, { incomingHeaders }) {},
  async refreshAllCredits({ incomingHeaders }) {},
}
```

`listModels()` and `messages()` must return a BackendResult. Use the factories in `src/backends/result.js` instead of hand-rolling object literals:

- `{ kind: 'json', status, body, headers }`
- `{ kind: 'http-response', response, meta }`
- `{ kind: 'stream-handler', status, headers, handler, meta }`

The server validates every BackendResult before writing it to HTTP. Invalid shapes return a local Anthropic `api_error` instead of falling through an ad hoc branch. Backend implementations should prefer:

```js
import {
  jsonResult,
  httpResponseResult,
  streamHandlerResult,
} from './result.js';
```

## Backend

### `windsurf-connect-pool`

Default and only built-in backend.

Target upstream:

```text
POST https://server.self-serve.windsurf.com/exa.api_server_pb.ApiServerService/GetChatMessage
Content-Type: application/connect+proto
```

Current status:

- the backend seam is wired as the default and only built-in route
- `/v1/models` is served from `src/protocol/windsurf/model-catalog.js`
- account dashboard routes are available
- account store persistence, scheduling, cooldown, auth failure state, probe, and credit refresh are implemented
- account scheduling uses attempt-scoped leases, RPM reservation, inflight balancing, model capability filtering, and model-level cooldowns
- message execution posts gzipped Connect frames to upstream `GetChatMessage`
- non-stream responses are rendered as Anthropic JSON
- stream responses are rendered as Anthropic SSE by the backend stream-handler

The remaining real-world hardening work is concentrated behind this backend interface:

- hardening real-account login against upstream Devin/Auth1/PostAuth shape changes
- expanding token/session import UX beyond the current email/password dashboard path
- filling capture-backed mappings for document inputs and non-base64 image sources
- mapping additional Windsurf account entitlement details as more captures become available
- replacing aggregate-first streaming with lower-latency delta streaming if needed

### Account Scheduling

Each `/v1/messages` attempt acquires a lease from `WindsurfAccountPool`:

```js
{
  account,
  accountId,
  modelUid,
  reservationId,
  acquiredAt,
  proxy,
  callerKey,
  stickyHit
}
```

The lease is released in `finally` paths for non-stream requests and by the stream handler for true streaming requests. Selection filters out disabled/auth-error accounts, account cooldowns, model cooldowns, model blocklists, missing probed capability, attempted accounts, and local RPM-full accounts. Candidate ordering prefers lower inflight count, higher quota bucket, more RPM headroom, then older `lastUsedAt`.

Upstream or preflight model rate limits write `account.modelCooldowns[modelUid]` by default. This means a rate limit on `claude-opus-4-6-thinking` does not stop the same account from serving `claude-sonnet-4-6`. Generic account-wide cooldown is reserved for failures that cannot be tied to a model.

### Stream Retry Boundary

True streaming can retry another account only while no Anthropic SSE output has been written. Once a role/content/thinking/tool delta has reached the client, the backend stops transparent retry and emits a structured SSE `error` event for stream failures. Client aborts release the lease and stop reading upstream.

Buffered stream mode, used when local response semantics require the full message, follows the non-stream retry path because no SSE has been sent yet.

### Sticky Sessions

Optional sticky sessions bind `(callerKey, modelUid)` to the account that produced a successful response. `callerKey` is derived from local Anthropic metadata such as `conversation_id`, `session_id`, or `user_id`; this metadata is not forwarded to Windsurf. Sticky bindings are in-memory only, TTL-bound, and cleared when the account becomes unavailable.

## Reusable Modules

Kept for the new route:

- `src/server.js`
- `src/protocol/anthropic/*`
- `src/protocol/ir/*`
- `src/protocol/tools/*`
- `src/protocol/trace/*`
- `src/protocol/windsurf/model-catalog.js`
- `src/protocol/windsurf/protobuf-wire.js`
- `src/protocol/windsurf/usage.js`

Removed with the old route:

- local editor/runtime backends
- local request/trajectory translation modules
- local capture/probe tooling
- golden fixtures that asserted the removed route

Added for the Connect route:

- `src/protocol/windsurf/connect-frame.js`
- `src/protocol/windsurf/connect-chat.js`
- `src/protocol/windsurf/render-chat-request.js`
- `src/protocol/windsurf/render-anthropic-response.js`
- `src/backends/windsurf-account-store.js`
- `src/backends/windsurf-account-scheduler.js`
- `src/backends/windsurf-auth-client.js`

## Model Rewrite

Backend model routing is still configurable with `WIN2CLAUDE_MODEL_REWRITE`.

Format:

```bash
WIN2CLAUDE_MODEL_REWRITE='from=to,from2=to2'
```

Typical route when Claude Code asks for an unavailable model:

```bash
WIN2CLAUDE_MODEL_REWRITE='claude-opus-4-7=claude-opus-4.6,claude-opus-4.7=claude-opus-4.6'
```

## Model Catalog And Account Availability

模型信息分两层，不能混用：

- `/v1/models` 返回代理静态支持翻译的模型，也就是 `src/protocol/windsurf/model-catalog.js` 里的 catalog。它说明 win2claude 知道如何把某个 Claude model name 映射到 Windsurf model uid，但不保证当前 Windsurf 账号有权限或额度。
- `/dashboard/api/models` 返回 dashboard 诊断视图，包含 `supported_models` 和从账号 probe 结果聚合出来的 `available_models`。`available_models` 来自 `GetUserStatus` / `GetModelStatuses` 抓到的原始 model uid list，是账号实际暴露的能力线索。

`/v1/models` 仍保持 Anthropic-compatible list shape：

```json
{
  "object": "list",
  "data": [
    {
      "id": "claude-opus-4.7",
      "object": "model",
      "provider": "anthropic",
      "windsurf_uid": "claude-opus-4-7-medium",
      "source": "static_catalog"
    }
  ]
}
```

这些额外字段是非破坏性 metadata。Claude Code 只需要 `id` 和 `object` 也能继续工作。

账号 probe 结果会保留原始 UID：

```json
{
  "capabilities": {
    "models": ["claude-opus-4-7-medium"],
    "raw_model_uids": ["claude-opus-4-7-medium"],
    "get_user_status_model_uids": ["claude-opus-4-7-medium"],
    "get_model_statuses_model_uids": []
  }
}
```

如果 capabilities 为空，只代表这个账号还没探测到模型列表或上游没返回列表；不要把它解读成账号一定不支持任何模型。

## Model Effort

模型路由遵循两个规则：

- Claude/Anthropic family name 必须命中显式 alias/catalog，例如 `claude-haiku-4-5-20251001` -> `MODEL_PRIVATE_11`、`claude-sonnet-4-6` -> `claude-sonnet-4-6`。不能用正则把未知 `claude-*` 当成 Windsurf UID 直通。
- 已确认的 Windsurf UID 可以直通，例如 `claude-opus-4-7-high`、`MODEL_PRIVATE_11`、`gpt-5-3-codex-high`。

Claude Code 的功率选择不在 `model` 字符串里。源码里 `src/services/api/claude.ts` 会把解析后的功率写到 `output_config.effort`，例如：

```json
{
  "model": "claude-opus-4-7",
  "thinking": { "type": "adaptive" },
  "output_config": { "effort": "xhigh" }
}
```

Windsurf 的对应语义在模型 UID 上。已确认的 Opus 4.7 映射：

| Claude Code `output_config.effort` | Windsurf model uid |
| --- | --- |
| 无 | `claude-opus-4-7-medium` |
| `low` | `claude-opus-4-7-low` |
| `medium` | `claude-opus-4-7-medium` |
| `high` | `claude-opus-4-7-high` |
| `xhigh` | `claude-opus-4-7-xhigh` |
| `max` | `claude-opus-4-7-max` |

如果 `thinking.type` 是明确的 `enabled`，并且 Windsurf catalog 有对应 `-thinking` UID，backend 会优先选 `medium-thinking`、`high-thinking`、`xhigh-thinking`。`max-thinking` 目前没有在抓包/catalog 中确认，所以 `max + thinking` 退到 `claude-opus-4-7-max`。
