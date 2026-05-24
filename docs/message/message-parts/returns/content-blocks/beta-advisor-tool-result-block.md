# BetaAdvisorToolResultBlock

    - `BetaAdvisorToolResultBlock = object { content, tool_use_id, type }`

      - `content: BetaAdvisorToolResultError or BetaAdvisorResultBlock or BetaAdvisorRedactedResultBlock`

        - `BetaAdvisorToolResultError = object { error_code, type }`

          - `error_code: "max_uses_exceeded" or "prompt_too_long" or "too_many_requests" or 3 more`

            - `"max_uses_exceeded"`

            - `"prompt_too_long"`

            - `"too_many_requests"`

            - `"overloaded"`

            - `"unavailable"`

            - `"execution_time_exceeded"`

          - `type: "advisor_tool_result_error"`

            - `"advisor_tool_result_error"`

        - `BetaAdvisorResultBlock = object { text, type }`

          - `text: string`

          - `type: "advisor_result"`

            - `"advisor_result"`

        - `BetaAdvisorRedactedResultBlock = object { encrypted_content, type }`

          - `encrypted_content: string`

            Opaque blob containing the advisor's output. Round-trip verbatim; do not inspect or modify.

          - `type: "advisor_redacted_result"`

            - `"advisor_redacted_result"`

      - `tool_use_id: string`

      - `type: "advisor_tool_result"`

        - `"advisor_tool_result"`
