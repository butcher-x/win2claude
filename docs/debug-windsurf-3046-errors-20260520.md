# Debug 记录：3046 Windsurf Connect 错误复盘

日期：2026-05-20

## 总结

这次排查的主线是：Claude Code 发到 `win2claude:3046` 的请求已经进入 Windsurf Connect 后端，但上游返回 `permission_denied`、`internal error`、`rate limit`、或本地登录导入失败。

核心结论：

- `Failed to gunzip Connect frame payload` 是 Connect trailer/content-encoding 处理问题，不是 chat 协议主体问题。
- email/password 不能直接当 chat token 用，必须通过 Devin/Auth1/PostAuth 换 session token，再 `GetUserJwt`。
- Claude Code 的 `/login` 提示是本地错误映射误导；`permission_denied + internal error` 应按 Windsurf upstream 502 处理。
- `403 internal error` 的主要根因是把 Claude Code 原始 system prompt 原样转发到 Windsurf `GetChatMessage` field `2`。
- 账号池问题和协议问题必须固定账号二分；rate-limited 账号不能用于判断请求协议是否正确。
- Claude Code agent 不能只靠普通聊天验证，必须检查 tool declaration、tool_use、tool_result 三段翻译。

详细二分证据见：

- `docs/windsurf-403-internal-bisect-20260520.md`

## 1. 登录导入时报 `Failed to gunzip Connect frame payload`

现象：

- Dashboard 用 Windsurf email/password 导入账号时，前端显示 `Failed to gunzip Connect frame payload`。
- 这个错误发生在 auth/probe 链路，不是 chat request 本身。

原因：

- Windsurf Connect frame 的 flag 是 bitmask。抓包里 terminal trailer 可能是 `0x03`，同时带 `COMPRESSED` 和 `TRAILER` bit。
- trailer payload 有时是原始 JSON，例如 `{}`，虽然 flag 里有 compressed bit，但 payload 本身并不是 gzip。
- 旧逻辑看到 compressed bit 就直接 gunzip，导致对 `{}` 这种 trailer payload 解压失败。

解决方法：

- Connect codec 保留 raw flags，同时暴露 `compressed` / `trailer` boolean。
- chat/auth parser 对 trailer 单独处理：trailer 是 terminal metadata，不当作普通 protobuf message。
- 如果 trailer 标了 compressed，也先检查 gzip magic bytes，再决定是否 gunzip。
- auth unary 响应兼容两种形态：`application/proto` gzip body 和 `application/connect+proto` framed body。

回归验证：

```bash
node --test test/windsurf-connect-frame.test.js
node --test test/windsurf-connect-chat.test.js
node --test test/windsurf-auth-client.test.js
```

对应代码：

- `src/protocol/windsurf/connect-frame.js`
- `src/protocol/windsurf/connect-chat.js`
- `src/backends/windsurf-auth-client.js`

## 2. 账号密码登录最初不能用

现象：

- 只填 Windsurf 邮箱和密码无法稳定导入。
- 但 `/Users/butcher/Projects/WindsurfAPI` 证明 email/password 可以换到可用 token。

原因：

- Windsurf 的账号密码不是直接拿来调用 chat RPC 的 API key。
- 正确链路需要先走 Devin/Auth1 登录，再做 Windsurf post-auth，最后换 `GetUserJwt` 可用的 chat JWT。

解决方法：

- 登录导入链路改成：

```text
CheckUserLoginMethod
  -> /_devin-auth/password/login
  -> WindsurfPostAuth
  -> devin-session-token$...
  -> GetUserJwt
  -> probe GetUserStatus / GetModelStatuses / CheckUserMessageRateLimit
```

- store 中保存 session token 和 JWT，但 dashboard public JSON 必须脱敏，不返回 password、session token、JWT。

回归验证：

```bash
node --test test/windsurf-login.test.js
node --test test/windsurf-auth-client.test.js
node --test test/dashboard-accounts.test.js
```

对应代码：

- `src/backends/windsurf-login.js`
- `src/backends/windsurf-auth-client.js`
- `src/backends/windsurf-account-store.js`

## 3. Claude Code 显示 `Please run /login` 是本地错误映射错了

现象：

- Claude Code 输出：

```text
Please run /login · API Error: 403 Windsurf upstream error: an internal error occurred
```

- 服务日志里 upstream 是 `permission_denied + an internal error occurred (trace ID: ...)`。

原因：

- Connect trailer 的错误 code 是 `permission_denied`，旧逻辑按字面映射成 Anthropic `authentication_error` / 403。
- Claude Code 看到 `authentication_error` 就提示 `/login`，误导为本地 Claude 登录问题。
- 实际这是 Windsurf 上游 chat RPC 的 internal/content-policy 类错误，不是 `ANTHROPIC_AUTH_TOKEN` 或 Claude CLI 登录失败。

解决方法：

- `permission_denied + internal error` 或含 `trace ID` 的 trailer 统一映射为 502 `api_error`，code 为 `windsurf_upstream_error`。
- 只有真正的 401 / unauthenticated 才映射为 `authentication_error`。
- `permission_denied + rate limit` 仍映射为 429 `rate_limit_error`。

回归验证：

```bash
node --test test/windsurf-connect-chat.test.js
node --test test/windsurf-connect-pool.test.js
node --test test/error-model.test.js
```

对应代码：

- `src/protocol/windsurf/connect-chat.js`
- `src/protocol/windsurf/render-anthropic-response.js`

## 4. `403 internal error` 的根因是 Claude Code 原始 system prompt 被原样转发

现象：

- Claude CLI 发 `hello`，服务端先收到一个 stream 请求，再收到一个 non-stream 请求。
- 日志里 request shape 看起来正常，账号也有 JWT，但 Windsurf 上游返回 internal error。
- 同一个账号有时成功、有时失败，容易误判成账号池调度问题。

原因：

- 真正触发条件不是 stream/non-stream，也不是 tool 数量，也不是账号池随机选择。
- 二分结果显示：只要把 Claude Code 原始 system prompt 原样放进 Windsurf `GetChatMessage` field `2`，就稳定触发上游 `permission_denied + internal error`。
- 原始 system prompt 包含 Claude Code / Anthropic identity、billing header、长 agent 指令，例如：

```text
x-anthropic-billing-header: ...
You are Claude Code, Anthropic's official CLI for Claude.
You are a Claude agent, built on Anthropic's Claude Agent SDK.
You are an interactive agent that helps users with software engineering tasks...
```

- 这些内容对 Claude Code 是本地协议上下文，但对 Windsurf 上游不是用户 system prompt，直接转发会触发上游策略或内部错误。

解决方法：

- `render-chat-request.js` 只向 Windsurf field `2` 转发可用的用户 system 文本。
- 过滤 Claude Code identity / billing / Claude Agent SDK / long interactive agent system prompt。
- 始终保留一个最小 Cascade 兼容 system prompt：

```text
You are Cascade, a powerful agentic AI coding assistant...
```

- 用户自己写的 system，例如 `Always answer in UPPERCASE.`，仍允许追加到 Cascade prompt 后面。

回归验证：

```bash
node --test test/windsurf-render-chat-request.test.js
npm run wind:bisect403 -- --account acc_mpdwe1gf_3pmfuj --parallel 1
```

关键二分结论见：

- `docs/windsurf-403-internal-bisect-20260520.md`

## 5. 新版 Claude CLI 又引入了新的 identity 文案

现象：

- 旧过滤规则生效后，新的 capture 仍可能被 Windsurf 上游以 content-policy/internal error 拒绝。

原因：

- 新 Claude CLI system 里出现了新句子：

```text
You are a Claude agent, built on Anthropic's Claude Agent SDK.
```

- 旧过滤只覆盖了 `Claude Code` / `Anthropic's official CLI`，没有覆盖 `Claude Agent SDK`。

解决方法：

- system filter 增加：

```text
anthropic'?s claude agent sdk
you are a claude agent
```

- 修复后，好账号上 `raw-current` 返回 200；强制 `raw-system-unfiltered` 仍返回 upstream internal/content-policy，说明定位成立。

回归验证：

```bash
npm run wind:bisect403 -- \
  --capture .tmp/request-captures/<request-id>/raw-body.json \
  --account acc_mpdwe1gf_3pmfuj \
  --parallel 1
```

对应代码：

- `src/protocol/windsurf/render-chat-request.js`
- `test/windsurf-render-chat-request.test.js`

## 6. “是不是账号池调度问题”需要固定账号二分，不能看随机实测

现象：

- 一个请求日志显示 account A，另一个请求显示 account B。
- 同一轮 Claude CLI 输出可能混合出现 502 internal 和 429 rate limit。
- 看起来像账号池随机调度导致不稳定。

原因：

- 当时至少有两个账号状态不同：
  - `acc_mpdwe1gf_3pmfuj`：请求形状正确时可成功。
  - `acc_mpdwcvju_c4et7t`：真实上游已进入模型 rate limit/cooldown。
- 如果不固定账号，协议问题和额度问题会混在一起。

解决方法：

- 新增 `scripts/wind-bisect-403.mjs`，固定 capture、固定账号、固定 case 直接打 Windsurf 上游。
- 支持 dry-run 只看 request shape，也支持 live-run 一次跑多个 case：
  - `raw-current`
  - `raw-system-unfiltered`
  - `no-system`
  - `no-tools`
  - `no-thinking`
  - `small-max-tokens`
  - `minimal-history`
  - `no-context-management`
  - `no-cache-control-blocks`
- 账号池调度层保留 cooldown：429 进入 `cooldown`，不要继续用这个账号判断协议是否正确。

常用命令：

```bash
npm run wind:bisect403 -- --dryRun 1 --parallel 4 --out .tmp/wind-bisect-dryrun.json
npm run wind:bisect403 -- --account acc_mpdwe1gf_3pmfuj --parallel 1
npm run wind:bisect403 -- --account acc_mpdwcvju_c4et7t --parallel 1
```

对应代码：

- `scripts/wind-bisect-403.mjs`
- `src/backends/windsurf-account-scheduler.js`
- `src/backends/windsurf-connect-pool.js`

## 7. thinking -> non-thinking 自动 fallback 会掩盖真实问题

现象：

- thinking 模型请求失败后，如果自动换 non-thinking 模型，日志会出现“看起来请求成功但模型变了”的假象。
- 这会把协议错误、账号额度错误、模型额度错误混在一起。

原因：

- Claude Code 请求 `thinking` 时，Windsurf model uid 应该是 `claude-opus-4-6-thinking`。
- 如果这个模型 rate limit，自动改成 non-thinking 会改变请求语义，也会让排查无法判断到底是协议修好了还是模型降级绕过去了。

解决方法：

- 删除 thinking -> non-thinking 自动 fallback。
- thinking 模型上游 rate limit 就返回 429 `rate_limit_error`，并把账号置为 cooldown。
- 日志里保留实际发送的 `model_uid`，方便判断有没有静默降级。

回归验证：

```bash
node --test test/windsurf-connect-pool.test.js
```

对应测试：

- `does not change model uid when thinking is rate limited`

## 8. Claude tools 必须翻译成 Windsurf native tools，不能原样塞进去

现象：

- 普通 `hello` 不足以证明 agent 可用。
- Claude Code agent 请求会带很多本地工具，例如 `Bash`、`Read`、`Edit`、`Grep`、`Glob`、`Agent`、`WebFetch`、`WebSearch`。
- 如果这些工具没有正确翻译，模型即使能聊天，也不能完成 Claude Code 的工具闭环。

原因：

- Claude tool declaration 和 Windsurf field `10` native tool declaration 不是同一个命名空间。
- 原样发送 Claude 工具名不等于 Windsurf 能识别或正确调用。
- 无法映射的 Claude 工具不能伪造成 native tool，否则后续 tool_use/tool_result 会断。

解决方法：

- 新增工具翻译层：

```text
Agent           -> code_search
AskUserQuestion -> ask_user_question
Bash            -> run_command
Edit            -> edit
Glob            -> find_by_name
Grep            -> grep_search
NotebookEdit    -> edit_notebook
Read            -> read_file
WebFetch        -> read_url_content
WebSearch       -> search_web
Write           -> write_to_file
```

- 暂不能映射的工具先 omitted，不伪装支持，例如：

```text
CronCreate / CronDelete / CronList
EnterPlanMode / ExitPlanMode
EnterWorktree / ExitWorktree
ScheduleWakeup / Skill
TaskCreate / TaskGet / TaskList / TaskOutput / TaskStop / TaskUpdate
```

- response 侧把 Windsurf tool call 再翻译回 Claude `tool_use`。
- history 侧把 Claude `tool_result` 渲染回 Windsurf history item。

回归验证：

```bash
node --test test/windsurf-render-chat-request.test.js
node --test test/windsurf-render-anthropic-response.test.js
node --test test/windsurf-tool-loop.test.js
```

对应代码：

- `src/protocol/windsurf/tool-translation.js`
- `src/protocol/windsurf/render-chat-request.js`
- `src/protocol/windsurf/render-anthropic-response.js`

## 9. Windsurf 真实请求里的关键字段不能随便省

现象：

- 最早 renderer 只发最小字段，后续对照真实 Windsurf UI 请求后发现 field set 不完整。
- 用户追问的关键字段包括 `7/9/12/13/15/20`。

原因：

- Windsurf UI 真实 `GetChatMessage` 请求不是只有 system/history/options/model。
- 这些字段虽然有些语义还没有完全命名，但它们会影响上游把请求识别为正常 chat/cascade 轨迹。

当前处理：

- renderer 现在默认发送：

```text
1  shared metadata
2  system/developer prompt
3  repeated history item
7  chat mode，当前按抓包默认值 5
8  generation options
9  experiment/config placeholder
12 mode，当前 auto
13 bool feature flag
15 trajectory metadata
16 request id
10 repeated native tool declarations
20 bool feature flag
21 model uid
22 session id
```

- debug log 输出实际 field list，方便跟真实抓包对比。

回归验证：

```bash
node --test test/windsurf-render-chat-request.test.js
```

## 10. 当前排查顺序

以后看到相同报错，先按下面顺序判断：

1. `Failed to gunzip Connect frame payload`：优先查 Connect frame/trailer/content-encoding，不要先查账号密码。
2. Claude Code 显示 `/login`：先看服务端返回的 Anthropic error type；如果是 upstream internal，不是本地 Claude 登录问题。
3. `403 permission_denied + internal error/trace ID`：先跑固定账号二分，重点检查 Windsurf field `2` system prompt 是否混入 Claude/Anthropic identity。
4. `429 rate_limit_error`：这是账号/模型额度问题，账号应进入 cooldown，不要用这个账号继续判断协议正确性。
5. 普通聊天成功但 agent 不工作：优先查 tool declaration、tool_use、tool_result 三段翻译，不要用 `hello` 当完成标准。
6. stream 成功、non-stream 失败：不要只看 HTTP status。Windsurf 上游可能 HTTP 200，但 Connect trailer 内部带错误，需要解析 trailer。

总验证命令：

```bash
npm run test:strict
```

真实上游二分命令：

```bash
npm run wind:bisect403 -- --dryRun 1 --parallel 4 --out .tmp/wind-bisect-dryrun.json
npm run wind:bisect403 -- --account acc_mpdwe1gf_3pmfuj --parallel 1 --out .tmp/wind-bisect-live-good.json
```
