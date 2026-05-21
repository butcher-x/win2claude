# BetaAdvisorToolResultBlockParam

      - `BetaAdvisorToolResultBlockParam = object { content, tool_use_id, type, cache_control }`

        - `content: BetaAdvisorToolResultErrorParam or BetaAdvisorResultBlockParam or BetaAdvisorRedactedResultBlockParam`

          - `BetaAdvisorToolResultErrorParam = object { error_code, type }`

            - `error_code: "max_uses_exceeded" or "prompt_too_long" or "too_many_requests" or 3 more`

              - `"max_uses_exceeded"`

              - `"prompt_too_long"`

              - `"too_many_requests"`

              - `"overloaded"`

              - `"unavailable"`

              - `"execution_time_exceeded"`

            - `type: "advisor_tool_result_error"`

              - `"advisor_tool_result_error"`

          - `BetaAdvisorResultBlockParam = object { text, type }`

            - `text: string`

            - `type: "advisor_result"`

              - `"advisor_result"`

          - `BetaAdvisorRedactedResultBlockParam = object { encrypted_content, type }`

            - `encrypted_content: string`

              Opaque blob produced by a prior response; must be round-tripped verbatim.

            - `type: "advisor_redacted_result"`

              - `"advisor_redacted_result"`

        - `tool_use_id: string`

        - `type: "advisor_tool_result"`

          - `"advisor_tool_result"`

        - `cache_control: optional BetaCacheControlEphemeral`

          Create a cache control breakpoint at this content block.

          - `type: "ephemeral"`

            - `"ephemeral"`

          - `ttl: optional "5m" or "1h"`

            The time-to-live for the cache control breakpoint.

            This may be one the following values:

            - `5m`: 5 minutes
            - `1h`: 1 hour

            Defaults to `5m`.

            - `"5m"`

            - `"1h"`
