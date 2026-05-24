# messages: array of BetaMessageParam

- `messages: array of BetaMessageParam`

  Input messages.

  Our models are trained to operate on alternating `user` and `assistant` conversational turns. When creating a new `Message`, you specify the prior conversational turns with the `messages` parameter, and the model then generates the next `Message` in the conversation. Consecutive `user` or `assistant` turns in your request will be combined into a single turn.

  Each input message must be an object with a `role` and `content`. You can specify a single `user`-role message, or you can include multiple `user` and `assistant` messages.

  If the final message uses the `assistant` role, the response content will continue immediately from the content in that message. This can be used to constrain part of the model's response.

  Example with a single `user` message:

  ```json
  [{"role": "user", "content": "Hello, Claude"}]
  ```

  Example with multiple conversational turns:

  ```json
  [
    {"role": "user", "content": "Hello there."},
    {"role": "assistant", "content": "Hi, I'm Claude. How can I help you?"},
    {"role": "user", "content": "Can you explain LLMs in plain English?"},
  ]
  ```

  Example with a partially-filled response from Claude:

  ```json
  [
    {"role": "user", "content": "What's the Greek name for Sun? (A) Sol (B) Helios (C) Sun"},
    {"role": "assistant", "content": "The best answer is ("},
  ]
  ```

  Each input message `content` may be either a single `string` or an array of content blocks, where each block has a specific `type`. Using a `string` for `content` is shorthand for an array of one content block of type `"text"`. The following input messages are equivalent:

  ```json
  {"role": "user", "content": "Hello, Claude"}
  ```

  ```json
  {"role": "user", "content": [{"type": "text", "text": "Hello, Claude"}]}
  ```

  See [input examples](https://docs.claude.com/en/api/messages-examples).

  Note that if you want to include a [system prompt](https://docs.claude.com/en/docs/system-prompts), you can use the top-level `system` parameter — there is no `"system"` role for input messages in the Messages API.

  There is a limit of 100,000 messages in a single request.

  - `content: string or array of BetaContentBlockParam`

    - `UnionMember0 = string`

    - `UnionMember1 = array of BetaContentBlockParam`

  - Content block variants are split into dedicated files:

    - [BetaTextBlockParam](messages-content-blocks/beta-text-block-param.md)
    - [BetaImageBlockParam](messages-content-blocks/beta-image-block-param.md)
    - [BetaRequestDocumentBlock](messages-content-blocks/beta-request-document-block.md)
    - [BetaSearchResultBlockParam](messages-content-blocks/beta-search-result-block-param.md)
    - [BetaThinkingBlockParam](messages-content-blocks/beta-thinking-block-param.md)
    - [BetaRedactedThinkingBlockParam](messages-content-blocks/beta-redacted-thinking-block-param.md)
    - [BetaToolUseBlockParam](messages-content-blocks/beta-tool-use-block-param.md)
    - [BetaToolResultBlockParam](messages-content-blocks/beta-tool-result-block-param.md)
    - [BetaServerToolUseBlockParam](messages-content-blocks/beta-server-tool-use-block-param.md)
    - [BetaWebSearchToolResultBlockParam](messages-content-blocks/beta-web-search-tool-result-block-param.md)
    - [BetaWebFetchToolResultBlockParam](messages-content-blocks/beta-web-fetch-tool-result-block-param.md)
    - [BetaAdvisorToolResultBlockParam](messages-content-blocks/beta-advisor-tool-result-block-param.md)
    - [BetaCodeExecutionToolResultBlockParam](messages-content-blocks/beta-code-execution-tool-result-block-param.md)
    - [BetaBashCodeExecutionToolResultBlockParam](messages-content-blocks/beta-bash-code-execution-tool-result-block-param.md)
    - [BetaTextEditorCodeExecutionToolResultBlockParam](messages-content-blocks/beta-text-editor-code-execution-tool-result-block-param.md)
    - [BetaToolSearchToolResultBlockParam](messages-content-blocks/beta-tool-search-tool-result-block-param.md)
    - [BetaMCPToolUseBlockParam](messages-content-blocks/beta-mcp-tool-use-block-param.md)
    - [BetaRequestMCPToolResultBlockParam](messages-content-blocks/beta-request-mcp-tool-result-block-param.md)
    - [BetaContainerUploadBlockParam](messages-content-blocks/beta-container-upload-block-param.md)
    - [BetaCompactionBlockParam](messages-content-blocks/beta-compaction-block-param.md)

  - `role: "user" or "assistant"`

    - `"user"`

    - `"assistant"`
