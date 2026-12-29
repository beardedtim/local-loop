---
id: epic-gate-retry
description: Follow-up prompt sent to the Epic Orchestrator when the host's deterministic verification gate fails before waking the Blind Judge.
variables:
  - BRANCH_NAME
  - GATE_COMMAND
  - GATE_OUTPUT
  - RETRY_INDEX
  - MAX_RETRIES
  - ENABLED_REVIEWER_NAMES
outputSchema:
  type: object
  properties:
    summary:
      type: string
    completedTickets:
      type: array
      items:
        type: string
  required:
    - summary
    - completedTickets
  additionalProperties: false
---

## Deterministic Host Verification Gate Failed (Retry {{RETRY_INDEX}}/{{MAX_RETRIES}})

The outer harness ran `{{GATE_COMMAND}}` on branch `{{BRANCH_NAME}}` before handing your epic to the Blind Judge, and it exited non-zero:

```text
{{GATE_OUTPUT}}
```

Dispatch your `ticket-implementer` subagent to fix every failure above, re-check with {{ENABLED_REVIEWER_NAMES}} in parallel, confirm `{{GATE_COMMAND}}` passes with a clean working tree on `{{BRANCH_NAME}}`, and return `{ summary, completedTickets }`.
