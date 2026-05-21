# nanox 001 计划：落地难度分析与执行路径

## 背景

这份文档是对 `docs/phase2/001/plan.md` 和 `docs/phase2/001/gaps.md` 的落地难度分析。  
**项目路径**：`/Users/butcher/Projects/nanox`  
**目标**：把 `nano-model` 收敛为唯一 provider Module，正常路径与诊断路径拆清楚。

```
docs/phase2/001/plan.md    <- 规范：9个 Step + nano-capability + ProviderSpecificRecord
docs/phase2/001/gaps.md    <- 缺口清单：10 个主要 gap，含已定决策
```

---

## 关键文件清单

| 文件 | 用途 |
|---|---|
| `nano-model/src/lib.rs` | `ModelEvent`、`ModelRequest`、`ModelInputContent` 公共 API |
| `nano-model/src/openai/assembler.rs` | OpenAI `ProtocolStreamEvent` 内部 item lifecycle |
| `nano-model/src/anthropic/sse.rs` | Anthropic SSE 投影（当前只有散乱 delta）|
| `nano-model/src/protocol_core/` | 内部 IR（`ProtocolItemIdentity`、`ProtocolItemKind` 等）|
| `nano-runtime/src/supervisor/turn_worker.rs` | 事件循环、`MAX_TOOL_LOOP_ITERATIONS = 8` |
| `nano-runtime/src/kernel.rs` | `PendingModelToolCall` accumulator |
| `nano-runtime/src/model_context.rs` | 构造 `ModelRequest`、provider 字符串选择 |
| `nano-runtime/src/config.rs` | `ModelClientFactory::client` / provider 路由 |
| `nano-tools/src/` | `ShellInput/ShellOutput/ApplyPatchInput/ApplyPatchOutput` |

---

## 当前代码确认的 drift 清单（Step 1 结论）

### `ModelEvent` 仍然是半 lifecycle 半散乱 delta

```rust
pub enum ModelEvent {
    ProviderExchange(ModelProviderExchange),   // 诊断材料混在正常流
    ItemStarted { item_id, kind, name },       // lifecycle 已有
    ItemCompleted { item_id, kind },           // lifecycle 已有
    ReasoningDelta(String),                    // 散乱，无 item ref
    AgentMessageDelta(String),                 // 散乱，无 item ref
    ToolCallArgsDelta { id, name, arguments_delta }, // 散乱，无 item ref
    ToolCallCompleted(ModelToolCall),
    Completed { provider_response_id, usage },
    Failed { message },
}
```

`ItemStarted/ItemCompleted` 已在，但 delta 事件（`ReasoningDelta`、`AgentMessageDelta`、`ToolCallArgsDelta`）都不携带 item ref，runtime 需要猜测归属。

### `ModelRequest` 仍用字符串 + 公共 options

```rust
pub struct ModelRequest {
    pub provider: String,   // "anthropic" / "openai" / "fake"
    pub model: String,
    pub options: ModelRequestOptions,
}

pub struct ModelRequestOptions {
    pub openai_responses: OpenAiResponsesOptions,  // 混在公共 options 里
    // ...
}
```

调用方可以构造 `provider: "anthropic"` + `openai_responses` 的混搭请求，没有类型层约束。

### `ModelInputContent::RawResponsesItem` 仍暴露在正常路径

```rust
pub enum ModelInputContent {
    Text(String),
    RawResponsesItem { value: serde_json::Value },  // 任意 provider JSON 逃生口
    // ...
}
```

### `ModelClientFactory::client` 有 unknown fallback

```rust
other => ModelProvider::Fake(FakeModelClient {
    provider: other.to_string(),
    model: config.model,
}),
```

### `MAX_TOOL_LOOP_ITERATIONS = 8`，计划要求 64

`nano-runtime/src/supervisor/turn_worker.rs:25` 当前值 `8`，计划目标 `64`。同时缺少 `MAX_CAPABILITY_CALLS_PER_TURN = 256` 和 `MAX_FAILED_CAPABILITY_CALLS_PER_TURN = 64` 两个新常量。

---

## 每个 Step 的真实落地难度

### Step 2 - 禁止 unknown provider fallback
**难度**：🟢 容易  
`nano-model/src/lib.rs` `ModelClientFactory::client` 里的 `other => ModelProvider::Fake(...)` 改成返回 `Err(ModelError::UnknownProvider(other))`。  
**注意**：先做 GitNexus upstream impact，确认调用方如何处理配置错误。

---

### Step 3 - 拆清 `ModelRequest` 为 typed enum
**难度**：🔴 硬  

**目标形态**：
```rust
pub enum ModelRequest {
    OpenAiResponses(OpenAiResponsesTurnRequest),
    AnthropicMessages(AnthropicMessagesTurnRequest),
    Fake(FakeModelRequest),
}
```

**核心阻力**：
- `nano-runtime/src/model_context.rs` 构造请求时 provider 是运行时字符串，改成 enum 后需要在构造时就确定 variant。
- `ModelProvider::start_stream` 的入参 `ModelRequest` 要变，或者 dispatch 机制需要从 enum variant 推断目标 client。
- `OpenAiResponsesOptions` 只能进 `OpenAiResponses` variant，两个 variant 字段集合不同，中间状态会编译不过。
- **影响链**：`model_context.rs` → `PrepareModelStep` → `turn_worker.rs` → `ModelProvider` dispatch。

---

### Step 4 - 移除正常路径 `RawResponsesItem`
**难度**：🟡 中等  
**前置**：先补 input replay golden（reasoning item replay、function call output pair），再删逃生口。  
**风险**：replay 测试断裂。缓解方式：先让 golden 覆盖所有用到 `RawResponsesItem` 的路径，再删。

---

### Step 5 - 统一 `ModelEvent` 为真正 lifecycle
**难度**：🔴 最难（整个 001 最大 breaking change）  

**核心阻力**：

1. **Anthropic 从零建 block lifecycle**  
   当前 `nano-model/src/anthropic/sse.rs` 直接把 `content_block_delta.thinking` 投成 `ReasoningDelta(text)`，block index 被丢弃。重建需要把 index 变成 stable_id，处理 thinking block + text block 交错。

2. **OpenAI assembler 内部 `ProtocolStreamEvent` 和公共 `ModelEvent` 的映射层没打通**  
   `ProtocolStreamEvent::ItemStarted/ItemDelta/ItemCompleted` 是 assembler 内部 IR，并未直接产出公共 `ModelEvent`，还有一层投影要做。

3. **`ToolCallArgsDelta` → `ItemDelta` 迁移需要重写 runtime tool loop 状态机**  
   `nano-runtime/src/kernel.rs` 里的 `PendingModelToolCall` accumulator（拼接 `ToolCallArgsDelta`）如果移入 `nano-model`，runtime 就无法做实时 `ShellCommand` item streaming。这个 trade-off **需要明确决策**。

4. **`events_to_response()` 聚合函数依赖旧形态**，需要完全重写：
   ```rust
   // 当前 nano-model/src/lib.rs:537
   ModelEvent::ReasoningDelta(delta) => reasoning.push(delta),
   ModelEvent::AgentMessageDelta(delta) => text.push_str(&delta),
   ModelEvent::ToolCallArgsDelta { .. } => {}
   ```

5. **Fake provider 和所有相关测试全部用旧事件格式**，需要同步更新。

**建议分阶段**：先统一 OpenAI assembler 输出到新 `ModelEvent`，再做 Anthropic block lifecycle，最后改 runtime projection。

---

### Step 6 - 明确诊断路径，`ProviderExchange` 移出正常流
**难度**：🟡 中等  

**核心阻力**：`ModelStream` trait 需改，persistence 触发时机要重设计——不再是"收到 `ProviderExchange` 事件时存"，而是"turn 结束时 assembler 交出 exchange"。

**两个选项**：
- **选项 A（推荐）**：从 `ModelEvent` enum 删除，改成 side-channel——在 `ModelStream` trait 加 `take_exchange() -> Option<ModelProviderExchange>`，或在 `start_stream` 返回时额外携带 exchange handle。
- **选项 B**：保留在 stream 但用独立 wrapper，runtime 强制把它当 diagnostic-only，禁止参与产品投影。

---

### Step 7 - 补 golden coverage
**难度**：🟡 中等  

**优先覆盖**（`accepted-field-regression-map.md` 中标记的 cases）：
- `stream_basic`
- `stream_function_call`
- `input_previous_output_items_roundtrip`
- `input_function_call_output_pair`
- `input_reasoning_item_replay`
- `tool_choice_required`
- `include_reasoning_encrypted`

**已知痛点**：`field_matrix.rs` 测试的路径发现机制依赖固定目录扫描，需要先确认 `docs/reference/` 下的 golden 文件路径机制是否正常。

---

### Step 8 - 真实配置 smoke
**难度**：🟢 容易  
`~/.codex` 真实配置已存在（Wellau proxy）。HTTP Responses baseline / streaming text / function call。

### Step 9 - 文档回写
**难度**：🟢 容易  
只更新 `docs/phase2/001/plan.md`、`gaps.md`、`architecture.md`、`CONTEXT.md`。

---

## `nano-capability` 新 crate
**难度**：🟡 中等  

**依赖关系**：
- `nano-capability` 不依赖 `nano-model`（只定义契约）。
- `nano-runtime` 同时依赖 `nano-capability`（执行）和 `nano-model`（接收 `ModelToolUse`）。
- `nano-tools` 的 `ShellInput/ShellOutput` 与 `nano-capability` 的 `ShellCall/ApplyPatchCall` 的关系需要明确：复用、替换还是桥接？

**001 范围内只需要**：
```rust
pub enum CapabilityCall {
    Shell(ShellCall),
    ApplyPatch(ApplyPatchCall),
    SpawnSubThread(SpawnSubThreadCall),
    AwaitSubThread(AwaitSubThreadCall),
}
```
+ `CapabilityResult`、`CapabilityError`、`CapabilityCallId`（opaque）。

---

## `ProviderSpecificRecord` + 4 张新表
**难度**：🔴 最重量级  

**关键设计矛盾**：record 本体要求"不可变"，但创建是**两阶段的**：
1. `nano-model` 在 stream 组装时写 provider 字段（`model_item/call_id/tool_name`等）。
2. Runtime 在拿到后补写归属字段（`thread_id/turn_id/record_seq/created_at_ms`）并 materialize 到数据库。

**调和方案**：`nano-model` 先创建 `PendingProviderSpecificRecord`（只含 provider 字段），runtime 补全归属字段后一次性写库。但这意味着 `ModelEvent` 或 side-channel 需要携带这个 pending record——与"normal `ModelEvent` 不携带 `ProviderSpecificRef`"的约束有张力，需要明确。

**4 张能力管线表**（`gaps.md §5.2` 已定）：
1. `capability_calls`
2. `provider_call_links`（主键是 `capability_call_id`，不需要单独 link id）
3. `provider_call_link_specific_refs`（sub-table，禁止 JSON array 存 specific_refs）
4. `capability_results`

**3 张 specific record 表**：
1. `provider_specific_records`（不可变本体）
2. `provider_specific_product_links`（append-only）
3. `provider_specific_diagnostic_links`（append-only）

---

## 隐含假设 & 落地时会发现不成立的地方

| 假设 | 实际问题 |
|---|---|
| runtime continuity ref 选择只读 `ProviderSpecificRecordMeta` | `ThreadActor` 里完全没有 per-thread hidden provider state index，需要全新建立 |
| `CapabilityResult` 回灌 provider 通过 `ProviderCallLink` 找信息 | 当前 result encoder 从 `ItemPayload` 反推，新路径需要 encoder 知道 provider-specific 格式细节（parallel tool call、output 字段格式、call_id 要求等） |
| Step 1-9 是顺序独立的 | Step 3（typed request）/ Step 4（remove RawResponsesItem）/ Step 5（ModelEvent lifecycle）高度耦合，分开做会有中间状态编译不过 |

---

## 推荐执行顺序

```
Step 2  -> 禁止 unknown fallback（独立，1行改动）
Step 6  -> ProviderExchange 移出正常流（为 ProviderSpecificRecord 打基础）
Step 4  -> 移除 RawResponsesItem（先补 golden，再删逃生口）
Step 3  -> typed ModelRequest（依赖 Step 4）
Step 5  -> 统一 ModelEvent lifecycle（最后做，此时其他基础已在）
nano-capability  -> Step 3/5 完成后并行推进
ProviderSpecificRecord  -> Step 6 完成后并行推进
Step 7  -> golden coverage（Step 5 后补齐）
Step 8  -> 真实 smoke
Step 9  -> 文档回写
```

---

## 需要在实现前明确的决策点

1. **`ToolCallArgsDelta` → `ItemDelta` 迁移**：accumulator 移入 `nano-model` 后，runtime 如何保留实时 `ShellCommand` item streaming？
2. **`ProviderExchange` side-channel 方案**：选 A（改 `ModelStream` trait 加 `take_exchange()`）还是选 B（保留但 runtime 强制 diagnostic-only）？
3. **`nano-tools` vs `nano-capability` 关系**：`ShellInput/ShellOutput` 是继续作为 `nano-tools` 内部类型，还是迁移到 `nano-capability`？
4. **`PendingProviderSpecificRecord` 两阶段 materialize 机制**：在 `ModelEvent` 里携带 pending record（side payload），还是通过 side-channel 返回？

---

## 验收标准（来自 `plan.md §6`）

- `cargo check --workspace` 通过。
- provider request 不能混用不同 provider/dialect options。
- unknown provider 不 fallback。
- runtime 不识别 OpenAI / Anthropic 原生 event name。
- 正常 `ModelEvent` delta 都有 item / block ref。
- raw events 只进入诊断路径。
- Responses accepted cases 至少有 projector / assembler / replay golden 覆盖。
- 真实配置 smoke 有记录。
