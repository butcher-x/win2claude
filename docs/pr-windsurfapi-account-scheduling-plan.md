# PR 计划：引入 WindsurfAPI 风格号池调度能力

目标：在 `win2claude` 现有 Windsurf Connect 账号池基础上，吸收 `docs/windsurfapi-reference-report.md` 中最有价值的调度能力：账号租约、RPM reservation、inflight 均衡、模型级 cooldown、账号能力过滤、preflight 限流、请求内跨账号 retry、stream retry 边界、sticky caller/account 绑定、drought/fallback hint、dashboard 管理面补齐。

当前项目不是从零开始。以下模块已经存在：

- `src/backends/windsurf-account-store.js`：账号持久化、原子写、public view 脱敏。
- `src/backends/windsurf-account-pool.js`：账号加载、选择、状态回写、JWT refresh。
- `src/backends/windsurf-account-scheduler.js`：基础 LRU 选择、cooldown、auth_error。
- `src/backends/windsurf-connect-pool.js`：请求执行主链路、账号 retry、Connect 请求、stream 写回。
- `src/backends/windsurf-auth-client.js`：`GetUserStatus`、`GetModelStatuses`、`CheckUserMessageRateLimit`、JWT refresh。
- `src/backends/windsurf-account-admin.js`：dashboard 账号管理、probe、refresh credits。
- `src/protocol/windsurf/model-catalog.js`：模型名到 Windsurf model uid 的映射。

所以本计划不是重建账号池，而是把现有实现从“能用的 LRU/cooldown 池”升级成“可承受真实多账号、多模型、限流、并发和多轮会话”的调度系统。

## 总体约束

1. 保持 `/v1/messages` 外部协议不变。
2. 保持 backend contract 不变：`backend.messages()` 仍返回 `json`、`http-response` 或 `stream-handler`。
3. 每个 PR 必须能独立 review、独立测试、独立回滚。
4. 不把所有调度能力塞进一个大 PR。
5. 不引入 WindsurfAPI 的本地 LS/Cascade 实现；`win2claude` 当前路线是直接 Connect RPC。
6. LS/代理隔离在本项目中对应的是 per-account transport/proxy 隔离，不是 LS 进程池。
7. 所有 credential、session token、JWT、api key、refresh token 在 public API、dashboard、trace、测试快照中都不能泄漏。
8. 对 stream 的透明 retry 只能发生在没有输出真实 SSE chunk 前。
9. policy/safety block 不切账号。
10. model rate limit 默认写模型级 cooldown，不要账号级一刀切。

## PR 0：基线核对与测试保护

### 修改之前必须阅读的代码

WindsurfAPI 对照必读：

- `/Users/butcher/Projects/WindsurfAPI/src/auth.js`
- `/Users/butcher/Projects/WindsurfAPI/src/handlers/chat.js`
- `/Users/butcher/Projects/WindsurfAPI/src/account/sticky-session.js`
- `/Users/butcher/Projects/WindsurfAPI/src/conversation-pool.js`
- `/Users/butcher/Projects/WindsurfAPI/test/rate-limit.test.js`
- `/Users/butcher/Projects/WindsurfAPI/test/chat-reuse.test.js`

win2claude 必读：

- `docs/windsurfapi-reference-report.md`
- `docs/model-backend-architecture.md`
- `docs/mvp-proxy-usage.md`
- `src/server.js`
- `src/routes/messages.js`
- `src/backends/windsurf-connect-pool.js`
- `src/backends/windsurf-account-pool.js`
- `src/backends/windsurf-account-scheduler.js`
- `src/backends/windsurf-account-store.js`
- `test/windsurf-connect-pool.test.js`
- `test/windsurf-account-pool.test.js`
- `test/windsurf-account-scheduler.test.js`

### 修改步骤

1. 不改行为，只补充一组 characterization tests，锁住当前账号池基础行为。
2. 明确当前 `selectAccount()` 是 LRU/cooldown 选择，不是租约式选择。
3. 明确当前 `recordRateLimit()` 是账号级 cooldown，不是模型级 cooldown。
4. 明确当前 retry loop 使用 `attempted` 排除账号，但没有 lease/release、RPM reservation、preflight 和 sticky。
5. 在测试名中写清这些是“当前行为”，后续 PR 修改时有明确 diff。

### 测试

```bash
node --test test/windsurf-account-scheduler.test.js
node --test test/windsurf-account-pool.test.js
node --test test/windsurf-connect-pool.test.js
npm run test:strict
```

### 完成信号

- 无生产代码行为变化。
- 后续 PR 改调度时，测试失败点能准确指向行为变化。

## PR 1：扩展账号状态模型

### 修改之前必须阅读的代码

WindsurfAPI 对照必读：

- `/Users/butcher/Projects/WindsurfAPI/src/auth.js`
- `/Users/butcher/Projects/WindsurfAPI/src/dashboard/api.js`
- `/Users/butcher/Projects/WindsurfAPI/src/dashboard/model-access.js`
- `/Users/butcher/Projects/WindsurfAPI/test/account-entitlement.test.js`
- `/Users/butcher/Projects/WindsurfAPI/test/ban-detection.test.js`

win2claude 必读：

- `src/backends/windsurf-account-store.js`
- `src/backends/windsurf-account-admin.js`
- `src/backends/windsurf-account-scheduler.js`
- `public/dashboard/render.js`
- `test/windsurf-account-store.test.js`
- `test/windsurf-account-admin.test.js`
- `test/dashboard-accounts.test.js`
- `docs/windsurfapi-reference-report.md` 第 2 节、第 6 节

### 修改步骤

1. 在账号结构中明确新增持久化字段：
   - `blockedModels: string[]`
   - `modelCooldowns: Record<string, string>`
   - `tierManual: boolean`
   - `errorCount: number`
   - `lastRateLimitAt`
   - `lastAuthErrorAt`
   - `lastTransientErrorAt`
2. 明确新增运行态字段，不持久化：
   - `_rpmHistory: number[]`
   - `_inflight: number`
   - `_inflightAt: number`
   - `_stickyHit: boolean`
   - `_reservationSeq`
3. `normalizeAccount()` 对老账号文件做兼容填充。
4. `publicAccount()` 返回安全摘要：
   - `blockedModels`
   - `modelCooldowns` 的 key 和到期时间
   - `rpm` 摘要
   - `inflight` 摘要
   - 不返回任何 secret。
5. `mergeAccountUpdate()` 保证 `credentials`、`metadata`、`modelCooldowns`、`blockedModels` 合并不互相覆盖。
6. 文档中声明哪些字段会落盘，哪些字段重启清空。

### 测试

1. 老版 `accounts.json` 能加载。
2. 新字段能保存并 reload。
3. 运行态字段不会落盘。
4. public view 不泄漏 secret。
5. dashboard list 能显示新增安全字段。

```bash
node --test test/windsurf-account-store.test.js
node --test test/windsurf-account-admin.test.js
node --test test/dashboard-accounts.test.js
```

### 完成信号

- 账号 schema 为后续 lease、RPM、模型 cooldown 做好承载。
- 旧账号文件无需迁移脚本即可兼容。

## PR 2：引入账号租约 Lease

### 修改之前必须阅读的代码

WindsurfAPI 对照必读：

- `/Users/butcher/Projects/WindsurfAPI/src/auth.js`
- `/Users/butcher/Projects/WindsurfAPI/src/handlers/chat.js`
- `/Users/butcher/Projects/WindsurfAPI/src/conversation-pool.js`
- `/Users/butcher/Projects/WindsurfAPI/test/rate-limit.test.js`
- `/Users/butcher/Projects/WindsurfAPI/test/cascade-timeout-invalidation.test.js`

win2claude 必读：

- `src/backends/windsurf-account-pool.js`
- `src/backends/windsurf-connect-pool.js`
- `src/backends/windsurf-account-scheduler.js`
- `test/windsurf-account-pool.test.js`
- `test/windsurf-connect-pool.test.js`
- `docs/windsurfapi-reference-report.md` 第 5.4 节

### 修改步骤

1. 在 `WindsurfAccountPool` 新增：
   - `acquireAccount({ attempted, modelUid, callerKey })`
   - `releaseLease(lease)`
   - `refundLeaseReservation(lease)`
2. lease 结构：

```js
{
  account,
  accountId,
  modelUid,
  reservationId,
  acquiredAt,
  proxy: account.proxy || null,
}
```

3. `selectAccount()` 保留为兼容 wrapper，但主链路改用 `acquireAccount()`。
4. `windsurf-connect-pool.js` 每个 attempt 都必须：
   - acquire lease
   - 使用 lease.account 渲染请求
   - 在 `finally` 中 release
5. stream 路径也必须 release，包含 client abort、parser throw、upstream read throw。
6. `recordSuccess()`、`recordRateLimitFailure()`、`recordTransientFailure()` 接受 account 或 lease，但内部统一归一化到 account。

### 测试

1. 非流式成功后 release。
2. 非流式 upstream 500 后 release。
3. render request throw 后 release。
4. stream 正常完成 release。
5. stream client abort release。
6. retry 多账号时，每个 lease 都释放一次。

```bash
node --test test/windsurf-account-pool.test.js
node --test test/windsurf-connect-pool.test.js
```

### 完成信号

- 后续可安全加入 `_inflight++`，不会因为异常路径导致账号长期被误判繁忙。

## PR 3：RPM Reservation 与 Inflight 均衡

### 修改之前必须阅读的代码

WindsurfAPI 对照必读：

- `/Users/butcher/Projects/WindsurfAPI/src/auth.js`
- `/Users/butcher/Projects/WindsurfAPI/src/handlers/chat.js`
- `/Users/butcher/Projects/WindsurfAPI/test/quota-score-prewarm.test.js`
- `/Users/butcher/Projects/WindsurfAPI/test/rate-limit.test.js`

win2claude 必读：

- `src/backends/windsurf-account-scheduler.js`
- `src/backends/windsurf-account-pool.js`
- `src/backends/windsurf-connect-pool.js`
- `test/windsurf-account-scheduler.test.js`
- `test/windsurf-account-pool.test.js`
- `docs/windsurfapi-reference-report.md` 第 5.2、5.3、5.4 节

### 修改步骤

1. 定义 RPM 配置：
   - `WIN2CLAUDE_RPM_WINDOW_MS`，默认 `60000`
   - `WIN2CLAUDE_RPM_FREE`，默认可先设 `10`
   - `WIN2CLAUDE_RPM_PRO`，默认可先设 `60`
   - `WIN2CLAUDE_RPM_UNKNOWN`，默认可先设 `20`
2. 选择账号时立即写入 `_rpmHistory` reservation。
3. lease release 时 `_inflight--`。
4. preflight 或本地跳过时可 refund RPM reservation。
5. scheduler 过滤：
   - inactive/auth_error/disabled/error 跳过
   - 账号级 cooldown 未过期跳过
   - 模型级 cooldown 未过期跳过
   - RPM full 跳过
   - attempted 跳过
6. scheduler 排序：
   - `_inflight` 少的优先
   - quota bucket 高的优先
   - RPM headroom 高的优先
   - `lastUsedAt` 更早优先
7. 增加 stale inflight cleanup，默认 120 秒。

### 测试

1. 同时 acquire 两个 lease 时不会总选同一账号。
2. RPM 满后账号不可选。
3. refund 后 RPM 计数恢复。
4. release 后 inflight 恢复。
5. stale inflight 超时可清理。
6. unknown tier 使用 unknown RPM，不被禁用。

```bash
node --test test/windsurf-account-scheduler.test.js
node --test test/windsurf-account-pool.test.js
```

### 完成信号

- 并发请求不会全部压到同一个看似空闲的账号。
- 本地 RPM 在请求发出前就能约束选择。

## PR 4：模型授权过滤与模型级 Cooldown

### 修改之前必须阅读的代码

WindsurfAPI 对照必读：

- `/Users/butcher/Projects/WindsurfAPI/src/auth.js`
- `/Users/butcher/Projects/WindsurfAPI/src/models.js`
- `/Users/butcher/Projects/WindsurfAPI/src/handlers/chat.js`
- `/Users/butcher/Projects/WindsurfAPI/test/account-entitlement.test.js`
- `/Users/butcher/Projects/WindsurfAPI/test/drought-mode.test.js`

win2claude 必读：

- `src/backends/windsurf-auth-client.js`
- `src/backends/windsurf-account-scheduler.js`
- `src/backends/windsurf-account-admin.js`
- `src/protocol/windsurf/model-catalog.js`
- `docs/model-backend-architecture.md`
- `test/model-routing.test.js`
- `test/windsurf-auth-client.test.js`
- `test/windsurf-account-scheduler.test.js`

### 修改步骤

1. 新增 `isModelAllowedForAccount(account, windModel)`。
2. 判断顺序：
   - `blockedModels` 命中直接 false
   - `capabilities.raw_model_uids/models` 包含 `windModel.modelUid` 时 true
   - capability 明确不包含且 account 已 probe 时 false
   - 未 probe 账号按兼容策略允许或按配置决定
3. `recordRateLimit()` 支持 `modelUid` 参数。
4. rate limit 默认写 `modelCooldowns[modelUid]`。
5. 只有无法识别模型的 generic 429 才允许账号级 cooldown。
6. `accountCounts()` 增加 eligible/model-limited 维度，dashboard 可用。
7. `listDashboardModels()` 标注每个模型哪些账号可用、哪些账号 cooldown/blocked。

### 测试

1. 账号有 capability 时可选。
2. 账号 capability 不含该 model uid 时不可选。
3. `blockedModels` 优先级高于 capability。
4. 模型 A cooldown 不影响模型 B。
5. 全部账号对某模型 cooldown 时返回 429 而不是 generic 503。

```bash
node --test test/model-routing.test.js
node --test test/windsurf-account-scheduler.test.js
node --test test/windsurf-connect-pool.test.js
node --test test/dashboard-accounts.test.js
```

### 完成信号

- “账号活着”与“账号可服务当前模型”被分开。
- 单模型限流不会污染整个账号。

## PR 5：Preflight Rate Limit

### 修改之前必须阅读的代码

WindsurfAPI 对照必读：

- `/Users/butcher/Projects/WindsurfAPI/src/windsurf-api.js`
- `/Users/butcher/Projects/WindsurfAPI/src/auth.js`
- `/Users/butcher/Projects/WindsurfAPI/src/handlers/chat.js`
- `/Users/butcher/Projects/WindsurfAPI/test/rate-limit.test.js`

win2claude 必读：

- `src/backends/windsurf-auth-client.js`
- `src/backends/windsurf-connect-pool.js`
- `src/backends/windsurf-account-pool.js`
- `test/windsurf-auth-client.test.js`
- `test/windsurf-connect-pool.test.js`
- `docs/windsurfapi-reference-report.md` 第 6.3 节

### 修改步骤

1. 增加环境开关：

```text
WIN2CLAUDE_PREFLIGHT_RATE_LIMIT=1
```

2. 在 `postChatMessage()` 前调用：

```js
authClient.checkUserMessageRateLimit(account, windModel.modelUid)
```

3. 如果 `allowed === false`：
   - refund lease RPM reservation
   - 写 model cooldown
   - 不调用 chat upstream
   - 换下一个账号
4. 如果 preflight 返回 retryAfter 或剩余窗口，使用上游时间。
5. 如果 preflight 抛错，fail-open，继续真实请求。
6. preflight 不应改变账号 auth 状态。

### 测试

1. preflight no capacity 时不调用 `transport.postChatMessage()`。
2. preflight no capacity 会 refund RPM。
3. preflight no capacity 写模型 cooldown。
4. preflight 抛错时继续请求。
5. preflight 没有 retryAfter 时不写无限 cooldown。

```bash
node --test test/windsurf-auth-client.test.js
node --test test/windsurf-connect-pool.test.js
node --test test/windsurf-account-pool.test.js
```

### 完成信号

- 已知无容量账号不会再烧一次 chat RPC。
- preflight 失败不会把服务打死。

## PR 6：统一错误分类与 Retry Loop

### 修改之前必须阅读的代码

WindsurfAPI 对照必读：

- `/Users/butcher/Projects/WindsurfAPI/src/handlers/chat.js`
- `/Users/butcher/Projects/WindsurfAPI/src/client.js`
- `/Users/butcher/Projects/WindsurfAPI/src/auth.js`
- `/Users/butcher/Projects/WindsurfAPI/test/ban-detection.test.js`
- `/Users/butcher/Projects/WindsurfAPI/test/stream-pool-exhausted-error.test.js`

win2claude 必读：

- `src/backends/windsurf-connect-pool.js`
- `src/backends/windsurf-error-mapper.js`
- `src/protocol/windsurf/connect-chat.js`
- `src/protocol/windsurf/render-anthropic-response.js`
- `test/error-model.test.js`
- `test/windsurf-connect-pool.test.js`
- `docs/windsurfapi-reference-report.md` 第 6、7、8 节

### 修改步骤

1. 新增 `classifyWindsurfFailure(errorOrResponse)`，输出：
   - `rate_limit`
   - `auth_error`
   - `policy_blocked`
   - `model_not_available`
   - `upstream_transient`
   - `transport_error`
   - `ban_signal`
   - `unknown`
2. `windsurf-connect-pool.js` retry loop 使用分类结果，不再散落判断。
3. `tried` 集合按 account id 或 stable key 排除。
4. `maxAttempts = Math.min(10, Math.max(3, activeEligibleCount))`。
5. rate limit：记录模型 cooldown 后继续下个账号。
6. auth error：增加 errorCount，必要时 `auth_error`。
7. policy block：立即返回，不切账号。
8. model_not_available：更新 capability 或记录 lastError 后继续下个账号。
9. upstream_transient/transport：退避后继续下个账号。
10. 所有尝试都是 transient 时返回明确 `upstream_transient_error`。
11. 保留 `previous_failures` meta，便于 trace。

### 测试

1. 429 触发模型 cooldown 并切账号。
2. policy block 不切账号。
3. 401/403 记录 auth_error。
4. model_not_available 不污染 rate limit。
5. 所有账号 transient 返回 502 `upstream_transient_error`。
6. `previous_failures` 包含每次失败摘要。

```bash
node --test test/error-model.test.js
node --test test/windsurf-connect-pool.test.js
```

### 完成信号

- 请求失败后切不切账号由统一分类决定。
- 不再把 transient、auth、rate limit、policy 混成一个 cooldown。

## PR 7：Stream Retry 边界

### 修改之前必须阅读的代码

WindsurfAPI 对照必读：

- `/Users/butcher/Projects/WindsurfAPI/src/handlers/chat.js`
- `/Users/butcher/Projects/WindsurfAPI/src/client.js`
- `/Users/butcher/Projects/WindsurfAPI/src/conversation-pool.js`
- `/Users/butcher/Projects/WindsurfAPI/test/stream-pool-exhausted-error.test.js`
- `/Users/butcher/Projects/WindsurfAPI/test/cascade-timeout-invalidation.test.js`

win2claude 必读：

- `src/backends/windsurf-connect-pool.js`
- `src/protocol/windsurf/connect-chat.js`
- `src/protocol/windsurf/render-anthropic-response.js`
- `src/protocol/anthropic/sse-renderer.js`
- `test/stream-conformance.test.js`
- `test/windsurf-connect-pool.test.js`
- `docs/windsurfapi-reference-report.md` 第 7.4 节

### 修改步骤

1. stream handler 内部维护：
   - `hadOutput`
   - `currentLease`
   - `lastErr`
   - `streamInternalCount`
2. 只有 `hadOutput === false` 时允许 retry 下个账号。
3. 只要发过 role/text/thinking/tool delta，就禁止透明 retry。
4. retry 前重建：
   - Connect frame decoder
   - Windsurf chat parser state
   - Anthropic SSE renderer
5. 已输出后发生错误：
   - 不把错误作为普通 text delta
   - 发送结构化 SSE error 或按现有 renderer 的安全收尾策略处理
   - release lease
6. client abort 不再继续读 upstream。

### 测试

1. upstream 在第一帧前报错，可切第二账号成功。
2. upstream 发出 text 后报错，不切账号。
3. 半截 tool args 后失败，不污染下一账号。
4. client abort release lease，不继续读 upstream。
5. stream 错误事件符合 Anthropic SSE 解析测试。

```bash
node --test test/stream-conformance.test.js
node --test test/windsurf-connect-pool.test.js
```

### 完成信号

- stream 不会伪造“成功重试”。
- 已发 assistant 内容不会被错误文本污染。

## PR 8：Sticky Caller Session

### 修改之前必须阅读的代码

WindsurfAPI 对照必读：

- `/Users/butcher/Projects/WindsurfAPI/src/account/sticky-session.js`
- `/Users/butcher/Projects/WindsurfAPI/src/caller-key.js`
- `/Users/butcher/Projects/WindsurfAPI/src/conversation-pool.js`
- `/Users/butcher/Projects/WindsurfAPI/src/handlers/chat.js`
- `/Users/butcher/Projects/WindsurfAPI/test/chat-reuse.test.js`

win2claude 必读：

- `src/routes/messages.js`
- `src/protocol/anthropic/parse-request.js`
- `src/protocol/anthropic/body-policy.js`
- `src/backends/windsurf-connect-pool.js`
- `src/backends/windsurf-account-pool.js`
- `docs/windsurfapi-reference-report.md` 第 9 节

### 修改步骤

1. 新增 `src/backends/windsurf-sticky-session.js`。
2. 环境开关：

```text
WIN2CLAUDE_STICKY_SESSION=1
WIN2CLAUDE_STICKY_SESSION_TTL_MS=1800000
WIN2CLAUDE_STICKY_SESSION_MAX=10000
```

3. callerKey 来源优先级：
   - `body.metadata.conversation_id`
   - `body.metadata.session_id`
   - `body.metadata.user_id`
   - `ir.request_id` 或 requestId
   - fallback 到 client header hash，必须避免直接信任伪造 XFF
4. sticky key 使用 `(callerKey, modelUid)`。
5. 成功响应后绑定 account。
6. 下次 acquire 前优先 sticky 账号。
7. sticky 账号不可用时清绑定并回落普通调度。
8. 不持久化 sticky map。

### 测试

1. 同 caller/model 第二轮命中同账号。
2. 同 caller 不同 model 不共用绑定。
3. sticky 账号 cooldown 后清绑定并选其他账号。
4. disabled/auth_error 账号不会 sticky 命中。
5. TTL 过期后不命中。

```bash
node --test test/windsurf-connect-pool.test.js
```

建议新增：

```bash
node --test test/windsurf-sticky-session.test.js
```

### 完成信号

- 多轮调用不再因为 LRU 切账号导致上下文/会话漂移。

## PR 9：Quota Score、Drought Mode 与 Fallback Hint

### 修改之前必须阅读的代码

WindsurfAPI 对照必读：

- `/Users/butcher/Projects/WindsurfAPI/src/auth.js`
- `/Users/butcher/Projects/WindsurfAPI/src/models.js`
- `/Users/butcher/Projects/WindsurfAPI/src/handlers/chat.js`
- `/Users/butcher/Projects/WindsurfAPI/test/drought-mode.test.js`
- `/Users/butcher/Projects/WindsurfAPI/test/v2085-auto-fallback.test.js`

win2claude 必读：

- `src/backends/windsurf-auth-client.js`
- `src/backends/windsurf-account-scheduler.js`
- `src/backends/windsurf-error-mapper.js`
- `src/protocol/windsurf/model-catalog.js`
- `test/model-routing.test.js`
- `test/windsurf-account-scheduler.test.js`
- `docs/windsurfapi-reference-report.md` 第 4.4、5.3、6.2 节

### 修改步骤

1. 新增 `quotaScore(account)`：
   - `dailyPercent` 和 `weeklyPercent` 取 min
   - 无数据返回 100
   - clamp 到 0..100
2. scheduler 排序使用 5% bucket，避免小幅波动打乱 LRU。
3. 新增 drought 判断：
   - 只看 active eligible 账号
   - 没有 quota 数据时不进入 drought
   - 全部有数据账号低于阈值才进入 drought
4. 环境开关：

```text
WIN2CLAUDE_DROUGHT_RESTRICT_PREMIUM=1
WIN2CLAUDE_DROUGHT_THRESHOLD=5
```

5. drought 下可选择：
   - 返回 503 `drought_mode`
   - 或只限制 premium/high effort 模型
6. 高 effort 全池 rate limit 时返回 fallback hint：
   - `claude-opus-4-7-max -> claude-opus-4-7-xhigh`
   - `xhigh -> high`
   - `high -> medium`
   - `medium -> low`
7. 不做服务端静默 fallback，尤其 stream 不 fallback。

### 测试

1. quotaScore 无数据为 100。
2. daily/weekly 取 min。
3. 5% bucket 生效。
4. 无 quota 数据不 drought。
5. 全部低于阈值才 drought。
6. 高 effort 429 返回 fallback_model hint。
7. stream 不自动 fallback。

```bash
node --test test/windsurf-account-scheduler.test.js
node --test test/model-routing.test.js
node --test test/windsurf-connect-pool.test.js
```

### 完成信号

- 账号选择会避开低配额账号。
- 用户能看到可操作的降 effort 建议，但请求语义不被服务端偷偷改变。

## PR 10：Dashboard 管理面补齐

### 修改之前必须阅读的代码

WindsurfAPI 对照必读：

- `/Users/butcher/Projects/WindsurfAPI/src/dashboard/api.js`
- `/Users/butcher/Projects/WindsurfAPI/src/server.js`
- `/Users/butcher/Projects/WindsurfAPI/src/auth.js`
- `/Users/butcher/Projects/WindsurfAPI/test/account-add-proxy-ordering.test.js`
- `/Users/butcher/Projects/WindsurfAPI/test/account-entitlement.test.js`

win2claude 必读：

- `src/routes/dashboard.js`
- `src/routes/auth.js`
- `src/backends/windsurf-account-admin.js`
- `src/backends/windsurf-account-store.js`
- `public/dashboard/api.js`
- `public/dashboard/accounts.js`
- `public/dashboard/render.js`
- `public/dashboard/styles.css`
- `test/dashboard-accounts.test.js`
- `test/windsurf-account-admin.test.js`

### 修改步骤

1. 增加 dashboard PATCH 路由：

```text
PATCH /dashboard/api/accounts/:id
```

2. 支持字段：
   - `status`
   - `label`
   - `blockedModels`
   - `tier`
   - `tierManual`
   - `resetErrors`
   - `clearCooldowns`
3. 增加账号模型 blocklist UI。
4. 展示：
   - 模型级 cooldown
   - quota score
   - RPM used/limit
   - inflight
   - lastError
5. 增加单账号操作：
   - probe
   - refresh credits
   - reset errors
   - clear cooldown
6. `/auth/*` 兼容旧入口，不必暴露全部高级字段。
7. 所有响应继续使用 `publicAccount()`，禁止直接返回 account raw object。

### 测试

1. PATCH status 生效。
2. PATCH blockedModels 生效并影响调度。
3. resetErrors 恢复 active。
4. clearCooldowns 清空账号级和模型级 cooldown。
5. dashboard 响应不泄漏 secret。
6. 旧 `/auth/status` 和 `/auth/accounts` 不破坏。

```bash
node --test test/dashboard-accounts.test.js
node --test test/windsurf-account-admin.test.js
```

### 完成信号

- 用户可以在 dashboard 管理账号池，不必手改 `accounts.json`。

## PR 11：可选 Per-account Proxy / Transport 隔离

### 修改之前必须阅读的代码

WindsurfAPI 对照必读：

- `/Users/butcher/Projects/WindsurfAPI/src/langserver.js`
- `/Users/butcher/Projects/WindsurfAPI/src/auth.js`
- `/Users/butcher/Projects/WindsurfAPI/src/dashboard/api.js`
- `/Users/butcher/Projects/WindsurfAPI/src/dashboard/proxy-config.js`
- `/Users/butcher/Projects/WindsurfAPI/test/account-add-proxy-ordering.test.js`

win2claude 必读：

- `src/backends/windsurf-connect-transport.js`
- `src/backends/windsurf-connect-pool.js`
- `src/backends/windsurf-account-store.js`
- `src/backends/windsurf-account-admin.js`
- `docs/windsurfapi-reference-report.md` 第 10 节

### 修改步骤

1. 账号 metadata 支持：

```js
{
  proxy: {
    type: 'http' | 'socks5',
    host,
    port,
    username,
    password
  }
}
```

2. proxy 校验必须先于账号保存。
3. transport 根据 lease/account 选择 fetch/agent。
4. 无 proxy 时保持当前 `globalThis.fetch` 路径。
5. 不在这个 PR 里引入过宽依赖；如果需要 `undici` ProxyAgent，单独评估。
6. dashboard public view 只显示 proxy host/port/type，不显示 password。
7. 如果 proxy 不可用，错误分类为 transport/transient，不直接 auth_error。

### 测试

1. 非法 proxy 不创建账号。
2. proxy password 不出现在 public JSON。
3. 不同账号走不同 transport mock。
4. proxy transport error 不禁用账号，只记录 transient。
5. 无 proxy 保持现有请求路径。

```bash
node --test test/windsurf-connect-pool.test.js
node --test test/dashboard-accounts.test.js
```

### 完成信号

- 项目具备按账号隔离出口的扩展点。
- 不引入本地 LS 复杂度。

## PR 12：后台维护任务

### 修改之前必须阅读的代码

WindsurfAPI 对照必读：

- `/Users/butcher/Projects/WindsurfAPI/src/index.js`
- `/Users/butcher/Projects/WindsurfAPI/src/auth.js`
- `/Users/butcher/Projects/WindsurfAPI/src/langserver.js`
- `/Users/butcher/Projects/WindsurfAPI/test/quota-score-prewarm.test.js`

win2claude 必读：

- `src/server.js`
- `src/backends/registry.js`
- `src/backends/windsurf-connect-pool.js`
- `src/backends/windsurf-account-admin.js`
- `src/backends/windsurf-account-pool.js`
- `docs/windsurfapi-reference-report.md` 第 3 节

### 修改步骤

1. 在 backend 初始化时启动可关闭的维护任务：
   - stale inflight cleanup
   - periodic probe
   - periodic refresh credits
   - periodic JWT refresh
2. 所有 interval 必须 `.unref()`。
3. backend 增加 `close()`，server shutdown 调用时清理 timers。
4. 环境开关：

```text
WIN2CLAUDE_ACCOUNT_MAINTENANCE=1
WIN2CLAUDE_PROBE_INTERVAL_MS=21600000
WIN2CLAUDE_CREDIT_REFRESH_INTERVAL_MS=900000
WIN2CLAUDE_JWT_REFRESH_INTERVAL_MS=3000000
```

5. 默认可以保守关闭，等稳定后再改默认。
6. 维护任务失败只写 lastError 或日志，不让进程崩溃。

### 测试

1. interval 创建后 `close()` 会清理。
2. stale inflight cleanup 生效。
3. periodic refresh 调用 mock authClient。
4. refresh 失败不 throw 到进程顶层。

```bash
node --test test/windsurf-account-pool.test.js
node --test test/windsurf-connect-pool.test.js
```

### 完成信号

- 长时间运行时账号状态能自动更新。
- 测试进程不会因为 interval 挂住。

## PR 13：观测、Trace 与错误可诊断性

### 修改之前必须阅读的代码

WindsurfAPI 对照必读：

- `/Users/butcher/Projects/WindsurfAPI/src/handlers/chat.js`
- `/Users/butcher/Projects/WindsurfAPI/src/client.js`
- `/Users/butcher/Projects/WindsurfAPI/src/auth.js`
- `/Users/butcher/Projects/WindsurfAPI/src/conversation-pool.js`
- `/Users/butcher/Projects/WindsurfAPI/test/v2087-pool-alias-checkin.test.js`

win2claude 必读：

- `src/backends/windsurf-trace-writer.js`
- `src/backends/windsurf-error-mapper.js`
- `src/routes/messages.js`
- `src/protocol/trace/redact.js`
- `scripts/check-capture-redaction.mjs`
- `test/windsurf-connect-pool.test.js`
- `test/error-model.test.js`

### 修改步骤

1. trace metadata 增加：
   - `attempt`
   - `account_id`
   - `model_uid`
   - `lease_id`
   - `sticky_hit`
   - `rpm_used`
   - `inflight`
   - `cooldown_reason`
   - `failure_class`
2. `previous_failures` 不包含 secret。
3. 错误响应中增加可诊断但不敏感的字段：
   - `retry_after_ms`
   - `fallback_model`
   - `account_pool_reason`
4. redaction 扩大到 proxy auth、session token、JWT、api key、Authorization。
5. 不把原始 account object 写入 trace。

### 测试

1. trace 文件包含 attempt/account/model/failure_class。
2. trace 文件不包含 JWT/session token/api key/proxy password。
3. rate limit 错误有 retry_after_ms。
4. fallback hint 不改变实际 model_uid。

```bash
node --test test/windsurf-connect-pool.test.js
node --test test/error-model.test.js
npm run check:redaction
```

### 完成信号

- 线上问题能通过 trace 判断是账号、模型、限流、preflight、transport 还是 policy。

## PR 14：文档与运行手册

### 修改之前必须阅读的代码

WindsurfAPI 对照必读：

- `/Users/butcher/Projects/WindsurfAPI/README.md`
- `/Users/butcher/Projects/WindsurfAPI/src/auth.js`
- `/Users/butcher/Projects/WindsurfAPI/src/handlers/chat.js`
- `/Users/butcher/Projects/WindsurfAPI/src/dashboard/api.js`
- `/Users/butcher/Projects/WindsurfAPI/src/langserver.js`

win2claude 必读：

- `docs/windsurfapi-reference-report.md`
- `docs/mvp-proxy-usage.md`
- `docs/model-backend-architecture.md`
- `docs/debug-windsurf-3046-errors-20260520.md`
- `docs/artifact-policy.md`

### 修改步骤

1. 更新 `docs/mvp-proxy-usage.md`：
   - 新增账号池调度说明
   - 新增环境变量
   - 新增 dashboard 操作说明
2. 更新 `docs/model-backend-architecture.md`：
   - 说明 supported model 与 account available model 的区别
   - 说明模型级 cooldown
   - 说明 stream retry 边界
3. 新增 runbook：
   - 全池 rate limit 怎么看
   - 某账号 auth_error 怎么恢复
   - sticky 导致账号固定怎么清
   - drought mode 怎么关
4. 更新 artifact policy：
   - account store、trace、proxy config、raw captures 不应进入 PR。

### 测试

```bash
npm run test:strict
```

额外人工检查：

1. 文档没有真实 token。
2. 文档命令仍可复制运行。
3. dashboard 文案和 API 字段一致。

### 完成信号

- 新调度能力有可操作说明，不只停留在代码里。

## 推荐合入顺序

1. PR 0：基线测试保护。
2. PR 1：账号状态模型扩展。
3. PR 2：账号 lease。
4. PR 3：RPM reservation 与 inflight。
5. PR 4：模型授权与模型 cooldown。
6. PR 5：preflight。
7. PR 6：错误分类与 retry loop。
8. PR 7：stream retry 边界。
9. PR 8：sticky session。
10. PR 9：quota/drought/fallback hint。
11. PR 10：dashboard 管理面。
12. PR 12：后台维护任务。
13. PR 13：trace/观测。
14. PR 14：文档。
15. PR 11：per-account proxy 可放最后，因为它可能引入依赖和更多环境差异。

## 不建议做的事

1. 不要把 PR 1 到 PR 9 合成一个大 PR。
2. 不要在没有 lease/release 的情况下先加 inflight。
3. 不要把所有 429 都写成账号级 cooldown。
4. 不要在 stream 已输出内容后透明切号重试。
5. 不要服务端静默把高 effort 降到低 effort，除非以后专门设计 opt-in。
6. 不要把 proxy/LS 隔离照搬成 WindsurfAPI 的 LS 进程池；本项目没有本地 LS 路线。
7. 不要让 dashboard 或 trace 返回 raw credentials。

## 最终验收

全套完成后至少满足：

1. 多账号并发请求会被 inflight/RPM 打散。
2. 单模型限流不会阻断整个账号。
3. preflight 能跳过已知无容量账号。
4. retry loop 能区分 rate limit、auth、policy、model entitlement、transient。
5. stream 已输出后不会透明换账号。
6. 同 caller/model 多轮请求可 sticky 到同账号。
7. dashboard 能看到并管理 cooldown、blockedModels、quota、错误状态。
8. trace 能说明为什么选这个账号、为什么跳过其他账号、为什么最终失败。
9. `npm run test:strict` 通过。
