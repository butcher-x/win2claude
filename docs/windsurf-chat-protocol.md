# Windsurf Chat Protocol Notes

Evidence: archived mitm capture `docs/captures/windsurf-full-20260520-1243/windsurf-full-20260520-1243.mitm`, decoded in `docs/captures/windsurf-full-20260520-1243/decoded/` with `docs/captures/windsurf-full-20260520-1243/extract_windsurf_mitm.py`. Inline image mapping is additionally confirmed by `docs/captures/windsurf-image-20260520-2138/decoded/0019.GetChatMessage.request.decode.txt`.

This document describes the upstream Windsurf chat protocol observed from the real IDE UI. It is not the same surface as the local language-server path documented in `cascade-field-map.md`.

Field constants used by code live in `src/protocol/windsurf/schema.js`. Names with `OBSERVED_` are capture-backed shapes whose exact upstream semantic name is still not confirmed.

## Transport

- Host: `server.self-serve.windsurf.com`.
- Chat RPC: `POST /exa.api_server_pb.ApiServerService/GetChatMessage`.
- Content type: `application/connect+proto`.
- Client: `connect-go/1.18.1`.
- Headers observed on chat:
  - `Connect-Protocol-Version: 1`
  - `Connect-Content-Encoding: gzip`
  - `Connect-Accept-Encoding: gzip`
  - `Accept-Encoding: identity`
- Body framing is Connect streaming envelope:
  - 1 byte flags
  - 4 byte big-endian frame length
  - frame payload
- Chat requests use one compressed protobuf frame.
- Chat responses are streamed as many compressed protobuf frames plus a final trailer frame. In this capture normal message frames used flag `1`; the terminal trailer used flag `3` with payload `{}`.

## Chat Call Sequence

Typical user send:

1. `GetUserJwt` returns a JWT in response field `1`.
2. `GetModelStatuses` and `CheckUserMessageRateLimit` run before the model call.
3. `GetChatMessage` sends the full prompt, full history, tool catalog, generation options, session ids, and model.
4. The `GetChatMessage` response streams assistant thinking, text, tool calls, metadata, and final stats.
5. The client records local telemetry through `RecordCortexTrajectoryStep`, `RecordCortexGeneratorMetadata`, `RecordCortexExecutionMetadata`, `RecordTrajectorySegmentAnalytics`, etc. These responses were empty success bodies in the capture.

For a reverse proxy, the minimum intercept surface is usually `GetChatMessage`. The rate-limit/status/auth/telemetry calls can be passed through or stubbed if the UI no longer depends on upstream Windsurf state.

## Shared Metadata Message

Most authenticated RPCs carry the same top-level field `1` metadata:

| Path | Code constant | Meaning |
| --- | --- | --- |
| `1.1` | `WIND_SHARED_METADATA_FIELDS.CLIENT_NAME` | client name, `windsurf` |
| `1.2` | `WIND_SHARED_METADATA_FIELDS.APP_VERSION` | Windsurf app version, observed `1.48.2` |
| `1.3` | `WIND_SHARED_METADATA_FIELDS.API_KEY` | account/API token marker |
| `1.4` | `WIND_SHARED_METADATA_FIELDS.LOCALE` | locale |
| `1.5` | `WIND_SHARED_METADATA_FIELDS.OS_JSON` | OS JSON |
| `1.7` | `WIND_SHARED_METADATA_FIELDS.IDE_VERSION` | extension/language-server version, observed `2.3.9` |
| `1.8` | `WIND_SHARED_METADATA_FIELDS.HARDWARE_JSON` | hardware JSON |
| `1.12` | `WIND_SHARED_METADATA_FIELDS.PRODUCT` | client name duplicate |
| `1.16` | `WIND_SHARED_METADATA_FIELDS.TIMESTAMP` | request timestamp |
| `1.20` | `WIND_SHARED_METADATA_FIELDS.USER_ID` | user id |
| `1.21` | `WIND_SHARED_METADATA_FIELDS.JWT` | JWT |
| `1.27` | `WIND_SHARED_METADATA_FIELDS.REQUEST_HASH` | request/session hash |
| `1.30` | `WIND_SHARED_METADATA_FIELDS.CAPABILITIES` | capability bytes |
| `1.31` | `WIND_SHARED_METADATA_FIELDS.SIGNATURE` | long request signature/hash |
| `1.32` | `WIND_SHARED_METADATA_FIELDS.API_KEY_DUPLICATE` | account/API token marker duplicate |

For synthetic chat, preserve pass-through metadata when intercepting. For a fully fake server, the UI mostly needs the shape and stable ids, not the exact opaque hashes.

## `CheckUserMessageRateLimit`

Request:

| Path | Code constant | Meaning |
| --- | --- | --- |
| `1` | `WIND_GET_CHAT_REQUEST_FIELDS.SHARED_METADATA` | shared metadata |
| `3` | not part of `GetChatMessage`; auth client request field | requested model uid, e.g. `claude-opus-4-7-high` |

Response in the capture:

| Path | Meaning |
| --- | --- |
| `1` | allowed flag/status, observed `1` |
| `3` | remaining/limit-like int, observed max uint64 |
| `4` | remaining/limit-like int, observed max uint64 |

## Model Catalog And Availability

win2claude 现在显式区分两种模型列表：

- 静态支持列表：`src/protocol/windsurf/model-catalog.js`。这是代理知道如何翻译的模型名和 Windsurf UID 映射，暴露在 `/v1/models`。
- 账号可用列表：Windsurf 账号 probe 返回的原始 UID。dashboard 通过 `/dashboard/api/models` 聚合展示。

`/v1/models` 不是余额/权限检查结果。它只说明代理支持这个映射。实际请求仍可能因为账号层级、每日额度、模型冷却或上游限流失败。

`GetUserStatus` 的 JSON 响应里，`userStatus.cascadeModelConfigData.clientModelConfigs[].modelUid` 是当前账号暴露出的模型 UID 来源之一。`GetModelStatuses` 的 protobuf 响应也可能包含模型 UID。win2claude 会把二者都保存在账号 capabilities 中：

| Account capabilities field | Meaning |
| --- | --- |
| `models` | 兼容旧字段；优先使用 `GetUserStatus` UID，否则使用 `GetModelStatuses` UID |
| `raw_model_uids` | 两个来源合并后的原始 UID 去重列表 |
| `get_user_status_model_uids` | `GetUserStatus` 原始 UID |
| `get_model_statuses_model_uids` | `GetModelStatuses` 原始 UID |

这些 UID 是 dashboard 诊断数据，不会让未知 `claude-*` 自动通过。Claude family name 仍必须命中静态 catalog 或 alias；只有确认是 Windsurf UID 的值才允许直通。

## `GetChatMessage` Request

Top-level fields observed:

| Path | Code constant | Meaning |
| --- | --- | --- |
| `1` | `WIND_GET_CHAT_REQUEST_FIELDS.SHARED_METADATA` | shared metadata |
| `2` | `WIND_GET_CHAT_REQUEST_FIELDS.SYSTEM_PROMPT` | rendered system/developer prompt text |
| `3` | `WIND_GET_CHAT_REQUEST_FIELDS.HISTORY_ITEM` | repeated conversation/history item |
| `7` | `WIND_GET_CHAT_REQUEST_FIELDS.CHAT_MODE` | planner/chat mode, observed `5` |
| `8` | `WIND_GET_CHAT_REQUEST_FIELDS.GENERATION_OPTIONS` | generation options |
| `9` | `WIND_GET_CHAT_REQUEST_FIELDS.EXPERIMENT_CONFIG` | experiment/config flags |
| `10` | `WIND_GET_CHAT_REQUEST_FIELDS.TOOL_DECLARATION` | repeated tool declaration |
| `12` | `WIND_GET_CHAT_REQUEST_FIELDS.MODE_SELECTION` | mode selection, observed `{ 1: "auto" }` |
| `13` | `WIND_GET_CHAT_REQUEST_FIELDS.BOOLEAN_CONFIG` | boolean-ish config, observed `{ 1: 1 }` |
| `15` | `WIND_GET_CHAT_REQUEST_FIELDS.TRAJECTORY_METADATA` | trajectory/session summary ids and step type |
| `16` | `WIND_GET_CHAT_REQUEST_FIELDS.REQUEST_ID` | request/conversation uuid |
| `20` | `WIND_GET_CHAT_REQUEST_FIELDS.ENABLED_FLAG` | boolean-ish flag, observed `1` |
| `21` | `WIND_GET_CHAT_REQUEST_FIELDS.MODEL_UID` | model uid |
| `22` | `WIND_GET_CHAT_REQUEST_FIELDS.SESSION_ID` | cascade/session uuid |

### Model UID And Effort

Windsurf 把“模型 + 功率”编码在 field `21` 的 model uid 里，不是另发一个 `effort` JSON 字段。已在 Windsurf IDE 抓包和 `GetUserStatus` model catalog 中确认的 Opus 4.7 UID：

| UI/语义 | field `21` model uid |
| --- | --- |
| Opus 4.7 Medium | `claude-opus-4-7-medium` |
| Opus 4.7 Low | `claude-opus-4-7-low` |
| Opus 4.7 High | `claude-opus-4-7-high` |
| Opus 4.7 XHigh | `claude-opus-4-7-xhigh` |
| Opus 4.7 Max | `claude-opus-4-7-max` |
| Opus 4.7 Medium Thinking | `claude-opus-4-7-medium-thinking` |
| Opus 4.7 High Thinking | `claude-opus-4-7-high-thinking` |
| Opus 4.7 XHigh Thinking | `claude-opus-4-7-xhigh-thinking` |

Claude Code 的输入侧不是这样表达。Claude Code 会发送 `model: "claude-opus-4-7"`，并把功率放在 `body.output_config.effort`。代理需要消费这个字段，选择上表中的 UID，然后只把 UID 写进 Windsurf field `21`。`output_config` 本身不能转发给 Windsurf。

### System Prompt

Field `2` is a single large rendered prompt. It includes Cascade identity, communication style, tool-calling rules, code-change rules, command-safety rules, workflow instructions, memory system text, IDE metadata, and current workspace/user info. This is not a repeated role-message structure.

### History Items

Field `3` is repeated and carries the full conversation every turn. The client does not rely on server-side state for previous messages.

Observed role-like shapes:

| Shape | Meaning |
| --- | --- |
| `3 { 2: 1, 3: "<additional_metadata>...<user_request>...</user_request>", 4: N, 5: 1 }` | user turn |
| `3 { 1: "bot-...", 2: 2, 3: assistant_text, 4: N, 6: tool_call, 11: thinking, 12: thinking_signature, 18: "anthropic" }` | assistant turn |
| `3 { 2: 4, 3: tool_result_text, 4: N, 5: 1, 7: "toolu_...", 8 { 1: 1 } }` | tool result |
| `3: "<binary protobuf-ish bytes containing toolu id/name/args>"` | compact history item for a previous tool call or assistant/tool event |

Tool results are therefore history entries, not separate RPCs. A reverse proxy can reconstruct Codex history from all repeated `3` entries each time.

### User Images

Windsurf supports inline image blocks inside user history items. In the image capture, the user message was encoded as a normal field `3` history item with the text prompt in `3.3` and a nested repeated image message in `3.10`.

| Path | Code constant | Meaning |
| --- | --- | --- |
| `3.10.1` | `WIND_IMAGE_FIELDS.BASE64_DATA` | base64 image bytes as a string |
| `3.10.2` | `WIND_IMAGE_FIELDS.MEDIA_TYPE` | image media type, observed `image/png` |

The observed request text also included a metadata sentence similar to "The user has uploaded 1 images as part of this request which are displayed below." That sentence appears in `3.3` as part of the user request wrapper; the actual image payload is not in the text and is carried by `3.10`.

Confirmed mapping for Anthropic input:

```text
messages[].content[]:
  { type: "image", source: { type: "base64", media_type, data } }

GetChatMessage repeated history field 3:
  10 {
    1: data
    2: media_type
  }
```

Only base64 image sources are capture-backed here. Anthropic URL and file image sources still need separate captures before they should be accepted.

### Generation Options

Field `8` looked like:

| Path | Code constant | Observed meaning |
| --- | --- | --- |
| `8.1` | `WIND_GENERATION_OPTION_FIELDS.STREAM_ENABLED` | stream/enable flag |
| `8.2` | `WIND_GENERATION_OPTION_FIELDS.MAX_OUTPUT_TOKENS` | max output tokens, observed `64000` |
| `8.3` | `WIND_GENERATION_OPTION_FIELDS.OBSERVED_NUMERIC_SETTING` | numeric generation setting, observed `200` |
| `8.5` | `WIND_GENERATION_OPTION_FIELDS.OBSERVED_TEMPERATURE_LIKE_DOUBLE` | double, observed `0.4` |
| `8.6` | `WIND_GENERATION_OPTION_FIELDS.OBSERVED_TOP_P_LIKE_DOUBLE` | double, observed `0.4` |
| `8.7` | `WIND_GENERATION_OPTION_FIELDS.OBSERVED_TOP_K_LIKE` | numeric generation setting, observed `50` |
| `8.8` | `WIND_GENERATION_OPTION_FIELDS.OBSERVED_DOUBLE_ONE_A` | double, observed `1.0` |
| `8.9` | `WIND_GENERATION_OPTION_FIELDS.STOP_SEQUENCE` | repeated stop tokens: `<|user|>`, `<|bot|>`, `<|context_request|>`, `<|endoftext|>`, `<|end_of_turn|>` |
| `8.11` | `WIND_GENERATION_OPTION_FIELDS.OBSERVED_DOUBLE_ONE_B` | double, observed `1.0` |

Do not assume exact temperature/top-p/top-k mapping without more differential captures.

### Tools

Top-level repeated field `10` declares callable tools.

| Path | Code constant | Meaning |
| --- | --- | --- |
| `10.1` | `WIND_TOOL_DECLARATION_FIELDS.NAME` | tool name |
| `10.2` | `WIND_TOOL_DECLARATION_FIELDS.DESCRIPTION` | tool description/instructions |
| `10.3` | `WIND_TOOL_DECLARATION_FIELDS.INPUT_SCHEMA_JSON` | JSON schema string |
| `10.5` | `WIND_TOOL_DECLARATION_FIELDS.STREAM_ARGUMENT_FIELD` | special field marker for some tools, e.g. `CodeContent` for `write_to_file` |

Observed tool names include `browser_preview`, `code_search`, `command_status`, `edit`, `find_by_name`, `grep_search`, `list_dir`, `read_file`, `run_command`, `write_to_file`, `todo_list`, and several deployment/MCP/resource tools.

## `GetChatMessage` Response Stream

Each response frame is one protobuf message. Common top-level fields:

| Path | Code constant | Meaning |
| --- | --- | --- |
| `1` | `WIND_GET_CHAT_RESPONSE_FIELDS.BOT_ID` | bot message id string, often `bot-<uuid>` |
| `2` | `WIND_GET_CHAT_RESPONSE_FIELDS.TIMESTAMP` | timestamp `{ 1: seconds, 2: nanos }` |
| `3` | `WIND_GET_CHAT_RESPONSE_FIELDS.TEXT_DELTA` | assistant visible text delta |
| `4` | `WIND_GET_CHAT_RESPONSE_FIELDS.OBSERVED_DELTA_SIZE` | delta size/token-count-like value |
| `5` | `WIND_GET_CHAT_RESPONSE_FIELDS.FINISH_STATUS` | finish/status value on final metadata frames |
| `6` | `WIND_GET_CHAT_RESPONSE_FIELDS.TOOL_CALL_DELTA` | tool call delta |
| `7` | `WIND_GET_CHAT_RESPONSE_FIELDS.PROVIDER_METADATA` | upstream provider metadata and Anthropic-style usage buckets |
| `9` | `WIND_GET_CHAT_RESPONSE_FIELDS.THINKING_DELTA` | thinking delta |
| `10` | `WIND_GET_CHAT_RESPONSE_FIELDS.THINKING_SIGNATURE` | thinking signature / encrypted thinking artifact |
| `12` | `WIND_GET_CHAT_RESPONSE_FIELDS.OBSERVED_ORDERING_TIMESTAMP` | fixed64 ordering/timestamp-ish value |
| `17` | `WIND_GET_CHAT_RESPONSE_FIELDS.BOT_UUID` | bot uuid without `bot-` prefix |
| `21` | `WIND_GET_CHAT_RESPONSE_FIELDS.PROVIDER` | provider marker, observed `anthropic` |
| `28` | `WIND_GET_CHAT_RESPONSE_FIELDS.STATS_PANEL` | displayed stats panels, including response stats and token usage |

### Text

Visible assistant text is streamed through repeated response frames with field `3`. Concatenate field `3` values in order.

### Thinking

Thinking is streamed through field `9`. A later field `10` carries an opaque signed/encrypted thinking artifact, and field `21` identifies the provider.

### Tool Calls

Tool calls are streamed through field `6`. The payload itself is a small nested protobuf-like message:

| Nested path | Code constant | Meaning |
| --- | --- | --- |
| `6.1` | `WIND_TOOL_CALL_FIELDS.ID` | tool use id, e.g. `toolu_...` |
| `6.2` | `WIND_TOOL_CALL_FIELDS.NAME` | tool name |
| `6.3` | `WIND_TOOL_CALL_FIELDS.INPUT_JSON_DELTA` | JSON argument delta |

The decoder may render some field `6` payloads as strings with control characters because the nested protobuf bytes are also valid UTF-8. The initial chunk usually contains id and tool name, followed by one or more argument JSON chunks.

After a tool call, Windsurf executes the tool locally and the next `GetChatMessage` request includes the result as a repeated field `3` history item with role enum `2: 4`, text result in `3.3`, and tool id in `3.7`.

### Usage

Provider metadata appears in field `7` near the beginning and end of the stream. For Claude/Anthropic models the token fields match Windsurf's `ModelUsageStats` layout:

| Path | Code constant | Meaning |
| --- | --- | --- |
| `7.2` | `WIND_PROVIDER_METADATA_FIELDS.INPUT_TOKENS` | fresh input token count, mapped to Anthropic `usage.input_tokens` |
| `7.3` | `WIND_PROVIDER_METADATA_FIELDS.OUTPUT_TOKENS` | output token count, mapped to Anthropic `usage.output_tokens` |
| `7.4` | `WIND_PROVIDER_METADATA_FIELDS.CACHE_CREATION_INPUT_TOKENS` | cache write / cache creation input tokens, mapped to Anthropic `usage.cache_creation_input_tokens` |
| `7.5` | `WIND_PROVIDER_METADATA_FIELDS.CACHE_READ_INPUT_TOKENS` | cache read input tokens, mapped to Anthropic `usage.cache_read_input_tokens` |
| `7.7` | `WIND_PROVIDER_METADATA_FIELDS.PROVIDER_MESSAGE_ID` | provider message id, e.g. `msg_...` |
| `7.8` | `WIND_PROVIDER_METADATA_FIELDS.PROVIDER_HEADER` | provider headers like `Date` and `Request-Id` |
| `7.9` | `WIND_PROVIDER_METADATA_FIELDS.MODEL_UID` | model uid |

The important boundary is `7.5`: captures show it can be much larger than the visible assistant output because it is cached input read back into the model context. Mapping it to Anthropic `output_tokens` makes Claude Code think the response exceeded its output limit. Anthropic `usage.output_tokens` must use `7.3`; `7.5` belongs in `usage.cache_read_input_tokens`.

Field `28` repeats display-oriented stats panels. In observed Claude responses, the UI's displayed `input_tokens` corresponds to fresh input plus cache-write tokens (`7.2 + 7.4`), while `cached_input_tokens` corresponds to `7.5`. For the Anthropic Messages response, keep these as separate sibling buckets because the Messages API defines total input as `input_tokens + cache_creation_input_tokens + cache_read_input_tokens`.

Windsurf field `7.4` does not carry a per-request prompt-cache TTL split. `GetUserStatus` model catalog entries can advertise a model-level "Prompt Cache Retention" value such as `24h`, but that is static capability/billing metadata, not a `GetChatMessage` runtime countdown and not an Anthropic `ephemeral_5m`/`ephemeral_1h` split. Therefore win2claude reports the confirmed flat `cache_creation_input_tokens` count and leaves `usage.cache_creation.ephemeral_5m_input_tokens` / `ephemeral_1h_input_tokens` at zero unless a real split is present.

Field `28` is useful for UI fidelity but not necessary for model semantics.

## Other RPCs

| RPC | Role | Reverse-proxy handling |
| --- | --- | --- |
| `GetUserJwt` | returns JWT in response field `1` | pass through unless fully emulating auth |
| `GetUserStatus` | seat/subscription/status blob | pass through or replay/stub a valid status blob |
| `GetModelStatuses` | model availability | can pass through; empty response observed in this capture |
| `Ping` | keepalive | empty request, empty response |
| `RecordCortexTrajectoryStep` | records user/assistant/tool trajectory steps | response can be empty success |
| `RecordCortexGeneratorMetadata` | records rendered prompt/config/usage | response can be empty success |
| `RecordCortexExecutionMetadata` | telemetry | response can be empty success |
| `RecordTrajectorySegmentAnalytics` | telemetry | response can be empty success |

## Reverse Proxy Strategy To Codex

1. Intercept `GetChatMessage`.
2. Decode Connect envelopes, gzip payload, then protobuf fields.
3. Convert request:
   - `2` -> system/developer prompt.
   - repeated `3` -> messages and previous tool results.
   - repeated `10` -> tool schemas.
   - `8` -> best-effort generation settings.
   - `21` -> model routing hint.
4. Call Codex.
5. Encode response stream:
   - text deltas -> field `3`.
   - thinking deltas -> field `9` if available.
   - tool calls -> field `6` nested id/name/argument deltas.
   - metadata/usage -> field `7` and optional display stats in field `28`.
   - finish with a Connect trailer frame.
6. Let Windsurf execute local tools. On the next turn, parse field `3` role `2:4` tool-result history and continue.

This is the protocol shape that `win2claude` should implement for the Windsurf account-pool backend. The removed local editor/runtime route is not used by the current architecture.
