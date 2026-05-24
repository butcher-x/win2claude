# win2claude 架构 Review

生成时间：2026-05-21

审查范围：`src/`、`test/`、`public/dashboard/`、`scripts/`、`docs/`、当前运行时目录形态。没有逐条复核所有 mitm 原始包内容，但审查了现有协议文档和实现之间的对应关系。

结论：当前项目已经不是“乱接一坨”的状态，核心方向是对的：Anthropic HTTP 入口、IR、Windsurf Connect renderer/parser、账号池、测试分别存在。但是如果目标是长期维护，当前还不够稳。最大问题不是某个字段映射，而是两个巨型协调点、假流式、账号状态并发写、仓库运行时数据混杂。这些问题不一定今天就炸，但后续继续加模型、字段、抓包映射、dashboard 能力时，会让每次改动都变难。

当前测试状态：

- `npm test`：216 个测试全部通过。
- `npm run check:redaction`：通过。

## 严重程度

- P0：当前没有在这轮 review 中发现必须立刻修复的确定性阻断问题。
- P1：会显著影响长期维护、真实流式行为、并发可靠性或代码演进安全。
- P2：结构清晰度不足，继续加功能会明显变重。
- P3：清理、卫生、死代码、工程化补强。

## Findings

### P1-1：当前仓库不是一个可维护的 Git 状态

证据：

- `git ls-files | wc -l` 返回 `0`。
- `git status --short` 显示 `src/`、`test/`、`docs/`、`public/`、`scripts/`、`package.json` 全部是 untracked。
- 当前没有 `.gitignore`。
- 工作区里有运行时和抓包数据：`.tmp` 约 397M，`docs/captures` 约 62M，`.win2claude`、`.DS_Store` 也在项目根目录下。

影响：

这会直接影响长期维护。现在无法通过 Git 明确区分“源码变化”、“抓包数据变化”、“运行日志变化”和“用户临时文件变化”。后续做任何 review、回滚、bisect、发布、归档都会变得不可靠。

建议：

- 建立 `.gitignore`，至少忽略 `.tmp/`、`.win2claude/`、`.DS_Store`、本地日志、mitm 原始包中不需要版本化的二进制文件。
- 把要保留的源码、测试、核心文档纳入 Git。
- 抓包数据建议拆成两类：精简脱敏 fixture 可以进仓库；大体积原始包放外部归档或明确的 ignored 目录。
- 后续任何结构重构前，先把 Git 基线打干净，否则无法可靠 review diff。

### P1-2：`WindsurfConnectPoolBackend` 是核心上帝对象

证据：

- 文件长度：`src/backends/windsurf-connect-pool.js` 998 行。
- 构造器同时组装模型路由、账号存储、调度器、认证客户端、登录客户端、上游 URL：`src/backends/windsurf-connect-pool.js:31`。
- `messages()` 从账号选择、JWT 刷新、请求渲染、上游 POST、响应解析、错误归因、账号状态更新、重试全部做完：`src/backends/windsurf-connect-pool.js:93`。
- dashboard 账号列表、添加、删除、探测、余额刷新也在同一个类里：`src/backends/windsurf-connect-pool.js:369`。
- trace 写文件工具也在同一个文件里：`src/backends/windsurf-connect-pool.js:566`。
- 错误分类和账号不可用归因也在同一个文件里：`src/backends/windsurf-connect-pool.js:751`。

影响：

这个文件现在同时承担五类责任：

- chat execution orchestrator
- account admin API service
- account state mutation
- upstream Connect transport
- trace/error presentation

这会导致一个问题：任何新功能都容易“顺手塞进 backend”。比如模型能力、余额探测、重试策略、trace、错误文案、工具协议，都会改同一个文件。短期能快，长期很难判断改动影响面。

建议拆分方向：

- `WindsurfChatService`：只负责一轮 `/v1/messages` 到 `GetChatMessage`。
- `WindsurfConnectTransport`：只负责 gzip、Connect frame、HTTP headers、fetch。
- `WindsurfAccountPool`：只负责 load/select/update/retry/cooldown。
- `WindsurfAccountAdminService`：只负责 dashboard/account API。
- `WindsurfTraceWriter`：只负责 trace 目录和文件输出。
- `WindsurfErrorMapper`：只负责 upstream/account 错误到 Anthropic 错误的映射。

拆完以后，`windsurf-connect-pool.js` 应该只是把这些对象接起来的 facade，而不是主要业务容器。

### P1-3：Connect backend 的 stream 不是严格意义上的真流式

证据：

- backend 收到 upstream 后先完整读入内存：`Buffer.from(await upstreamResponse.arrayBuffer())`，见 `src/backends/windsurf-connect-pool.js:212`。
- 然后完整解析 `parseWindsurfChatConnectBuffer(raw)`：`src/backends/windsurf-connect-pool.js:226`。
- 如果 `ir.stream`，只是把已经解析好的 events 包成 `stream-handler` 再写 SSE：`src/backends/windsurf-connect-pool.js:235`。
- `writeWindsurfEventsAsAnthropicSse()` 自己也会先收集完整 iterable 到数组：`src/protocol/windsurf/render-anthropic-response.js:137`。

影响：

现在用户看到的是 SSE 形状，但 backend 已经等 Windsurf 整个响应结束了。对短响应问题不大；对长 thinking、大输出、1M 上下文、工具调用前的长推理，会有明显风险：

- 首 token 延迟高。
- 长响应占用内存。
- 用户侧看起来像“卡住后一次性吐出”。
- upstream 中途错误只能在完整读完后归因。
- 后续如果要精确复刻 Windsurf app 的流式体验，这条路径不够。

建议：

- 把 `decodeConnectFrameStream()` 接入真实 pipeline。
- 每个 Connect frame 到达后解析成 Windsurf event delta。
- 再把 delta 渲染成 Anthropic SSE delta，而不是等完整 message。
- 对需要全局语义的功能单独处理：例如 stop sequence、tool_choice required、assistant prefill。这些可以选择 buffer 模式，但应明确标记为降级路径。

### P1-4：账号状态写入没有串行化，存在并发覆盖风险

证据：

- account store 使用内存 `_accounts`，`save()` 写临时文件再 rename：`src/backends/windsurf-account-store.js:50`。
- `update()` 先改 `_accounts[index]`，再 `await this.save()`：`src/backends/windsurf-account-store.js:102`。
- backend 每轮请求会 `loadAccounts()` 直接把 `this.accounts` 替换成 store 当前列表：`src/backends/windsurf-connect-pool.js:534`。
- chat 成功、瞬时失败、rate limit、auth failure、JWT refresh、probe、refresh credits 都会通过 `patchAccount()` / `replaceAccount()` 更新同一个账号：`src/backends/windsurf-connect-pool.js:317`、`src/backends/windsurf-connect-pool.js:540`。

影响：

Node 是单线程，但 async 文件写和网络请求会交错。两个请求同时更新同一个 account 时，可能出现：

- A 写入 `lastUsedAt`，B 写入 `credits`，最后落盘只剩其中一边。
- A 的旧 save 比 B 的新 save 更晚 rename，导致较新的状态被旧状态覆盖。
- dashboard probe 和 chat 请求同时跑时，账号 `status` / `lastError` / `cooldownUntil` 可能互相覆盖。

这类问题很难靠单元测试稳定复现，但真实使用时会表现为“刚探测成功又变 unknown”、“刚 cooldown 又继续被选中”、“余额刷新后消失”。

建议：

- 给 `WindsurfAccountStore` 加写队列或 mutex，保证同一进程内 save 串行。
- 引入 `AccountRepository.update(id, updaterFn)`，让更新基于最新状态函数式合并，而不是外部传 patch。
- 每次落盘带 `updatedAt` 或 revision，防止旧写覆盖新写。
- backend 不要频繁直接替换 `this.accounts`；账号池应该是唯一状态入口。

### P2-1：`server.js` 同时负责 HTTP 路由、协议解析、capture、trace、backend result 写回

证据：

- `createProxyServer()` 里硬编码了所有 health、dashboard、auth、models、messages 路由：`src/server.js:24`。
- `handleMessages()` 同时做 raw body 读取、JSON parse、Anthropic parse、capture、trace、debug log、backend 调用：`src/server.js:255`。
- request capture 和 full trace 写文件在 server 文件里：`src/server.js:339`。
- backend result 到 HTTP/Anthropic/SSE 的写回也在 server 文件里：`src/server.js:449`。

影响：

现在 server 是入口层，但已经知道太多东西：Anthropic 错误、IR trace、tool validation、SSE transform、dashboard API、backend contract。长期看，server 应该只是 HTTP adapter，不应该理解这么多协议细节。

建议：

- `routes/messages.js`：处理 `/v1/messages`。
- `routes/dashboard.js`：处理 dashboard API。
- `routes/models.js`：处理 `/v1/models`。
- `http/read-body.js`、`http/write-json.js`、`http/write-backend-result.js`。
- `trace/request-capture.js`：从 server 移出去。

拆完后，`server.js` 只做路由注册和启动关闭。

### P2-2：Backend result contract 是文档约定，没有运行时集中校验

证据：

- 文档定义 backend 返回 `{ kind: 'json' | 'http-response' | 'stream-handler' }`：`docs/model-backend-architecture.md:65`。
- server 直接按 `result.kind` 分支：`src/server.js:449`。
- backend 内部到处手写 `{ kind: 'json', status, body, headers }`：例如 `src/backends/windsurf-connect-pool.js:81`、`src/backends/windsurf-connect-pool.js:247`、`src/backends/windsurf-connect-pool.js:879`。
- 测试里也大量手写 mock backend result。

影响：

JS 项目没有类型系统，result contract 只靠约定。字段少写、status 类型错、headers 缺失、stream handler 抛错，都要到调用处才暴露。

建议：

- 增加 `src/backends/result.js`：
  - `jsonResult(status, body, headers, meta)`
  - `streamHandlerResult(status, headers, handler, meta)`
  - `httpResponseResult(response, meta)`
  - `validateBackendResult(result)`
- server 入口统一调用 validator。
- 测试 mock 也使用 factory，避免测试和生产 contract 分叉。

### P2-3：Anthropic parser 方向正确，但策略、shape、content/tool normalizer 都挤在一个文件

证据：

- `src/protocol/anthropic/parse-request.js` 505 行。
- top-level field classification 在一个大循环中完成：`src/protocol/anthropic/parse-request.js:40`。
- local-only 策略如 context、output、cache 在同文件中：`src/protocol/anthropic/parse-request.js:148`。
- system/messages/content/image/tool/tool_choice normalizer 都在同文件中：`src/protocol/anthropic/parse-request.js:269`、`src/protocol/anthropic/parse-request.js:318`、`src/protocol/anthropic/parse-request.js:434`。

正面评价：

这个 parser 比之前边界更清楚：每个 present field 要有 mapping，unsupported 会 400，local-only 会记录并剥离。`validateRequestIR()` 会检查 present field mapping 覆盖：`src/protocol/ir/request.js:17`。

问题：

随着 Anthropic 字段继续增加，这个文件会继续膨胀。更麻烦的是 policy 和 normalizer 混在一起：看字段边界时要同时穿过 shape validation、mapping、IR 构造和 tool/image 细节。

建议：

- `anthropic/body-policy.js`：只放 top-level 支持矩阵和 local-only/unsupported 决策。
- `anthropic/content-blocks.js`：只处理 text/image/tool_use/tool_result/thinking。
- `anthropic/tools.js`：只处理 tool declaration 和 tool_choice。
- `parse-request.js` 保留 orchestration 和 IR 组装。

### P2-4：模型 catalog 与账号 entitlement 的边界还不够清楚

证据：

- `/v1/models` 当前直接返回 `WIND_MODEL_UIDS` 的 key：`src/backends/windsurf-connect-pool.js:81`。
- `model-catalog.js` 静态写死 Claude/Windsurf UID 映射：`src/protocol/windsurf/model-catalog.js:1`。
- auth client probe 会从 `GetUserStatus` / `GetModelStatuses` 拿模型能力并写入 account capabilities：`src/backends/windsurf-auth-client.js:121`。
- 但 `listModels()` 没有使用账号 capabilities。

影响：

现在静态 catalog 解决了“Claude Code 发哪个模型名，Windsurf field 21 写什么 UID”的问题；账号 capabilities 解决的是“当前账号实际有什么模型”的问题。这两个概念不同，但 `/v1/models` 目前只暴露静态 catalog。用户看到模型列表后，不代表某个账号一定可用。

建议：

- 明确拆两个 API 层面的概念：
  - `supported_models`：代理知道怎么翻译的模型。
  - `available_models`：当前账号池实际探测到可用的模型。
- `/v1/models` 可以继续返回 supported，但 dashboard 应显示 account-specific available。
- 如果 Claude Code 依赖 `/v1/models`，至少在 model metadata 里标记 `source: static_catalog` 或 `available: unknown/true/false`。

### P2-5：dashboard 是单文件内联应用，够用但不利于继续扩展

证据：

- `public/dashboard/index.html` 658 行。
- CSS、HTML、状态管理、API client、渲染函数、事件处理全部在一个文件里：CSS 从 `public/dashboard/index.html:7` 开始，JS 从 `public/dashboard/index.html:417` 开始。
- 存在未使用函数 `inspectAccount()`：`public/dashboard/index.html:630`。

影响：

现在 dashboard 功能不复杂，单文件可接受。但后续如果继续加账号详情、模型能力、trace 查看、错误详情、抓包状态、批量操作，会很快变成第二个难维护点。

建议：

- 最小拆分即可，不需要上框架：
  - `public/dashboard/index.html`
  - `public/dashboard/styles.css`
  - `public/dashboard/api.js`
  - `public/dashboard/accounts.js`
  - `public/dashboard/render.js`
- server 需要支持静态资源路由和 cache-control。

### P2-6：trace 很强，但 redaction/check 只覆盖部分路径

证据：

- request capture 写 redacted body/header，也写 raw body：`src/server.js:339`。
- full trace 明确写 `contains_raw_secrets: true`，并保留原始 headers/body：`src/server.js:356`。
- upstream trace 会写 protobuf payload、gzip、Connect body、response body：`src/backends/windsurf-connect-pool.js:589`、`src/backends/windsurf-connect-pool.js:624`。
- redaction check 只扫描 `docs/captures/windsurf-full-20260520-1243` 下的 `.decode.txt` / `README.md`：`scripts/check-capture-redaction.mjs:10`。

影响：

这不是说不能保留原始 trace。相反，排查 upstream 错误时保真 trace 很重要。但工程上要明确分层：

- debug 保真 trace：可以包含 raw secret，必须默认 ignored。
- 文档/fixture trace：应该脱敏、可提交、可测试。

现在代码有这两个模式，但目录治理和检查范围还不完整。

建议：

- `WIN2CLAUDE_TRACE_DIR` 默认指向 ignored `.tmp/trace`。
- `docs/captures/**/decoded` 中可提交文本必须通过 redaction check。
- redaction check 不要只扫一个固定 capture，应该扫所有声明为可提交 fixture 的目录。
- manifest 里继续保留 `contains_raw_secrets`，这是好设计。

### P2-7：协议文档比代码更清楚，但还不是单一事实源

证据：

- `docs/windsurf-chat-protocol.md` 已经清楚记录了 `GetChatMessage` 请求/响应字段、image、usage、model effort：例如 `docs/windsurf-chat-protocol.md:78`、`docs/windsurf-chat-protocol.md:99`、`docs/windsurf-chat-protocol.md:135`、`docs/windsurf-chat-protocol.md:234`。
- 代码里对应字段散落在 `render-chat-request.js`、`connect-chat.js`、`usage.js`、`model-catalog.js`。
- 例如 response usage 的 `7.2` 到 `7.5` 在 parser 中硬编码：`src/protocol/windsurf/connect-chat.js:355`。

影响：

文档现在是“人读的真相”，代码是“运行的真相”。两边已经基本一致，但没有机制防止漂移。以后抓包更新字段时，可能只改文档或只改代码。

建议：

- 把 Windsurf 字段号常量集中到 `src/protocol/windsurf/schema.js`。
- 文档引用这些名字，而不是只写裸数字。
- 测试 fixture 应覆盖文档中的关键字段：model uid、image、tool call、usage、finish、trailer error。

### P3-1：存在死代码和过时抽象残留

证据：

- `iterWindsurfEvents()` / `iterConnectFrames()` 没有调用方：`src/backends/windsurf-connect-pool.js:554`。
- `writeSseError()` 没有调用方：`src/backends/windsurf-connect-pool.js:987`。
- dashboard `inspectAccount()` 没有调用方：`public/dashboard/index.html:630`。
- `UNKNOWN_NEEDS_CAPTURE` 仍然是合法 mapping status：`src/protocol/ir/request.js:7`，但当前生产路径没有实际使用，只在 `src/protocol/ir/mapping.js` 定义。

影响：

这些不是大问题，但会干扰读代码。尤其是 `iterWindsurfEvents()` 看起来像真流式入口，实际没用，容易误导后续维护者。

建议：

- 删除未使用 helper，或者把它们真正接入真流式改造。
- 如果 `UNKNOWN_NEEDS_CAPTURE` 策略已经被“入口拒绝未实现字段”取代，就从合法 status 移除。

### P3-2：缺少 lint/format/type 层面的基本工程约束

证据：

- `package.json` 只有 test、strict、start、redaction、e2e、bisect 脚本：`package.json:6`。
- 没有 ESLint、Prettier、TypeScript、JSDoc typedef 或 schema validator。

影响：

现在主要靠测试兜底。测试很多，这是优势。但结构继续变大后，仅靠测试不够，尤其是 backend result、IR shape、account object、trace manifest 这几类对象。

建议：

- 不一定要迁 TypeScript，但至少加 JSDoc typedef + `// @ts-check`，先覆盖 IR、BackendResult、Account、WindModel。
- 加最小 ESLint，先抓 unused、no-undef、no-shadow、complexity 上限。
- 保留 `node --test`，不要引入重框架。

## Strengths

### 1. 大方向正确：协议入口、IR、Windsurf 适配层是分开的

现有目录已经表达了正确边界：

- `src/protocol/anthropic/`：Anthropic Messages 入口、错误、SSE、stream、request validation。
- `src/protocol/ir/`：请求/响应中间形状。
- `src/protocol/windsurf/`：Connect frame、protobuf wire、chat request/response、usage、model catalog。
- `src/backends/`：账号池、认证、登录、backend facade。
- `src/protocol/tools/`：工具声明、schema、tool_use validation。

这比直接在 server 里写字段转换要健康很多。

### 2. 请求字段边界比之前清楚

`parse-request.js` 现在会：

- unknown top-level field 直接报错。
- unsupported field 直接报错。
- local-only field 明确记录 mapping，再从 backend body 剥离。
- image 只接受 capture-backed 的 base64 source。
- server tool 不再降级成 client tool。

`requestIRToAnthropicBackendBody()` 只从 IR 重新渲染 backend body，不直接传原始 body：`src/protocol/ir/request.js:59`。这是关键安全边界。

### 3. 测试覆盖比较强

测试文件覆盖：

- parser：`test/anthropic-parser.test.js`
- request IR：`test/request-ir.test.js`
- server/proxy：`test/proxy-server.test.js`
- model routing：`test/model-routing.test.js`
- account store/scheduler/auth/login：对应多个 `windsurf-*` 测试
- Connect frame/protobuf/parser：`test/windsurf-connect-frame.test.js`、`test/windsurf-protobuf-wire.test.js`、`test/windsurf-connect-chat.test.js`
- request renderer/response renderer/tool loop：对应 renderer 和 tool loop 测试
- Claude Code 风格 e2e：`test/claude-code-e2e.test.js`

这说明当前不是靠手测支撑的项目。

### 4. 关键协议文档已经沉淀

`docs/windsurf-chat-protocol.md` 对抓包事实的记录很有价值，尤其是：

- `GetChatMessage` request 字段。
- model effort UID。
- base64 image 映射。
- response usage `7.2` / `7.3` / `7.4` / `7.5`。
- field `28` 与 UI stats 的区别。

这类文档应该继续维护，不能只留在聊天记录里。

## 模块级评价

| 模块 | 当前评价 | 长期维护建议 |
| --- | --- | --- |
| `src/server.js` | 可运行，但职责过多 | 拆 route、capture、result writer |
| `src/protocol/anthropic/*` | 边界清楚，测试强 | parser 再拆 policy/content/tools |
| `src/protocol/ir/*` | 方向正确，是安全边界 | 增加 typedef/schema，移除过时 status |
| `src/protocol/windsurf/connect-frame.js` / `protobuf-wire.js` | 底层工具相对独立 | 保持纯函数和 fixture 测试 |
| `src/protocol/windsurf/render-chat-request.js` | 映射集中，能读 | 字段号常量化，减少裸数字 |
| `src/protocol/windsurf/connect-chat.js` | parser 功能完整 | 为真流式 delta 输出做准备 |
| `src/protocol/windsurf/render-anthropic-response.js` | tool/text/thinking/usage 转换清晰 | 真流式后需要拆 accumulated vs delta renderer |
| `src/backends/windsurf-connect-pool.js` | 最大风险点 | 必须拆服务对象 |
| `src/backends/windsurf-auth-client.js` | JSON GetUserStatus 路线清晰 | account capability 与 `/v1/models` 打通 |
| `src/backends/windsurf-account-store.js` | 简单可用 | 增加串行写和 revision |
| `public/dashboard/index.html` | 内部工具够用 | 拆 CSS/JS/API/render |
| `scripts/check-capture-redaction.mjs` | 有正确意识 | 扩大扫描范围，区分 raw/fixture |

## 推荐重构路线

### 第一阶段：仓库和 contract 稳定化

目标：让后续每个改动都能被可靠 review。

1. 建 `.gitignore`，整理 `.tmp/`、`.win2claude/`、`.DS_Store`、大体积 capture。
2. 把源码、测试、核心文档纳入 Git。
3. 增加 backend result factory 和 validator。
4. 给 IR、BackendResult、Account、WindModel 加 JSDoc typedef。
5. 保持 `npm test` 和 `npm run check:redaction` 绿。

### 第二阶段：拆 server 和 backend

目标：让请求入口和 Windsurf backend 各自只做一层事情。

1. `server.js` 拆 routes。
2. request capture/full trace 从 server 移出。
3. `windsurf-connect-pool.js` 拆 transport、chat service、account pool、account admin、trace writer、error mapper。
4. 保持原外部 API 不变，先结构迁移，不改行为。

### 第三阶段：账号状态可靠性

目标：解决并发探测、聊天、刷新余额之间的状态覆盖问题。

1. `WindsurfAccountStore` 加内部写队列。
2. `update(id, updaterFn)` 替代 patch-only。
3. account record 增加 `updatedAt` 或 revision。
4. 增加并发更新测试：chat success + refresh credits + rate limit 同时写同一账号。

### 第四阶段：真流式

目标：让 Connect stream 到 Anthropic SSE 真正逐帧输出。

1. 用 `decodeConnectFrameStream()` 读 upstream body。
2. frame -> Windsurf event delta。
3. delta -> Anthropic SSE delta。
4. 只有需要全局校验的场景才 buffer，并在 debug meta 中标记。

### 第五阶段：模型和能力治理

目标：减少“静态支持”和“账号可用”的混淆。

1. `/v1/models` 明确返回 supported catalog。
2. dashboard 显示 account capabilities。
3. 需要时新增 `/dashboard/api/models`，同时显示 static 和 account-derived。
4. 新模型进入 catalog 必须配测试和抓包/来源说明。

## 是否足够模块化？

短答案：基础模块边界有了，但还不够。

够好的地方：

- Anthropic request parsing 没和 Windsurf protobuf 写在一起。
- request IR / response IR 存在，避免直接透传原始 JSON。
- Windsurf wire/frame/chat parser 是独立模块。
- 工具翻译和 tool_use validation 有独立模块。
- 测试按模块覆盖。

不够的地方：

- `server.js` 仍然太厚。
- `windsurf-connect-pool.js` 明显太厚。
- trace/error/account admin/account selection/upstream transport 没有独立边界。
- dashboard 还是单文件。
- backend result contract 没有集中校验。

## 架构是否清晰？

对熟悉当前上下文的人，清晰；对新维护者，不够清晰。

原因是文档很强，但代码入口会把人带进两个大文件：

- 看 HTTP 行为会进入 `server.js`。
- 看真实 Windsurf 调用会进入 `windsurf-connect-pool.js`。

这两个文件里混了太多层级，所以阅读者很难快速回答：

- 账号什么时候被选中？
- 哪些错误会 retry？
- 哪些错误会暴露给 Claude Code？
- trace 文件在哪里写？
- stream 是真流式还是聚合后输出？
- `/v1/models` 是静态支持还是账号可用？

这些问题现在都能找到答案，但需要在多个职责混杂的代码块里查。

## 是否利于长期维护？

当前状态：适合作为快速演进的 MVP，不适合作为长期稳定代理的最终结构。

要达到长期维护标准，最低需要完成：

- Git 基线和 ignored 运行时数据。
- 拆 `server.js` 和 `windsurf-connect-pool.js`。
- backend result contract factory/validator。
- account store 串行写。
- 明确真流式路线。
- dashboard 拆分。
- Windsurf 字段号常量化。

完成这些后，项目会从“功能可用、靠测试兜住”提升到“结构可解释、改动可局部化、故障可定位”。

## 下一步建议

如果只做一件事：先整理 Git 和 `.gitignore`。没有干净基线，后面所有架构重构都不好 review。

如果做一轮小重构：先拆 `WindsurfConnectPoolBackend`，但不要改行为。这个文件是目前长期维护风险最高的点。

如果针对用户体验：优先做真流式。现在 SSE 形状是对的，但 Connect backend 不是逐帧输出，这会影响长响应体验和错误可见性。
