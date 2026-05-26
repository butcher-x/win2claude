# PR 计划：win2claude 号池管理（对齐 WindsurfAPI Dashboard）

## 背景与目标

win2claude 已经具备 WindsurfAPI 后端调度能力的 ~70%（store / scheduler / pool / connect-pool / sticky-session / login / error-mapper / trace-writer），缺口集中在 **Dashboard 配套基础设施** 与 **多面板前端**。

本计划目标：让 win2claude 仪表盘提供与 WindsurfAPI 等价的 9 个面板 — 仪表盘 / 统计分析 / 登录取号 / 账号管理 / 异常监测 / 模型控制 / 代理配置 / 运行日志 / 实验性功能 / 致谢。

### 架构原则（贯穿每个 PR）

1. **Backend contract 唯一入口**：路由层永远不直接读 `accountPool` / 文件 / 全局变量。Dashboard 数据全部走 `backend.*()` 返回 `BackendResult`。
2. **Windsurf-中立接口名**：backend 暴露的方法名（`getOverview`、`listLogs`、`getProxyConfig`…）不带 `windsurf` 前缀，方便未来挂别的后端。Windsurf 专属能力（OAuth、本地 Windsurf 导入）放 `WindsurfConnectPoolBackend` 自己加。
3. **持久化下沉到通用模块**：`src/persistence/json-store.js` 提供原子写 JSON 抽象，proxy / model-access / runtime-config / stats 都用它，避免每个模块自己写 `writeFileAtomic`。
4. **观测性下沉**：`src/observability/{logger,stats,sse-bus}.js` 是后端无关的，任何模块都能 emit / subscribe。
5. **前端 SPA 模块化**：`public/dashboard/` 拆 `views/<panel>.js`，每个 view 自包含 `mount(root) / unmount() / refresh()`。一个 view 一个文件，避免单文件 5000 行。
6. **独立可发布**：每个 PR 都能单独 merge 并跑通现有 e2e；新功能默认通过 env 或 backend 能力探测兜底降级。
7. **测试先行**：每个 PR 先写 `*.test.js`，再写实现 — 现有 `windsurf-account-*.test.js` 是范例。

### 文件物理布局（PR 全部完成后）

```
src/
  backends/
    windsurf-connect-pool.js          # 已有
    windsurf-account-{store,scheduler,pool,admin}.js  # 已有，扩展
    windsurf-account-maintenance.js   # 新（PR 4 后台 probe/credits/JWT）
    windsurf-import-parser.js         # 新（PR 3）
    windsurf-oauth-client.js          # 新（PR 3，Firebase + reRegister）
  config/                             # 新目录
    proxy-store.js                    # PR 2
    model-access.js                   # PR 2
    runtime-config.js                 # PR 2
  observability/                      # 新目录
    logger.js                         # PR 1
    stats.js                          # PR 1
    sse-bus.js                        # PR 1
  persistence/                        # 新目录
    json-store.js                     # PR 1
  auth/                               # 新目录
    dashboard-auth.js                 # PR 7
  routes/
    dashboard.js                      # 已有，每个 PR 增补端点
    dashboard-config.js               # 新（PR 2，proxy/model-access/experimental）
    dashboard-import.js               # 新（PR 3，登录/批量/OAuth）
    dashboard-stats.js                # 新（PR 5，stats/logs）
public/dashboard/
  index.html                          # PR 6 重写
  main.js                             # PR 6 路由
  shell.js                            # PR 6 侧边栏/顶部
  i18n.js + i18n/{zh-CN,en}.json      # PR 6
  views/
    overview.js stats.js login.js accounts.js anomaly.js
    model-access.js proxy.js logs.js experimental.js
  styles.css                          # PR 6 重构
test/
  observability-*.test.js             # PR 1
  config-*.test.js                    # PR 2
  windsurf-import-parser.test.js      # PR 3
  windsurf-oauth-client.test.js       # PR 3
  windsurf-account-maintenance.test.js  # PR 4
  dashboard-stats.test.js             # PR 5
  dashboard-views.test.js             # PR 6（asset 路由 smoke）
  dashboard-auth.test.js              # PR 7
docs/
  pr-account-pool-management-plan.md  # 本文档
```

### PR 依赖图

```
PR1 (基础设施) ──┬─→ PR2 (配置持久化) ──┐
                 ├─→ PR3 (登录扩展)    ├─→ PR6 (前端 SPA) ──→ PR7 (Dashboard 鉴权)
                 ├─→ PR4 (账号管理增强) ┤
                 └─→ PR5 (统计 + 日志) ─┘
```

PR 1 为根基，PR 2-5 互相独立可并行，PR 6 依赖 PR 2-5 的后端契约，PR 7 收尾。

---

## PR 1 — 基础设施：持久化、日志、统计、SSE 总线

### 1. 目标
建立后续所有功能依赖的横向能力：原子 JSON 持久化、环形日志、计数器、SSE 推送。**不增加任何用户可见行为**，只为后续 PR 准备工具箱。

### 2. 必读代码
理解 win2claude 现状：
- `src/backends/windsurf-account-store.js`（参考其原子写 + `_writeQueue` 串行模式）
- `src/server.js`（看现有 HTTP 入口和 SSE 设置方式）
- `src/http/response.js`（writeJson 等工具）
- `src/backends/result.js`（BackendResult 协议，理解 `streamHandlerResult`）
- `src/backends/windsurf-connect-pool.js:60-120`（看 backend 当前如何被构造）

参考 WindsurfAPI 实现：
- `WindsurfAPI/src/dashboard/logger.js`（环形 buffer + 日 SSE 模式）
- `WindsurfAPI/src/dashboard/stats.js`（hourlyBuckets / tokenTotals / p50/p95 计算）
- `WindsurfAPI/src/fs-atomic.js`（原子写）

### 3. 实施步骤

**3.1 `src/persistence/json-store.js`**（~120 行）
- 导出 `createJsonStore({ path, defaultValue, validate })`
- 方法：`load() / get() / set(value) / patch(updater) / save()`
- 实现：`writeFile(tmp) → rename(target)`、`mode: 0o600`、串行写队列（参考 account-store）
- 错误处理：ENOENT → 返回 defaultValue 并初始化文件；JSON 损坏 → 抛 `JsonStoreError`
- 不耦合 schema，纯键值文件 IO

**3.2 `src/observability/logger.js`**（~150 行）
- 导出 `createLogger({ maxBuffer = 1000, persistDir? = null })`
- 接口：`logger.{debug,info,warn,error}(msg, ctx?)` + `logger.subscribe(fn)` + `logger.unsubscribe(fn)` + `logger.getEntries({ since, level, limit })` + `logger.withCtx(baseCtx)`
- 内部：环形数组 + EventEmitter；`persistDir` 给每天一个 `app-YYYY-MM-DD.jsonl`（**纯可选**，默认不落盘，避免 win2claude 当前无 logs 目录的项目结构假设）
- 提供 `getDefaultLogger()` 单例（其他模块取这个）；构造函数仍导出方便测试隔离
- **不要** monkey-patch console — 调用方显式 `import { logger } from '../observability/logger.js'`

**3.3 `src/observability/stats.js`**（~180 行）
- 导出 `createStatsRecorder({ store?, maxHourlyBuckets = 720, maxRecentMs = 200 })`
- 方法：
  - `record({ model, accountId, ok, durationMs, usage })`
  - `recordPolicyBlocked() / recordRateLimited()`
  - `getSnapshot()` → `{ uptime, totalRequests, successCount, errorCount, modelCounts: { [m]: { p50Ms, p95Ms, ... } }, accountCounts, hourlyBuckets, tokenTotals }`
  - `reset()`
- usage 形状参考 WindsurfAPI `recordTokenUsage`（cascade_breakdown / 退化字段）
- store 可选，默认内存；提供 store 时 debounce 5s 写入

**3.4 `src/observability/sse-bus.js`**（~80 行）
- 导出 `createSseBus()` 返回 `{ subscribe(res), broadcast(event, data) }`
- 内部：Set<ServerResponse> + 心跳 15s + 订阅者 close 时自动移除
- `streamHandlerResult` 兼容：`subscribe` 返回的 handler 直接挂 `streamHandlerResult` 的 handler 字段
- 只负责传输，不管事件 schema

**3.5 Backend contract 占位**
在 `windsurf-connect-pool.js` 增加：
```js
getOverview()          // 返回 { uptime, accounts, totalRequests, successRate, ... } - PR 5 接 stats
getStatsSnapshot()     // PR 5 真实接 stats，本 PR 返回 { hourlyBuckets: [], modelCounts: {}, ... } 占位
subscribeLogs(handler) // 返回 unsubscribe 函数
```
确保 backend 持有 logger / stats 单例（构造时注入，便于测试 mock）。

**3.6 Backend result 扩展**
新增 helper `sseResult(handler, headers)`，复用 `streamHandlerResult` 但默认设 `text/event-stream` headers，`Cache-Control: no-cache`，`X-Accel-Buffering: no`。

### 4. 测试
- `test/persistence-json-store.test.js`
  - 写 → 读 round-trip
  - 并发 set 串行化（5 个 Promise.all 不丢失）
  - 损坏 JSON → 抛 JsonStoreError
  - ENOENT → 用 defaultValue 初始化
  - 文件权限 0o600
- `test/observability-logger.test.js`
  - getEntries 按 level / since 过滤
  - subscribe 收到新条目
  - 环形 buffer 上限生效
  - withCtx 合并 ctx
- `test/observability-stats.test.js`
  - record 累加；getSnapshot 返回 p50/p95
  - hourly bucket 进入正确小时
  - tokenTotals 处理 cascade_breakdown 与回退
  - reset 重置
- `test/observability-sse-bus.test.js`（用 mock res）
  - subscribe 写入正确 SSE 帧
  - broadcast 给多个订阅者
  - close 时移除
- `test/backend-architecture.test.js` 增 1 个 case：backend 暴露 `getOverview / getStatsSnapshot / subscribeLogs`

通过命令：`npm test`、`npm run test:strict`。

---

## PR 2 — 配置持久化：代理 / 模型访问 / 实验性

### 1. 目标
把全局代理、模型黑白名单、实验性开关、运行时密钥这些「Dashboard 可写」配置项落到 JSON 文件 + backend 接口。

### 2. 必读代码
- `src/persistence/json-store.js`（PR 1 已有）
- `src/backends/windsurf-connect-transport.js`（看 fetch 当前怎么打出去 — 代理要在这里注入）
- WindsurfAPI 参考：
  - `WindsurfAPI/src/dashboard/proxy-config.js`（global / perAccount / mergePassword 模式）
  - `WindsurfAPI/src/dashboard/model-access.js`（allowlist/blocklist + -thinking 兄弟匹配）
  - `WindsurfAPI/src/runtime-config.js`（experimental flags / system prompts / dashboard password）
  - `WindsurfAPI/src/dashboard/api.js:286-296`（test-proxy 通过 ipify 探测出口 IP）
  - `WindsurfAPI/src/net-safety.js` + `assertPublicUrlHost`（内网保护）

### 3. 实施步骤

**3.1 `src/config/proxy-store.js`**（~150 行）
- 基于 `createJsonStore`，路径 `.win2claude/proxy.json`
- 状态：`{ global: ProxyConfig | null, perAccount: { [id]: ProxyConfig } }`
- 导出：`getEffectiveProxy(accountId)`、`setGlobalProxy(cfg)`、`setAccountProxy(id, cfg)`、`removeProxy(scope, id?)`、`getProxyConfigMasked()`
- `mergePassword` 模式（dashboard 二次保存不重传 password 时保留旧值）
- 内网保护：默认拒绝 `127.*` `10.*` `172.16-31.*` `192.168.*` `169.254.*`，env `WIN2CLAUDE_ALLOW_PRIVATE_PROXY=1` 才放行
- 提供 `parseProxyUrl(str)` 解析 `socks5://user:pass@host:port` / `http host port`

**3.2 `src/config/model-access.js`**（~100 行）
- 模式：`'all' | 'allowlist' | 'blocklist'`
- `isModelAllowed(modelUid)` → `{ allowed, reason? }`
- `-thinking` 后缀兄弟继承（参考 WindsurfAPI）
- 暴露 `add / remove / setMode / setList`

**3.3 `src/config/runtime-config.js`**（~120 行）
- 路径 `.win2claude/runtime-config.json`
- 字段：
  - `experimental: { cascadeReuse: false, modelIdentityInjection: false, systemPrompts: {...} }`
  - `credentials: { dashboardPasswordHash: null, dashboardPasswordSalt: null }`（PR 7 用）
  - `quotaThresholds: { droughtPercent: 5 }`
- `verifyPassword(input, storedHash)` 用 `scryptSync`（PR 7 用）

**3.4 网络层接入代理**
- 修改 `windsurf-connect-transport.js`：构造时注入 `getEffectiveProxy(accountId)`
- 用 `node:http` `node:https` Agent + `node:tls`，HTTP CONNECT 隧道（Token 含 username/password 时加 `Proxy-Authorization: Basic`）
- SOCKS5 单独写一个轻量 client（参考 WindsurfAPI `src/socks.js`）
- `windsurf-login.js` 同样接入（登录时也走代理）

**3.5 Backend contract 扩展（`WindsurfConnectPoolBackend`）**
```js
getProxyConfig()                    → jsonResult
setGlobalProxy(cfg)                 → jsonResult
setAccountProxy(id, cfg)            → jsonResult
removeProxy(scope, id?)             → jsonResult
testProxy(cfg)                      → jsonResult { ok, egressIp, latencyMs }
getModelAccess()                    → jsonResult
setModelAccess({ mode, list })      → jsonResult
addModelToList(modelUid)            → jsonResult
removeModelFromList(modelUid)       → jsonResult
getExperimental()                   → jsonResult
setExperimental(flags)              → jsonResult
```

**3.6 路由 `src/routes/dashboard-config.js`**（新文件，~150 行）
- 输出 `routeDashboardConfig({ url, req, res, backend, maxBodyBytes })`
- 端点：
  - `GET/PUT/DELETE /dashboard/api/proxy/global`
  - `PUT/DELETE /dashboard/api/proxy/accounts/:id`
  - `GET /dashboard/api/proxy`（masked 全量）
  - `POST /dashboard/api/test-proxy`
  - `GET/PUT /dashboard/api/model-access`
  - `POST /dashboard/api/model-access/add` / `remove`
  - `GET/PUT /dashboard/api/experimental`
- 在 `server.js` 路由表插入

**3.7 把 `messages` 路径接入 model-access**
- 在 `routes/messages.js` 调用 `isModelAllowed(modelUid)`，禁用时返回 403 `model_blocked`

### 4. 测试
- `test/config-proxy-store.test.js`
  - global / perAccount round-trip；mergePassword 保留密码
  - 内网保护默认开启；env 放行
  - parseProxyUrl 三种格式
- `test/config-model-access.test.js`
  - allowlist / blocklist 三种 mode
  - `-thinking` 兄弟继承
  - add / remove 持久化
- `test/config-runtime.test.js`
  - 实验性 flags round-trip
- `test/dashboard-routes-config.test.js`（fetch 真服务）
  - PUT proxy/global → GET 返回 masked
  - test-proxy 用 mock fetch 伪造 ipify
  - PUT model-access blocklist → /v1/messages 返回 403

通过：`npm test`，新加 e2e 测试覆盖。

---

## PR 3 — 登录取号：OAuth、Token、批量、JSON 上传

### 1. 目标
账号添加方式从「邮箱密码」扩展到「Auth Token / Google OAuth / GitHub OAuth / 批量文本 / JSON 文件 / 从本地 Windsurf 导入」全部 6 种。

### 2. 必读代码
- `src/backends/windsurf-login.js`（已有 email/password，理解 fingerprint / postAuthDualPath）
- `src/backends/windsurf-account-admin.js:56-110`（addAccount 当前流程）
- `src/backends/windsurf-account-store.js` 的 `inferMethod` / `normalizeCredentials`
- WindsurfAPI 参考：
  - `WindsurfAPI/src/dashboard/windsurf-login.js`（Firebase signInWithPassword、reRegisterWithCodeium、refreshFirebaseToken）
  - `WindsurfAPI/src/dashboard/import-parser.js`（已经把 1500 行的 batch-import 逻辑抽离成纯函数）
  - `WindsurfAPI/src/dashboard/local-windsurf.js`（从本地 Windsurf 桌面端读 sqlite/JSON）

### 3. 实施步骤

**3.1 `src/backends/windsurf-import-parser.js`**（直接搬 WindsurfAPI 同名文件，~280 行）
- 纯函数，零依赖
- 导出 `parseBatchImportInput(text, parseProxyUrl)`、`parseBatchImportTextLine`、`parseBatchImportJsonItem`、`BatchImportParseError`
- 适配 win2claude 的 `parseProxyUrl`（PR 2 提供）

**3.2 `src/backends/windsurf-oauth-client.js`**（新文件，~250 行）
- 导出 `createWindsurfOAuthClient({ fetchImpl, firebaseApiKey })`
- 方法：
  - `verifyIdToken(idToken)` — 解 JWT 验签（不联网）
  - `reRegisterWithCodeium(idToken, proxy)` — POST 到 `register.windsurf.com/exa.seat_management_pb.SeatManagementService/RegisterUser`
  - `refreshFirebaseToken(refreshToken, proxy)` — POST 到 `securetoken.googleapis.com/v1/token`
  - `loginWithGoogle / loginWithGithub` — 客户端拿到 idToken 后换 apiKey 的服务端流程
- 双 baseUrl 容错（windsurf.com/_backend → server.self-serve.windsurf.com）

**3.3 扩展 `windsurf-account-admin.js`**
- `addAccount(input)` 重构成调度方法：
  - `input.method === 'email_password'` → 既有路径
  - `input.method === 'token'` → 直接 probe + 入池
  - `input.method === 'api_key'` → 入池后 probe
  - `input.method === 'oauth'` → `oauthClient.reRegisterWithCodeium` → 入池
  - `input.method === 'batch'` → 调用 import-parser，逐条 add
- `addAccountByJsonFile(buffer)` — 包装 batch 解析
- `importLocalWindsurf()` — Windsurf 桌面客户端凭据发现，**只允许 `127.0.0.1` 调用**（safety gate）

**3.4 Backend contract 扩展**
```js
loginEmailPassword({ email, password, proxy?, autoAdd? })
loginOAuth({ idToken, refreshToken?, email?, provider, proxy?, autoAdd? })
batchImport({ text, autoAdd })
importLocalWindsurf({ remoteAddress })   // remoteAddress 仅 127.0.0.1 通过
revealAccountKey(id)                     // 单账号导出（PR 7 才接 dashboard 鉴权门）
refreshFirebaseToken(id)                 // 续期单个 OAuth 账号
```

**3.5 路由 `src/routes/dashboard-import.js`**（~180 行）
- `POST /dashboard/api/windsurf-login` `POST /dashboard/api/windsurf-login/batch`
- `POST /dashboard/api/oauth-login`
- `POST /dashboard/api/batch-import`
- `GET /dashboard/api/accounts/import-local-availability` `GET /dashboard/api/accounts/import-local`
- `POST /dashboard/api/accounts/:id/refresh-token`
- 注意：local 端点必须用 `req.socket.remoteAddress` 做 loopback 校验

**3.6 把 batch-import 接到 `addAccount`**
- 现有 `routes/dashboard.js` 的 POST `/dashboard/api/accounts` 增加 `mode === 'compat'` 分支，body 含 `text` 走批量、含 `token` 走 token、含 `api_key` 走 api_key、含 `email/password` 走 email_password — 一个端点多形态，与 WindsurfAPI 对齐。

### 4. 测试
- `test/windsurf-import-parser.test.js`（直接抄 WindsurfAPI 用例）
  - 文本：`email pass` / `proxy email pass` / `email----pass`
  - JSON：直接、accounts 包裹、items 包裹
  - 错误：ERR_FORMAT_INVALID / ERR_PROXY_FORMAT_INVALID / ERR_UNSUPPORTED_IMPORT_ITEM
- `test/windsurf-oauth-client.test.js`
  - reRegisterWithCodeium 解析 sessionToken（mock fetch）
  - refreshFirebaseToken（mock）
  - 502 / 401 抛 AnthropicRequestError
- `test/windsurf-account-admin.test.js` 扩展
  - addAccount(token) → 入池 method='token'
  - addAccount(oauth) → 入池 method='oauth'
  - batchImport({ text }) → 多账号
- `test/dashboard-routes-import.test.js`
  - POST /windsurf-login/batch 多结果
  - GET /accounts/import-local 非 loopback 来源 → 403
  - POST /oauth-login 无 idToken → 400

---

## PR 4 — 账号管理增强：异常监测、模型可见性、后台维护

### 1. 目标
让账号管理面板显示 RPM/余额/层级/可用模型/状态/最后使用/Key/操作；提供异常监测面板（异常 / 已停用 / 限流中、健康表）；启用后台 probe / refreshCredits / JWT 续期 维护循环。

### 2. 必读代码
- `src/backends/windsurf-account-scheduler.js`（已实现 quotaScore / isDroughtMode / accountRuntimeSummary，已经齐全）
- `src/backends/windsurf-account-admin.js:193-233`（updateAccount 已支持 blockedModels/tier/resetErrors/clearCooldowns，确认 dashboard 可用）
- `src/backends/windsurf-account-pool.js:36-95`（loadAccounts / acquireAccount 流程）
- `src/backends/windsurf-connect-pool.js:101-107`（maintenanceEnabled / maintenanceTimers 占位）
- WindsurfAPI 参考：
  - `WindsurfAPI/src/auth.js` 中 `reportBanSignal` `reportInternalError`（看 ban / quarantine 状态机）
  - `WindsurfAPI/src/dashboard/api.js:236-254`（overview 字段）
  - `WindsurfAPI/src/dashboard/api.js:577-588`（probe-all 实现）

### 3. 实施步骤

**3.1 `src/backends/windsurf-account-maintenance.js`**（新文件，~200 行）
- 导出 `createWindsurfAccountMaintenance({ pool, authClient, intervals?, logger })`
- 内部 timers（全部 `.unref()`）：
  - `probeIntervalMs`（默认 6h）→ probe 所有 active 账号
  - `creditsIntervalMs`（默认 15min）→ refreshCredits
  - `jwtIntervalMs`（默认 50min）→ 对 OAuth 账号刷 Firebase token
  - `staleInflightIntervalMs`（默认 5min）→ scheduler.cleanupStaleInflight
- 接口：`start() / stop() / runOnce(taskName)`
- 默认不启动（env `WIN2CLAUDE_ACCOUNT_MAINTENANCE=1` 或显式 `start()`）

**3.2 扩展 scheduler 错误处理**
- 新增 `recordBanSignal(account, error, now)` — 在 30s 窗口内累计 2 次 ban-shaped → `status='disabled'` + 写 lastError
- 新增 `recordInternalError(account, error, now)` — 连续 2 次 → 5min quarantine（modelCooldowns 写入 `__all__`）
- `windsurf-error-mapper.js` 已经有 `ban_signal` 分类，把这两个错误类型路由进新方法

**3.3 异常监测能力**
- `src/backends/windsurf-account-admin.js` 增 `getAnomalies()`：
  ```js
  {
    anomalous: [...],   // 状态 ∈ {auth_error, error}
    disabled: [...],    // 状态 = disabled
    rateLimited: [...], // 当前 cooldownUntil > now
    droughtMode: bool,  // isDroughtMode 结果
    droughtThresholdPercent: N,
    health: [           // 每个 active 账号的健康摘要
      { id, email, errorCount, lastError, lastUsedAt }
    ]
  }
  ```
- backend 暴露 `getAnomalies()`

**3.4 模型可见性增强**
- `accountModelUids` 已存在；增 `accountModelMatrix(account)` 返回：
  ```js
  {
    available: [...uids],
    blocked: [...uids],   // blockedModels
    cooldown: [...uids],  // modelCooldowns 中尚未过期的
    unknown: [...uids]    // 在 catalog 但 capabilities 中没出现
  }
  ```
- backend `listDashboardModels()` 返回扩展后的 matrix

**3.5 Backend contract 扩展**
```js
getOverview()                          // PR 1 占位真实化：含 anomalyCount, lsStatus（win2claude 无 LS，永远 'n/a'）, droughtMode
getAnomalies()
listDashboardModels()                  // 已有，返回扩展 matrix
clearAccountCooldowns(id)              // 调用 updateAccount 的 clearCooldowns
resetAccountErrors(id)                 // 调用 updateAccount 的 resetErrors
runMaintenance(taskName)               // 触发一次后台任务（仅 dashboard 调用）
```

**3.6 路由扩展（修改 `routes/dashboard.js`）**
- `GET /dashboard/api/overview`
- `GET /dashboard/api/anomalies`
- `POST /dashboard/api/accounts/:id/clear-cooldowns`
- `POST /dashboard/api/accounts/:id/reset-errors`
- `POST /dashboard/api/maintenance/run` `?task=probeAll`

### 4. 测试
- `test/windsurf-account-maintenance.test.js`
  - fake clock 推进 → probe 触发计数
  - jwt 刷新触发条件（仅 OAuth 账号）
  - stop 后 timer 不再触发
- `test/windsurf-account-scheduler.test.js` 扩展
  - recordBanSignal 30s 窗口 2 次 → disabled
  - recordInternalError 连续 2 次 → quarantine
- `test/windsurf-account-admin.test.js` 扩展
  - getAnomalies 区分 anomalous/disabled/rateLimited
  - listDashboardModels 返回 matrix
- `test/dashboard-routes-anomaly.test.js`（e2e）
  - 制造一个 cooldown 账号，GET /anomalies 看到它

---

## PR 5 — 统计分析 + 运行日志（SSE）

### 1. 目标
让 messages 处理路径上报 stats；提供 `/stats` `/logs` `/logs/stream` `/logs/export` 端点。完成「统计分析」和「运行日志」两个面板的后端支撑。

### 2. 必读代码
- PR 1 的 `src/observability/{stats,logger,sse-bus}.js`
- `src/routes/messages.js`（看请求处理流程，找上报点）
- `src/backends/windsurf-connect-pool.js` `messages()`（成功/失败回调）
- WindsurfAPI 参考：
  - `WindsurfAPI/src/dashboard/api.js:649-718`（stats / logs / logs/stream / logs/export 的实现）
  - `WindsurfAPI/src/handlers/chat.js`（recordRequest / recordTokenUsage 调用点）

### 3. 实施步骤

**3.1 接入 stats**
- backend 构造时注入 stats recorder
- 在 connect-pool 的成功路径上报 `record({ model, accountId, ok: true, durationMs, usage })`
- 失败路径上报 `ok: false`
- `policy_blocked` / `rate_limit` 错误分类同时上报对应计数器

**3.2 接入 logger**
- backend 构造时注入 logger
- 把 connect-pool 内部所有 `console.warn/log` 替换为 `logger.warn/info(msg, ctx)`
- `ctx` 至少含 `requestId / accountId / modelUid`
- routes/messages.js 在请求开始/结束打 info 日志（带 turns、chars 诊断）

**3.3 路由 `src/routes/dashboard-stats.js`**（~120 行）
- `GET /dashboard/api/stats` → backend.getStatsSnapshot()
- `DELETE /dashboard/api/stats` → backend.resetStats()
- `GET /dashboard/api/logs?since=...&level=...&limit=...` → backend.listLogs()
- `GET /dashboard/api/logs/stream` → SSE，复用 sseBus.subscribe(res)
- `GET /dashboard/api/logs/export?type=all|api|system&format=jsonl|txt` → 直接写 stream，Content-Disposition: attachment

**3.4 Backend contract**
```js
getStatsSnapshot()
resetStats()
listLogs({ since, level, limit })
streamLogs()   // 返回 sseResult
exportLogs({ type, level, since, format })  // 返回 streamHandlerResult，handler 写 ndjson/text
```

**3.5 wire 到 server.js**
- 在 `routes/dashboard.js` 之外把 `routeDashboardStats` 也注册一下

### 4. 测试
- `test/dashboard-stats.test.js`（e2e）
  - 发一个 /v1/messages 请求 → /dashboard/api/stats 看到 totalRequests=1
  - DELETE /stats → 0
- `test/dashboard-logs.test.js`
  - GET /logs 返回最近 buffer
  - GET /logs/stream 拿到第一个 retry 帧 + 心跳
  - export jsonl 文件名 / Content-Type 正确
- `test/observability-stats.test.js`（PR 1）增 1 个：record 被 connect-pool 调用（mock backend）

---

## PR 6 — 前端 SPA：9 个面板 + i18n + 侧边栏

### 1. 目标
重写 `public/dashboard/`，覆盖截图所示 9 个面板。每个 view 一个文件 ≤ 400 行。中英双语。

### 2. 必读代码
- `public/dashboard/{accounts,render,api,main}.js index.html styles.css`（理解当前最小 dashboard）
- `src/routes/dashboard.js` 的 `DASHBOARD_ASSETS` 白名单（新文件要登记）
- WindsurfAPI 参考：
  - `WindsurfAPI/src/dashboard/index.html` 5844 行（视觉风格、布局；不是抄死，只参考结构）
  - `WindsurfAPI/src/dashboard/i18n/{zh-CN,en}.json`
  - `WindsurfAPI/src/dashboard/check-i18n.js`（i18n 完整性校验工具，可以一并搬）

### 3. 实施步骤

**3.1 i18n 框架**
- `public/dashboard/i18n/zh-CN.json` `en.json`
- `public/dashboard/i18n.js` 提供 `t(key, params?)`、`setLocale(locale)`、`getLocale()`、`onLocaleChange(fn)`
- 默认 locale：先看 `localStorage.dashboard_locale`，否则 `navigator.language`
- 复用 WindsurfAPI 的 key 命名空间，方便迁移翻译

**3.2 `index.html`**
- 单页 + 侧边栏 + 主内容；`<main id="root"></main>`
- 加载 `main.js` (module)，main.js 加载 i18n 后挂载 shell

**3.3 `shell.js`**
- 渲染左侧导航（仪表盘/统计/账号/异常/模型/代理/日志/实验性/致谢）
- hash router：`#/overview` `#/stats` `#/login` `#/accounts` `#/anomaly` `#/model-access` `#/proxy` `#/logs` `#/experimental` `#/credits`
- 路由切换：`currentView.unmount?()` → `import('./views/<name>.js')` → `mount(root)`
- 顶部：版本 / locale 切换 / 全局刷新

**3.4 `views/<panel>.js`** — 每个 view 实现 `{ mount(root), unmount(), refresh() }`：
- `overview.js` 5 张卡片（账号 / 总请求 / 运行时间 / LS（n/a） / 缓存）
- `stats.js` 时间序列图 + 模型分布 + token 用量。**图表用纯 CSS / SVG**，不引第三方库（保持零依赖）。
- `login.js` 三种登录 + 批量导入 + JSON 上传 + 登录历史（localStorage）
- `accounts.js` 列表（接 PR 4 的字段）+ 添加 Token + 从本地 Windsurf 导入按钮
- `anomaly.js` 三个状态卡 + 健康表
- `model-access.js` 模式切换 + 列表 add/remove
- `proxy.js` 全局 + 单账号代理表单 + 测试代理按钮
- `logs.js` SSE 实时滚动 + 级别筛选 + 下载 jsonl
- `experimental.js` 实验性 flags 开关 + system prompts textarea
- `credits.js` 渲染 dashboard/data/contributors.json（致谢面板）

**3.5 共享工具 `views/_shared.js`**
- `escapeHtml` / `formatTime` / `formatPercent` / `runButtonAction` 等，从 render.js 提取

**3.6 styles.css 重构**
- CSS 变量统一颜色（match 截图深色风格）
- Grid + Flex；不引 utility 框架

**3.7 `routes/dashboard.js` 资产白名单更新**
- `DASHBOARD_ASSETS` 列出全部新增 .js / .json / .css
- 严格 path 校验，防 traversal（已有正则继续保留）
- 增 `/dashboard/i18n/<locale>.json`、`/dashboard/data/contributors.json` 服务端 ENDpoint（参考 WindsurfAPI 同名）

### 4. 测试
- `test/dashboard-views.test.js`
  - GET 每个新增 asset path 返回 200，content-type 正确
  - 不在白名单的 path 返回 404
  - i18n locale traversal `../etc/passwd` 拒绝
- `test/dashboard-i18n.test.js`
  - zh-CN 和 en key 集合一致（仿 WindsurfAPI check-i18n.js）
- `npm run start` 手动验证（task spec 要求 UI 改动手测）：
  - 每个面板能切换、能加载数据、空状态显示正确
  - 中英文切换无残留
  - 浏览器 console 无 unhandled rejection

### 5. 验收
按截图逐项对比：
- 仪表盘 5 卡 ✓
- 统计：5 卡 + 时间序列 + 模型分布 ✓
- 登录取号：Google / GitHub 按钮存在（即使 OAuth 未联通，按钮也能弹窗调通 PR 3 端点）
- 账号管理：表格列与截图对齐 (ID/标签/层级/RPM/余额/可用模型/状态/错误/最后使用/KEY/操作)
- 异常监测：3 卡 + 健康表
- 运行日志：JSONL 下载 / 自动滚动 / 全部级别筛选

---

## PR 7 — Dashboard 鉴权 + 暴力锁 + 凭据管理

### 1. 目标
公网部署的安全收尾：仪表盘 password 鉴权、IP 暴力锁、凭据轮换、reveal-key 安全访问。

### 2. 必读代码
- `src/config/runtime-config.js`（PR 2 已有 dashboardPasswordHash）
- `src/routes/dashboard.js` 的现有 routeDashboard 入口（要在所有路由前插一道闸）
- WindsurfAPI 参考：
  - `WindsurfAPI/src/dashboard/api.js:104-138`（checkAuth + dashboardClientIp）
  - `WindsurfAPI/src/auth.js` `checkLockout` `failedAuthAttempt`（IP 锁逻辑）
  - `WindsurfAPI/src/dashboard/api.js:823-888`（settings/credentials 端点）

### 3. 实施步骤

**3.1 `src/auth/dashboard-auth.js`**（~200 行）
- `verifyPassword(input, hash, salt)` — `scryptSync`
- `hashPassword(input)` — 生成 hash + salt
- IP 锁：`{ failedCount, lockedUntil }` Map，5 次失败 → 5min 锁
- 导出 `checkAuth(req)`、`failedAuthAttempt(ip)`、`successfulAuthAttempt(ip)`、`checkLockout(ip)`、`safeEqualString(a, b)`

**3.2 中间件挂到 dashboard 路由**
- 在 `routeDashboard` 入口先 `checkLockout(ip)` → 429
- 再 `checkAuth(req)`，未通过 → 401（除 `GET /dashboard/api/auth` 例外）
- 头：`X-Dashboard-Password`

**3.3 凭据端点**
- `GET /dashboard/api/auth` → `{ required, valid, locked? }`
- `GET /dashboard/api/settings/credentials` → masked
- `PUT /dashboard/api/settings/credentials` 改 dashboard password / API_KEY

**3.4 reveal-key 严格化**
- 默认拒绝；env `WIN2CLAUDE_ALLOW_REVEAL_KEY=1` 才放行
- 即使放行也只输出 `apiKey_masked` 末 4 位 + 上次轮换时间

**3.5 前端接入**
- `api.js` 自动带 `X-Dashboard-Password`，401 → 弹登录框
- 登录框存到 `sessionStorage`，永不写 localStorage
- shell.js 在挂载前先 GET `/auth`

### 4. 测试
- `test/dashboard-auth.test.js`
  - 未配 password + bind localhost → 直接通过
  - 未配 password + bind 0.0.0.0 → 锁死
  - 5 次失败 → 锁 5min
  - 正确密码 → 通过；hash 用 scrypt 校验
  - safeEqualString 时序常量
- `test/dashboard-routes-credentials.test.js`
  - PUT credentials → 后续请求要带新密码

---

## 全局测试与验收

### 持续守护（每个 PR 都要跑过）
```
npm run lint
npm test
npm run test:strict     # 含 capture redaction 校验
npm run e2e:claude-code # 真实 Claude Code 回归
```

### 端到端验收（PR 6/7 完成后）
1. `node src/server.js` 启动
2. 浏览器 `http://localhost:3046/dashboard`
3. 9 个面板逐一对比截图
4. 添加一个真账号（email/password）→ 看到 active → 发起 chat 请求 → stats / logs 都更新
5. 配置全局代理 → test-proxy 看到出口 IP → /v1/messages 走代理出去
6. 模型黑名单 add `claude-opus-4.7-medium` → /v1/messages 该模型 403
7. 触发 maintenance.runOnce('probeAll') → 所有账号 lastProbeAt 刷新

### 质量门
- 每个 PR 单独可以 `git revert` 回滚
- 每个 PR 至少 80% 行覆盖率（已有测试基线 + 新增测试）
- backend contract 变化必须配 `test/backend-architecture.test.js` 同步更新
- README 在 PR 6 后追加 dashboard 操作章节

---

## 节奏估算

| PR | 改动 | 新增测试 | 估时（人日） |
|----|----|----------|-------------|
| 1  | ~600 行 | 4 | 1.5 |
| 2  | ~700 行 | 4 | 2 |
| 3  | ~750 行 | 3 | 2 |
| 4  | ~500 行 | 3 | 1.5 |
| 5  | ~450 行 | 3 | 1 |
| 6  | ~2200 行（前端居多） | 2 | 4 |
| 7  | ~350 行 | 2 | 1 |

合计 ~5500 行 / ~21 个测试文件 / 13 人日（双人并行约 2 周）。

---

## 备注

- 本计划落地后，win2claude 的 dashboard 功能 ≥ WindsurfAPI 现状，但保留两个本质差异：
  - **没有 Language Server 池**：win2claude 直接 Connect RPC，所以「LS 状态」恒为 `n/a`，「LS 重启 / 升级 binary」相关端点不实现。
  - **没有 Cascade Conversation Pool**：实验性面板里这一项隐藏或灰显（PR 6 处理）。
- 任何「Windsurf 专属」概念（cascade reuse / system prompts injection / drought mode）都通过 backend 的 capability 探测（`backend.capabilities()` 返回 `{ cascadeReuse: false, ... }`）来决定 UI 显示，未来挂别的后端时不需改前端。
- **不实现** docker self-update / git self-update — win2claude 部署模型与 WindsurfAPI 不同，这条不属于核心号池管理。
