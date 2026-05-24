# win2claude PR 打点计划

生成时间：2026-05-21

来源：`review.md`。目标是把 review 结论拆成可独立合并、可回归验证的 PR 序列。原则是先稳定仓库和 contract，再拆大文件，最后做行为增强。除明确标注的 PR 外，其余 PR 都应保持外部行为不变。

## 总体合并顺序

1. PR-01：仓库卫生和 artifact 策略
2. PR-02：BackendResult contract 工厂和运行时校验
3. PR-03：拆 server 的 HTTP 工具、Messages route、request capture
4. PR-04：拆 dashboard/auth/models routes 和 dashboard 静态资源
5. PR-05：账号 store 串行写、revision、并发测试
6. PR-06：拆 Windsurf trace writer 和 error mapper
7. PR-07：拆 Windsurf Connect transport
8. PR-08：拆 account pool 和 account admin service
9. PR-09：Windsurf 字段 schema 常量化
10. PR-10：拆 Anthropic parser policy/content/tools
11. PR-11：真流式准备层：frame event delta 和 SSE delta writer
12. PR-12：接入真流式 backend 路径
13. PR-13：模型 catalog 和账号能力治理
14. PR-14：dashboard 拆分
15. PR-15：轻量 lint/JSDoc 类型约束

## 全局回归门槛

每个 PR 合并前至少运行：

```bash
npm test
npm run check:redaction
```

涉及 Claude Code 兼容、工具循环、流式响应的 PR 额外运行：

```bash
npm run e2e:claude-code
```

涉及真实 Windsurf 上游行为的 PR，除单测外还要手动跑一轮：

```bash
cd /Users/butcher/Projects/win2claude
HOST=127.0.0.1 \
PORT=3046 \
WIN2CLAUDE_DEBUG=1 \
WIN2CLAUDE_REQUEST_CAPTURE_DIR=.tmp/request-captures \
WIN2CLAUDE_TRACE_DIR=.tmp/trace \
npm start
```

手动验收至少覆盖：

- 普通文本请求。
- stream 请求。
- tool_use / tool_result 回合。
- 模型切换。
- dashboard 账号列表、探测、余额刷新。

## PR-01：仓库卫生和 artifact 策略

目标：建立可 review 的 Git 基线，避免源码、抓包、运行时数据混在一起。

行为变化：无业务行为变化。

必读代码/文件：

- `review.md`
- `package.json`
- `docs/captures/`
- `.tmp/`
- `.win2claude/`
- `scripts/check-capture-redaction.mjs`

修改步骤：

1. 新增 `.gitignore`。
2. 忽略本地和运行时文件：
   - `.tmp/`
   - `.win2claude/`
   - `.DS_Store`
   - `**/.DS_Store`
   - 本地日志文件，例如 `*.log`
   - mitm 原始大包，除非明确决定保留 fixture。
3. 明确 docs/captures 策略：
   - 可提交：脱敏后的 `README.md`、`.decode.txt`、小型 fixture。
   - 不提交：原始 `.mitm`、临时 decode log、带 raw secret 的 trace。
4. 新增或更新文档，例如 `docs/artifact-policy.md`：
   - 哪些目录用于 raw trace。
   - 哪些目录可进 Git。
   - 如何跑 redaction check。
5. 保留现有源码和测试，不做业务重构。

测试验证：

```bash
npm test
npm run check:redaction
git status --short
git ls-files | wc -l
```

验收标准：

- `git status --short` 不再被 `.tmp/`、`.win2claude/`、`.DS_Store` 淹没。
- 源码、测试、核心文档可以形成清晰 Git baseline。
- redaction check 仍通过。

风险点：

- 不要误删用户本地抓包或账号文件。
- `.gitignore` 只控制 Git，不负责清理磁盘。

## PR-02：BackendResult contract 工厂和运行时校验

目标：把 backend 返回 shape 从“口头约定”变成集中工厂和校验器。

行为变化：理论无行为变化；错误信息可能更明确。

必读代码/文件：

- `src/server.js`
- `src/backends/windsurf-connect-pool.js`
- `docs/model-backend-architecture.md`
- `test/backend-architecture.test.js`
- `test/proxy-server.test.js`
- `test/error-model.test.js`
- `test/windsurf-connect-pool.test.js`

修改步骤：

1. 新增 `src/backends/result.js`。
2. 实现：
   - `jsonResult(status, body, headers = {}, meta = null)`
   - `httpResponseResult(response, meta = null)`
   - `streamHandlerResult(status, headers, handler, meta = null)`
   - `validateBackendResult(result)`
   - `unsupportedBackendResultError(result)`
3. 在 `src/server.js` 写回 backend result 前调用 `validateBackendResult()`。
4. 把 `src/backends/windsurf-connect-pool.js` 中手写 result 的地方逐步替换为工厂函数。
5. 测试 mock backend 可先保留手写，但新增测试覆盖 invalid result：
   - 缺少 `kind`
   - unknown `kind`
   - `stream-handler` 缺少 handler
   - `http-response` 缺少 response
6. 更新 `docs/model-backend-architecture.md` 的 Backend Contract，说明应使用 result factory。

测试验证：

```bash
node --test test/backend-architecture.test.js test/proxy-server.test.js test/error-model.test.js
node --test test/windsurf-connect-pool.test.js
npm test
npm run check:redaction
```

验收标准：

- 原有 216 个测试通过。
- backend result shape 错误能稳定返回 Anthropic `api_error`，而不是散落在不同分支里。
- `windsurf-connect-pool.js` 不再大量手写重复 result object。

风险点：

- 不要改变 HTTP status 映射。
- 不要改变 stream-handler 的外部 SSE 行为。

## PR-03：拆 server 的 HTTP 工具、Messages route、request capture

目标：让 `server.js` 从“协议大杂烩”退回 HTTP server / router 角色。

行为变化：无。

必读代码/文件：

- `src/server.js`
- `src/protocol/anthropic/parse-request.js`
- `src/protocol/ir/request.js`
- `src/protocol/tools/validate-tool-use.js`
- `src/protocol/trace/redact.js`
- `test/proxy-server.test.js`
- `test/backend-architecture.test.js`
- `test/claude-code-e2e.test.js`

修改步骤：

1. 新增 `src/http/body.js`：
   - `readBody(req, maxBodyBytes)`
   - `readJsonBody(req, maxBodyBytes)`
2. 新增 `src/http/response.js`：
   - `writeJson(res, status, body, headers)`
   - header copy helpers
   - common headers helper
3. 新增 `src/protocol/trace/request-capture.js`：
   - `captureInboundMessageRequest()`
   - `captureFullMessageTrace()`
   - `summarizeCapturedRequest()`
4. 新增 `src/routes/messages.js`：
   - 移动 `handleMessages()`
   - 移动 `writeMessagesResult()`
   - 移动 `writeHttpMessagesResult()`
   - 移动 `handleStreamResponse()`
   - 移动 response-side semantic helpers
5. `src/server.js` 只保留：
   - create server
   - route dispatch
   - startup/shutdown
6. 保持所有 export 名称兼容测试。如果测试直接 import `handleMessages`，从 `src/server.js` re-export 或更新测试 import。

测试验证：

```bash
node --test test/proxy-server.test.js test/backend-architecture.test.js test/error-model.test.js
node --test test/claude-code-e2e.test.js
npm test
npm run check:redaction
```

验收标准：

- `src/server.js` 明显变薄，只负责路由和启动。
- request capture 文件结构不变。
- `/v1/messages` 错误响应、stream 响应、tool_choice enforcement 全不变。

风险点：

- 移动代码时不要改变 header 顺序和 content-type。
- stream passthrough / transformed stream 分支容易回归，必须跑 `proxy-server` 和 `stream-conformance`。

## PR-04：拆 dashboard/auth/models routes 和 dashboard 静态资源

目标：继续减薄 `server.js`，把非 messages 路由移出去。

行为变化：无。

必读代码/文件：

- `src/server.js`
- `public/dashboard/index.html`
- `test/dashboard-accounts.test.js`
- `test/proxy-server.test.js`
- `test/error-model.test.js`

修改步骤：

1. 新增 `src/routes/dashboard.js`：
   - `serveDashboard()`
   - `handleDashboardStatus()`
   - `handleListAccounts()`
   - `handleAddAccount()`
   - `handleRemoveAccount()`
   - `handleProbeAccount()`
   - `handleProbeAllAccounts()`
   - `handleRefreshCredits()`
   - `handleRefreshAllCredits()`
2. 新增 `src/routes/auth.js`：
   - `/auth/status`
   - `/auth/accounts`
   - `/auth/login`
   - `/auth/accounts/:id`
3. 新增 `src/routes/models.js`：
   - `/v1/models`
4. 新增 `src/routes/router.js` 或在 `server.js` 中保留一个小型 route table。
5. 不拆 dashboard 前端文件；这留到 PR-14。
6. 确保 dashboard API 和旧 auth compatibility 路径都保持不变。

测试验证：

```bash
node --test test/dashboard-accounts.test.js test/proxy-server.test.js
npm test
npm run check:redaction
```

手动验证：

```bash
HOST=127.0.0.1 PORT=3046 npm start
curl -s http://127.0.0.1:3046/health
curl -s http://127.0.0.1:3046/v1/models
curl -s http://127.0.0.1:3046/dashboard/api/status
```

验收标准：

- `server.js` 中没有 dashboard/account/model 业务细节。
- dashboard 页面仍能打开。
- auth compatibility 路由仍通过测试。

风险点：

- 路由正则迁移时注意 `decodeURIComponent`。
- dashboard endpoint 返回 body shape 不要变。

## PR-05：账号 store 串行写、revision、并发测试

目标：解决账号状态异步写入互相覆盖的问题。

行为变化：对外 API 不变；账号文件会新增内部元数据字段。

必读代码/文件：

- `src/backends/windsurf-account-store.js`
- `src/backends/windsurf-account-scheduler.js`
- `src/backends/windsurf-connect-pool.js`
- `test/windsurf-account-store.test.js`
- `test/windsurf-account-scheduler.test.js`
- `test/windsurf-connect-pool.test.js`
- `test/dashboard-accounts.test.js`

修改步骤：

1. 在 `WindsurfAccountStore` 内增加写队列：
   - 例如 `this._writeQueue = Promise.resolve()`
   - 所有 `save()` / `add()` / `remove()` / `update()` 通过队列串行执行。
2. 新增 `update(id, updater)` 支持函数式更新：
   - 如果第二参是函数，传入当前 account，返回 patch 或完整 account。
   - 兼容现有 patch object 调用。
3. 给 account 增加：
   - `updatedAt`
   - `revision`
4. `normalizeAccount()` 保留旧账号兼容：
   - 没有 revision 时默认为 0 或 1。
5. 修改 backend 里的 `patchAccount()`，优先使用 store 的函数式 update。
6. 新增并发测试：
   - 同一账号并发写 `lastUsedAt` 和 `credits`，最终两者都保留。
   - 并发 rate limit 和 probe success，按照 revision/最后写入规则稳定。
   - 多次 `save()` 不产生损坏 JSON。
7. 更新 dashboard public account，不暴露不需要的内部字段，或明确暴露 `updatedAt` 但不暴露 revision。

测试验证：

```bash
node --test test/windsurf-account-store.test.js test/windsurf-connect-pool.test.js test/dashboard-accounts.test.js
npm test
npm run check:redaction
```

验收标准：

- 并发更新测试稳定通过。
- 旧 accounts.json 能正常 load。
- dashboard 列表 shape 不破坏。

风险点：

- 不要把 credentials 丢掉。
- 不要让 public account 泄露 password、jwt、session token。

## PR-06：拆 Windsurf trace writer 和 error mapper

目标：先从 `windsurf-connect-pool.js` 拆掉最独立的 trace/error 逻辑，降低后续拆 backend 风险。

行为变化：无。

必读代码/文件：

- `src/backends/windsurf-connect-pool.js`
- `src/protocol/windsurf/connect-frame.js`
- `src/protocol/anthropic/errors.js`
- `test/windsurf-connect-pool.test.js`
- `test/error-model.test.js`
- `test/proxy-server.test.js`

修改步骤：

1. 新增 `src/backends/windsurf-trace-writer.js`。
2. 移动以下逻辑：
   - attempt trace context
   - trace metadata
   - upstream request trace
   - upstream response head/raw/frames trace
   - parsed events trace
   - anthropic message trace
   - attempt error trace
   - serialize error
3. 新增 `src/backends/windsurf-error-mapper.js`。
4. 移动以下逻辑：
   - account unavailable root cause
   - failure summary
   - retryable status判断
   - upstream HTTP error mapping
   - invalid upstream response
   - auth probe error
5. `windsurf-connect-pool.js` 通过 import 使用新模块。
6. 保持 trace 文件名、目录结构、JSON 字段完全不变。

测试验证：

```bash
node --test test/windsurf-connect-pool.test.js test/error-model.test.js test/proxy-server.test.js
npm test
npm run check:redaction
```

手动验证：

```bash
HOST=127.0.0.1 \
PORT=3046 \
WIN2CLAUDE_DEBUG=1 \
WIN2CLAUDE_TRACE_DIR=.tmp/trace \
npm start
```

验收标准：

- `windsurf-connect-pool.js` 行数明显下降。
- trace 目录结构不变。
- 错误 root cause 和 previous_failures 不变。

风险点：

- trace 写入是排查生命线，不能改字段名。
- 403 internal trailer 和 429 quota 的映射不能回退。

## PR-07：拆 Windsurf Connect transport

目标：把 gzip、Connect frame、HTTP fetch 和 upstream header 从 backend 中独立出来。

行为变化：无。

必读代码/文件：

- `src/backends/windsurf-connect-pool.js`
- `src/protocol/windsurf/connect-frame.js`
- `src/protocol/windsurf/connect-chat.js`
- `src/protocol/windsurf/render-chat-request.js`
- `test/windsurf-connect-pool.test.js`
- `test/windsurf-connect-frame.test.js`
- `test/windsurf-render-chat-request.test.js`

修改步骤：

1. 新增 `src/backends/windsurf-connect-transport.js`。
2. 提供：
   - `DEFAULT_WINDSURF_UPSTREAM_BASE_URL`
   - `GET_CHAT_MESSAGE_PATH`
   - `createWindsurfConnectTransport(options)`
   - `postChatMessage(payload, { trace })`
3. transport 负责：
   - gzip payload
   - encode Connect frame
   - headers
   - fetch
   - 调用 trace writer 记录 upstream request
4. `WindsurfConnectPoolBackend.messages()` 中删除 `postConnect()` 内部实现，改调用 transport。
5. 保持 tests 中可注入 `fetchImpl` 和 `upstreamBaseUrl`。

测试验证：

```bash
node --test test/windsurf-connect-pool.test.js test/windsurf-connect-frame.test.js test/windsurf-render-chat-request.test.js
npm test
npm run check:redaction
```

验收标准：

- 发送到 upstream 的 URL、headers、body frame 与旧测试一致。
- backend 不再直接知道 gzip/header 细节。

风险点：

- `accept-encoding: identity`、`connect-content-encoding: gzip` 等 header 不能变。
- trace writer 和 transport 之间不能循环依赖。

## PR-08：拆 account pool 和 account admin service

目标：让 backend facade 不再直接管理账号选择、探测、dashboard admin。

行为变化：无。

必读代码/文件：

- `src/backends/windsurf-connect-pool.js`
- `src/backends/windsurf-account-store.js`
- `src/backends/windsurf-account-scheduler.js`
- `src/backends/windsurf-auth-client.js`
- `src/backends/windsurf-login.js`
- `test/windsurf-connect-pool.test.js`
- `test/windsurf-account-store.test.js`
- `test/windsurf-account-scheduler.test.js`
- `test/windsurf-auth-client.test.js`
- `test/dashboard-accounts.test.js`

修改步骤：

1. 新增 `src/backends/windsurf-account-pool.js`。
2. account pool 负责：
   - `loadAccounts()`
   - `selectUnattemptedAccount()`
   - `accountWithFreshJwt()`
   - `recordSuccess()`
   - `recordTransientFailure()`
   - `recordRateLimitFailure()`
   - `recordHttpFailure()`
   - `patchAccount()` / `replaceAccount()`
3. 新增 `src/backends/windsurf-account-admin.js`。
4. account admin 负责：
   - `listAccounts()`
   - `addAccount()`
   - `removeAccount()`
   - `probeAccount()`
   - `probeAllAccounts()`
   - `refreshCredits()`
   - `refreshAllCredits()`
5. `WindsurfConnectPoolBackend` 持有 `accountPool` 和 `accountAdmin`：
   - `messages()` 调 account pool。
   - dashboard 方法直接委托 account admin。
6. 保持 public account shape 不变。
7. 迁移测试时优先新增 account-pool/account-admin 单测，再保留原 connect-pool 集成测试。

测试验证：

```bash
node --test test/windsurf-connect-pool.test.js test/dashboard-accounts.test.js
node --test test/windsurf-account-store.test.js test/windsurf-account-scheduler.test.js test/windsurf-auth-client.test.js
npm test
npm run check:redaction
```

验收标准：

- `windsurf-connect-pool.js` 只剩 orchestration/facade。
- dashboard API 行为不变。
- retry/cooldown/auth failure 行为不变。

风险点：

- account pool 和 admin 必须共享同一个状态入口，不能各自缓存一份互相覆盖。
- auth refresh 更新 credentials 时不能丢字段。

## PR-09：Windsurf 字段 schema 常量化

目标：减少裸字段号，降低文档和代码漂移。

行为变化：无。

必读代码/文件：

- `src/protocol/windsurf/render-chat-request.js`
- `src/protocol/windsurf/connect-chat.js`
- `src/protocol/windsurf/usage.js`
- `src/protocol/windsurf/model-catalog.js`
- `docs/windsurf-chat-protocol.md`
- `test/windsurf-render-chat-request.test.js`
- `test/windsurf-connect-chat.test.js`
- `test/windsurf-protobuf-wire.test.js`

修改步骤：

1. 新增 `src/protocol/windsurf/schema.js`。
2. 定义请求字段常量：
   - shared metadata fields
   - GetChatMessage top-level fields
   - history item fields
   - generation option fields
   - tool declaration fields
   - image fields
3. 定义响应字段常量：
   - bot id
   - text delta
   - finish status
   - tool call delta
   - provider metadata
   - thinking delta
   - thinking signature
   - stats panel
4. 定义 usage provider metadata nested fields：
   - input tokens
   - output tokens
   - cache creation
   - cache read
   - provider message id
   - headers
   - model uid
5. 替换 `render-chat-request.js` 和 `connect-chat.js` 中的裸数字。
6. 更新 `docs/windsurf-chat-protocol.md`，标注字段常量名。
7. 不改 protobuf wire helper。

测试验证：

```bash
node --test test/windsurf-render-chat-request.test.js test/windsurf-connect-chat.test.js test/windsurf-protobuf-wire.test.js
npm test
npm run check:redaction
```

验收标准：

- 输出 protobuf 与旧测试一致。
- usage `7.2/7.3/7.4/7.5` 映射不变。
- docs 和代码命名一致。

风险点：

- 常量化不能顺手改字段语义。
- 不要把“推测字段”命名得像已确认事实；未知字段要带 `UNKNOWN` 或 `OBSERVED_*`。

## PR-10：拆 Anthropic parser policy/content/tools

目标：把 parser 从一个 500 行文件拆成清晰的策略层和 normalizer 层。

行为变化：无。

必读代码/文件：

- `src/protocol/anthropic/parse-request.js`
- `src/protocol/anthropic/spec.js`
- `src/protocol/anthropic/validate-request.js`
- `src/protocol/ir/request.js`
- `src/protocol/tools/declarations.js`
- `src/protocol/tools/validate-tool-use.js`
- `test/anthropic-parser.test.js`
- `test/request-ir.test.js`
- `test/proxy-server.test.js`
- `test/tool-validation.test.js`

修改步骤：

1. 新增 `src/protocol/anthropic/body-policy.js`：
   - top-level field classification
   - local-only handling
   - unsupported handling
   - output_config effort extraction
2. 新增 `src/protocol/anthropic/content-blocks.js`：
   - system normalizer
   - message normalizer
   - content block normalizer
   - image validation
   - cache_control strip
3. 新增 `src/protocol/anthropic/tools.js`：
   - tool declaration normalizer
   - tool_choice normalizer
   - deriveToolPolicy
4. `parse-request.js` 保留：
   - `anthropicToIR()`
   - header validation orchestration
   - body shape validation
   - IR assembly
   - strict error throw
5. 保持 exported API 不变：
   - `anthropicToIR`
   - `anthropicToRequestIR`
   - `deriveToolPolicy`
6. 如果 `deriveToolPolicy` 移到 `tools.js`，从 `parse-request.js` re-export，避免外部 import 一次性全改。
7. 确认所有 mapping path 完全不变。

测试验证：

```bash
node --test test/anthropic-parser.test.js test/request-ir.test.js test/tool-validation.test.js
node --test test/proxy-server.test.js test/claude-code-e2e.test.js
npm test
npm run check:redaction
```

验收标准：

- 所有 parser 测试不改预期或只改 import。
- local-only/unsupported 行为不变。
- tool_choice 行为不变。
- image base64 接受、非 base64 拒绝行为不变。

风险点：

- mapping coverage 校验容易因为 path 文案改变而失败。
- 不要把 local-only 字段重新放进 backend body。

## PR-11：真流式准备层：frame event delta 和 SSE delta writer

目标：先构建可测试的逐帧转换能力，但不接入生产 backend。

行为变化：无生产行为变化。

必读代码/文件：

- `src/protocol/windsurf/connect-frame.js`
- `src/protocol/windsurf/connect-chat.js`
- `src/protocol/windsurf/render-anthropic-response.js`
- `src/protocol/anthropic/sse-renderer.js`
- `src/protocol/anthropic/stream.js`
- `test/windsurf-connect-frame.test.js`
- `test/windsurf-connect-chat.test.js`
- `test/windsurf-render-anthropic-response.test.js`
- `test/sse-renderer.test.js`
- `test/stream-conformance.test.js`

修改步骤：

1. 在 `connect-chat.js` 增加 streaming parser API：
   - `createWindsurfChatParser()`
   - `parseWindsurfChatConnectFrame(frame, { state })` 已存在，补强测试。
   - 新增 helper 把 frame stream 转成 event stream。
2. 在 `render-anthropic-response.js` 增加 delta renderer：
   - `createAnthropicSseDeltaRenderer({ requestIR, id })`
   - 输入 Windsurf event，输出 Anthropic SSE event chunk。
3. 先支持基础 delta：
   - message_start
   - content_block_start text
   - content_block_delta text_delta
   - thinking_delta
   - tool_use block start/delta/end
   - message_delta usage
   - message_stop
4. 对需要全局校验的语义先返回 `requiresBuffer: true`：
   - stop_sequences
   - assistant prefill
   - tool_choice any/tool required
   - malformed text `<tool_call>` protocol
5. 新增 fixture 测试：
   - 多 frame 文本流可以逐块输出。
   - thinking 在 requested thinking 时输出。
   - tool call split args 能组成合法 Anthropic stream。
   - trailer error 变成 error event 或抛出可映射错误。
6. 不改 `windsurf-connect-pool.js` 的生产路径。

测试验证：

```bash
node --test test/windsurf-connect-frame.test.js test/windsurf-connect-chat.test.js
node --test test/windsurf-render-anthropic-response.test.js test/sse-renderer.test.js test/stream-conformance.test.js
npm test
npm run check:redaction
```

验收标准：

- 新 delta renderer 可以独立测试。
- 旧 aggregate renderer 行为不变。
- 没有生产行为变化。

风险点：

- Anthropic SSE 事件顺序必须严格。
- tool_use delta 很容易生成不合法 JSON，必须用 stream-conformance 测试兜住。

## PR-12：接入真流式 backend 路径

目标：让 `stream: true` 的 Windsurf backend 不再完整读完 upstream 后才写 SSE。

行为变化：有。stream 请求会变成真正逐帧输出。

必读代码/文件：

- `src/backends/windsurf-connect-pool.js`
- `src/backends/windsurf-connect-transport.js`
- `src/protocol/windsurf/connect-frame.js`
- `src/protocol/windsurf/connect-chat.js`
- `src/protocol/windsurf/render-anthropic-response.js`
- `src/protocol/anthropic/sse-renderer.js`
- `test/windsurf-connect-pool.test.js`
- `test/proxy-server.test.js`
- `test/claude-code-e2e.test.js`
- `test/stream-conformance.test.js`
- `test/windsurf-tool-loop.test.js`

修改步骤：

1. transport 返回 upstream `Response`，不要在 backend 里立即 `arrayBuffer()`。
2. backend 根据请求选择：
   - 非 stream：保留 aggregate path。
   - stream 且无需全局语义：走 true streaming path。
   - stream 但需要全局语义：保留 buffer path，并在 meta/debug 标记 `stream_mode: "buffered_for_semantics"`。
3. true streaming path：
   - copy SSE headers。
   - decode upstream Connect frames incrementally。
   - parse frame -> Windsurf events。
   - render events -> Anthropic SSE chunks。
   - 边读边 `res.write()`。
4. 错误处理：
   - upstream HTTP 非 200：保持现有 error mapping。
   - Connect trailer error：写 Anthropic error event 或在 headers 未发送前返回 JSON。
   - client abort：停止读取 upstream body。
5. trace：
   - raw body 全量 trace 在 true streaming 下可能不能一次性写完整。
   - 先写 frame-level trace，或同时 append raw frame 文件。
   - manifest 标记 `stream_trace_mode`。
6. 新增测试：
   - fake upstream 分多次推 frame，确认第一个 SSE chunk 在 upstream 结束前写出。
   - client abort 不继续写。
   - stop_sequences 请求仍走 buffer path。
   - tool_choice required 请求仍正确校验。

测试验证：

```bash
node --test test/windsurf-connect-pool.test.js test/proxy-server.test.js
node --test test/stream-conformance.test.js test/windsurf-tool-loop.test.js test/claude-code-e2e.test.js
npm test
npm run check:redaction
```

手动验证：

```bash
HOST=127.0.0.1 \
PORT=3046 \
WIN2CLAUDE_DEBUG=1 \
WIN2CLAUDE_TRACE_DIR=.tmp/trace \
npm start
```

用 Claude Code 发一个长 thinking/长文本请求，观察 token 是否逐步出现。

验收标准：

- stream 请求首 token 延迟下降。
- 非 stream 行为不变。
- 需要语义校验的 stream 请求仍正确。
- trace 能定位 upstream error。

风险点：

- 一旦 HTTP headers 已发送，错误不能再改成 JSON，只能走 SSE error。
- tool_choice any 的最终校验可能需要 buffer，不能为了真流式破坏语义。

## PR-13：模型 catalog 和账号能力治理

目标：明确“代理支持翻译的模型”和“当前账号实际可用的模型”的区别。

行为变化：dashboard/API 信息更清楚；`/v1/models` 可能增加 metadata，但不删除现有 id。

必读代码/文件：

- `src/protocol/windsurf/model-catalog.js`
- `src/backends/windsurf-auth-client.js`
- `src/backends/windsurf-connect-pool.js`
- `public/dashboard/index.html`
- `docs/model-backend-architecture.md`
- `docs/windsurf-chat-protocol.md`
- `test/model-routing.test.js`
- `test/windsurf-auth-client.test.js`
- `test/dashboard-accounts.test.js`
- `test/proxy-server.test.js`

修改步骤：

1. 在 `model-catalog.js` 增加 model metadata：
   - `id`
   - `windsurf_uid`
   - `provider`
   - `source: "static_catalog"`
   - effort support
   - thinking support
2. `/v1/models` 保持 Anthropic-compatible list，但 data item 增加非破坏性字段：
   - `provider`
   - `windsurf_uid`
   - `source`
3. account capabilities 中保留 GetUserStatus/GetModelStatuses 的原始 model uid list。
4. 新增 dashboard API：
   - `GET /dashboard/api/models`
   - 返回 `supported_models` 和按账号聚合的 `available_models`。
5. dashboard 只做最小展示：
   - 当前账号 capabilities 数量。
   - 可用 Claude/Windsurf UID 列表摘要。
6. 文档说明：
   - `/v1/models` 是 supported，不保证每个账号都有额度。
   - dashboard models 是 account-derived。
7. 不要把未知 `claude-*` 正则直通；保持现有安全策略。

测试验证：

```bash
node --test test/model-routing.test.js test/windsurf-auth-client.test.js
node --test test/dashboard-accounts.test.js test/proxy-server.test.js
npm test
npm run check:redaction
```

手动验证：

```bash
curl -s http://127.0.0.1:3046/v1/models | jq .
curl -s http://127.0.0.1:3046/dashboard/api/models | jq .
```

验收标准：

- Claude Code 仍能读取 `/v1/models`。
- dashboard 能看出账号探测到哪些模型。
- unknown Claude-shaped model 仍拒绝。

风险点：

- `/v1/models` 返回格式不能破坏 Claude Code。
- account capabilities 可能为空，UI 不能误报为不支持。

## PR-14：dashboard 拆分

目标：把 dashboard 从 658 行单文件拆成静态 HTML/CSS/JS 模块，方便继续维护。

行为变化：无功能变化。

必读代码/文件：

- `public/dashboard/index.html`
- `src/routes/dashboard.js`
- `src/server.js`
- `test/dashboard-accounts.test.js`

修改步骤：

1. 新增：
   - `public/dashboard/styles.css`
   - `public/dashboard/api.js`
   - `public/dashboard/render.js`
   - `public/dashboard/accounts.js`
   - `public/dashboard/main.js`
2. `index.html` 保留结构和 script/module 引用。
3. CSS 从 HTML 移到 `styles.css`。
4. API helper 从 inline script 移到 `api.js`。
5. account render 和事件绑定移到 `accounts.js` / `render.js`。
6. 删除未使用的 `inspectAccount()`，除非新 UI 使用它。
7. server 静态资源支持：
   - `/dashboard/styles.css`
   - `/dashboard/*.js`
   - content-type 正确。
   - cache-control 开发期 `no-store`。
8. dashboard tests 增加静态资源响应测试。

测试验证：

```bash
node --test test/dashboard-accounts.test.js test/proxy-server.test.js
npm test
npm run check:redaction
```

手动验证：

```bash
HOST=127.0.0.1 PORT=3046 npm start
open http://127.0.0.1:3046/dashboard
```

验收标准：

- dashboard 页面正常加载。
- 账号导入、列表、删除、探测、余额刷新可用。
- `index.html` 明显变薄。

风险点：

- 静态路径要和 dashboard base path 对齐。
- 如果使用 `<script type="module">`，注意浏览器 MIME type。

## PR-15：轻量 lint/JSDoc 类型约束

目标：补上基础工程约束，防止死代码、未定义变量、contract 漂移。

行为变化：无。

必读代码/文件：

- `package.json`
- 所有 `src/**/*.js`
- `test/**/*.js`
- `src/protocol/ir/request.js`
- `src/protocol/ir/response.js`
- `src/backends/result.js`
- `src/backends/windsurf-account-store.js`
- `src/protocol/windsurf/model-catalog.js`

修改步骤：

1. 选择轻量方案：
   - 首选 ESLint flat config。
   - 不强制 Prettier，避免大面积格式噪音。
2. 新增 `eslint.config.js`。
3. 规则先保守：
   - `no-undef`
   - `no-unused-vars`
   - `no-dupe-keys`
   - `no-unreachable`
   - `eqeqeq`
4. `package.json` 新增：
   - `lint`
   - `test:strict` 改为 `npm run lint && node --test && node scripts/check-capture-redaction.mjs`
5. 给核心 shape 加 JSDoc typedef：
   - `BackendResult`
   - `RequestIR`
   - `ResponseIR`
   - `WindsurfAccount`
   - `WindModelResolution`
6. 清理 lint 报出来的真实死代码：
   - 未使用 helper
   - 未使用 imports
   - 未使用 dashboard function
7. 不做大规模格式化。

测试验证：

```bash
npm run lint
npm test
npm run check:redaction
npm run test:strict
```

验收标准：

- lint 通过。
- 测试通过。
- 没有大面积无关格式化 diff。
- 死代码减少。

风险点：

- 一次引入过多规则会制造噪音；第一版只抓确定问题。
- 不要让 lint PR 顺手重构业务逻辑。

## 拆分后的目标结构

完成 PR-01 到 PR-15 后，目标结构大致应变成：

```text
src/
  server.js
  http/
    body.js
    response.js
  routes/
    router.js
    messages.js
    dashboard.js
    auth.js
    models.js
  backends/
    registry.js
    result.js
    model-routing.js
    windsurf-connect-pool.js
    windsurf-connect-transport.js
    windsurf-account-pool.js
    windsurf-account-admin.js
    windsurf-account-store.js
    windsurf-account-scheduler.js
    windsurf-auth-client.js
    windsurf-login.js
    windsurf-trace-writer.js
    windsurf-error-mapper.js
  protocol/
    anthropic/
      parse-request.js
      body-policy.js
      content-blocks.js
      tools.js
      errors.js
      render-response.js
      sse-renderer.js
      stream.js
      spec.js
      validate-request.js
    ir/
      mapping.js
      request.js
      response.js
    tools/
      declarations.js
      schema.js
      validate-tool-use.js
    trace/
      redact.js
      request-capture.js
    windsurf/
      schema.js
      connect-frame.js
      connect-chat.js
      protobuf-wire.js
      render-chat-request.js
      render-anthropic-response.js
      model-catalog.js
      tool-translation.js
      usage.js
```

## 最小推荐起步

如果只能先做 3 个 PR：

1. PR-01：仓库卫生和 artifact 策略。
2. PR-02：BackendResult contract 工厂和运行时校验。
3. PR-05：账号 store 串行写、revision、并发测试。

原因：

- PR-01 解决 review 和协作基线。
- PR-02 降低后续拆 server/backend 的风险。
- PR-05 解决真实运行中最容易出现的状态错乱。

如果目标是最快改善代码结构，则先做：

1. PR-03
2. PR-06
3. PR-07
4. PR-08

这条路线会最快把两个大文件拆开，但必须在 PR-01 和 PR-02 之后做，否则 diff 难 review。
