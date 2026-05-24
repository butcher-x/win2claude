# container: optional BetaContainerParams or string

- `container: optional BetaContainerParams or string`

  Container identifier for reuse across requests.

  - `BetaContainerParams = object { id, skills }`

    Container parameters with skills to be loaded.

    - `id: optional string`

      Container id

    - `skills: optional array of BetaSkillParams`

      List of skills to load in the container

      - `skill_id: string`

        Skill ID

      - `type: "anthropic" or "custom"`

        Type of skill - either 'anthropic' (built-in) or 'custom' (user-defined)

        - `"anthropic"`

        - `"custom"`

      - `version: optional string`

        Skill version or 'latest' for most recent version

  - `UnionMember1 = string`
