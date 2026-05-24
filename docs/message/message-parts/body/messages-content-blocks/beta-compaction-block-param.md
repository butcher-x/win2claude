# BetaCompactionBlockParam

      - `BetaCompactionBlockParam = object { content, type, cache_control, encrypted_content }`

        A compaction block containing summary of previous context.

        Users should round-trip these blocks from responses to subsequent requests
        to maintain context across compaction boundaries.

        When content is None, the block represents a failed compaction. The server
        treats these as no-ops. Empty string content is not allowed.

        - `content: string`

          Summary of previously compacted content, or null if compaction failed

        - `type: "compaction"`

          - `"compaction"`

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

        - `encrypted_content: optional string`

          Opaque metadata from prior compaction, to be round-tripped verbatim
