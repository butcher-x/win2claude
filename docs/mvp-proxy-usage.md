# Proxy Usage

`win2claude` exposes an Anthropic Messages-compatible HTTP API for Claude Code.

The intended production route is:

```text
Claude Code
  -> win2claude /v1/messages
  -> Windsurf account pool
  -> Windsurf upstream Connect GetChatMessage
  -> Anthropic-compatible JSON/SSE response
```

The old local Windsurf language-server route has been deleted.

## Start

```bash
cd /Users/butcher/Projects/win2claude

HOST=127.0.0.1 \
PORT=3046 \
npm start
```

Expected proxy:

```text
http://127.0.0.1:3046
```

Dashboard:

```text
http://127.0.0.1:3046/dashboard
```

## Claude Code

Point Claude Code at:

```bash
ANTHROPIC_BASE_URL=http://127.0.0.1:3046 \
ANTHROPIC_AUTH_TOKEN=test \
claude
```

Use a model from `/v1/models`, currently:

```text
claude-opus-4.6
claude-opus-4.6-thinking
claude-sonnet-4.6
claude-sonnet-4.6-thinking
claude-haiku-4.5
claude-opus-4.7
```

## Anthropic 请求字段边界

`/v1/messages` 接收 Claude Code 发来的 Anthropic 风格 JSON 请求。代理会把字段分成三类：

- `native/mapped`：明确支持。字段会进入 IR，并被翻译成 Windsurf `GetChatMessage`。
- `local-only`：兼容性接受。parser 会在 `ir.mappings` 里记录 `status: "local-only"`，然后在生成后端请求前删除。Windsurf 永远看不到这些字段。
- `unsupported`：明确不支持。parser 在入口直接返回 HTTP `400`，不会执行后端。

错误和 trace 里的名字都是路径名：

- `top-level` 或 `body-level`：请求 JSON 最外层的字段，例如 `body.metadata`、`body.context_management`、`body.cache_control`。
- `block-level`：嵌在某个块里的字段，例如 `body.system[1].cache_control`、`body.messages[0].content[0].cache_control`、`body.tools[0].cache_control`。
- `IR`：parser 解析后的代理内部请求对象。只有代理或后端真正需要理解的字段才应该留在 IR 里。
- `backend body`：协议层传给后端的 Anthropic 形状请求体。所有 `local-only` 字段在这里之前必须已经被删掉。

当前 `local-only` 策略：

| 输入路径 | 对 Anthropic/Claude Code 的含义 | 代理行为 |
| --- | --- | --- |
| `body.metadata` | 调用方自己的元数据 | 接受，记录为 local-only，删除 |
| `body.context_management` | Anthropic 云端上下文清理提示 | 接受，记录为 local-only，删除 |
| `body.cache_control` | Anthropic prompt cache 提示 | 接受，记录为 local-only，删除 |
| `body.output_config` | Anthropic 输出配置外壳 | 外壳删除；其中 `effort` 会被读取用于选 Windsurf 模型功率 |
| `body.output_config.effort` | Claude Code 选择的功率，`low` / `medium` / `high` / `xhigh` / `max` | 进入 IR，映射成 Windsurf model uid 后缀 |
| `body.output_config.format` | Anthropic 结构化输出/JSON schema 提示 | 接受，记录为 local-only，删除 |
| `body.output_format` | 已废弃的 Anthropic 结构化输出提示 | 接受，记录为 local-only，删除 |
| `body.system[*].cache_control` | 挂在 system block 上的 cache 提示 | 接受，记录为 local-only，删除 |
| `body.messages[*].content[*].cache_control` | 挂在 message content block 上的 cache 提示 | 接受，记录为 local-only，删除 |
| `body.tools[*].cache_control` | 挂在 tool declaration 上的 cache 提示 | 接受，记录为 local-only，删除 |

说人话：`metadata`、`context_management`、`cache_control`、`output_config.format`、`output_format` 这些字段目前只是为了让 Claude Code 的请求不要因为兼容字段直接失败。它们没有被实现到 Windsurf。parser 会明确记录“看见了这个字段，并按 local-only 删除”，然后在渲染 Windsurf 请求前删掉。它们不会被转发，也不会改变 Windsurf 模型行为。

`output_config.effort` 是例外：Claude Code 用它表达“这轮要用什么功率”。Windsurf 不接收 `output_config` 这个 JSON 字段，但 Windsurf 的模型名本身带功率后缀，所以代理会把它翻译到模型 UID：

| Claude Code 输入 | Windsurf field 21 |
| --- | --- |
| `model: "claude-opus-4-7"` + 无 `effort` | `claude-opus-4-7-medium` |
| `output_config.effort: "low"` | `claude-opus-4-7-low` |
| `output_config.effort: "medium"` | `claude-opus-4-7-medium` |
| `output_config.effort: "high"` | `claude-opus-4-7-high` |
| `output_config.effort: "xhigh"` | `claude-opus-4-7-xhigh` |
| `output_config.effort: "max"` | `claude-opus-4-7-max` |

`output_config.format` / `output_format` 的含义是“要求 Anthropic 按 JSON schema 之类的格式输出”。Windsurf 抓包里还没有确认对应的强制输出格式字段，所以代理现在只能接受并剥离，不能保证模型真的按 schema 输出。

输入示例：

```json
{
  "model": "claude-opus-4.6",
  "max_tokens": 128,
  "metadata": { "request_id": "local" },
  "context_management": {
    "edits": [{ "type": "clear_tool_uses_20250919" }]
  },
  "output_config": {
    "effort": "xhigh",
    "format": { "type": "json_schema", "schema": { "type": "object" } }
  },
  "cache_control": { "type": "ephemeral" },
  "system": [
    {
      "type": "text",
      "text": "Be concise.",
      "cache_control": { "type": "ephemeral" }
    }
  ],
  "messages": [
    {
      "role": "user",
      "content": [
        {
          "type": "text",
          "text": "hello",
          "cache_control": { "type": "ephemeral" }
        }
      ]
    }
  ],
  "tools": [
    {
      "name": "Read",
      "description": "Read a file",
      "input_schema": { "type": "object" },
      "cache_control": { "type": "ephemeral" }
    }
  ]
}
```

后端执行前，代理传下去的是等价于下面这个已经剥离过的请求体：

```json
{
  "model": "claude-opus-4.6",
  "max_tokens": 128,
  "system": [
    {
      "type": "text",
      "text": "Be concise."
    }
  ],
  "messages": [
    {
      "role": "user",
      "content": [
        {
          "type": "text",
          "text": "hello"
        }
      ]
    }
  ],
  "tools": [
    {
      "name": "Read",
      "description": "Read a file",
      "input_schema": { "type": "object" }
    }
  ]
}
```

当前仍然属于 `unsupported` 的例子，是那些没有 Windsurf 映射的供应商控制字段，例如 `sampling`、`service_tier`、`speed`、`mcp_servers`、`container`、`inference_geo`、`user_profile_id`。Claude Code 可能会在子代理请求里发送 `temperature`、`top_p`、`top_k`；这些字段会被接受并记录为 local-only，但不会转写到 Windsurf generation options。抓包只证明 Windsurf 固定发送 `0.4/0.4/50`，不能把这些字段当作已支持的可调采样参数。

## Current Backend Status

The default backend is `windsurf-connect-pool`.

It is the only built-in backend and now executes the upstream Windsurf Connect route:

```text
POST /exa.api_server_pb.ApiServerService/GetChatMessage
content-type: application/connect+proto
connect-content-encoding: gzip
```

`/v1/messages` returns Anthropic-compatible JSON for non-stream requests and Anthropic SSE for `stream: true`. The old LS/Cascade path remains deleted.

If no usable account is present, `/v1/messages` returns a local Anthropic error:

```json
{"error":{"type":"api_error","code":"windsurf_account_unavailable"}}
```

## Environment

```bash
# HTTP listener
HOST=127.0.0.1
PORT=3046

# Account store. Default: .win2claude/accounts.json
WIN2CLAUDE_ACCOUNT_STORE=/absolute/path/accounts.json

# Upstream Windsurf Connect base URL.
WIN2CLAUDE_UPSTREAM_BASE_URL=https://server.self-serve.windsurf.com

# Optional model aliases, comma-separated or JSON object.
WIN2CLAUDE_MODEL_REWRITE='claude-opus-4-7=claude-opus-4.6'

# Debug request/backend events printed to stdout.
WIN2CLAUDE_DEBUG=1

# Redacted inbound Anthropic request capture.
WIN2CLAUDE_REQUEST_CAPTURE_DIR=.tmp/request-captures

# Full-fidelity trace. This is intentionally unredacted and includes raw
# Authorization headers, Anthropic request bodies, Windsurf Connect request
# bytes, Windsurf response bytes, parsed events, and error objects.
WIN2CLAUDE_TRACE_DIR=.tmp/trace

# Local request/body and account cooldown knobs.
WIN2CLAUDE_MAX_BODY_BYTES=20971520
WIN2CLAUDE_ACCOUNT_COOLDOWN_MS=60000

# Account scheduler knobs.
WIN2CLAUDE_RPM_WINDOW_MS=60000
WIN2CLAUDE_RPM_FREE=10
WIN2CLAUDE_RPM_PRO=60
WIN2CLAUDE_RPM_UNKNOWN=20
WIN2CLAUDE_STALE_INFLIGHT_MS=120000
WIN2CLAUDE_PREFLIGHT_RATE_LIMIT=0
WIN2CLAUDE_STICKY_SESSION=0
WIN2CLAUDE_STICKY_SESSION_TTL_MS=1800000
WIN2CLAUDE_STICKY_SESSION_MAX=10000
WIN2CLAUDE_DROUGHT_RESTRICT_PREMIUM=0
WIN2CLAUDE_DROUGHT_THRESHOLD=5
WIN2CLAUDE_ACCOUNT_MAINTENANCE=0
```

## Account Store

The default persistent store is:

```text
.win2claude/accounts.json
```

The backend creates the directory with `0700` and the file with `0600`. Public dashboard/API responses redact `password`, `sessionToken`, `apiKey`, `jwt`, `refresh_token`, `access_token`, `api_key`, and raw token material.

Dashboard import accepts Windsurf email/password credentials. The backend runs the Devin/Auth1 login route, exchanges it through `WindsurfPostAuth`, stores the returned `devin-session-token$...`, probes the account, and saves a chat JWT when `GetUserJwt` succeeds:

```bash
curl -sS http://127.0.0.1:3046/dashboard/api/accounts \
  -H 'content-type: application/json' \
  -d '{"email":"you@example.com","password":"..."}'
```

Backend/store level also supports token material for controlled local testing or manual account bootstrap. Add it through the store constructor in tests or by writing a private store entry with this shape:

```json
{
  "version": 1,
  "accounts": [
    {
      "id": "acc_local",
      "email": "you@example.com",
      "method": "token",
      "status": "active",
      "credentials": {
        "sessionToken": "devin-session-token$...",
        "jwt": "<windsurf jwt>"
      },
      "tier": "unknown",
      "blockedModels": [],
      "modelCooldowns": {},
      "addedAt": "2026-05-20T00:00:00.000Z"
    }
  ]
}
```

After writing manual token material, keep file permissions private:

```bash
chmod 700 "$(dirname "$WIN2CLAUDE_ACCOUNT_STORE")"
chmod 600 "$WIN2CLAUDE_ACCOUNT_STORE"
```

## Dashboard Account Routes

The dashboard API remains as the account-pool surface:

```text
GET    /dashboard/api/status
GET    /dashboard/api/accounts
POST   /dashboard/api/accounts       {"email":"...","password":"..."}
POST   /dashboard/api/accounts/probe-all
POST   /dashboard/api/accounts/:id/probe
POST   /dashboard/api/accounts/refresh-credits
POST   /dashboard/api/accounts/:id/refresh-credits
PATCH  /dashboard/api/accounts/:id  {"status":"active","blockedModels":[],"resetErrors":true,"clearCooldowns":true}
DELETE /dashboard/api/accounts/:id
```

Compatibility auth routes also remain:

```text
GET    /auth/status
GET    /auth/accounts
POST   /auth/login
DELETE /auth/accounts/:id
```

The account pool persists accounts, leases an account per attempt, reserves local RPM before the upstream call, balances by inflight count, applies model-level cooldown after model `429`, records auth failures after `401/403`, and supports dashboard probe/credit refresh through mocked or real Connect RPCs.

Runtime-only fields such as `_rpmHistory`, `_inflight`, `_inflightAt`, sticky hits, and reservation sequence counters are not written to `accounts.json`. Persistent scheduling fields include `blockedModels`, `modelCooldowns`, `tierManual`, `errorCount`, `lastRateLimitAt`, `lastAuthErrorAt`, and `lastTransientErrorAt`.

When `WIN2CLAUDE_STICKY_SESSION=1`, successful calls bind `(caller metadata, model uid)` to the winning account for the TTL. The binding is in memory only and is cleared when the account becomes unavailable. `body.metadata.conversation_id`, `session_id`, then `user_id` are used as the caller key source; the metadata is still not forwarded to Windsurf.

When `WIN2CLAUDE_PREFLIGHT_RATE_LIMIT=1`, the backend calls `CheckUserMessageRateLimit` before `GetChatMessage`. A denied preflight refunds the local RPM reservation, writes a model cooldown, and tries another eligible account without burning a chat RPC. Preflight errors fail open.

## Kept Behavior

The proxy still:

- validates Anthropic request shape through IR
- rejects unsupported server tools
- rejects unsupported request fields such as sampling controls
- accepts caller `metadata` only as local request metadata and never forwards it to Windsurf
- accepts `context_management` only as local request metadata and never forwards it to Windsurf
- accepts `cache_control` only as local prompt-cache metadata and never forwards it to Windsurf
- preserves `system`, messages, tools, tool_choice, thinking, and stop sequences in IR
- validates returned `tool_use` blocks against declared tools
- enforces stop sequences on transformed responses
- applies assistant prefill continuation on transformed responses
- supports `WIN2CLAUDE_MODEL_REWRITE`

## Smoke

Automated tests use mocked upstream Connect frames. Real account smoke needs valid Windsurf account material in the account store.

Start the service:

```bash
HOST=127.0.0.1 PORT=3046 npm start
```

Start the service with full request/upstream tracing:

```bash
mkdir -p .tmp/logs .tmp/request-captures .tmp/trace

pids=$(lsof -tiTCP:3046 -sTCP:LISTEN)
[ -n "$pids" ] && kill $pids

LOG=".tmp/logs/win2claude-$(date +%Y%m%d-%H%M%S).log"

HOST=127.0.0.1 \
PORT=3046 \
WIN2CLAUDE_DEBUG=1 \
WIN2CLAUDE_REQUEST_CAPTURE_DIR=.tmp/request-captures \
WIN2CLAUDE_TRACE_DIR=.tmp/trace \
npm start 2>&1 | tee "$LOG"
```

Check health and models:

```bash
curl -sS http://127.0.0.1:3046/health
curl -sS http://127.0.0.1:3046/v1/models
```

Send a direct non-stream request:

```bash
curl -sS http://127.0.0.1:3046/v1/messages \
  -H 'authorization: Bearer test' \
  -H 'anthropic-version: 2023-06-01' \
  -H 'content-type: application/json' \
  -d '{"model":"claude-opus-4.6","max_tokens":128,"messages":[{"role":"user","content":"hello"}]}'
```

Then run Claude Code:

```bash
ANTHROPIC_BASE_URL=http://127.0.0.1:3046 \
ANTHROPIC_AUTH_TOKEN=test \
claude
```

## Account Pool Runbook

Full-pool model rate limit:

- Check `/dashboard/api/accounts` for `modelCooldowns` and last error messages.
- Check `/dashboard/api/models` to confirm the model UID is available on at least one probed account.
- High effort Opus 4.7 rate limits return a `fallback_model` hint such as `claude-opus-4-7-high` -> `claude-opus-4-7-medium`; the proxy does not silently downgrade the request.

Account `auth_error`:

- Probe the account from the dashboard. If the probe succeeds, the account returns to `active`.
- If the probe fails, remove and re-import the account so the session token/JWT can be refreshed.
- Dashboard `PATCH /dashboard/api/accounts/:id` with `{"resetErrors":true}` clears local error counters, but it does not repair invalid upstream credentials.

Sticky session issues:

- Sticky bindings are process-local. Restarting the proxy clears them.
- Disable with `WIN2CLAUDE_STICKY_SESSION=0` if a caller is pinned to a low-quota account.
- A sticky account that enters cooldown/auth_error is automatically cleared and normal scheduling resumes.

Drought mode:

- Drought mode only triggers when enabled and all eligible accounts with known quota are below `WIN2CLAUDE_DROUGHT_THRESHOLD`.
- Disable with `WIN2CLAUDE_DROUGHT_RESTRICT_PREMIUM=0`.
- Accounts without quota data do not force drought; run credit refresh/probe first if dashboard quota looks stale.
