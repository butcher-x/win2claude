# WindsurfAPI 详细阅读报告

目标项目：`/Users/butcher/Projects/WindsurfAPI`

阅读重点：号池调度、账号选择、模型授权、限流/冷却、Cascade 会话复用、流式与非流式重试差异、LS/代理隔离、dashboard 账号管理，以及这些行为对本项目实现账号池的参考价值。

## 0. 阅读结论摘要

`WindsurfAPI` 是一个零 npm 依赖的 Node.js 代理服务。它把 OpenAI Chat Completions、OpenAI Responses、Anthropic Messages 三类入口统一翻译到同一条内部 chat 执行链路，再通过本地 Windsurf Language Server 的 gRPC/HTTP2 接口调用 Windsurf/Codeium 云端。

账号池不是一个独立调度器模块，而是分散在几层里共同完成：

- `src/auth.js` 维护账号数组、账号持久化、模型授权、RPM 预留、rate-limit 冷却、账号选择和能力探测。
- `src/handlers/chat.js` 负责每次请求的 retry loop、`tried` 排除、preflight 限流检查、错误分类、流式/非流式回写、auto fallback 和 Cascade 复用。
- `src/conversation-pool.js` 维护 Cascade 服务器端会话的 `cascade_id` 复用，条目强绑定到 `(apiKey, lsPort, lsGeneration)`。
- `src/account/sticky-session.js` 提供可选的 caller/model 到账号绑定，避免多轮请求换账号导致 `cascade_id` 失效。
- `src/langserver.js` 按代理拆分 LS 实例，保证不同代理出口和 sticky 代理用户名不会共用同一个 LS 会话。
- `src/dashboard/api.js` 和 `/auth/login` 管理面会直接调用同一套账号池函数，新增账号后绑定代理、启动 LS、触发 probe/credit refresh。

最核心的调度结论：

1. 选择账号时先尝试 sticky session；失败会清掉绑定并回落普通选择。
2. 普通选择过滤 active 状态、已尝试账号、账号级/模型级 rate limit、tier/RPM、模型授权/手动 blocklist。
3. 候选排序不是单纯 round-robin，而是：
   - inflight 少的优先；
   - `quotaScore()` 高的优先，按 5% 桶降噪；
   - RPM 剩余比例高的优先；
   - 最久未用的优先。
4. 每次选中立即写入 `_rpmHistory` 预留和 `_inflight++`；chat handler 必须在 `finally` 里 `releaseAccount()`。
5. 单次请求失败不会固定在首个账号上；handler 用 `tried` 集合排除已尝试账号，最多尝试 `min(10, max(3, activeAccountCount))` 个账号。
6. rate limit 默认写成模型级冷却；auth 错误才累积账号错误；policy block 不切账号；upstream transient 会退避后切账号，若所有尝试都 transient，则返回明确的 `upstream_transient_error`。
7. 流式路径只有在还没有输出真实 chunk 时才会换账号重试；已经输出后不会伪造成功重试，而是通过 SSE error chunk 或 stop 收尾，避免污染已发出的 assistant 内容。

## 1. 项目定位与入口

项目定位来自 `package.json` 和 README：`WindsurfAPI` 是 OpenAI + Anthropic 双协议兼容代理，主入口是 `src/index.js`，HTTP server 在 `src/server.js`，核心 chat handler 在 `src/handlers/chat.js`。

主要入口：

| 功能 | 参考文件 |
| --- | --- |
| 进程启动、LS 启动、auth 初始化、优雅退出 | `/Users/butcher/Projects/WindsurfAPI/src/index.js` |
| HTTP 路由、鉴权、三类 API 入口 | `/Users/butcher/Projects/WindsurfAPI/src/server.js` |
| OpenAI Chat Completions 主执行链路 | `/Users/butcher/Projects/WindsurfAPI/src/handlers/chat.js` |
| Anthropic Messages 到 Chat 的翻译 | `/Users/butcher/Projects/WindsurfAPI/src/handlers/messages.js` |
| OpenAI Responses 到 Chat 的翻译 | `/Users/butcher/Projects/WindsurfAPI/src/handlers/responses.js` |
| 账号池、选择、限流、能力探测 | `/Users/butcher/Projects/WindsurfAPI/src/auth.js` |
| Windsurf LS gRPC 客户端 | `/Users/butcher/Projects/WindsurfAPI/src/client.js` |
| LS 进程池与代理隔离 | `/Users/butcher/Projects/WindsurfAPI/src/langserver.js` |
| Cascade 会话复用池 | `/Users/butcher/Projects/WindsurfAPI/src/conversation-pool.js` |
| sticky caller/account 绑定 | `/Users/butcher/Projects/WindsurfAPI/src/account/sticky-session.js` |
| dashboard 管理 API | `/Users/butcher/Projects/WindsurfAPI/src/dashboard/api.js` |

`server.js` 的三类模型请求最终都会进入 `handleChatCompletions`：

- `/v1/chat/completions` 直接调用 chat handler。
- `/v1/responses` 先经 `responsesToChat()` 翻译，再调用 chat handler。
- `/v1/messages` 先经 Anthropic-to-OpenAI 翻译，再调用 chat handler。

所以账号池调度的主干只有一套：`auth.js + handlers/chat.js`。

## 2. 账号池数据结构

账号池是 `src/auth.js` 里的进程内数组：

```js
const accounts = [];
```

账号持久化文件是：

```text
config.sharedDataDir/accounts.json
```

`loadAccounts()` 从磁盘加载账号时恢复这些核心字段：

- `id`
- `email`
- `apiKey`
- `apiServerUrl`
- `method`
- `status`
- `addedAt`
- `tier`
- `capabilities`
- `lastProbed`
- `credits`
- `blockedModels`
- `tierManual`
- `refreshToken`
- `userStatus`
- `userStatusLastFetched`

运行时还会挂载一些不持久化字段：

- `_rpmHistory`：60 秒滑动窗口内的本地 RPM 预留。
- `_inflight` / `_inflightAt`：并发中请求数。
- `_modelRateLimits`：模型级本地冷却。
- `rateLimitedUntil`：账号级本地冷却。
- `internalErrorStreak`：上游 internal error 连续次数。
- `_banSignalCount` / `_banSignalAt`：疑似封号错误的短期计数。
- `_prewarmAt`：低配额时预热下一候选的节流时间。

持久化函数 `_serializeAccounts()` 不保存 `_rpmHistory`、`_inflight`、`rateLimitedUntil`、`_modelRateLimits`。因此本地限流冷却和并发计数都是运行态状态；重启后不会作为账号持久状态恢复。

账号添加方式：

- `addAccountByKey(apiKey, label, apiServerUrl)`
- `addAccountByToken(token, label)`
- `addAccountByEmail(email, password)`
- dashboard OAuth / local import / batch import 最终也会落到这些函数。

账号状态：

- `active`：可参与调度。
- `error`：`reportError()` 连续 3 次 auth 类错误后会置为 error。
- `banned`：`reportBanSignal()` 两次 ban-shaped 错误后置为 banned 并持久化。
- 其他状态可由 dashboard patch 写入；选择器只接受 `status === 'active'`。

## 3. 启动与后台维护

`src/index.js` 的启动流程：

1. 检查/安装 Language Server binary。
2. 清理旧 workspace。
3. 启动默认 LS。
4. `initAuth()` 加载账号池。
5. 启动 HTTP server。
6. 注册 SIGINT/SIGTERM，退出时 `saveAccountsSync()` 并停止 LS。

`initAuth()` 做了账号池运行时初始化：

- 加载 `accounts.json`。
- 启动 stale inflight 自动清理。
- 从 `CODEIUM_API_KEY` 和 `CODEIUM_AUTH_TOKEN` 加载 env 账号。
- 每 6 小时定期 `probeAccount()`。
- 每 15 分钟 `refreshAllCredits()`。
- 启动时 fire-and-forget 获取云端模型目录。
- 每 50 分钟刷新 Firebase token 并重新注册获取新 API key。
- 为每个唯一代理预热 LS。

注意一个实现细节：`initAuth()` 的 startup LS warmup 用 `${p.host}:${p.port}` 作为 unique proxy key；真正的 `langserver.js` 会把 sticky proxy username 也纳入 `proxyKey()`。所以启动预热可能只预热同 host:port 的一个 username，但 chat 路径每次都会 `ensureLs(acct.proxy)`，实际请求不会因此走错 LS，只是首次请求可能补 spawn。

## 4. 模型目录与账号授权

### 4.1 静态模型目录

`src/models.js` 维护一个大 `MODELS` 表，每个模型含：

- `name`
- `provider`
- `enumValue`
- `modelUid`
- `credit`
- `deprecated`

路由分两类：

- 有 `modelUid` 或有效 enum 的模型走 Cascade flow。
- 旧 enum-only 模型可走 legacy `RawGetChatMessage`，但当前代码已明确大量 legacy 模型 deprecated。

`resolveModel()` 做 alias 解析，例如 bare `claude-4.6` 会落到 `claude-sonnet-4.6`，避免未知模型静默走默认上游。

### 4.2 每账号模型授权

`isModelAllowedForAccount(account, modelKey)` 是选号前最重要的授权过滤：

1. `blockedModels` 手动 blocklist 优先。
2. 如果账号不是 `tierManual`，且 `capabilities[modelKey].reason` 是 `user_status` 或 `not_entitled`，则信任 `GetUserStatus` 的上游权威结果。
3. 否则 fallback 到静态 tier 表：`getTierModels(account.tier || 'unknown')`。

这解决了一个关键边界：free 账号可能通过上游 allowlist 获得 GLM/SWE/Kimi 等模型权限，不能只看静态 free tier 表。

`getAvailableModelsForAccount()` 则用于 dashboard 和 chat 前置检查：

- 手动 tier 或没有 `GetUserStatus` 时使用 tier 表。
- 已有 `GetUserStatus` 后，enum-keyed 模型以 `capabilities` 为准；UID-only 模型仍 fallback 到 tier 表。

### 4.3 能力探测与 credit 刷新

`probeAccount()` 的流程：

1. `fetchUserStatus()` 通过 LS 的 `GetUserStatus` 获取权威 tier、plan、allowed model enum、credit 信息。
2. 用 `allowedModels` 写入 `capabilities[key] = { ok, reason: 'user_status' | 'not_entitled' }`。
3. 对少量 canary 模型做实际 `cascadeChat()` 探测，补 UID-only 模型能力。
4. 对云端动态模型做有限数量探测，发现静态 free 表之外的低成本可用模型。

`refreshCredits()` 通过 `windsurf-api.js` 的 public Connect-RPC JSON 端点取 `GetUserStatus`，写入 `account.credits`，并从 `planName` 推断 `tier`。

### 4.4 全局模型访问控制与 drought mode

除每账号授权外，还有全局模型开关：

- `src/dashboard/model-access.js`
- mode: `all` / `allowlist` / `blocklist`
- `-thinking` 与 base model 之间会继承 allow/block。

drought mode 逻辑在 `auth.js`：

- `isDroughtMode()` 只看 active 账号。
- 有 weeklyPercent 数据的 active 账号全部 `< 5` 时认为 drought。
- 没有任何已知 quota 数据时不宣称 drought。
- `isModelBlockedByDrought(modelKey)` 在 drought + restriction enabled 时屏蔽非 free-tier 模型。

chat handler 在真正选号前执行 drought gate，返回 503 + `type: drought_mode`，避免把最后一点 premium quota 打到上游 429。

## 5. 账号选择算法

选号入口是：

```js
getApiKey(excludeKeys = [], modelKey = null, callerKey = null)
```

这个函数实际返回的是账号租约对象，不只是 key：

```js
{
  id,
  email,
  apiKey,
  apiServerUrl,
  proxy,
  reservationTimestamp,
  _sticky?
}
```

### 5.1 sticky session 优先

如果传入 `callerKey` 且 `STICKY_SESSION_ENABLED=1`，先查：

```js
getStickyBinding(callerKey, modelKey)
```

命中后仍会重新校验：

- 账号仍存在。
- `status === 'active'`。
- API key 没变。
- RPM 未满。
- 账号级/模型级 rate limit 未命中。
- 模型允许。

全部通过后直接对该账号做 RPM reservation 和 `_inflight++`。如果绑定账号不可用，立即 `clearStickyBinding(callerKey, modelKey)`，避免后续请求卡在坏绑定上。

sticky binding 是纯内存表：

- key: `callerKey + '\0' + modelKey`
- 默认 TTL 30 分钟。
- 默认最大 10000 条。
- 只有 `STICKY_SESSION_ENABLED=1` 才启用。

### 5.2 普通候选过滤

普通选择会遍历 `accounts`，按以下条件过滤：

- `status !== 'active'` 跳过。
- `excludeKeys` 中的 key 跳过；chat handler 把本轮 `tried` 传进来。
- 账号级或模型级 cooldown 命中跳过。
- `rpmLimitFor(account) <= 0` 跳过，expired tier 不可用。
- 60 秒滑动窗口内使用数 `used >= limit` 跳过。
- `modelKey` 不为空且 `isModelAllowedForAccount()` 为 false 跳过。

RPM 限额：

```js
TIER_RPM = { pro: 60, free: 10, unknown: 20, expired: 0 }
RPM_WINDOW_MS = 60_000
```

`unknown` 给 20 RPM，说明新账号/未探测账号不是保守禁用，而是乐观可用。

### 5.3 候选排序

候选排序逻辑非常值得参考：

1. `_inflight` 小的优先，避免并发突发压到同一账号。
2. `quotaScore(account)` 高的优先。
3. quota score 按 5% bucket 比较，避免 41 vs 42 这种小波动打乱 LRU。
4. RPM 剩余比例高的优先。
5. `lastUsed` 越早越优先。

`quotaScore()` 取 `credits.dailyPercent` 和 `credits.weeklyPercent` 的较小值；没有 credit snapshot 时返回 100，避免未探测账号被默认排到最后。

### 5.4 预留与释放

选中账号后立刻：

- 生成 `reservationTimestamp`。
- push 到 `_rpmHistory`。
- 更新 `lastUsed`。
- `_inflight++`。
- `_inflightAt = now`。

这意味着选择动作本身就消耗本地 RPM 预留。chat handler 必须配对调用 `releaseAccount(apiKey)`，否则 `_inflight` 会长期偏高。源码里非流式和流式 retry loop 都在 `finally` 释放。

如果 preflight rate-limit 发现账号无容量且本次没有真正打上游，handler 会调用：

```js
refundReservation(acct.apiKey, acct.reservationTimestamp)
```

它只从 `_rpmHistory` 中移除对应预留，避免本地 RPM 被一次跳过的请求污染；`_inflight` 仍由 chat handler 外层 `finally -> releaseAccount()` 成对释放。

还有一个 stale inflight 安全网：如果 `_inflight > 0` 且 `_inflightAt` 超过 120 秒，会自动重置为 0。

### 5.5 低配额预热

如果选中账号的 `quotaScore(account) < DROUGHT_THRESHOLD * 2`，并且存在第二候选，则 `schedulePrewarm(candidates[1].account)`。

预热做的是：

- `ensureLsForAccount(nextAccount.id)`
- 触发 LS spawn。
- 触发 Cascade warmup。
- 每账号 30 秒节流。

这个设计把“预测下一个账号即将被用到”作为调度副作用，而不是等当前账号耗尽后再冷启动。

### 5.6 pinned acquire

`acquireAccountByKey(apiKey, modelKey)` 用于 Cascade conversation pool 命中后回到拥有该 `cascade_id` 的原账号。

它执行与 `getApiKey()` 类似的 guard：

- 账号存在。
- active。
- 未 rate limited。
- tier/RPM 可用。
- 模型允许。
- 成功后同样做 reservation 和 `_inflight++`。

如果 pinned owner 暂时不可用，chat handler 会先等最多 5 秒；strict reuse 模式下仍不可用会返回 429，而不是切换账号。

## 6. 限流、冷却与账号错误回写

### 6.1 rate limit 冷却

`markRateLimited(apiKey, durationMs, modelKey)` 支持两种冷却：

- `modelKey` 存在：只写 `account._modelRateLimits[modelKey]`。
- `modelKey` 为空：写 `account.rateLimitedUntil`，阻塞整个账号。

chat handler 捕获上游错误时用正则识别：

```js
/rate limit|rate_limit|too many requests|quota/i
```

并调用：

```js
markRateLimited(apiKey, rateLimitCooldownMs(err.message), modelKey)
```

`rateLimitCooldownMs()` 会解析：

- `Resets in: 2h59m58s`
- `retry after 117 seconds`
- `about an hour`
- 否则默认 60 秒

这比固定 5 分钟冷却更贴近 Windsurf 上游返回的模型窗口。

### 6.2 all-limited 与 temporarily unavailable

`isAllRateLimited(modelKey)`：

- 只看 active 且对该模型 eligible 的账号。
- 如果任一 eligible 账号当前未被 rate limited，则不是 all-limited。
- 返回 `{ allLimited, retryAfterMs }`。

`isAllTemporarilyUnavailable(modelKey)` 更宽：

- 账号级 cooldown。
- 模型级 cooldown。
- 本地 RPM full。
- 都会算作暂时不可用。

chat handler 用这两个函数区分：

- 429 + Retry-After：所有 eligible 账号暂时不可用或均限流。
- 503 `pool_exhausted`：30 秒队列窗口内仍没有账号，但无法归因到明确 all-limited。

### 6.3 preflight rate limit

runtime-config 里有实验开关：

```js
experimental.preflightRateLimit
```

打开后，每次尝试账号前会调用：

```js
checkMessageRateLimit(apiKey, proxy)
```

这是 `windsurf-api.js` 里的 public Connect-RPC JSON endpoint：

```text
/exa.api_server_pb.ApiServerService/CheckUserMessageRateLimit
```

返回：

- `hasCapacity`
- `messagesRemaining`
- `maxMessages`
- `retryAfterMs`

如果 `hasCapacity === false`：

- refund 本地 RPM reservation。
- 如果有 `retryAfterMs`，写模型级 cooldown。
- strict reuse owner 会返回 429。
- 否则 continue 到下一个账号。

如果 preflight 本身失败，代码 fail-open，继续真实上游请求。

测试 `test/rate-limit.test.js` 钉住两个边界：

- preflight 没有 `retryAfterMs` 时不能污染 `_modelRateLimits`。
- preflight 跳过上游时必须 refund RPM reservation。

### 6.4 auth 错误、ban 信号、internal error

`reportError(apiKey)` 只用于 auth 类错误：

```js
/unauthenticated|invalid api key|invalid_grant|permission_denied.*account/i
```

连续 3 次会把账号置为 `status='error'`。

疑似封号不直接一次禁用。`looksLikeBanSignal()` 匹配账号 suspended、disabled、banned、invalid key、中文“账号封禁/停用”等。`reportBanSignal()` 两次窗口内命中后才置为：

```js
status = 'banned'
```

并删除该 key 拥有的 conversation pool entries。

`reportInternalError(apiKey)` 处理 Windsurf 上游：

```text
internal error occurred (error ID: ...)
```

连续 2 次会把账号级 `rateLimitedUntil` 设置为 5 分钟，作为临时 quarantine。

## 7. Chat 请求执行链路

### 7.1 前置处理

`_handleChatCompletionsInner()` 做了大量请求整理，但与调度强相关的是：

- 合并 `reasoning_effort` 到模型名，例如 `gpt-5.5 + xhigh` -> `gpt-5.5-xhigh`。
- `resolveModel()` 得到 `modelKey`。
- `resolveEffectiveModelKey()` 在 caller 请求 thinking 时路由到 `-thinking` 变体。
- unknown model 直接 400，不允许静默 fallback。
- deprecated model 直接 410。
- drought gate 先于账号选择。
- global model access gate 先于账号选择。
- `getAccountList()` 做 per-account model eligibility 预检查，如果没有任何 active 账号可服务模型，直接 403。

这使得“模型不存在 / 模型被全局禁用 / 当前账号池无订阅”不会进入 30 秒账号队列。

### 7.2 非流式 retry loop

非流式路径的关键状态：

- `tried = []`
- `lastErr = null`
- `internalCount = 0`
- `maxAttempts = min(10, max(3, activeAccountCount))`
- 可选 `reuseEntry`
- 可选 `checkedOutReuseEntry`
- `reuseEntryDead`

每次 attempt：

1. 如果有 `reuseEntry` 且是第一次尝试，先 `acquireAccountByKey(reuseEntry.apiKey, routingModelKey)`。
2. 如果 owner 繁忙，最多等 5 秒。
3. strict reuse 下 owner 仍不可用，恢复 pool entry 并返回 429。
4. 没有 pinned owner 时，调用 `waitForAccount(tried, null, 30s, modelKey, callerKey)`。
5. 账号为空时，根据 all-limited / temporarily-unavailable 构造 `lastErr`，必要时附加 `fallback_model`。
6. preflight rate-limit。
7. `ensureLs(acct.proxy)`，用同代理 LS。
8. 如果 pool entry 的 `lsPort` 与当前 LS 不同，放弃 reuse。
9. 创建 `WindsurfClient(acct.apiKey, ls.port, ls.csrfToken)`。
10. 调 `nonStreamResponse()`。
11. 成功直接返回。
12. 失败按错误类型决定是否 continue。
13. finally 释放账号 inflight。

失败决策：

- `policy_blocked`：立即返回，不切账号。
- `rate_limit_exceeded`：记录 rate limit，执行 IP-level burst circuit breaker，未触发则 continue。
- `upstream_internal_error` / `upstream_transient_error`：`internalCount++`，指数退避后 continue。
- `model_not_available`：continue 到下一个账号。
- 其他错误：break。

循环结束后：

- 如果所有已尝试账号都是 transient，返回 502 `upstream_transient_error`。
- 如果所有 eligible 账号暂时不可用，返回 429。
- 如果所有 eligible 账号均限流，返回 429。
- 如果曾 checkout pool entry 且没标 dead，恢复回 pool。
- 否则返回最后错误或 503 `pool_exhausted`。

### 7.3 非流式响应回写

`nonStreamResponse()` 成功后：

- 从 `client.cascadeChat()` 或 `rawGetChatMessage()` 收集文本/thinking/tool calls。
- 处理 tool emulation / native bridge。
- sanitize 文本和 tool call。
- 可把非 reasoning 模型的 thinking-only 输出提升为 content。
- 如果有 cascade meta，按 post-turn fingerprint `poolCheckin()`。
- sticky enabled 时 `setStickyBinding(callerKey, modelKey, acct.id, acct.apiKey)`。
- `reportSuccess(apiKey)` 清错误、清 internal error streak、清 ban signal streak。
- `updateCapability(apiKey, modelKey, true, 'success')`。
- `recordRequest()` / token usage。
- 非 tool call 响应写入 cache。

捕获错误后：

- auth fail -> `reportError()`。
- rate limit -> `markRateLimited()`，错误类型 429。
- internal / cascade transport -> 标记 transient。
- policy block -> 451。
- ban-shaped -> `reportBanSignal()`。
- 非 transient 的 model error -> `updateCapability(apiKey, modelKey, false, 'model_error')`。
- oversized LS cancel 可返回 413。
- transient 返回 502 `upstream_transient_error`。
- model error 返回 403 `model_not_available`。

一个重要保护：`updateCapability()` 明确不会把 `transport_error` 和 `rate_limit` 记成永久不可用；因此瞬态网络/限流不会污染模型授权表。

### 7.4 流式 retry loop 的差异

流式路径 `streamResponse()` 返回 SSE handler。它和非流式共享大部分逻辑，但有几个关键差异：

- 它会先写 SSE heartbeat，避免 LS warmup / queue wait 期间连接空闲。
- 只有 `hadSuccess === false` 时才会在 retryable error 后换账号。
- 一旦 `onChunk()` 发出了 role/text/thinking/tool_call，`hadSuccess = true`，后续错误不能再透明换账号。
- retry 前会重建 `ToolCallStreamParser` 和 path sanitizer，避免上一个失败账号的半截 `<tool_call>` 或半截路径污染下一账号。
- 流式 auto fallback 不在服务端自动重试；`shouldAutoFallback()` 明确 `body.stream` 返回 false。
- final failure 通过 `chatStreamError()` 发 SSE error chunk，再 `[DONE]`。

流式 catch 中同样识别：

- auth fail
- rate limit
- internal error
- cascade transport
- policy block
- ban signal
- model error

但最终输出分两类：

- 没输出过真实内容：发送结构化 SSE error。
- 已输出过真实内容：不会把错误拼成普通 content，也不会透明切号重试；当前实现仍会发送结构化 SSE error chunk 后 `[DONE]`，错误细节同时进日志。

测试 `test/stream-pool-exhausted-error.test.js` 专门静态钉住：stream 和 non-stream 的 queue timeout 分支必须给 `lastErr` 填入可诊断原因，不能产生“30 秒静默然后空错误”。

## 8. 上游错误分类来源

错误来源主要有两层：

### 8.1 `client.js`

Legacy `rawGetChatMessage()`：

- `parseRawResponse()` 如果解析出 error text，构造 Error。
- `permission_denied` / `failed_precondition` 标 `err.isModelError = true`。
- `kind = 'model_error'`。

Cascade `cascadeChat()`：

- warmup 阶段如果是 transport error，`markCascadeTransportError()` 设置：
  - `isModelError = true`
  - `kind = 'transient_stall'`
  - `isCascadeTransportError = true`
- `panel state not found` 会强制 re-warm 并重试。
- `cascade not found` / expired cascade 会丢弃 reuse entry，重建 full history fresh cascade，并通过 `reuseEntryInvalidated` 告诉 chat handler 不要恢复死 entry。
- `untrusted workspace` 会强制 re-warm。
- trajectory step type 17 且有 `errorText` 时，抛 model-level error。
- cold stall / short warm stall 会抛 `kind='transient_stall'`，让 handler 换账号。
- 长 warm stall 且已有足够文本时接受 partial，而不是报错。
- cascade transport error 会 reset LS transport state，并标 transient。

### 8.2 `chat.js`

chat handler 再按错误 message/flag 分类：

| 分类 | 识别 | 回写 |
| --- | --- | --- |
| auth fail | unauthenticated / invalid api key / invalid_grant / permission_denied account | `reportError()` |
| rate limit | rate limit / rate_limit / too many requests / quota | `markRateLimited()` + 429 |
| upstream internal | `internal error occurred.*error id` | `reportInternalError()` + transient |
| cascade transport | `isCascadeTransportError()` | transient |
| policy block | content policy / safety / prompt rejected / cyber verification | 451 / 不切账号 |
| ban signal | suspended / disabled / revoked / invalid api key 等 | 两次后 `status='banned'` |
| model error | `err.isModelError` 且非 transient/rate-limit/internal | `updateCapability(false, 'model_error')` |

## 9. Cascade conversation pool 与 sticky session

### 9.1 callerKey

`caller-key.js` 构造 caller scope：

- API key hash 是 base。
- 优先拼接 body 中：
  - `user`
  - `metadata.conversation_id`
  - `conversation`
  - `previous_response_id`
  - `metadata.session_id`
- 如果没有 body 信号，则用 socket IP + User-Agent 作为 `:client:` fallback。
- 默认不信任 `X-Forwarded-For`，除非 `TRUST_PROXY_X_FORWARDED_FOR=1`。

Anthropic Messages 入口另外解析 `metadata.user_id`。Claude Code 可能把它作为 JSON string，包含 `device_id`、`session_id`、`account_uuid`，handler 会提取稳定 subkey 并拼到 callerKey。

### 9.2 fingerprint

`conversation-pool.js` 的 fingerprint 分两类：

- `fingerprintBefore()`：发送最新 user/tool turn 前，用于查找可复用 cascade。
- `fingerprintAfter()`：成功完成一轮后，用于存储下一轮会查的状态。

fingerprint 包含：

- key version。
- callerKey。
- modelKey。
- route。
- system prompt digest。
- tool schema / tool_choice / preamble digest。
- prior turns 或 full turns。
- assistant text + tool_calls digest。
- media digest。

系统 prompt 会归一化动态日期、cwd、session id、git status、recent commits 等，减少同一会话内无意义漂移。

### 9.3 checkout/checkin

pool entry 绑定：

- `cascadeId`
- `sessionId`
- `lsPort`
- `lsGeneration`
- `apiKey`
- `callerKey`
- `modelKey`
- `stepOffset`
- `generatorOffset`
- `historyCoverage`
- TTL hint

`checkout()` 成功后会从 pool 删除该 entry，避免两个并发请求同时复用同一个 cascade。调用方成功后需要 `checkin()` 新的 post-turn fingerprint；失败时按情况恢复或丢弃。

`checkin()` 支持单 fingerprint 或 fingerprint 数组。数组用于 rate-limit auto fallback：例如请求 `claude-opus-4-7-max`，服务端 fallback 到 `xhigh` 成功后，同一个 cascade 同时写入原模型和实际服务模型的 fingerprint，下一轮原模型请求仍能命中。

`invalidateFor()` 会按 `apiKey`、`lsPort`、`lsGeneration` 删除 entry。账号删除和 LS 重启都会调用它。

### 9.4 reuse gating

`shouldUseCascadeReuse()`：

- 非 Cascade 不复用。
- 普通 Cascade 可复用。
- tool-emulated 请求默认不复用，除非模型是 Opus 4.6/4.7 或 Sonnet 4.6 这类特例。

`shouldUseStrictCascadeReuse()`：

- `CASCADE_REUSE_STRICT=1` 全局开启 strict。
- 或 tool-emulated Opus 4.6/4.7 且 `OPUS47_STRICT_REUSE !== '0'`。

strict reuse 的意义：如果已有 cascade owner 账号暂不可用，不切换到其他账号，因为切账号会丢上游 server-side context；直接返回 429，让调用方稍后重试。

### 9.5 sticky session 与 conversation pool 的关系

conversation pool 绑定的是具体 cascade，sticky session 绑定的是 caller/model 到账号。

成功响应后：

- 如果 cascade checkin 成功，pool 存 `(apiKey, lsPort, generation)`。
- 如果 `STICKY_SESSION_ENABLED=1`，同时 `setStickyBinding(callerKey, modelKey, acct.id, acct.apiKey)`。

下轮请求：

- conversation pool 命中时先尝试 `acquireAccountByKey(reuseEntry.apiKey)`。
- 没有 pool 命中时，`getApiKey()` 仍可通过 sticky binding 让同一 caller/model 落回上次账号。

所以 sticky 是更粗的账号亲和；conversation pool 是更严格的上游 cascade 复用。

## 10. LS 与代理隔离

`src/langserver.js` 是账号池调度里很关键的一环。Windsurf 上游请求不是 Node 直接打云端，而是经本地 LS；如果多个代理/账号共用 LS，可能共享 sessionId、workspace state、HTTP/2 状态，导致上游误判或污染上下文。

`proxyKey(proxy)`：

- 无代理：`default`。
- 有代理：`px_${host}_${port}`。
- sticky proxy username 命中规则时，把 username 也加进 key。
- `WINDSURFAPI_LS_PER_PROXY_USER=1` 可强制每个 username 独立。
- `WINDSURFAPI_LS_PER_PROXY_USER=0` 可禁用 username 隔离。

`ensureLs(proxy)`：

- 同 proxy key 已有 ready entry 就复用。
- `_pending` 合并并发 spawn。
- 非 default LS 达到 `LS_MAX_INSTANCES` 默认 20 时，淘汰 LRU。
- 启动 child process 时把 proxy 写入 `HTTP_PROXY/HTTPS_PROXY` 环境变量。
- 每个 LS 有独立 dataDir、db、port、generation、sessionId、workspaceInit。
- LS exit 会清 HTTP/2 session，并 `invalidateFor({ lsPort, lsGeneration })`。

`getLsFor(proxy)` 不会 fallback 到默认 LS。注释明确说不能静默走默认，否则会把请求发到错误出口 IP，引起 Codeium session/账号误判。

dashboard 设置 per-account proxy 后会调用 `ensureLsForAccount(accountId)`，从而为新代理预热 LS 和 Cascade workspace。

## 11. Dashboard 与管理面

管理入口有两套：

### 11.1 `/auth/*`

`server.js` 暴露：

- `GET /auth/status`
- `GET /auth/accounts`
- `DELETE /auth/accounts/:id`
- `POST /auth/login`

`/auth/login` 支持单账号和 batch：

- `api_key`
- `token`
- `email + password`
- 可附带 `proxy`

绑定 proxy 后会 `setAccountProxy()` 并 `ensureLsForAccount()`。

### 11.2 `/dashboard/api/*`

重点账号相关路由：

- `GET /accounts`
- `POST /accounts`
- `POST /accounts/probe-all`
- `POST /accounts/:id/probe`
- `POST /accounts/refresh-credits`
- `POST /accounts/:id/refresh-credits`
- `PATCH /accounts/:id`
- `DELETE /accounts/:id`
- `POST /accounts/:id/rate-limit`
- `POST /account/:id/reveal-key`
- `POST /accounts/:id/refresh-token`
- `PUT /proxy/global`
- `PUT /proxy/accounts/:id`
- `POST /batch-import`

`PATCH /accounts/:id` 可改：

- `status`
- `label`
- `resetErrors`
- `blockedModels`
- `tier`

`POST /accounts` 的顺序比较合理：

1. 先解析和校验 proxy。
2. proxy 格式/host 不合法时，不创建账号。
3. 账号创建成功后再绑定 proxy。
4. `ensureLsForAccount()`。
5. fire-and-forget `probeAccount()`。

测试 `test/account-add-proxy-ordering.test.js` 专门覆盖“proxy 非法时不能先创建账号”这个顺序。

## 12. 与 CLIProxyAPI 的结构差异

和 `CLIProxyAPI` 相比，`WindsurfAPI` 的账号池更轻量，也更分散：

| 维度 | CLIProxyAPI | WindsurfAPI |
| --- | --- | --- |
| 语言/结构 | Go，manager/selector/executor 分层明显 | Node，逻辑分散在 auth/chat/client/LS |
| 调度器 | selector + scheduler，支持 provider/model shard | 每次扫描 accounts，排序后选第一个 |
| 模型注册 | 全局 ModelRegistry | 静态 MODELS + 云端 merge + per-account capabilities |
| 冷却状态 | auth/model state 明确，MarkResult 统一回写 | chat catch 分类后调用 auth.js 函数回写 |
| session affinity | selector wrapper | conversation-pool + optional sticky-session |
| proxy | per-auth RoundTripper | 每 proxy/sticky username 一个 LS child process |
| 重试 | manager 执行层统一 retry | chat handler 内 retry loop |
| token refresh | provider executor refresh interface | Firebase refresh + re-register，集中在 auth/dashboard login |

`WindsurfAPI` 值得参考的不是高性能调度结构，而是这些实践：

- 本地 RPM reservation + refund，解决并发下“看起来可用但马上超限”的问题。
- `_inflight` 排序，解决并发 burst 压同一账号的问题。
- 模型级 cooldown，而不是账号级一刀切。
- `tried` 集合驱动的单请求跨账号尝试。
- policy block 不切账号，避免无意义烧 quota。
- upstream transient 与 rate limit 分开，避免把 LS/Cascade 抖动误报成账号池耗尽。
- conversation reuse 与账号选择强绑定，避免 server-side context 被切账号打断。
- proxy/LS 隔离作为账号池的一部分，而不是纯网络配置。

## 13. 测试反查到的关键边界

本次阅读重点反查了这些测试：

- `test/rate-limit.test.js`
  - preflight 无 retryAfter 不写本地 cooldown。
  - `rateLimitCooldownMs()` 正确解析 seconds 和 `Resets in`。
  - 同模型 cooldown 取 max，不被较短后续 429 缩短。
  - 所有 eligible 账号 RPM full 时返回 429。
  - preflight skip 会 refund RPM reservation。

- `test/quota-score-prewarm.test.js`
  - `quotaScore()` 无数据返回 100。
  - daily/weekly 取 min，且 clamp 到 0..100。
  - idle 候选中优先选 quota bucket 更高账号。

- `test/account-entitlement.test.js`
  - `user_status` capability 优先于静态 tier 表。
  - `not_entitled` 能屏蔽 pro 账号上的具体模型。
  - `blockedModels` 永远优先。
  - `tierManual` 可以覆盖 `not_entitled`。

- `test/chat-reuse.test.js`
  - 普通 Cascade 可复用。
  - 多数 tool-emulated 请求不复用。
  - tool-emulated Opus 4.6/4.7、Sonnet 4.6 thinking 有复用特例；Sonnet 特例可由环境变量关闭。
  - Opus 4.x tool-emulated strict reuse 默认开启。

- `test/stream-pool-exhausted-error.test.js`
  - stream 和 non-stream queue timeout 都必须产生可诊断 `lastErr`。

- `test/cascade-timeout-invalidation.test.js`
  - upstream timeout 后必须标记 `reuseEntryDead`，不能把半坏 cascade 放回 pool。

- `test/ban-detection.test.js`
  - ban-shaped 错误两次才禁用账号。
  - 成功响应会清 ban streak。

- `test/drought-mode.test.js` / `test/drought-restrict-premium.test.js`
  - drought 只看 active 账号。
  - 没有 quota 数据时不误判 drought。
  - drought 下只屏蔽 premium 模型，free-tier 仍可用。

- `test/v2084-rate-limit-remediation.test.js` / `test/v2085-auto-fallback.test.js`
  - 高 effort 模型全池限流时给 lower-effort fallback hint。
  - 非流式默认可 auto fallback。
  - stream 不做服务端 auto fallback。

- `test/v2087-pool-alias-checkin.test.js`
  - auto fallback 成功后，cascade pool 必须同时写入原模型和实际 fallback 模型 fingerprint。

## 14. 可参考实现建议

如果在本项目实现类似账号池，建议直接吸收这些点：

1. 账号选择返回“租约对象”，不是裸 key。租约里带 `reservationTimestamp`、proxy、账号 id，方便 finally 释放和 preflight refund。
2. 本地 RPM 用滑动窗口 reservation，而不是成功后才记账。否则并发请求会同时选中同一账号并一起打爆。
3. 排序维度至少包括 `_inflight`、quota headroom、RPM headroom、LRU；单纯 round-robin 不足以处理 burst 和配额水位。
4. cooldown 必须支持模型级。一个账号在 Opus 上限流，不应该阻断 Gemini/GLM。
5. 请求内维护 `tried`，每次失败都重新选择；不要把账号选择封装成一次性决策。
6. 错误分类要区分 rate limit、auth fail、policy block、model entitlement、transport/transient。尤其 policy block 不应切号。
7. 流式请求只能在未发 chunk 前透明重试；已发内容后只能结构化报错或收尾。
8. 会话复用必须绑定账号和网络/LS 实例。只保存 conversation id 而不保存 owner，会导致下一轮切账号后上下文失效。
9. 管理 API 写账号前先校验 proxy，避免“账号已创建但 proxy 无效”的半状态。
10. 如果上游依赖本地进程或会话状态，代理/账号隔离要纳入调度设计，不要只在 HTTP client 层设置代理。

## 15. 需要注意的实现缺口

这些不是 bug 结论，但迁移思路时要注意：

- `WindsurfAPI` 没有独立 scheduler/shard；账号数很大时每次扫描 `accounts` 的成本会增长。它靠 Node 单进程和轻量数组排序解决当前场景，不等价于 CLIProxyAPI 的 fast scheduler。
- 本地 `_modelRateLimits` 和 `rateLimitedUntil` 不持久化；重启会清空 cooldown。这对自托管恢复友好，但对严格限流记账不够保守。
- `reportError()` 把账号置 error 后没有立即 `saveAccounts()`；状态最终可通过 shutdown flush 保存，但异常退出可能丢失。
- startup LS warmup 对同 host:port 不同 sticky username 只按 host:port 去重；真实 chat 路径会正确 `ensureLs(acct.proxy)`，但冷启动预热不完整。
- dashboard 和 chat 共用同一个进程内账号数组，没有跨进程锁。项目通过 shared `accounts.json` 和原子写降低风险，但多副本同时写同一账号池仍不是强一致调度。

总体看，`WindsurfAPI` 的号池设计是“轻量扫描 + 强错误分类 + 强会话/代理绑定”。如果目标是快速落地，优先借鉴它的 reservation、model cooldown、retry classification 和 conversation-owner 绑定；如果目标是大规模多 provider 调度，则还需要 CLIProxyAPI 那种 manager/scheduler 分层。
