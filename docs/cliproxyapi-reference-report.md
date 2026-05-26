# CLIProxyAPI 详细阅读报告

目标项目：`/Users/butcher/Projects/CLIProxyAPI`

阅读重点：号池调度、账号选择、JWT/Token 刷新、模型路由、上游请求封装、上游错误映射、重试、trace/request-log，以及 dashboard 账号管理。

## 0. 本次回溯校正摘要

按原报告逐条回溯源码后，修正了以下关键点：

- `Auth`、`QuotaState`、`ModelState`、`DisableCoolingOverride`、`RequestRetryOverride`、`ProviderRefreshLead` 等账号池核心类型实际位于 `sdk/cliproxy/auth/types.go`；`sdk/cliproxy/types.go` 主要是 SDK provider/watcher 接口。
- `modelCooldownError` 不是“只要无可用账号且存在冷却”就返回；只有所有候选都因 cooldown 阻塞并且存在最早恢复时间时才返回 429，否则返回 `auth_unavailable` 或 `auth_not_found`。
- `SessionAffinitySelector` 的 session ID 优先从请求体 payload 的 `metadata.user_id` 解析 Claude Code session，其次才是 headers、请求体中非 Claude Code `metadata.user_id`、`conversation_id` 和消息 hash；hash fallback 还会返回 primary/fallback 两个 ID，用于把后续轮次继承到首轮绑定。
- fast scheduler 只在当前 selector 是 `RoundRobinSelector` 或 `FillFirstSelector` 时参与 `Pick`；开启 `routing.session-affinity` 后 selector 变成 `SessionAffinitySelector`，执行路径会回落到 legacy selector，同时 scheduler 仍维护增量状态供内置 selector 和热切换使用。
- `disable-cooling` 会记录错误状态，但把 `NextRetryAfter` 置空；selector 看到没有 future retry time 时不会把该账号/模型作为冷却阻塞。
- `max-retry-credentials` 是 `Config` 字段，并通过 `applyRetryConfig -> SetRetryConfig` 生效；management basic routes 中只有 `/request-retry` 和 `/max-retry-interval` 的独立端点，`max-retry-credentials` 需要通过 `/config.yaml` 或配置文件链路修改。

## 1. 项目定位

`CLIProxyAPI` 是一个 Go 实现的多 Provider 代理服务。它把 OpenAI Responses、Claude Messages、Gemini、Codex、Grok/xAI、OpenAI-compatible、Antigravity 等后端统一挂到兼容 API 上，并把账号池、模型注册、失败冷却、OAuth 刷新、上游请求日志和管理面板放在同一套运行时中。

核心设计不是“每次请求临时扫描账号并直接转发”，而是：

1. 启动和配置更新时把账号加载到 `coreauth.Manager`。
2. 每个账号按 Provider 注册它可用的模型到全局 `ModelRegistry`。
3. 请求入口根据模型查可用 Provider。
4. `coreauth.Manager` 使用调度器选择账号。
5. Executor 在选定账号上发起真实上游请求。
6. 成功或失败通过 `MarkResult` 写回账号状态、模型状态、全局模型注册表和最近请求统计。
7. management/dashboard API 直接读写同一个账号池与配置。

主要入口：

| 功能 | 参考文件 |
| --- | --- |
| SDK 构建、配置装配 | `/Users/butcher/Projects/CLIProxyAPI/sdk/cliproxy/builder.go` |
| 服务层账号注册、executor 注册、热更新 | `/Users/butcher/Projects/CLIProxyAPI/sdk/cliproxy/service.go` |
| 账号模型和账号字段 | `/Users/butcher/Projects/CLIProxyAPI/sdk/cliproxy/auth/types.go` |
| 核心调度、执行、刷新、失败记账 | `/Users/butcher/Projects/CLIProxyAPI/sdk/cliproxy/auth/conductor.go` |
| selector 和 session affinity | `/Users/butcher/Projects/CLIProxyAPI/sdk/cliproxy/auth/selector.go` |
| 快速调度器 | `/Users/butcher/Projects/CLIProxyAPI/sdk/cliproxy/auth/scheduler.go` |
| 自动刷新循环 | `/Users/butcher/Projects/CLIProxyAPI/sdk/cliproxy/auth/auto_refresh_loop.go` |
| 全局模型注册表 | `/Users/butcher/Projects/CLIProxyAPI/internal/registry/model_registry.go` |
| HTTP API 到 manager 的桥接 | `/Users/butcher/Projects/CLIProxyAPI/sdk/api/handlers/handlers.go` |
| management/dashboard API | `/Users/butcher/Projects/CLIProxyAPI/internal/api/handlers/management/*.go` |

## 2. 账号池数据结构

账号结构定义在 `sdk/cliproxy/auth/types.go`，这是整个调度系统的状态核心。

关键字段：

- `ID`：内部唯一标识。
- `Index`：dashboard 暴露的短索引，`EnsureIndex()` 会从文件名、API key 或 ID 派生稳定索引。
- `Provider`：如 `codex`、`claude`、`gemini`、`antigravity`、`openai-compatibility`。
- `Prefix`：模型前缀，支持同一 Provider 下按前缀区分路由。
- `FileName` / `Storage` / `Metadata` / `Attributes`：文件账号、OAuth token、API key、proxy、headers、priority 等都从这里来。
- `Disabled` / `Unavailable` / `Status` / `StatusMessage`：账号可用性。
- `Quota`：账号级配额冷却状态，包含 `Exceeded`、`Reason`、`NextRecoverAt`、`BackoffLevel`。
- `ModelStates`：模型级可用性，每个账号可以只对某个模型进入冷却，不必禁用整个账号。
- `LastError` / `NextRetryAfter` / `NextRefreshAfter` / `LastRefreshedAt`：错误、重试、刷新调度。
- `Success` / `Failed` / `recentRequests`：dashboard 展示与 API key usage 统计。

`Clone()` 会深拷贝 map、model state 和 runtime 相关字段，调度器和管理 API 都依赖 clone 来避免外部直接改内部状态。

可参考：

- `/sdk/cliproxy/auth/types.go`
- `/sdk/cliproxy/auth/status.go`
- `/sdk/cliproxy/auth/errors.go`

## 3. 服务启动与账号注册

`sdk/cliproxy/builder.go` 的 `Build()` 负责组装运行时：

- 根据 `cfg.Routing.Strategy` 创建默认 selector：
  - `fill-first` 使用 `FillFirstSelector`
  - 默认使用 `RoundRobinSelector`
- 如果开启 `cfg.Routing.SessionAffinity`，外层包一层 `SessionAffinitySelector`。
- 创建 `coreauth.NewManager(tokenStore, selector, nil)`。
- 设置 request retry、model alias、per-auth proxy `RoundTripper` provider。

`sdk/cliproxy/service.go` 负责把配置和文件账号真正接入 manager：

- `applyCoreAuthAddOrUpdate`：
  - 先注册或更新 auth 到 `coreManager`
  - 再为该 auth 注册模型
  - reconcile auth 的 `ModelStates`
  - 刷新 scheduler entry
- `applyCoreAuthRemoval`：
  - 从 model registry 注销该 auth 的模型
  - 从 manager disable/remove
  - 对 Codex websocket 账号关闭对应会话
- `ensureExecutorsForAuth`：
  - 根据 `auth.Provider` 注册 executor
  - `codex` 使用 `NewCodexAutoExecutor`
  - `claude` 使用 `NewClaudeExecutor`
  - `antigravity` 使用 `NewAntigravityExecutor`
  - 其他 Provider 使用 Gemini、Vertex、Kimi、xAI 或 OpenAI-compatible executor
- `applyConfigUpdate`：
  - 热更新 routing strategy、session affinity、retry、pprof、home、model alias
  - 重新绑定 executor 和 scheduler

这套结构值得直接参考：账号池不是 dashboard 自己维护一份，而是统一由 manager 管理，dashboard 只是管理入口。

## 4. 账号选择：Selector 与 Scheduler

### 4.1 传统 selector

`sdk/cliproxy/auth/selector.go` 定义三类 selector：

- `RoundRobinSelector`
- `FillFirstSelector`
- `SessionAffinitySelector`

`getAvailableAuths` 做通用过滤：

- 过滤 disabled auth。
- 过滤账号级 `Unavailable` 且 `NextRetryAfter` 仍在未来的账号。
- 过滤模型级 `ModelStates[model]` 中 `Unavailable` 且 `NextRetryAfter` 仍在未来的状态。
- `Quota.Exceeded` 本身不单独阻塞；它在已有 future `NextRetryAfter` 时把 block reason 归类为 cooldown。
- 按 `priority` 分组，只返回最高 priority 的可用账号。
- 只有当所有候选都因为 cooldown 阻塞并且存在最早恢复时间时，才返回 `modelCooldownError`；HTTP 状态是 429，并带 `Retry-After` 语义。混有 disabled、unsupported 或其他 blocked 原因时返回 `auth_unavailable`。

`RoundRobinSelector.Pick` 使用 `provider:model` 维度的 cursor。Gemini CLI virtual parent 会先按 parent group 轮询，再在 group 内轮询，避免同一个真实账号的多个 project 抢占轮询公平性。

`FillFirstSelector.Pick` 选择最高优先级下第一个可用账号，适合主账号优先、备账号兜底。

### 4.2 Session affinity

`SessionAffinitySelector` 在 selector 外层做“会话到账号”的粘性绑定。

会话 ID 提取来源包括：

- 请求体 payload 中 Claude Code 风格的 `metadata.user_id`
- `X-Session-ID`
- `Session_id`
- `X-Amp-Thread-Id`
- `X-Client-Request-Id`
- 请求体 payload 中非 Claude Code 格式的 `metadata.user_id`
- `conversation_id`
- 或从 messages 内容 hash 出 fallback session

cache key 形如：

```text
provider::sessionID::model
```

消息 hash fallback 会返回两个 ID：primary ID 包含首个 assistant 内容，fallback ID 不包含 assistant 内容。`Pick` 先查 primary 绑定，再查 fallback 绑定，因此第二轮请求可以继承第一轮只由 system/user 内容建立的账号绑定。

缓存命中后，如果原 auth 仍可用，就继续返回该 auth；如果 auth 冷却、禁用或不支持模型，则重新选择并覆盖绑定。TTL cache 实现在 `/sdk/cliproxy/auth/session_cache.go`。

### 4.3 快速 scheduler

`sdk/cliproxy/auth/scheduler.go` 是项目真正高性能的调度路径。`Manager` 只有在 selector 是内置 selector 时才使用 fast path，源码中的内置 selector 仅指 `RoundRobinSelector` 和 `FillFirstSelector`。

注意：开启 `routing.session-affinity` 后，当前 selector 是 `SessionAffinitySelector`，`useSchedulerFastPath()` 会返回 false，实际选号走 legacy selector 路径；scheduler 仍会在 Register/Update/MarkResult 时维护增量状态，以支持关闭 session affinity 或切换回内置 selector 后继续使用。

核心结构：

- `authScheduler`
  - provider -> model shard
- `providerScheduler`
  - 管理某个 Provider 下所有账号
- `modelScheduler`
  - 管理某个 Provider + model 的 ready/cooldown/blocked/disabled 分片
- `readyBucket`
  - 按 priority 分组
- `cooldownQueue`
  - 按 `NextRetryAfter` 排序

关键行为：

- `upsertAuth` 增量更新单个账号，不必全量重建。
- `removeAuth` 移除账号。
- `pickSingle` 处理单 Provider 选择。
- `pickMixed` 处理多个 Provider 同时可服务一个模型时的选择。
- `ensureModelLocked` 懒构建某个模型 shard，并把已过期 cooldown 账号重新提升。
- `pickReadyLocked` 在最高 priority ready bucket 中选择。
- `pickGroupedRoundRobin` 支持 virtual parent 分组轮询。
- 支持 pinned auth：metadata 中的 `PinnedAuthMetadataKey` 会强制只选指定 auth。
- 支持 `DisallowFreeAuthMetadataKey`：Codex free plan 可被过滤。
- 支持 websocket 优先：Codex websocket 下游会优先选择 websocket-enabled auth。

这部分是“号池调度”最值得参考的实现：选择逻辑不直接遍历所有账号，而是把账号状态预聚合成按 provider/model/priority 的 ready view。

## 5. 请求执行链路

入口在 `/sdk/api/handlers/handlers.go`：

1. Handler 解析 model。
2. `getRequestDetailsWithOptions`：
   - 处理 `auto` 模型。
   - 保留 thinking suffix。
   - 禁止非 image endpoint 使用 `gpt-image-2`。
   - Home 模式下直接路由到 `home`。
   - 非 Home 模式下调用 `util.GetProviderName(baseModel)`。
3. `util.GetProviderName` 只从全局 `ModelRegistry` 查 provider；当前实现没有字符串 heuristic fallback。
4. 构造 `coreexecutor.Request` 和 `coreexecutor.Options`。
5. metadata 写入：
   - requested model
   - request path
   - pinned auth
   - selected auth callback
   - execution session
   - disallow free auth
   - reasoning effort
6. 调用 `AuthManager.Execute` / `ExecuteCount` / `ExecuteStream`。

`sdk/cliproxy/auth/conductor.go` 的 `Execute` 和 `ExecuteStream` 会进入：

- `executeMixedOnce`
- `executeCountMixedOnce`
- `executeStreamMixedOnce`

这些函数每次请求都会维护：

- `tried`：本轮已经选过的 auth，避免重复选。
- `attempted`：真正执行过的 auth，用于 `max-retry-credentials`。
- `lastErr`：当后续 pick 失败时返回最近一次上游错误。

选中账号后执行顺序：

1. `pickNextMixed` 选账号和 executor。
2. `publishSelectedAuthMetadata` 把 auth ID 回写到 metadata/callback。
3. `roundTripperFor(auth)` 注入 per-auth proxy transport 到 context。
4. `preparedExecutionModels` 计算真实上游模型候选。
5. `prepareRequestAuth` 做 request-time auth 准备。
6. 对每个 upstream model 调 executor。
7. 每个成功/失败都调用 `MarkResult`。
8. 对 request-shape 错误不再换账号重试。

## 6. JWT / Token 刷新

### 6.1 通用刷新框架

`coreauth.Manager` 定义 Provider executor 接口：

- `Refresh(ctx, auth)`
- 可选 `RequestAuthPreparer`
- 可选 `RefreshEvaluator`

后台自动刷新：

- `/sdk/cliproxy/auth/auto_refresh_loop.go`
- `/sdk/cliproxy/auth/conductor.go`

`StartAutoRefresh` 创建 heap-based auto refresh loop，默认检查间隔 5 秒，默认 worker 并发 16，也可由 `AuthAutoRefreshWorkers` 调整。

`shouldRefresh` 判断逻辑：

- 如果账号有 unauthorized failure，则不刷新。
- 如果 `NextRefreshAfter` 还没到，则不刷新。
- 如果 runtime 实现 `RefreshEvaluator`，优先使用它。
- 否则根据：
  - metadata/attributes 中的 `refresh_interval_seconds` 等字段
  - `ExpirationTime()`
  - `ProviderRefreshLead(provider, runtime)`
  - `LastRefreshedAt` 或 metadata `last_refresh`

`refreshAuth` 行为：

- clone 当前 auth。
- 调 provider executor 的 `Refresh`。
- unauthorized 错误会把账号置为 `Unavailable + StatusError + unauthorized`，并停止下一次刷新。
- 其他错误会设置 `NextRefreshAfter = now + 5m`。
- 成功后保存 `LastRefreshedAt`、清空 `NextRefreshAfter` 和 `LastError`，再 `Update`。
- 如果 executor 说成功但 `shouldRefresh` 仍然为 true，则设置 30 秒 ineffective backoff，避免刷新 tight-loop。

### 6.2 Codex OAuth / JWT

参考文件：

- `/internal/auth/codex/openai_auth.go`
- `/internal/auth/codex/token.go`
- `/internal/runtime/executor/codex_executor.go`

Codex OAuth：

- Auth URL：`https://auth.openai.com/oauth/authorize`
- Token URL：`https://auth.openai.com/oauth/token`
- 使用 PKCE。
- scope 包含 `openid email profile offline_access`。
- token response 包含 `access_token`、`refresh_token`、`id_token`、`expires_in`。
- `ParseJWTToken(id_token)` 用于提取 account id、email、plan 等信息。

刷新：

- `CodexExecutor.Refresh` 从 `auth.Metadata["refresh_token"]` 取 refresh token。
- 调 `CodexAuth.RefreshTokensWithRetry(ctx, refreshToken, 3)`。
- 成功后写回：
  - `id_token`
  - `access_token`
  - `refresh_token`
  - `account_id`
  - `email`
  - `expired`
  - `type=codex`
  - `last_refresh`
- `refresh_token_reused` 被视为不可重试。

Codex 请求实际用 `access_token` 作为 Bearer token；JWT 主要用于身份/账号信息解析和 dashboard 展示。

### 6.3 Claude OAuth

参考文件：

- `/internal/auth/claude/anthropic_auth.go`
- `/internal/auth/claude/token.go`
- `/internal/runtime/executor/claude_executor.go`

Claude OAuth：

- Auth URL：`https://claude.ai/oauth/authorize`
- Token URL：`https://api.anthropic.com/v1/oauth/token`
- 使用 PKCE。
- scope 包含 profile、inference、claude_code sessions、MCP、file upload。
- refresh 使用 JSON body。

刷新防抖：

- `singleflight.Group` 避免同一个 refresh token 并发刷新。
- 429 会解析 `Retry-After` 或 `Retry-After-Ms`，并把 refresh token 加入短期 block map。
- backoff clamp 在 5 秒到 5 分钟之间。
- `RefreshTokensWithRetry` 会最多重试 3 次，但不可重试错误会提前停止。

`ClaudeExecutor.Refresh` 写回：

- `access_token`
- `refresh_token`
- `email`
- `expired`
- `type=claude`
- `last_refresh`

### 6.4 Antigravity OAuth

参考文件：

- `/internal/auth/antigravity/auth.go`
- `/internal/runtime/executor/antigravity_executor.go`

Antigravity 的 `ensureAccessToken` 是 request-time 关键逻辑：

- 如果 `access_token` 存在且 `tokenExpiry` 晚于 `now + refreshSkew`，直接使用。
- 否则先尝试 Home 刷新。
- 再 fallback 到 `refreshToken`，向 `https://oauth2.googleapis.com/token` 发 `grant_type=refresh_token`。
- 成功后写回：
  - `access_token`
  - `refresh_token`
  - `expires_in`
  - `timestamp`
  - `expired`
  - `type=antigravity`
- 刷新后会尝试 `ensureAntigravityProjectID`，并更新 AI credits balance hint。

Antigravity 还实现了 `RequestAuthPreparer`：

- `ShouldPrepareRequestAuth`：缺少 project id 时需要准备。
- `PrepareRequestAuth`：先确保 access token，再抓取 project id，写回 `metadata["project_id"]`。

这点很适合参考到账号池：有些账号只有 token 不足以发请求，必须在第一次请求前补全 runtime metadata。

## 7. 模型路由

模型路由由三层组成：

### 7.1 全局 ModelRegistry

参考文件：

- `/internal/registry/model_registry.go`
- `/internal/registry/model_definitions.go`
- `/sdk/cliproxy/model_registry.go`

`ModelRegistry` 维护：

- `models`：model id -> registration
- `clientModels`：auth/client -> models
- `clientModelInfos`：auth/client -> model info
- `clientProviders`：auth/client -> provider
- `QuotaExceededClients`
- `SuspendedClients`
- provider-specific `InfoByProvider`

`RegisterClient(clientID, provider, models)` 会把某个账号的模型注册进全局表。`LookupModelInfo(modelID, provider)` 优先返回动态注册模型，再 fallback 到静态模型定义。

`MarkResult` 会在模型失败时调用：

- `SetModelQuotaExceeded`
- `ClearModelQuotaExceeded`
- `SuspendClientModel`
- `ResumeClientModel`

这让模型列表和调度冷却保持一致。

### 7.2 Provider 选择

`internal/util/provider.go` 的 `GetProviderName(modelName)` 从 `ModelRegistry.GetModelProviders(modelName)` 取 provider。

注意：当前代码注释说有 legacy string heuristic，但实际实现没有 fallback heuristic。也就是说，一个模型如果没有被注册，HTTP handler 会返回 unknown provider。

### 7.3 Auth 内模型选择与 upstream model 候选

`sdk/cliproxy/auth/conductor.go` 中有三种 model 概念：

- route model：用户请求的模型。
- selection model：用于判断 auth 是否可用的模型。
- execution model：真正发到上游的模型。

关键函数：

- `rewriteModelForAuth`：如果 auth 有 prefix，并且 route model 形如 `prefix/model`，执行时去掉 prefix。
- `selectionModelForAuth`：选择账号时用的模型名，会考虑 prefix 和 OAuth alias。
- `executionModelCandidates`：
  - 先做 prefix rewrite。
  - 应用 OAuth model alias。
  - OpenAI-compatible 支持 upstream model pool。
  - API key 配置支持模型 alias。
  - 返回一个或多个 upstream model candidate。
- `stateModelForExecution`：决定失败记账写到 route model、alias model 还是 pool model。
- `filterExecutionModels`：过滤已经处于模型冷却的候选。

这套区分很重要：不要把“用户请求模型”和“上游真实模型”混成一个字段，否则会导致账号选择、错误冷却和 dashboard 展示互相污染。

## 8. 上游请求封装

### 8.1 Codex

参考文件：

- `/internal/runtime/executor/codex_executor.go`
- `/internal/runtime/executor/codex_websockets_executor.go`

Codex HTTP executor：

- 默认 base URL：`https://chatgpt.com/backend-api/codex`
- endpoint：
  - `/responses`
  - `/responses/compact`
- 请求会强制 `stream=true` 后读取 SSE，非流式时从 `response.completed` 事件提取最终输出。
- `applyCodexHeaders` 会设置 Codex CLI 风格 header，如 `Originator`、`Chatgpt-Account-Id`、`Session_id`、`User-Agent`。
- context length、previous response not found、thinking signature 等错误会被归一化。

Codex websocket executor：

- 下游是 websocket 且 auth 开启 websocket 时，`CodexAutoExecutor` 走 websocket。
- websocket URL 从 `/responses` 转换。
- 支持 execution session 复用 upstream websocket。
- send 失败时，对 session websocket 会刷新连接并重试一次。
- upstream websocket error 会解析成 `statusErrWithHeaders`，保留 headers，如 `x-request-id` 和 `retry-after`。

### 8.2 Claude

参考文件：

- `/internal/runtime/executor/claude_executor.go`

Claude executor：

- 默认 base URL：`https://api.anthropic.com`
- endpoint：
  - `/v1/messages?beta=true`
  - `/v1/messages/count_tokens?beta=true`
- API key 账号对 Anthropic 官方 base 使用 `x-api-key`。
- OAuth token 或非官方 base 使用 `Authorization: Bearer`。
- OAuth 流量会做 Claude Code 指纹适配：
  - OpenCode 风格 tool name remap 到 Claude Code TitleCase。
  - 响应再 reverse remap。
  - OAuth token 默认启用 cch signing。
  - 设置 Claude Code session/request headers。
- streaming 时 `Accept-Encoding` 强制 `identity`，避免压缩 SSE 导致 scanner 无法解析。
- non-streaming 支持 `gzip, deflate, br, zstd`。
- `decodeResponseBody` 支持根据 header 解压，也支持无 header 时通过 magic byte 识别 gzip/zstd。

### 8.3 Antigravity

参考文件：

- `/internal/runtime/executor/antigravity_executor.go`
- `/internal/translator/antigravity/claude/signature_validation.go`

Antigravity executor：

- base URL 候选：
  - `https://daily-cloudcode-pa.googleapis.com`
  - `https://daily-cloudcode-pa.sandbox.googleapis.com`
  - `https://cloudcode-pa.googleapis.com`
- endpoint：
  - `/v1internal:generateContent`
  - `/v1internal:streamGenerateContent`
  - `/v1internal:countTokens`
- 强制 HTTP/1.1，禁用 HTTP/2，模拟 Node.js `https` 默认行为。
- 请求是 JSON HTTP，不是 Connect RPC。
- `buildRequest` 会：
  - 加入 `$alt` 或 `alt=sse`
  - 补 project id
  - `geminiToAntigravity`
  - 设置 `model`
  - 根据 model registry 限制 `maxOutputTokens`
  - 清理 schema
  - Claude/Gemini 3 Pro 类模型走 Antigravity schema 规则
  - 设置 `Content-Type: application/json`
  - 设置 Bearer token、User-Agent、Host
  - 记录 upstream request log

Antigravity 对 Claude thinking signature 有 protobuf 校验，但这是签名内容校验，不是 Connect protobuf transport。

## 9. Connect / protobuf / gzip / frame 结论

按源码搜索，`CLIProxyAPI` 没有实现 Windsurf 风格的 Connect RPC envelope，也没有发现这些典型标识：

- `application/connect+proto`
- `connect-protocol-version`
- Connect frame header 编解码
- protobuf request body 作为上游 RPC transport

项目中相关概念分别是：

- protobuf：只用于 Antigravity/Claude thinking signature 的 strict validation，文件是 `/internal/translator/antigravity/claude/signature_validation.go`，使用 `google.golang.org/protobuf/encoding/protowire` 解析签名里的 protobuf tree。
- gzip/zstd/br/deflate：用于 Claude 响应解压、request logging、request body 解码，不是 Connect frame 的压缩层。
- frame：主要指 SSE frame 或 websocket message，不是 Connect binary frame。
- HTTP CONNECT：只出现在 proxy dialer 中，和 Connect RPC 无关。

因此，如果 `win2claude` 当前要实现 Windsurf Connect protobuf/gzip/frame 请求，不能按 `CLIProxyAPI` 找一个可直接照搬的 Connect transport。可以参考它的账号池、失败冷却、日志、重试、dashboard 管理，但 Connect frame 本身仍应参考当前项目已有文件：

- `/Users/butcher/Projects/win2claude/src/backends/windsurf-connect-transport.js`
- `/Users/butcher/Projects/win2claude/src/protocol/windsurf/connect-frame.js`
- `/Users/butcher/Projects/win2claude/src/protocol/windsurf/protobuf-wire.js`
- `/Users/butcher/Projects/win2claude/test/windsurf-connect-frame.test.js`
- `/Users/butcher/Projects/win2claude/test/windsurf-protobuf-wire.test.js`

## 10. 上游错误映射

基础错误类型：

- `/sdk/cliproxy/auth/errors.go`
- `/internal/runtime/executor/openai_compat_executor.go` 中的 `statusErr`

Executor 层一般把上游非 2xx 包成带 `StatusCode()` 的 error。部分 executor 还实现 `RetryAfter()` 或 `Headers()`。

Codex 错误归一化：

- `newCodexStatusErr`
- `classifyCodexStatusError`
- `parseCodexRetryAfter`

它会把这些情况归一化：

- context too large
- invalid thinking signature
- previous response not found
- auth unavailable
- model capacity 转 429

Claude 错误：

- 非 2xx 时先解压 body，再返回 `statusErr{code, msg}`。
- malformed stream、empty stream、missing message_start 等会转成 502。

Antigravity 错误：

- `decideAntigravity429`
- `classifyAntigravity429`
- `newAntigravityStatusErr`

429 会区分：

- instant retry same auth
- short cooldown switch auth
- full quota exhausted
- soft retry

## 11. 失败记账与冷却

`MarkResult` 是账号池最关键的状态回写函数，位于 `/sdk/cliproxy/auth/conductor.go`。

成功时：

- 增加 `Success`。
- 记录 recent request bucket。
- 如果是模型级成功，清理该模型的 `ModelState`。
- 如果账号没有其他模型错误，把 auth 恢复为 active。
- 调 registry `ResumeClientModel` 和 `ClearModelQuotaExceeded`。

失败时：

- 增加 `Failed`。
- 记录 recent request bucket。
- 如果 `result.Model` 非空，写模型级状态。
- 如果 `result.Model` 为空，写账号级状态。

模型级冷却规则：

| 错误 | 行为 |
| --- | --- |
| model not supported / unavailable / not available for plan | suspend 12h |
| 401 | unauthorized，默认冷却 30m |
| 402 / 403 | payment_required，默认冷却 30m |
| 404 | not_found，默认冷却 12h |
| 429 | quota，使用 Retry-After 或指数退避 |
| 408 / 500 / 502 / 503 / 504 | transient，默认冷却 1m |
| request-scoped 404 | 不冷却账号/模型 |

账号级 `applyAuthFailureState` 使用同类规则。

`disable-cooling` 逻辑会跳过冷却时间，但仍记录失败状态。源码中它会把对应账号或模型的 `NextRetryAfter` 置为空时间；因此 selector 看到该错误状态时不会因为 cooldown 过滤它，但 dashboard 仍能看到 `StatusError`、`LastError`、`Quota.Exceeded` 等失败信息。适合调试或特殊账号策略。

指数退避：

- `nextQuotaCooldown(prevLevel, disableCooling)`
- 基础值和最大值由常量控制。
- 每次 429 无 Retry-After 时提升 `BackoffLevel`。

## 12. 重试机制

配置入口：

- `/sdk/cliproxy/service.go` 的 `applyRetryConfig`
- `/sdk/cliproxy/auth/conductor.go` 的 `SetRetryConfig`
- management API：
  - `GET/PUT/PATCH /v0/management/request-retry`
  - `GET/PUT/PATCH /v0/management/max-retry-interval`
  - `max-retry-credentials` 没有独立 basic route；它是 `config.Config` 字段，可通过 `/v0/management/config.yaml` 或配置文件更新后进入同一条热更新链路。

执行层重试由 `Manager.Execute` / `ExecuteStream` 外层控制：

1. `executeMixedOnce` 会在单轮内尝试多个账号和多个 upstream model。
2. 单轮耗尽后，`shouldRetryAfterError` 判断是否等冷却再来一轮。
3. 只有满足条件才等待：
   - `max-retry-interval > 0`
   - 不是 request invalid error
   - 找到最近 cooldown 且 wait <= max interval
   - 或 429 且 retryAllowed 且 Retry-After <= max interval
4. `waitForCooldown` 等待，支持 context cancel。

`max-retry-credentials` 限制单轮最多真正执行多少个账号。每个 auth 还可通过 metadata 覆盖 `request_retry`，支持 `request_retry` 和旧键名 `request-retry`。

streaming 还有额外 bootstrap retry：

- `/sdk/api/handlers/handlers.go`
- `StreamingBootstrapRetries`
- 如果流式 upstream 在发送任何 payload 前失败，handler 可重新调用 `AuthManager.ExecuteStream`，从而触发 auth rotation / transient recovery。

## 13. Trace 与 request-log

项目的 trace 更准确地说是 request-log / upstream attempt log，而不是 OpenTelemetry。

### 13.1 request id

参考：

- `/internal/logging/requestid.go`
- `/sdk/api/handlers/handlers.go`
- `/internal/logging/gin_logger.go`

`GenerateRequestID()` 生成 8 位 hex ID。Gin context 和普通 context 都能保存 request id。executor 使用 `helps.LogWithRequestID(ctx)` 打日志。

### 13.2 HTTP request logging

参考：

- `/internal/api/middleware/request_logging.go`
- `/internal/api/middleware/response_writer.go`
- `/internal/logging/request_logger.go`

middleware 行为：

- 跳过 management 路径，避免泄漏 secret。
- 普通 GET 默认不记录，除非是 `/v1/responses` websocket upgrade。
- request-log 开启时捕获完整 body。
- request-log 关闭时，只对小 body 做 error-only 捕获。
- 请求 body 支持 zstd 解码后写日志。

`FileRequestLogger` 写入：

- downstream request
- downstream response
- upstream API request
- upstream API response
- upstream websocket timeline
- error logs

响应日志支持 gzip、deflate、br、zstd 解压。

### 13.3 上游 attempt 日志

参考：

- `/internal/runtime/executor/helps/logging_helpers.go`

executor 在发上游请求时调用：

- `RecordAPIRequest`
- `RecordAPIResponseMetadata`
- `AppendAPIResponseChunk`
- `RecordAPIResponseError`
- `RecordAPIWebsocketRequest`
- `RecordAPIWebsocketHandshake`
- `RecordAPIWebsocketUpgradeRejection`
- `AppendAPIWebsocketResponse`
- `RecordAPIWebsocketError`

每个 upstream attempt 会写：

- timestamp
- upstream URL
- method
- headers，敏感 header 会 mask
- body
- auth 信息，包括 provider、auth id、label、api key mask 或 oauth

这套日志非常适合参考到 `win2claude` 的 trace：把“选中了哪个账号”和“上游实际请求/响应”绑定到同一个 request id。

### 13.4 Antigravity traceId

Antigravity stream-to-nonstream 转换中会保留 upstream `traceId`，相关逻辑在 `/internal/runtime/executor/antigravity_executor.go` 的 `convertStreamToNonStream`。

## 14. Dashboard / Management 账号管理

management routes 在 `/internal/api/server.go` 的 `registerManagementRoutes()` 注册，统一前缀：

```text
/v0/management
```

访问控制：

- `/internal/api/handlers/management/handler.go`
- 支持 `Authorization: Bearer <key>` 或 `X-Management-Key`。
- 远程访问需要 `remote-management.allow-remote=true`，但 `MANAGEMENT_PASSWORD` 环境变量可打开 override。
- local password 可只对 localhost 生效。
- 失败 5 次 ban 30 分钟。
- config 中的 secret key 会 bcrypt hash。

### 14.1 管理面板资产

参考：

- `/internal/managementasset/updater.go`
- `/internal/api/server.go` 的 `serveManagementControlPanel`

`/management.html` 可以自动从 management center release 或 fallback URL 更新。Home 模式或禁用 control panel 时返回 404。

### 14.2 Auth files

参考：

- `/internal/api/handlers/management/auth_files.go`

主要接口：

- `GET /v0/management/auth-files`
- `GET /v0/management/auth-files/models?name=...`
- `GET /v0/management/auth-files/download?name=...`
- `POST /v0/management/auth-files`
- `DELETE /v0/management/auth-files`
- `PATCH /v0/management/auth-files/status`
- `PATCH /v0/management/auth-files/fields`

`ListAuthFiles` 优先从 `authManager.List()` 取内存状态，而不是只扫文件。返回字段包括：

- `id`
- `auth_index`
- `name`
- `type/provider`
- `label`
- `status`
- `status_message`
- `disabled`
- `unavailable`
- `success`
- `failed`
- `recent_requests`
- `email`
- `project_id`
- `account_type/account`
- `last_refresh`
- `next_retry_after`
- `quota`
- `priority`
- `note`
- Codex ID token claims

`UploadAuthFile` 支持 multipart 多文件，也支持 raw JSON + `?name=`。上传后会：

1. 解析 JSON metadata。
2. 从 `type` 推断 provider。
3. 根据 email 等设置 label。
4. 写入文件。
5. 调 `upsertAuthRecord` 注册或更新 manager。

`DeleteAuthFile` 会删除文件和 token store record，并把内存 auth disable。

`PatchAuthFileStatus` 修改 `Disabled` 和 `Status`。

`PatchAuthFileFields` 支持修改：

- prefix
- proxy_url
- custom headers
- priority
- note

这些字段会同步写回 metadata/attributes，随后 `authManager.Update`，从而触发 scheduler 和 registry 更新。

### 14.3 OAuth 登录入口

参考：

- `/internal/api/handlers/management/auth_files.go`
- `/internal/api/handlers/management/oauth_sessions.go`
- `/internal/api/handlers/management/oauth_callback.go`

接口：

- `GET /v0/management/anthropic-auth-url`
- `GET /v0/management/codex-auth-url`
- `GET /v0/management/gemini-cli-auth-url`
- `GET /v0/management/antigravity-auth-url`
- `GET /v0/management/kimi-auth-url`
- `GET /v0/management/xai-auth-url`
- `POST /v0/management/oauth-callback`
- `GET /v0/management/get-auth-status`

OAuth session store：

- TTL 10 分钟。
- state 只允许安全字符，禁止路径分隔和 `..`。
- session 状态可 pending、error、complete。
- Web UI 模式下会临时启动 callback forwarder，把官方 localhost callback 转发回 management callback。
- callback 写入 `.oauth-<provider>-<state>.oauth` 临时文件，后台 goroutine 轮询读取。

成功登录后会构造 `coreauth.Auth{Provider, FileName, Storage, Metadata}`，再调用 `saveTokenRecord` 保存。

### 14.4 API key 和 OpenAI-compatible 配置

参考：

- `/internal/api/handlers/management/config_lists.go`
- `/internal/api/handlers/management/config_auth_index.go`

接口包括：

- `GET/PUT/PATCH/DELETE /v0/management/api-keys`
- `GET/PUT/PATCH/DELETE /v0/management/gemini-api-key`
- `GET/PUT/PATCH/DELETE /v0/management/claude-api-key`
- `GET/PUT/PATCH/DELETE /v0/management/codex-api-key`
- `GET/PUT/PATCH/DELETE /v0/management/vertex-api-key`
- `GET/PUT/PATCH/DELETE /v0/management/openai-compatibility`
- `GET/PUT/PATCH/DELETE /v0/management/oauth-excluded-models`
- `GET/PUT/PATCH/DELETE /v0/management/oauth-model-alias`

`config_auth_index.go` 会把 live auth index 回填到配置列表中，dashboard 可以用 `auth-index` 关联配置项和运行中账号。

### 14.5 api-call 工具

参考：

- `/internal/api/handlers/management/api_tools.go`

`POST /v0/management/api-call` 允许 dashboard 代表某个 auth 发通用 HTTP 请求：

- 支持 `auth_index` 查找账号。
- header 中 `$TOKEN$` 会替换为该账号 token。
- Gemini CLI / Antigravity 会在必要时刷新 access token。
- proxy 优先级：
  1. 账号 `proxy_url`
  2. API key 配置中的 proxy
  3. 全局 `proxy-url`
  4. direct

这是 dashboard 账号诊断、探测模型、获取上游信息的通用工具。

### 14.6 Logs / usage / API key usage

参考：

- `/internal/api/handlers/management/logs.go`
- `/internal/api/handlers/management/usage.go`
- `/internal/api/handlers/management/api_key_usage.go`

接口：

- `GET /v0/management/logs`
- `DELETE /v0/management/logs`
- `GET /v0/management/request-error-logs`
- `GET /v0/management/request-error-logs/:name`
- `GET /v0/management/request-log-by-id/:id`
- `GET /v0/management/usage-queue?count=...`
- `GET /v0/management/api-key-usage`

`api-key-usage` 会按 provider 和 `base_url|api_key` 聚合 auth 的 success/failed/recent request buckets。

## 15. 配置项参考

和号池调度关系最密切的配置：

- `routing.strategy`
  - `round-robin`
  - `fill-first`
- `routing.session-affinity`
- `routing.session-affinity-ttl`
- `request-retry`
- `max-retry-interval`
- `max-retry-credentials`
- `force-model-prefix`
- `proxy-url`
- per-auth/per-api-key `proxy-url`
- per-auth/per-api-key `headers`
- `oauth-model-alias`
- `oauth-excluded-models`
- `quota-exceeded.switch-project`
- `quota-exceeded.switch-preview-model`
- `quota-exceeded.antigravity-credits`
- `request-log`
- `logging-to-file`
- `remote-management.*`

dashboard 对这些配置的读写都通过 management API，修改后写回 config，并触发 service 热更新。其中 `request-retry`、`max-retry-interval` 有独立 basic route；`max-retry-credentials` 在当前源码中没有独立 route，需要走 `/v0/management/config.yaml` 或等价配置更新。

## 16. 对 win2claude 的直接参考建议

当前 `win2claude` 已有 Windsurf 账号池、Connect transport、dashboard 文件。建议从 CLIProxyAPI 参考以下结构，而不是整块复制。

### 16.1 账号池调度

建议参考：

- `Auth` 的账号级状态 + `ModelStates` 模型级状态。
- `QuotaState` 和 `NextRetryAfter`。
- highest priority only 的选择策略。
- round-robin cursor 按 `provider:model` 分维度。
- session affinity cache。
- `MarkResult` 统一写成功/失败、冷却和最近请求。

可映射到：

- `/Users/butcher/Projects/win2claude/src/backends/windsurf-account-store.js`
- `/Users/butcher/Projects/win2claude/src/backends/windsurf-account-pool.js`
- `/Users/butcher/Projects/win2claude/src/backends/windsurf-account-scheduler.js`
- `/Users/butcher/Projects/win2claude/src/backends/windsurf-error-mapper.js`

### 16.2 Token/JWT 刷新

建议参考：

- 后台 auto refresh + request-time prepare 双层机制。
- 单账号刷新串行化。
- refresh unauthorized 后停止刷新并标记账号不可用。
- 429 refresh block / retry-after 防抖。

可映射到：

- `/Users/butcher/Projects/win2claude/src/backends/windsurf-auth-client.js`
- `/Users/butcher/Projects/win2claude/src/backends/windsurf-login.js`

### 16.3 模型路由

建议参考：

- 全局 registry 决定“模型 -> provider/account”可用性。
- route model、selection model、execution model 分离。
- 失败冷却写到 execution/state model，而不是简单写到用户原始 model 字符串。

可映射到：

- `/Users/butcher/Projects/win2claude/src/backends/model-routing.js`
- `/Users/butcher/Projects/win2claude/src/backends/registry.js`

### 16.4 Connect transport

CLIProxyAPI 没有 Windsurf Connect protobuf/gzip/frame 上游实现。`win2claude` 这部分应继续以本项目现有实现为主：

- `/src/backends/windsurf-connect-transport.js`
- `/src/backends/windsurf-connect-pool.js`
- `/src/protocol/windsurf/connect-frame.js`
- `/src/protocol/windsurf/protobuf-wire.js`

可从 CLIProxyAPI 借鉴的是 request-log、retry、error mapping、per-auth proxy、账号选中回调，而不是 frame 编码本身。

### 16.5 Dashboard 账号管理

建议参考：

- dashboard 列表读运行中账号池，不只读文件。
- 每个账号返回 `auth_index`、status、quota、last_refresh、next_retry_after、recent_requests。
- 支持 enable/disable、patch proxy/prefix/headers/priority/note。
- 支持 OAuth 登录 session 状态查询。
- 支持 `api-call` 用 auth token 代发诊断请求。

可映射到：

- `/Users/butcher/Projects/win2claude/src/routes/dashboard.js`
- `/Users/butcher/Projects/win2claude/src/backends/windsurf-account-admin.js`
- `/Users/butcher/Projects/win2claude/public/dashboard/accounts.js`
- `/Users/butcher/Projects/win2claude/test/dashboard-accounts.test.js`

## 17. 重点测试参考

CLIProxyAPI 中与本次阅读目标相关的测试：

- `/sdk/cliproxy/auth/selector_test.go`
- `/sdk/cliproxy/auth/scheduler_test.go`
- `/sdk/cliproxy/auth/conductor_overrides_test.go`
- `/sdk/cliproxy/auth/conductor_oauth_alias_suspension_test.go`
- `/sdk/cliproxy/auth/request_auth_prepare_test.go`
- `/sdk/cliproxy/auth/auto_refresh_loop_test.go`
- `/internal/runtime/executor/codex_executor_retry_test.go`
- `/internal/runtime/executor/codex_websockets_executor_test.go`
- `/internal/runtime/executor/claude_executor_test.go`
- `/internal/runtime/executor/antigravity_executor_buildrequest_test.go`
- `/internal/runtime/executor/antigravity_executor_signature_test.go`
- `/internal/api/handlers/management/auth_files_*_test.go`
- `/internal/api/handlers/management/api_tools_test.go`
- `/internal/api/handlers/management/api_key_usage_test.go`
- `/internal/api/middleware/request_logging_test.go`
- `/internal/logging/request_logger_home_test.go`

这些测试覆盖了调度、公平性、冷却、刷新、模型 alias、request-time auth prepare、dashboard 字段、OAuth callback 和日志捕获。

## 18. 总结

`CLIProxyAPI` 的号池调度核心可以概括为：

```text
Auth files/config/API keys
        ↓
coreauth.Manager
        ↓
ModelRegistry 注册账号支持的模型
        ↓
HTTP handler 根据请求模型查 provider
        ↓
authScheduler / selector 选账号
        ↓
executor 发送上游请求
        ↓
MarkResult 写回账号级/模型级状态
        ↓
dashboard 读取同一份运行时状态
```

最值得照搬的是状态回写闭环：选择账号不是一次性动作，而是每个上游结果都会影响后续账号和模型的可用性。JWT/Token 刷新、request-time prepare、per-model cooldown、registry suspend/resume、request-log trace 和 dashboard recent_requests 都围绕这个闭环工作。

需要明确的是：`CLIProxyAPI` 没有 Windsurf Connect protobuf/gzip/frame transport。`win2claude` 的 Connect frame 实现应继续以本项目自己的 Windsurf 协议模块为准；CLIProxyAPI 主要作为账号池调度、刷新、错误映射、重试、trace 和 dashboard 管理的架构参考。
