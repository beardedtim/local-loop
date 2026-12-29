---
id: epic-judge-feedback
description: Outer-loop remediation prompt sent to the resumed Epic Orchestrator when the Blind Judge returns satisfaction below passingScore.
variables:
  - EPIC_ID
  - BRANCH_NAME
  - OUTER_ATTEMPT
  - VERIFY_COMMAND
  - MAX_INNER_ITERATIONS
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

## Blind User-Satisfaction Judge Feedback (Outer Attempt {{OUTER_ATTEMPT}})

Read `/workspace/loop-input/judge-feedback.json`. After completing the tickets of epic `{{EPIC_ID}}`, a real user exercised the live running application in a browser and reported satisfaction below the passing threshold.

Use your registered subagents to close every user-reported gap cleanly:

1. **Triage & Refine**: Map every hint in `/workspace/loop-input/judge-feedback.json` to one or more concrete remediation slices and invoke `ticket-refiner` subagent(s) to plan the exact root-cause fixes against `.docs/*` and the epic specification.
2. **Implement**: Invoke `ticket-implementer` subagent(s) (using isolated branches or worktrees if fixing independent slices in parallel) to implement the fixes and behavioral tests, then integrate onto `{{BRANCH_NAME}}`.
3. **Verify & Parallel Review**: Confirm `{{VERIFY_COMMAND}}` passes and invoke {{ENABLED_REVIEWER_NAMES}} **in parallel** on the remediation diff (looping up to {{MAX_INNER_ITERATIONS}} rounds until all approve).

Leave a clean committed working tree on `{{BRANCH_NAME}}` and return `{ summary, completedTickets }` to hand the updated epic back to the Blind Judge.
