# output_config: optional BetaOutputConfig

- `output_config: optional BetaOutputConfig`

  Configuration options for the model's output, such as the output format.

  - `effort: optional "low" or "medium" or "high" or 2 more`

    All possible effort levels.

    - `"low"`

    - `"medium"`

    - `"high"`

    - `"xhigh"`

    - `"max"`

  - `format: optional BetaJSONOutputFormat`

    A schema to specify Claude's output format in responses. See [structured outputs](https://platform.claude.com/docs/en/build-with-claude/structured-outputs)

    - `schema: map[unknown]`

      The JSON schema of the format

    - `type: "json_schema"`

      - `"json_schema"`

  - `task_budget: optional BetaTokenTaskBudget`

    User-configurable total token budget across contexts.

    - `total: number`

      Total token budget across all contexts in the session.

    - `type: "tokens"`

      The budget type. Currently only 'tokens' is supported.

      - `"tokens"`

    - `remaining: optional number`

      Remaining tokens in the budget. Use this to track usage across contexts when implementing compaction client-side. Defaults to total if not provided.
