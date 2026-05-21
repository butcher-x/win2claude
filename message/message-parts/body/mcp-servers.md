# mcp_servers: optional array of BetaRequestMCPServerURLDefinition

- `mcp_servers: optional array of BetaRequestMCPServerURLDefinition`

  MCP servers to be utilized in this request

  - `name: string`

  - `type: "url"`

    - `"url"`

  - `url: string`

  - `authorization_token: optional string`

  - `tool_configuration: optional BetaRequestMCPServerToolConfiguration`

    - `allowed_tools: optional array of string`

    - `enabled: optional boolean`
