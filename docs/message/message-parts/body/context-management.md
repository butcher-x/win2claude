# context_management: optional BetaContextManagementConfig

- `context_management: optional BetaContextManagementConfig`

  Context management configuration.

  This allows you to control how Claude manages context across multiple requests, such as whether to clear function results or not.

  - `edits: optional array of BetaClearToolUses20250919Edit or BetaClearThinking20251015Edit or BetaCompact20260112Edit`

    List of context management edits to apply

    - `BetaClearToolUses20250919Edit = object { type, clear_at_least, clear_tool_inputs, 3 more }`

      - `type: "clear_tool_uses_20250919"`

        - `"clear_tool_uses_20250919"`

      - `clear_at_least: optional BetaInputTokensClearAtLeast`

        Minimum number of tokens that must be cleared when triggered. Context will only be modified if at least this many tokens can be removed.

        - `type: "input_tokens"`

          - `"input_tokens"`

        - `value: number`

      - `clear_tool_inputs: optional boolean or array of string`

        Whether to clear all tool inputs (bool) or specific tool inputs to clear (list)

        - `UnionMember0 = boolean`

        - `UnionMember1 = array of string`

      - `exclude_tools: optional array of string`

        Tool names whose uses are preserved from clearing

      - `keep: optional BetaToolUsesKeep`

        Number of tool uses to retain in the conversation

        - `type: "tool_uses"`

          - `"tool_uses"`

        - `value: number`

      - `trigger: optional BetaInputTokensTrigger or BetaToolUsesTrigger`

        Condition that triggers the context management strategy

        - `BetaInputTokensTrigger = object { type, value }`

          - `type: "input_tokens"`

            - `"input_tokens"`

          - `value: number`

        - `BetaToolUsesTrigger = object { type, value }`

          - `type: "tool_uses"`

            - `"tool_uses"`

          - `value: number`

    - `BetaClearThinking20251015Edit = object { type, keep }`

      - `type: "clear_thinking_20251015"`

        - `"clear_thinking_20251015"`

      - `keep: optional BetaThinkingTurns or BetaAllThinkingTurns or "all"`

        Number of most recent assistant turns to keep thinking blocks for. Older turns will have their thinking blocks removed.

        - `BetaThinkingTurns = object { type, value }`

          - `type: "thinking_turns"`

            - `"thinking_turns"`

          - `value: number`

        - `BetaAllThinkingTurns = object { type }`

          - `type: "all"`

            - `"all"`

        - `UnionMember2 = "all"`

          - `"all"`

    - `BetaCompact20260112Edit = object { type, instructions, pause_after_compaction, trigger }`

      Automatically compact older context when reaching the configured trigger threshold.

      - `type: "compact_20260112"`

        - `"compact_20260112"`

      - `instructions: optional string`

        Additional instructions for summarization.

      - `pause_after_compaction: optional boolean`

        Whether to pause after compaction and return the compaction block to the user.

      - `trigger: optional BetaInputTokensTrigger`

        When to trigger compaction. Defaults to 150000 input tokens.

        - `type: "input_tokens"`

          - `"input_tokens"`

        - `value: number`
