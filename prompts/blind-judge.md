---
id: blind-judge
description: Default prompt handed to the Blind Holdout Judge agent inside /workspace/spec (overridable by judge.promptTemplate in the spec repo's .local-loop.yaml).
variables:
  - PROMPT_FILE
  - MCP_NAME
  - TARGET
  - APP_URL
  - ATTEMPT
  - PREVIOUS_HINTS
outputSchema:
  type: object
  properties:
    satisfaction:
      type: number
      minimum: 0
      maximum: 1
    hints:
      type: array
      items:
        type: string
  required:
    - satisfaction
    - hints
  additionalProperties: false
---

Follow `{{PROMPT_FILE}}` using the `{{MCP_NAME}}` browser MCP tools.

- Target scenarios to evaluate: {{TARGET}}
- Live application `app_url`: {{APP_URL}}
- Current `attempt`: {{ATTEMPT}}
- Previously returned `previous_hints`: {{PREVIOUS_HINTS}}
