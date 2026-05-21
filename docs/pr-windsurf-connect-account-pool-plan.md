# PR 计划：Windsurf Connect 账号池后端

## 目标

实现生产路线：

```text
Claude Code
  -> win2claude /v1/messages
  -> Anthropic request IR
  -> Windsurf 账号池
  -> Windsurf 上游 Connect GetChatMessage
  -> Anthropic 兼容 JSON/SSE 响应
```

旧的本地 Windsurf language-server/Cascade 路线不属于这个计划。现有 Anthropic IR 是保留组件，也是新路线的核心 seam：Claude Code 协议处理停在 IR，Windsurf adapter 从 IR 开始工作。

## 当前代码读后结论

可复用模块：

- `src/server.js`：HTTP 入口、dashboard/account 路由、`/v1/messages` 后端 contract、Anthropic 响应后处理。
- `src/protocol/anthropic/parse-request.js`：Anthropic request -> IR，已经保留 system/messages/tools/tool_choice/thinking/stop_sequences。
- `src/protocol/ir/request.js`：IR 校验、debug trace、兼容 backend body 渲染。
- `src/protocol/ir/response.js`：response IR -> Anthropic message，适合给 Windsurf 聚合响应复用。
- `src/protocol/anthropic/sse-renderer.js`：Anthropic SSE event 渲染，适合给 Windsurf stream-handler 复用。
- `src/protocol/tools/validate-tool-use.js`：返回 `tool_use` 校验，server 已经统一调用。
- `src/protocol/trace/redact.js`：日志和抓包文本脱敏。
- `src/backends/model-routing.js` 和 `src/protocol/windsurf/model-catalog.js`：模型重写和 Windsurf model UID 解析。
- `src/protocol/windsurf/protobuf-wire.js`：低层 protobuf 读写基础。
- `src/protocol/windsurf/usage.js`：Windsurf usage 归一化基础。

必须保留的现有 contract：

- `backend.messages({ body, ir, incomingHeaders, requestId })` 返回 `json`、`http-response` 或 `stream-handler`。
- `json` 和 `http-response` 响应会经过 `src/server.js` 的 stop sequence、assistant prefill、max_tokens 和 tool_use policy 后处理。
- `stream-handler` 已经由 `src/server.js` 直接转发，不需要伪装成 HTTP upstream；因此 `stream-handler` 自己必须输出已经完成 policy 校验和本地语义处理的 Anthropic SSE。
- dashboard 只依赖 account 方法：`listAccounts`、`addAccount`、`removeAccount`、`probeAccount`、`probeAllAccounts`、`refreshCredits`、`refreshAllCredits`。

自洽性约束：

- 只要 backend 返回 `stream-handler`，Windsurf renderer 必须自己完成 tool policy、stop sequence、assistant prefill 和 max_tokens 语义，或先聚合成 message 后调用共享 helper 再写 SSE。
- `anthropicToIR()` 当前只接受抓包确认的 base64 image；document、URL/file image source 等 unsupported block 仍应在 parser 边界拒绝，计划不应在后端重复半实现。
- `GetChatMessage` 上游本身是 Connect stream；Anthropic `body.stream` 决定 win2claude 对下游返回 JSON 还是 SSE，不应假设上游一定存在非流式 chat RPC。
- 无可用 Windsurf 账号是本地资源不可用，应统一返回 503 `api_error`/`windsurf_account_unavailable`；401/403 只用于上游账号认证失败。

当前真正缺口：

- 真实 email/password 登录已复用 WindsurfAPI 的 Devin/Auth1 route：`CheckUserLoginMethod` -> `/_devin-auth/password/login` -> `WindsurfPostAuth` -> `devin-session-token$...` -> `GetUserJwt` probe。
- base64 image 已有 capture-backed `GetChatMessage` request 映射；document、URL/file image source 等多模态输入仍由 Anthropic parser 明确拒绝。
- 上游 SSE 目前采用聚合后渲染 Anthropic SSE 的正确性优先路线，后续可按需优化成低延迟 delta streaming。
- 真实账号 smoke 需要有效 Windsurf 凭据；自动化测试已覆盖 mocked upstream、账号池、调度、probe、tool loop。

## 证据文件

协议实现前必须读：

- `docs/windsurf-chat-protocol.md`
- `docs/captures/windsurf-full-20260520-1243/README.md`
- `docs/captures/windsurf-full-20260520-1243/decoded/summary.txt`
- `docs/captures/windsurf-full-20260520-1243/decoded/manifest.json`
- `docs/captures/windsurf-full-20260520-1243/decoded/0040.GetChatMessage.request.decode.txt`
- `docs/captures/windsurf-full-20260520-1243/decoded/0040.GetChatMessage.response.decode.txt`
- `docs/captures/windsurf-full-20260520-1243/decoded/0048.GetChatMessage.request.decode.txt`
- `docs/captures/windsurf-full-20260520-1243/decoded/0048.GetChatMessage.response.decode.txt`
- `docs/captures/windsurf-full-20260520-1243/decoded/0053.GetChatMessage.request.decode.txt`
- `docs/captures/windsurf-full-20260520-1243/decoded/0053.GetChatMessage.response.decode.txt`
- `docs/captures/windsurf-full-20260520-1243/decoded/0163.GetChatMessage.request.decode.txt`
- `docs/captures/windsurf-full-20260520-1243/decoded/0163.GetChatMessage.response.decode.txt`
- `docs/captures/windsurf-full-20260520-1243/decoded/0172.GetChatMessage.request.decode.txt`
- `docs/captures/windsurf-full-20260520-1243/decoded/0172.GetChatMessage.response.decode.txt`
- `docs/captures/windsurf-full-20260520-1243/decoded/0200.GetChatMessage.request.decode.txt`
- `docs/captures/windsurf-full-20260520-1243/decoded/0200.GetChatMessage.response.decode.txt`

auth/probe 实现前必须读：

- `docs/captures/windsurf-full-20260520-1243/decoded/0026.GetUserJwt.request.decode.txt`
- `docs/captures/windsurf-full-20260520-1243/decoded/0026.GetUserJwt.response.decode.txt`
- `docs/captures/windsurf-full-20260520-1243/decoded/0027.GetModelStatuses.request.decode.txt`
- `docs/captures/windsurf-full-20260520-1243/decoded/0027.GetModelStatuses.response.decode.txt`
- `docs/captures/windsurf-full-20260520-1243/decoded/0029.CheckUserMessageRateLimit.request.decode.txt`
- `docs/captures/windsurf-full-20260520-1243/decoded/0029.CheckUserMessageRateLimit.response.decode.txt`
- `docs/captures/windsurf-full-20260520-1243/decoded/0019.GetUserStatus.request.decode.txt`
- `docs/captures/windsurf-full-20260520-1243/decoded/0019.GetUserStatus.response.decode.txt`

注意：`.mitm`、`.bin`、`.plain.bin` 是敏感原始流量，只在本地分析使用；测试 fixture 优先从脱敏 `.decode.txt` 或人工构造的 protobuf bytes 生成。

阅读 `docs/windsurf-chat-protocol.md` 时，只把 Transport、field map、request/response stream sections 作为本计划依据；其中 “Reverse Proxy Strategy To Codex” 描述的是相反方向的代理思路，不是当前 Claude Code -> win2claude -> Windsurf 账号池路线的实现目标。

## 架构落点

新增模块建议：

```text
src/protocol/windsurf/connect-frame.js
src/protocol/windsurf/connect-chat.js
src/protocol/windsurf/render-chat-request.js
src/protocol/windsurf/render-anthropic-response.js
src/backends/windsurf-account-store.js
src/backends/windsurf-account-scheduler.js
src/backends/windsurf-auth-client.js
```

新增测试建议：

```text
test/windsurf-connect-frame.test.js
test/windsurf-connect-chat.test.js
test/windsurf-render-chat-request.test.js
test/windsurf-render-anthropic-response.test.js
test/windsurf-connect-pool.test.js
test/windsurf-account-store.test.js
test/windsurf-account-scheduler.test.js
test/windsurf-auth-client.test.js
test/windsurf-tool-loop.test.js
```

模块职责：

- `connect-frame.js` 只处理 Connect envelope 和 gzip，不理解 chat 字段。
- `connect-chat.js` 只处理 Windsurf `GetChatMessage` protobuf 字段和 stream event，不理解 Anthropic IR。
- `render-chat-request.js` 只做 IR -> Windsurf request。
- `render-anthropic-response.js` 只做 Windsurf event -> Anthropic message/SSE。
- `windsurf-connect-pool.js` 只编排：选账号、发请求、调用 protocol renderer、更新账号状态。
- `account-store` 和 `account-scheduler` 不知道 protobuf。

## 阶段 0：每次开发前的固定读码和基线检查

先读文件：

- `src/server.js`
- `src/backends/windsurf-connect-pool.js`
- `src/protocol/anthropic/parse-request.js`
- `src/protocol/ir/request.js`
- `src/protocol/ir/response.js`
- `src/protocol/anthropic/sse-renderer.js`
- `src/protocol/tools/validate-tool-use.js`
- `test/proxy-server.test.js`
- `test/backend-architecture.test.js`
- `test/dashboard-accounts.test.js`

打点步骤：

1. 确认 `backend.messages()` 的返回 kind 没变。
2. 确认 `requestIRToAnthropicBackendBody()` 没把 local-only 字段漏到 backend body。
3. 确认 `writeMessagesResult()` 仍会对 json 响应做 tool validation、stop、prefill、max_tokens。
4. 确认 `stream-handler` 路径仍由 backend 自己写 Anthropic SSE。
5. 确认 dashboard account API 仍通过 backend optional methods 调用。

必须测试：

```bash
npm run test:strict
```

完成信号：

- 当前测试集保持通过；测试数量以后续新增测试的实际输出为准。
- 旧 LS/Cascade 路径不重新出现。

## 阶段 1：Connect frame codec

先读文件：

- `src/protocol/windsurf/protobuf-wire.js`
- `docs/windsurf-chat-protocol.md`
- `docs/captures/windsurf-full-20260520-1243/decoded/0040.GetChatMessage.response.decode.txt`
- `docs/captures/windsurf-full-20260520-1243/README.md`

新增文件：

- `src/protocol/windsurf/connect-frame.js`
- `test/windsurf-connect-frame.test.js`

实现打点：

1. 定义 frame 常量：header 长度 `5`、`COMPRESSED = 0x01`、`TRAILER = 0x02`；flag 是 bitmask，抓包中的 trailer flag `0x03` 表示 trailer bit 和 compressed bit 同时出现。
2. 实现 `encodeConnectFrame(payload, { compressed, trailer })`。
3. 实现 `decodeConnectFrames(buffer)`，统一返回 `{ frames, rest }`，其中 `rest` 保存半包。
4. 实现 async iterator：`decodeConnectFrameStream(readable, options)`，用于 upstream response body。
5. 实现 `gzipPayload()` 和 `gunzipPayload()`，用 Node `zlib` promise API。
6. codec 保留 raw flags，同时暴露 `compressed` 和 `trailer` boolean；trailer frame payload `{}` 要作为 terminal metadata 返回，不参与 chat message parser。
7. malformed frame 抛出带 `code` 的错误，例如 `connect_frame_truncated`、`connect_frame_invalid_length`、`connect_frame_gzip_failed`。

测试打点：

1. 单 frame round-trip。
2. 多 frame 拼在一个 buffer 中。
3. 一个 frame 被拆成多个 chunk。
4. gzip payload round-trip。
5. observed trailer：raw flag `0x03`、payload `{}`，并断言 `trailer === true`。
6. 截断 header 抛错。
7. length 大于剩余 buffer 时保留 rest 或抛出明确错误，按接口选择保持一致。
8. 损坏 gzip 抛错。

必须测试：

```bash
node --test test/windsurf-connect-frame.test.js
npm run test:strict
```

完成信号：

- 不改 backend，现有行为不变。
- 新 codec 可独立复用。

## 阶段 2：补强 protobuf-wire

先读文件：

- `src/protocol/windsurf/protobuf-wire.js`
- `src/protocol/windsurf/usage.js`
- `test/model-routing.test.js`

修改文件：

- `src/protocol/windsurf/protobuf-wire.js`
- `test/windsurf-protobuf-wire.test.js`

实现打点：

1. 保持现有 `parseFields()`、`getField()`、`getAllFields()` 接口兼容。
2. 新增 fixed32/fixed64 写入 helper。
3. 新增 repeated field 写入 helper，减少 request builder 重复代码。
4. 新增 `readStringField()`、`readMessageField()` 小 helper，但不要把 protobuf schema 逻辑塞进 wire 模块。
5. 确认 BigInt varint 不丢失，token/时间字段安全处理。

测试打点：

1. varint encode/decode round-trip。
2. string/message/bool/fixed field encode 后能被 `parseFields()` 读回。
3. unknown wire type 仍抛错。
4. 现有 `parseGeneratorMetadataUsage()` 测试或调用不受影响。

必须测试：

```bash
node --test test/windsurf-protobuf-wire.test.js
node --test test/windsurf-connect-chat.test.js
npm run test:strict
```

完成信号：

- wire 模块依然是低层工具，不包含 `GetChatMessage` 业务字段名。

## 阶段 3：GetChatMessage response parser

先读文件：

- `docs/windsurf-chat-protocol.md`
- `docs/captures/windsurf-full-20260520-1243/decoded/0040.GetChatMessage.response.decode.txt`
- `docs/captures/windsurf-full-20260520-1243/decoded/0048.GetChatMessage.response.decode.txt`
- `docs/captures/windsurf-full-20260520-1243/decoded/0163.GetChatMessage.response.decode.txt`
- `src/protocol/windsurf/protobuf-wire.js`
- `src/protocol/windsurf/usage.js`
- `src/protocol/ir/response.js`

新增文件：

- `src/protocol/windsurf/connect-chat.js`
- `test/windsurf-connect-chat.test.js`

实现打点：

1. 定义内部 event 类型：
   - `message_start`
   - `text_delta`
   - `thinking_delta`
   - `thinking_signature`
   - `tool_call_delta`
   - `provider_metadata`
   - `usage`
   - `finish`
   - `unknown`
2. 解析 top-level field `1` 为 bot id。
3. 解析 field `3` 为 visible text delta。
4. 解析 field `9` 为 thinking delta。
5. 解析 field `10` 为 thinking signature。
6. 解析 field `6` nested payload：
   - nested field `1` 或 string 前缀中的 tool id
   - nested field `2` 或 string 前缀中的 tool name
   - nested field `3` 为 JSON argument delta
7. 解析 field `7` usage：
   - field `2` fresh input tokens
   - field `3` output tokens
   - field `4` cache write / cache creation input tokens
   - field `5` cache read input tokens; never expose as Anthropic `output_tokens`
   - field `7` provider message id
   - field `8` provider headers
   - field `9` model uid
8. field `5` finish/status 先建立 capture-backed 映射表：
   - 观察到 `5:10` 出现在 tool call 结束场景，先映射为 `tool_use`，并保留 raw status。
   - 观察到 `5:2` 出现在普通文本结束场景，先映射为 `end_turn`，并保留 raw status。
   - 未识别值放 debug metadata，不硬编码猜测。
9. field `28` 先保留 debug，不参与语义。
10. unknown fields 保留到 debug，不抛错。

测试打点：

1. 人工构造 protobuf frame：只含 field `3`，解析为 `text_delta`。
2. 人工构造 protobuf frame：field `9`，解析为 `thinking_delta`。
3. 人工构造 protobuf frame：field `6` 分多段，聚合 tool id/name/args。
4. 用抓包中的 `0040` 响应语义对照：能识别 thinking、text、tool call、usage、trailer。
5. 用 `0048` 响应语义对照：纯文本 delta 能聚合。
6. malformed nested tool payload 不崩溃，返回 unknown/debug event。

必须测试：

```bash
node --test test/windsurf-connect-chat.test.js
npm run test:strict
```

完成信号：

- 还不接 backend，也能从 payload frames 得到稳定 semantic events。

## 阶段 4：Windsurf events -> Anthropic message/SSE

先读文件：

- `src/protocol/ir/response.js`
- `src/protocol/anthropic/sse-renderer.js`
- `src/protocol/anthropic/stream.js`
- `src/protocol/tools/validate-tool-use.js`
- `test/sse-renderer.test.js`
- `test/tool-validation.test.js`
- `test/response-ir-renderer.test.js`

新增文件：

- `src/protocol/windsurf/render-anthropic-response.js`
- `test/windsurf-render-anthropic-response.test.js`

实现打点：

1. 实现 accumulator：消费阶段 3 的 Windsurf events。
2. text deltas 合成 `{ type: 'text', text }`。
3. thinking deltas 合成 `{ type: 'thinking', thinking, signature? }`，只有请求启用 thinking 时输出；否则可放 debug 或忽略。
4. tool call deltas 按 tool id 聚合，最终输出 `{ type: 'tool_use', id, name, input }`。
5. tool arg JSON 解析失败时返回 `model_error` 风格错误，不要伪造空 input。
6. usage 调 `normalizeWindUsage()` 后再交给 `responseIRToAnthropic()`。
7. stop reason：
   - 有 tool_use -> `tool_use`
   - finish status 普通完成 -> `end_turn`
   - json/http-response 路径可由 server 根据 usage/max_tokens 后处理；stream-handler 路径必须在 renderer 内执行等价处理
8. 提供两个接口：
   - `windsurfEventsToAnthropicMessage(events, { requestIR, model })`
   - `writeWindsurfEventsAsAnthropicSse(eventsAsyncIterable, writable, options)`
9. 第一版 SSE 可以先聚合完整 message 再复用 `writeMessageAsSse()`，确保校验和本地语义正确；后续再优化为真正 delta streaming。
10. `writeWindsurfEventsAsAnthropicSse()` 必须在写出前执行和 server json/http-response 路径等价的 tool policy、stop sequence、assistant prefill、max_tokens 处理。

测试打点：

1. text events -> Anthropic message。
2. thinking + text 顺序保留。
3. tool_call_delta 多段 args -> 完整 `tool_use.input`。
4. usage 映射到 Anthropic `usage`。
5. 生成 SSE 后能被 `parseAnthropicSse()` 和 `reconstructAnthropicStream()` 还原。
6. tool args 非法 JSON 返回明确错误对象或抛出可归一化错误。

必须测试：

```bash
node --test test/windsurf-render-anthropic-response.test.js
node --test test/sse-renderer.test.js test/tool-validation.test.js
npm run test:strict
```

完成信号：

- Windsurf event 到 Anthropic message 的转换不依赖真实网络。

## 阶段 5：IR -> GetChatMessage request renderer

先读文件：

- `src/protocol/anthropic/parse-request.js`
- `src/protocol/ir/request.js`
- `src/protocol/tools/declarations.js`
- `src/protocol/windsurf/model-catalog.js`
- `docs/windsurf-chat-protocol.md`
- `docs/captures/windsurf-full-20260520-1243/decoded/0040.GetChatMessage.request.decode.txt`
- `docs/captures/windsurf-full-20260520-1243/decoded/0048.GetChatMessage.request.decode.txt`
- `test/anthropic-parser.test.js`
- `test/request-ir.test.js`

新增文件：

- `src/protocol/windsurf/render-chat-request.js`
- `test/windsurf-render-chat-request.test.js`

实现打点：

1. 定义 renderer 输入：
   - `ir`
   - `windModel`
   - `accountMetadata`
   - `session`
2. field `1` shared metadata：
   - MVP 可用最小 metadata 或来自 account probe 的 metadata。
   - JWT 字段只从 account 注入，不从 Anthropic header 注入。
3. field `2` system/developer prompt：
   - 拼接 `ir.system` 文本。
   - 保留最小 Windsurf/Cascade 兼容系统提示，避免完全空 prompt。
   - 不把 Anthropic auth/metadata 泄漏进去。
4. repeated field `3` history：
   - user text -> role enum `1`
   - assistant text -> role enum `2`
   - assistant tool_use -> assistant history item或 compact tool call item
   - user tool_result -> role enum `4`，包含 tool_use_id
5. field `8` generation options：
   - 上游 Connect chat 按抓包始终是 streaming envelope；field `8.1` 先按抓包默认写 enable/stream 标志，不把 Anthropic `body.stream` 误解为上游是否 streaming。
   - max_tokens
   - stop tokens
   - sampling controls 先不写或使用固定默认值，并在 mapping/debug 中标记。
6. repeated field `10` tools：
   - tool name -> `10.1`
   - description -> `10.2`
   - JSON schema string -> `10.3`
7. field `21` model uid 使用 `resolveWindModel()`。
8. field `16`、`22` session uuid：
   - 每个 request 生成稳定 uuid，后续可按 conversation 复用。
9. base64 image 输入映射到 user history item 的 nested field `3.10`：
   - `3.10.1` 为 base64 image data。
   - `3.10.2` 为 image media type。
   - URL/file image source 和 document 仍由 `anthropicToIR()` 拒绝，直到有 capture-backed request 映射。
10. 输出 `{ payload, debug }`，debug 只包含脱敏字段摘要。

测试打点：

1. text-only IR -> payload top-level 字段包含 `1,2,3,8,21,22`。
2. tools IR -> repeated field `10` 可 parse 回 name/schema。
3. tool_result history -> repeated field `3` 中保留 tool id。
4. thinking request -> model uid 选择 thinking uid。
5. `tool_choice:none` 时不暴露 tools，跟 `requestIRToAnthropicBackendBody()` 行为一致。
6. base64 image -> repeated field `3` history item 内 nested field `10` 可 parse 回 image data/media type；document 和非 base64 image source -> parser 已拒绝。
7. debug trace 不包含 JWT/password/api key。

必须测试：

```bash
node --test test/windsurf-render-chat-request.test.js
node --test test/anthropic-parser.test.js test/request-ir.test.js
npm run test:strict
```

完成信号：

- 给定 IR 可以生成可发送的 Connect payload。
- 不需要接真实上游即可断言字段结构。

## 阶段 6：mocked upstream 的 backend 单账号执行

先读文件：

- `src/backends/windsurf-connect-pool.js`
- `src/server.js`
- `src/backends/model-routing.js`
- `test/backend-architecture.test.js`
- `test/proxy-server.test.js`
- `test/error-model.test.js`
- `test/model-routing.test.js`

修改文件：

- `src/backends/windsurf-connect-pool.js`
- `test/windsurf-connect-pool.test.js`

实现打点：

1. 给 backend constructor 增加可注入项：
   - `fetchImpl`
   - `upstreamBaseUrl`
   - `clock`
   - `accounts`
   - `accountStore`
   - `scheduler`
2. `messages()` 保留 model rewrite 和 `resolveWindModel()`。
3. 没有 active account 时统一返回 503 `api_error`，错误 code 为 `windsurf_account_unavailable`。
4. 有 account 时：
   - `renderChatRequest(ir, windModel, account)`
   - `encodeConnectFrame(gzip(payload), { compressed: true })`
   - POST 到 upstream path。
5. 检查 upstream response：
   - 非 2xx -> 映射 auth/rate-limit/unavailable
   - content-type 非 Connect -> `invalid_upstream_response`
6. 非 stream 请求：
   - 读取全部 Connect frames
   - parse events
   - render Anthropic message
   - 返回 `{ kind:'json', status:200, body }`
7. stream 请求：
   - 返回 `{ kind:'stream-handler' }`
   - handler 内读取 upstream body，先通过 Windsurf renderer 聚合或校验，再写 Anthropic SSE。
   - 不依赖 `src/server.js` 再做 tool policy、stop sequence、assistant prefill、max_tokens 处理，因为 `stream-handler` 会被直接转发。
8. 更新 account 状态：
   - 2xx 成功记录 lastUsedAt
   - 401/403 -> auth_error
   - 429 -> rate_limited/cooldown
   - network timeout -> transient error，不永久禁用
9. `health().implemented` 改为 true 或分阶段字段，例如 `transportImplemented: true`。

测试打点：

1. mocked upstream 收到正确 path 和 headers。
2. mocked upstream 解出 request Connect frame，payload 可 gunzip。
3. mocked upstream 返回 text Connect stream，`/v1/messages` 非流式得到 Anthropic JSON。
4. stream=true 时 `/v1/messages` 得到 Anthropic SSE，能 reconstruct。
5. unknown model 仍返回 404。
6. 无账号返回 Anthropic error shape。
7. upstream 401 -> `authentication_error`。
8. upstream 429 -> `rate_limit_error`，账号进入 cooldown。
9. upstream malformed frame -> 502 api_error。

必须测试：

```bash
node --test test/windsurf-connect-pool.test.js
node --test test/backend-architecture.test.js test/proxy-server.test.js test/error-model.test.js
npm run test:strict
```

完成信号：

- `501` 未实现占位错误从代码和测试中消失。
- 不需要真实账号，mocked upstream 已打通 Claude Code -> backend -> Connect -> Anthropic 响应。

## 阶段 7：持久化账号 store

先读文件：

- `src/backends/windsurf-connect-pool.js`
- `src/server.js` dashboard/account handlers
- `public/dashboard/index.html`
- `test/dashboard-accounts.test.js`
- `src/protocol/trace/redact.js`

新增文件：

- `src/backends/windsurf-account-store.js`
- `test/windsurf-account-store.test.js`

修改文件：

- `src/backends/windsurf-connect-pool.js`

实现打点：

1. 默认路径 `.win2claude/accounts.json`，允许通过 `WIN2CLAUDE_ACCOUNT_STORE` 或 constructor 注入覆盖。
2. 创建目录和文件时使用严格权限：
   - directory `0700`
   - file `0600`
3. account raw 结构保留：
   - id
   - email/label
   - method
   - status
   - credentials/token material
   - tier
   - credits
   - lastUsedAt/lastError/lastProbeAt
4. public account view 必须脱敏：
   - 不返回 password
   - 不返回 jwt
   - 不返回 refresh token
   - 只返回 masked key/token prefix
5. store 提供接口：
   - `load()`
   - `save()`
   - `list()`
   - `add(input)`
   - `remove(id)`
   - `update(id, patch)`
6. 写文件使用 atomic write：先写 tmp 再 rename。
7. JSON parse 失败时返回明确错误，不静默清空。
8. dashboard 现有字段保持兼容：`id,email,method,status,tier,credits,addedAt`。

测试打点：

1. 新 store 空文件初始化。
2. add/list/remove 持久化跨实例可读。
3. public view 不含 secret 字段。
4. 文件权限尽量断言 macOS 下 mode。
5. 损坏 JSON 返回错误。
6. dashboard API 使用真实 store mock path 能导入、列出、删除。

必须测试：

```bash
node --test test/windsurf-account-store.test.js
node --test test/dashboard-accounts.test.js
npm run test:strict
```

完成信号：

- 后端不再依赖纯内存 `this.accounts` 作为唯一账号来源。

## 阶段 8：账号 scheduler 和状态机

先读文件：

- `src/backends/windsurf-connect-pool.js`
- `test/error-model.test.js`
- `test/dashboard-accounts.test.js`

新增文件：

- `src/backends/windsurf-account-scheduler.js`
- `test/windsurf-account-scheduler.test.js`

修改文件：

- `src/backends/windsurf-connect-pool.js`

实现打点：

1. 定义状态：
   - `pending`
   - `active`
   - `rate_limited`
   - `cooldown`
   - `auth_error`
   - `disabled`
2. `selectAccount(accounts, now)` 只选择：
   - `active`
   - cooldown 已过期的 `cooldown`
3. 调度策略先用 round-robin 或 least-recently-used，接口要小。
4. `recordSuccess(account)` 更新 lastUsedAt、清 transient error。
5. `recordRateLimit(account, retryAfter)` 进入 cooldown。
6. `recordAuthFailure(account)` 进入 auth_error。
7. `recordTransientFailure(account)` 只记录 lastError，不立刻禁用。
8. 允许手动 disabled，scheduler 永不选择。

测试打点：

1. active 账号轮询。
2. auth_error/disabled 不被选择。
3. cooldown 未过期不选，过期后可选。
4. rate-limit 后写 cooldownUntil。
5. transient error 不永久隔离账号。
6. 多账号场景不会一直打同一个账号。

必须测试：

```bash
node --test test/windsurf-account-scheduler.test.js
node --test test/windsurf-connect-pool.test.js
npm run test:strict
```

完成信号：

- `windsurf-connect-pool.js` 只调用 scheduler，不内联复杂选择逻辑。

## 阶段 9：auth/probe/JWT/credits

先读文件：

- `docs/captures/windsurf-full-20260520-1243/decoded/0026.GetUserJwt.request.decode.txt`
- `docs/captures/windsurf-full-20260520-1243/decoded/0026.GetUserJwt.response.decode.txt`
- `docs/captures/windsurf-full-20260520-1243/decoded/0027.GetModelStatuses.request.decode.txt`
- `docs/captures/windsurf-full-20260520-1243/decoded/0027.GetModelStatuses.response.decode.txt`
- `docs/captures/windsurf-full-20260520-1243/decoded/0029.CheckUserMessageRateLimit.request.decode.txt`
- `docs/captures/windsurf-full-20260520-1243/decoded/0029.CheckUserMessageRateLimit.response.decode.txt`
- `docs/captures/windsurf-full-20260520-1243/decoded/0019.GetUserStatus.request.decode.txt`
- `docs/captures/windsurf-full-20260520-1243/decoded/0019.GetUserStatus.response.decode.txt`
- `src/protocol/trace/redact.js`
- `public/dashboard/index.html`
- `test/dashboard-accounts.test.js`

新增文件：

- `src/backends/windsurf-auth-client.js`
- `test/windsurf-auth-client.test.js`

修改文件：

- `src/backends/windsurf-connect-pool.js`
- `src/backends/windsurf-account-store.js`

实现打点：

1. dashboard email/password 导入必须走真实 Devin/Auth1 登录链路，而不是只保存 pending 凭据。
2. `WindsurfPostAuth` 返回的 `devin-session-token$...` 需要保存为 session token/api key，并通过 `GetUserJwt` probe 换 chat JWT。
3. token/session material 仍只作为后端/store 层测试和手动 bootstrap 能力，dashboard 不暴露原始 token 导入。
4. 实现通用 unary Connect/proto caller，用于非 streaming RPC：
   - `GetUserJwt`
   - `GetUserStatus`
   - `GetModelStatuses`
   - `CheckUserMessageRateLimit`
5. `probeAccount(id)`：
   - 检查 JWT 是否可用
   - 拉 status/model/rate-limit
   - 更新 tier、credits/quota、capabilities、lastProbeAt
6. `refreshCredits(id)` 复用 status/rate-limit 结果。
7. JWT 过期前刷新，解析 JWT exp 时只在内存使用，不写日志。
8. 所有 auth 错误写入账号 lastError，状态变 `auth_error`。
9. dashboard 返回保持兼容，不展示 token。

测试打点：

1. mocked `GetUserJwt` 成功提取 JWT field `1`。
2. mocked `GetUserStatus` 更新 tier。
3. mocked `CheckUserMessageRateLimit` 更新 remaining/quota。
4. expired JWT 触发 refresh。
5. invalid auth -> account `auth_error`。
6. public account JSON 不含 JWT/password。

必须测试：

```bash
node --test test/windsurf-auth-client.test.js
node --test test/dashboard-accounts.test.js
node --test test/windsurf-account-store.test.js
npm run test:strict
```

完成信号：

- dashboard 的“探测”和“刷新余额”不再是空实现。

## 阶段 10：工具调用端到端闭环

先读文件：

- `src/protocol/anthropic/parse-request.js`
- `src/protocol/tools/validate-tool-use.js`
- `src/protocol/anthropic/sse-renderer.js`
- `test/tool-validation.test.js`
- `test/proxy-server.test.js`
- `docs/captures/windsurf-full-20260520-1243/decoded/0040.GetChatMessage.response.decode.txt`
- `docs/captures/windsurf-full-20260520-1243/decoded/0053.GetChatMessage.request.decode.txt`

修改文件：

- `src/protocol/windsurf/connect-chat.js`
- `src/protocol/windsurf/render-chat-request.js`
- `src/protocol/windsurf/render-anthropic-response.js`

新增测试：

- `test/windsurf-tool-loop.test.js`

实现打点：

1. response parser 对 field `6` 建立更严格 tool delta state machine。
2. argument delta 按 tool id 拼接，直到 finish。
3. Anthropic output 的 tool_use id 使用 Windsurf 原 id。
4. request renderer 把 assistant 历史里的 `tool_use` 编回 Windsurf history。
5. request renderer 把 user 历史里的 `tool_result` 编到 role enum `4` history item，并保留 `tool_use_id`。
6. `tool_choice:none` 不发送 tools；若上游仍返回 tool，json/http-response 路径由 server 拦截，stream-handler 路径由 Windsurf renderer 拦截。
7. `disable_parallel_tool_use` 在 json/http-response 路径继续依赖 server validation，stream-handler 路径必须由 Windsurf renderer 执行等价 validation。

测试打点：

1. mocked upstream 返回 tool call，Claude Code 收到 Anthropic `tool_use`。
2. 下一轮请求带 `tool_result`，mocked upstream 收到 Windsurf history 中的 tool result。
3. tool args 多 frame 拼接为合法 JSON。
4. tool_choice specific 错误工具名在 json/http-response 和 stream-handler 两条路径都被拦截。
5. parallel tool_use disabled 在 json/http-response 和 stream-handler 两条路径都被拦截。

必须测试：

```bash
node --test test/windsurf-tool-loop.test.js
node --test test/tool-validation.test.js test/proxy-server.test.js
npm run test:strict
```

完成信号：

- Claude Code 的本地工具循环在 mocked upstream 下完整跑通。

## 阶段 11：真实单账号 smoke

先读文件：

- `docs/mvp-proxy-usage.md`
- `docs/model-backend-architecture.md`
- `src/backends/windsurf-connect-pool.js`
- `src/backends/windsurf-auth-client.js`

实现打点：

1. 增加 env 配置文档：
   - `WIN2CLAUDE_ACCOUNT_STORE`
   - `WIN2CLAUDE_MODEL_REWRITE`
   - `WIN2CLAUDE_UPSTREAM_BASE_URL`
   - `WIN2CLAUDE_DEBUG`
   - timeout/cooldown 配置
2. 用真实账号导入或 token material 做本地 smoke。
3. 先跑 text-only：
   - non-stream
   - stream
4. 再跑 tool loop。
5. 保存新的脱敏协议 notes 到 docs；原始敏感抓包不要进普通 fixture。
6. 如果发现字段不确定，只更新 `unknown-needs-capture`，不要硬编码猜测。

必须测试：

```bash
npm run test:strict
```

手动 smoke：先在一个终端启动服务，再在另一个终端运行 Claude Code。

```bash
HOST=127.0.0.1 PORT=3046 npm start
```

```bash
ANTHROPIC_BASE_URL=http://127.0.0.1:3046 \
ANTHROPIC_AUTH_TOKEN=test \
claude
```

服务启动命令是长运行进程，不计入自动化测试完成条件；smoke 完成后手动停止服务。

完成信号：

- Claude Code 能通过 `win2claude` 完成一次真实 Windsurf 文本对话。
- debug log 已脱敏。

## 每阶段通用完成检查

每个阶段完成前必须跑：

```bash
npm run test:strict
```

每次涉及 `/v1/messages` 必须额外跑：

```bash
node --test test/proxy-server.test.js
node --test test/backend-architecture.test.js
node --test test/error-model.test.js
```

每次涉及 Anthropic parser/IR 必须额外跑：

```bash
node --test test/anthropic-parser.test.js
node --test test/request-ir.test.js
```

每次涉及 response/SSE 必须额外跑：

```bash
node --test test/response-ir-renderer.test.js
node --test test/sse-renderer.test.js
node --test test/stream-conformance.test.js
```

每次涉及 tools 必须额外跑：

```bash
node --test test/tool-validation.test.js
node --test test/proxy-server.test.js
```

每次涉及 dashboard/accounts 必须额外跑：

```bash
node --test test/dashboard-accounts.test.js
```

每次涉及 captures/redaction 必须额外跑：

```bash
npm run check:redaction
```

## 第一条可合并 PR Slice：详细步骤

目标：不碰真实账号池复杂度，先打通 mocked 垂直链路。

读码顺序：

1. `src/server.js`
2. `src/backends/windsurf-connect-pool.js`
3. `src/protocol/windsurf/protobuf-wire.js`
4. `src/protocol/ir/request.js`
5. `src/protocol/ir/response.js`
6. `src/protocol/anthropic/sse-renderer.js`
7. `test/proxy-server.test.js`
8. `test/backend-architecture.test.js`
9. `docs/windsurf-chat-protocol.md`
10. `docs/captures/windsurf-full-20260520-1243/decoded/0040.GetChatMessage.response.decode.txt`

代码步骤：

1. 新增 `connect-frame.js` 和测试。
2. 补强 `protobuf-wire.js` 需要的写 helper。
3. 新增 `connect-chat.js`，先支持 text delta、usage、finish、trailer。
4. 新增 `render-anthropic-response.js`，先支持 text-only 聚合和 SSE。
5. 新增 `render-chat-request.js`，先支持 text-only request。
6. 修改 `windsurf-connect-pool.js`：
   - 注入 `fetchImpl/upstreamBaseUrl`
   - 有 active account 时发 mocked Connect request
   - non-stream 返回 JSON
   - stream 返回 stream-handler，但 handler 必须自己完成等价于 server json/http-response 路径的校验和本地语义处理
7. 新增 `test/windsurf-connect-pool.test.js` mocked upstream。
8. 删除或改写测试中对 `501` 的预期。

PR Slice 必须测试：

```bash
node --test test/windsurf-connect-frame.test.js
node --test test/windsurf-connect-chat.test.js
node --test test/windsurf-render-chat-request.test.js
node --test test/windsurf-render-anthropic-response.test.js
node --test test/windsurf-connect-pool.test.js
node --test test/backend-architecture.test.js test/proxy-server.test.js test/error-model.test.js
npm run test:strict
```

PR Slice 完成信号：

- `rg -n "windsurf_.*not_implemented" src test` 无命中；不要用裸 `501` 搜索，因为 server 仍可能合法使用 501 表示某些 optional backend method 不支持。
- mocked `/v1/messages` text-only non-stream 通过。
- mocked `/v1/messages` text-only stream 通过。
- 旧 LS/Cascade 路线不回归。

## 最终完成标准

完整 PR 系列完成时应满足：

- Claude Code 可以通过 `win2claude` 使用 Windsurf 账号聊天。
- streaming text 可用。
- tool calls 和 tool results 可用。
- 账号池选择、cooldown、auth isolation 可用。
- Dashboard 反映真实账号状态。
- debug/capture 文本脱敏检查通过。
- 旧本地 LS/Cascade 路线保持不存在。
- `npm run test:strict` 通过。
