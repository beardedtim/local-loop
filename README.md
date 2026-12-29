# local-loop

Generic `sbx` + `agy` **Epic Orchestrator** implementing a zero-context-mixing airlock between any two disjoint project directories:

1. **`--app <app-dir>`** — the application repository (owns `<app-dir>/.local-loop.yaml` with `kind: app`, plus its own in-repo `.tickets/<epic>/`, `.specs/` product specs, and `.docs/`).
2. **`--spec <holdout-dir>`** — the separate **Blind Judge specification** repository (e.g. `tulant-scenarios`, owning `<holdout-dir>/.local-loop.yaml` with `kind: spec`, `JUDGE.md`, and holdout `scenarios/*.feature`).

> **Naming note:** `<app-dir>/.specs/` holds the application's own product specifications (visible to the Epic Orchestrator and its subagents), whereas `--spec` points to the separate **Blind Judge specification** folder (never mounted in the Epic Sandbox and mounted read-only only inside the Blind Judge Sandbox).

---

## Epic Subagent + Blind Judge Airlock Flow

For each epic in `<app-dir>/.tickets/<epic-slug>/` (`EPIC.md` + multiple `blocked_by`-ordered ticket markdown files):

```mermaid
flowchart TD
    Start["local-loop run (--app & --spec)"]:::cli --> EpicSbx

    subgraph EpicSbx["Persistent Epic Sandbox (sbx --clone app-dir; Blind Judge --spec folder unmounted)"]
        Coord["Epic Orchestrator (agy, persistent conversation_id)"]:::coord
        Refiner["ticket-refiner (read-only: app .docs/* + app .specs/*)"]:::refine
        Impl["ticket-implementer (isolated branch/worktree)"]:::impl
        AdvRev["adversarial-reviewer (fresh read-only: behavior & TESTING_GUIDELINES)"]:::review
        ArchRev["architecture-reviewer (fresh read-only: ARCHITECTURE, ADRs, GLOSSARY, CODING_GUIDELINES)"]:::review
        ReviewsOK{"Both reviewers approved?"}:::gate
        MoreWaves{"More ticket waves?"}:::gate

        Coord --> Refiner
        Refiner --> Impl
        Impl --> AdvRev
        Impl --> ArchRev
        AdvRev --> ReviewsOK
        ArchRev --> ReviewsOK
        ReviewsOK -- "No (blockingIssues)" --> Impl
        ReviewsOK -- "Yes (ticket status: done)" --> MoreWaves
        MoreWaves -- "Yes" --> Refiner
    end

    MoreWaves -- "No (export git bundle)" --> GateSbx

    subgraph GateSbx["Disposable Verify / Gate Sandbox (ll-gate-*, gateNetwork: balanced, no --spec mount)"]
        Gate{"gateCommand passes (e.g. task verify)?"}:::gate
    end

    Gate -- "No (failure report -> resume coordinator)" --> Coord
    Gate -- "Yes (same candidate bundle)" --> AppSbx

    subgraph AppSbx["Disposable Candidate App Sandbox (per outer attempt, no --spec mount)"]
        AppSrv["agent (non-root): --clone candidate-app, starts server & readyUrls, publishes port to host loopback"]:::appSrv
    end

    subgraph JudgeSbx["Disposable Blind Judge Sandbox (per outer attempt, no app code)"]
        JudgeAgent["agent (non-root): Blind Judge --spec mounted at /workspace/spec (:ro), locked network + published app port only, Playwright MCP"]:::judgeAgent
    end

    AppSrv -- "HTTP only (sbx port publish -> Judge local proxy)" --> JudgeAgent

    JudgeAgent --> Airlock["Host Airlock Redactor: verify verbatim @hint-* & strip to {satisfaction, hints}"]:::airlock
    Airlock --> Passed{"satisfaction >= passingScore?"}:::gate
    Passed -- "No (write ONLY judge-feedback.json & resume)" --> Coord
    Passed -- "Yes" --> Land["Mark EPIC.md status: done & land branch into app-dir"]:::done

    classDef cli fill:#1e3a5f,stroke:#60a5fa,stroke-width:2px,color:#f8fafc
    classDef coord fill:#312e81,stroke:#818cf8,stroke-width:2px,color:#f8fafc
    classDef refine fill:#134e4a,stroke:#2dd4bf,stroke-width:2px,color:#f0fdfa
    classDef impl fill:#065f46,stroke:#34d399,stroke-width:2px,color:#ecfdf5
    classDef review fill:#4c1d95,stroke:#a78bfa,stroke-width:2px,color:#f5f3ff
    classDef gate fill:#78350f,stroke:#fbbf24,stroke-width:2px,color:#fef3c7
    classDef appSrv fill:#7f1d1d,stroke:#f87171,stroke-width:2px,color:#fef2f2
    classDef judgeAgent fill:#881337,stroke:#fb7185,stroke-width:2px,color:#fff1f2
    classDef airlock fill:#164e63,stroke:#22d3ee,stroke-width:2px,color:#ecfeff
    classDef done fill:#14532d,stroke:#4ade80,stroke-width:2px,color:#f0fdf4

    style EpicSbx fill:#1e1b4b22,stroke:#818cf8,stroke-width:2px,stroke-dasharray:5 5
    style GateSbx fill:#78350f22,stroke:#fbbf24,stroke-width:2px,stroke-dasharray:5 5
    style AppSbx fill:#7f1d1d22,stroke:#f87171,stroke-width:2px,stroke-dasharray:5 5
    style JudgeSbx fill:#4c051922,stroke:#fb7185,stroke-width:2px,stroke-dasharray:5 5
```

---

## Reviewable Prompt Files (`prompts/`)

Every agent prompt, subagent system prompt, and output schema lives as a standalone YAML-frontmatter + Markdown file under [`prompts/`](./prompts/) (zero prompt prose in JavaScript):

- [`prompts/epic-orchestrator.md`](./prompts/epic-orchestrator.md) — Outer Attempt 1 Epic Orchestrator prompt & `outputSchema`.
- [`prompts/epic-gate-retry.md`](./prompts/epic-gate-retry.md) — Follow-up prompt when the host deterministic verification gate fails.
- [`prompts/epic-judge-feedback.md`](./prompts/epic-judge-feedback.md) — Outer Attempt `2..N` remediation prompt after Blind Judge feedback.
- [`prompts/blind-judge.md`](./prompts/blind-judge.md) — Default Blind Holdout Judge prompt & `{ satisfaction, hints }` `outputSchema`.
- Subagent definitions staged into `/workspace/loop-input/subagents/*.md` for `define_subagent`:
  - [`prompts/subagents/ticket-refiner.md`](./prompts/subagents/ticket-refiner.md)
  - [`prompts/subagents/ticket-implementer.md`](./prompts/subagents/ticket-implementer.md)
  - [`prompts/subagents/adversarial-reviewer.md`](./prompts/subagents/adversarial-reviewer.md)
  - [`prompts/subagents/architecture-reviewer.md`](./prompts/subagents/architecture-reviewer.md)

---

## 1. Install Globally & Prepare `sbx` Templates

Optionally symlink `local-loop` into `~/.local/bin` so you can run `local-loop` from anywhere:

```bash
ln -sf ~/Projects/local-loop/bin/local-loop ~/.local/bin/local-loop
```

Prepare the `sbx` templates for `agy`:

```bash
local-loop setup status
local-loop setup auth        # only needed if no *agy*:authed template exists yet
local-loop setup toolchain   # layers Node 24, pnpm, task, git, jq, chromium & @playwright/mcp
```

---

## 2. Project Configuration Files (`.local-loop.yaml`)

Each folder configures itself via `.local-loop.yaml` (or `.local-loop.yml`, `local-loop.yaml`, `local-loop.yml`) parsed with [`yaml`](https://www.npmjs.com/package/yaml):

- **Application folder (`<app-dir>/.local-loop.yaml`)** — see [`examples/app.local-loop.yaml`](./examples/app.local-loop.yaml):
  - `tickets` — `{ dir: ".tickets", specsDir: ".specs", ignoreDirs: ["templates"] }`
  - `sandbox` — `template`, `bootstrapCommand`, `refinerNetwork`, `coderNetwork`, `gateNetwork`, `judgeServerNetwork`, `env`
  - `refiner` — `contextFiles` (defaults to `.docs/` layout), `instructions`
  - `innerLoop` — `maxIterations`, `coderVerifyCommand`, `gateCommand`, `gateSandbox` (default `true`: runs `gateCommand` in a separate disposable `ll-gate-*` sandbox with `gateNetwork`), and `reviewers.{adversarial, architecture}`
  - `server` — `mode` (`judge-sbx` | `host`), `url`, `setupCommand`, `startCommand`, `readyUrls`, `readyCommand`, `readyTimeoutSeconds`, `teardownCommand`, `env`
  - `delivery` — `baseBranch`, `branchPrefix`, `landOnPass` (`branch` | `merge` | `bundle-only`)
- **Specification folder (`<spec-dir>/.local-loop.yaml`)** — see [`examples/spec.local-loop.yaml`](./examples/spec.local-loop.yaml):
  - `passingScore`, `maxOuterAttempts`, `enforceVerbatimHints`, `sandbox.judgeNetwork`, `browserMcp`, `judge`

---

## 3. Inspect Epics, Validate & Run

Inspect discovered epics and ticket execution waves in an application repository:

```bash
local-loop epics --app ~/Projects/tulant
```

Validate both project configs, discovered epics, and airlock separation:

```bash
local-loop validate \
  --app ~/Projects/tulant \
  --spec ~/Projects/tulant-scenarios
```

Run the standalone Verify / Gate Sandbox on demand against an app repository (uses `gateCommand` + `gateNetwork` in an isolated `ll-gate-*` sandbox):

```bash
local-loop verify --app ~/Projects/tulant
# Or override the command:
local-loop verify --app ~/Projects/tulant --command "task verify:slow"
```

Run the next ready epic (or target a specific epic with `--epic`, or all remaining epics with `--all-epics`):

```bash
# Auto-selects the next unblocked incomplete epic in .tickets/
local-loop run \
  --app ~/Projects/tulant \
  --spec ~/Projects/tulant-scenarios

# Or target a specific epic and holdout scenario file
local-loop run \
  --app ~/Projects/tulant \
  --spec ~/Projects/tulant-scenarios \
  --epic workspace-shell-and-journal \
  --target "scenarios/05-private-journal.feature"
```

Run unit and fake-runtime epic orchestration tests:

```bash
pnpm test
```
