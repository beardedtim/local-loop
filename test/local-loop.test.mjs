import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildAgyGuestScript, extractAgyTurnResult } from "../src/agy.mjs";
import {
  AirlockLeakError,
  collectAllowedSpecHints,
  sanitizeAndVerifyJudgeVerdict,
} from "../src/airlock.mjs";
import {
  ConfigError,
  loadAppConfig,
  loadSpecConfig,
  parseAppConfigObject,
  parseSpecConfigObject,
} from "../src/config.mjs";
import {
  computeExecutionWaves,
  discoverEpics,
  EpicDiscoveryError,
  parseMarkdownFrontmatter,
  selectEpicsToRun,
} from "../src/epics.mjs";
import {
  collectLoopbackServerPorts,
  runLocalLoop,
  runStandaloneVerify,
} from "../src/orchestrator.mjs";
import { loadPromptFile, stageRenderedSubagents } from "../src/prompts.mjs";
import {
  assertDisjointDirectories,
  parsePublishedPortOutput,
  planNetworkPolicyCommands,
  planSbxCreateArgs,
  resolvePreferredTemplate,
} from "../src/sbx.mjs";

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("parseAppConfigObject and parseSpecConfigObject validate YAML config schemas and .docs defaults", () => {
  assert.throws(() => parseAppConfigObject({ kind: "spec" }), ConfigError);
  assert.throws(
    () => parseAppConfigObject({ kind: "app" }),
    /server is required/u,
  );
  assert.throws(
    () => parseSpecConfigObject({ kind: "spec", passingScore: 1.5 }),
    /passingScore/u,
  );

  const app = parseAppConfigObject({
    kind: "app",
    server: {
      url: "http://127.0.0.1:5173",
      startCommand: "node server.js",
    },
  });
  assert.equal(app.tickets.dir, ".tickets");
  assert.equal(app.tickets.specsDir, ".specs");
  assert.equal(app.sandbox.coderNetwork, "docs");
  assert.equal(app.sandbox.gateNetwork, "balanced");
  assert.equal(app.innerLoop.gateSandbox, true);
  assert.equal(app.server.mode, "judge-sbx");
  assert.equal(app.innerLoop.reviewers.adversarial.enabled, true);
  assert.equal(app.innerLoop.reviewers.architecture.enabled, true);
  assert.ok(
    app.innerLoop.reviewers.architecture.contextFiles.includes(
      ".docs/ARCHITECTURE.md",
    ),
  );
  assert.ok(
    app.innerLoop.reviewers.architecture.contextFiles.includes(".docs/adr"),
  );

  const spec = parseSpecConfigObject({});
  assert.equal(spec.passingScore, 1.0);
  assert.equal(spec.maxOuterAttempts, 3);
});

test("epic & ticket loader parses blank-line-padded frontmatter, computes topological waves, and detects cycles", () => {
  const padded = [
    "---",
    "",
    'id: "ticket-0010"',
    'epic: "epic-0003"',
    "status: todo",
    "blocked_by:",
    "",
    "- ticket-0008",
    "- ticket-0009",
    "",
    "---",
    "",
    "# Journal core tracer bullet",
  ].join("\n");
  const { frontmatter, body } = parseMarkdownFrontmatter(padded);
  assert.equal(frontmatter.id, "ticket-0010");
  assert.deepEqual(frontmatter.blocked_by, ["ticket-0008", "ticket-0009"]);
  assert.match(body, /# Journal core tracer bullet/u);

  const waves = computeExecutionWaves([
    { id: "t1", status: "done", blockedBy: [] },
    { id: "t2", status: "todo", blockedBy: ["t1"] },
    { id: "t3", status: "todo", blockedBy: ["t1"] },
    { id: "t4", status: "todo", blockedBy: ["t2", "t3"] },
  ]);
  assert.deepEqual(waves, [["t2", "t3"], ["t4"]]);

  assert.throws(
    () =>
      computeExecutionWaves([
        { id: "a", status: "todo", blockedBy: ["b"] },
        { id: "b", status: "todo", blockedBy: ["a"] },
      ]),
    EpicDiscoveryError,
  );
});

test("assertDisjointDirectories blocks identical or nested app/spec folders", () => {
  assert.throws(
    () => assertDisjointDirectories("/tmp/a", "/tmp/a"),
    /Airlock violation/u,
  );
  assert.throws(
    () => assertDisjointDirectories("/tmp/a", "/tmp/a/spec"),
    /Airlock violation/u,
  );
  assert.doesNotThrow(() =>
    assertDisjointDirectories("/tmp/my-app", "/tmp/my-app-scenarios"),
  );
});

test("collectAllowedSpecHints and sanitizeAndVerifyJudgeVerdict enforce verbatim hints and strip leaks", () => {
  const specDir = makeTempDir("ll-spec-hints-");
  try {
    mkdirSync(join(specDir, "scenarios"), { recursive: true });
    writeFileSync(
      join(specDir, "scenarios/sample.feature"),
      [
        "Feature: Sample",
        '  @hint-1("First user-voice hint.")',
        '  @hint-2("Second deeper user-voice hint.")',
        "  Scenario: Doing a thing",
        "    Given I open the app",
      ].join("\n"),
      "utf8",
    );

    const allowed = collectAllowedSpecHints(specDir);
    assert.deepEqual(
      [...allowed],
      ["First user-voice hint.", "Second deeper user-voice hint."],
    );

    const clean = sanitizeAndVerifyJudgeVerdict(
      {
        satisfaction: 0.6666,
        hints: ["First user-voice hint.", "First user-voice hint."],
        secretScenarioId: "leaked-id",
      },
      { specDir, attempt: 1, passingScore: 1.0 },
    );
    assert.deepEqual(clean, {
      attempt: 1,
      satisfaction: 0.667,
      passingScore: 1.0,
      passed: false,
      hints: ["First user-voice hint."],
    });

    assert.throws(
      () =>
        sanitizeAndVerifyJudgeVerdict(
          {
            satisfaction: 0.5,
            hints: ["Invented diagnostic leaking internal detail"],
          },
          { specDir, attempt: 1, passingScore: 1.0 },
        ),
      AirlockLeakError,
    );
  } finally {
    rmSync(specDir, { recursive: true, force: true });
  }
});

test("sbx helpers plan isolated create mounts, templates, and network rules", () => {
  const lsOut = [
    "REPOSITORY TAG IMAGE ID FLAVOR CREATED",
    "docker.io/library/yahs-agy toolchain 3daafab antigravity 1d",
    "docker.io/library/local-loop-agy authed 4816eac antigravity 1d",
  ].join("\n");
  assert.equal(resolvePreferredTemplate(lsOut), "local-loop-agy:authed");

  const args = planSbxCreateArgs({
    sandboxName: "ll-epic-1",
    primaryWorkspace: "/tmp/staged-app",
    extraMounts: [
      { source: "/tmp/input", target: "/workspace/loop-input", mode: "ro" },
    ],
    template: "local-loop-agy:toolchain",
    clone: true,
  });
  assert.ok(args.includes("--clone"));
  assert.ok(args.includes("/tmp/input:/workspace/loop-input:ro"));

  const lockedCmds = planNetworkPolicyCommands("ll-judge-1", "locked", []);
  assert.ok(lockedCmds.some((c) => c[1] === "allow"));
  assert.ok(
    lockedCmds.some((c) => c[1] === "deny" && c.at(-1)?.includes("github.com")),
  );

  const published = parsePublishedPortOutput(
    JSON.stringify([
      {
        action: "published",
        host_ip: "127.0.0.1",
        host_port: 32781,
        sandbox_port: 41234,
        protocol: "tcp4",
      },
    ]),
    41234,
  );
  assert.deepEqual(published, {
    hostIp: "127.0.0.1",
    hostPort: 32781,
    sandboxPort: 41234,
    protocol: "tcp4",
  });

  assert.deepEqual(
    collectLoopbackServerPorts({
      url: "http://127.0.0.1:5173",
      readyUrls: ["http://127.0.0.1:4173/health", "http://127.0.0.1:5173/"],
    }),
    [5173, 4173],
  );
});

test("all prompt markdown files parse YAML frontmatter cleanly and declare every {{VARIABLE}} placeholder", () => {
  const promptFiles = [
    "epic-orchestrator.md",
    "epic-gate-retry.md",
    "epic-judge-feedback.md",
    "blind-judge.md",
    "subagents/ticket-refiner.md",
    "subagents/ticket-implementer.md",
    "subagents/adversarial-reviewer.md",
    "subagents/architecture-reviewer.md",
  ];
  for (const rel of promptFiles) {
    const loaded = loadPromptFile(rel);
    const declared = new Set(loaded.frontmatter.variables ?? []);
    const used = [...loaded.template.matchAll(/\{\{([A-Z0-9_]+)\}\}/gu)].map(
      (m) => m[1],
    );
    for (const token of used) {
      assert.ok(
        declared.has(token),
        `${rel} uses {{${token}}} without declaring it in frontmatter.variables`,
      );
    }
  }
});

test("buildAgyGuestScript and extractAgyTurnResult follow agy CLI -p flag syntax and JSON envelopes", () => {
  const script = buildAgyGuestScript({
    prompt: "Run epic flow",
    conversationId: "conv-42",
  });
  assert.match(script, /-p 'Run epic flow'/u);
  assert.doesNotMatch(script, /--print' '--no-server/u);

  const wrapped = JSON.stringify({
    conversation_id: "conv-123",
    structured_output: { satisfaction: 0.9, hints: ["A"] },
  });
  const res = extractAgyTurnResult(wrapped, "satisfaction");
  assert.equal(res.conversationId, "conv-123");
  assert.equal(res.structured.satisfaction, 0.9);
});

test("runLocalLoop orchestrates full multi-ticket epic via single persistent Epic Coordinator sbx + subagents -> Blind Judge outer loop", async () => {
  const root = makeTempDir("ll-epic-e2e-");
  const appDir = join(root, "my-app");
  const specDir = join(root, "my-spec");
  const runsDir = join(root, "runs");

  try {
    mkdirSync(join(appDir, ".tickets/journal-slice"), { recursive: true });
    mkdirSync(join(appDir, ".specs"), { recursive: true });
    mkdirSync(join(appDir, ".docs/adr"), { recursive: true });
    mkdirSync(join(specDir, "scenarios"), { recursive: true });

    execFileSync("git", ["-C", appDir, "init", "-q", "-b", "main"]);
    writeFileSync(join(appDir, "AGENTS.md"), "# Agents\n", "utf8");
    writeFileSync(join(appDir, ".docs/ARCHITECTURE.md"), "# Arch\n", "utf8");
    writeFileSync(
      join(appDir, ".specs/0001-journal-slice.md"),
      "# Journal Spec\n",
      "utf8",
    );
    writeFileSync(
      join(appDir, ".tickets/journal-slice/EPIC.md"),
      [
        "---",
        "",
        'id: "epic-0001"',
        "status: todo",
        "blocked_by: []",
        "",
        "---",
        "",
        "# Journal Vertical Slice",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(appDir, ".tickets/journal-slice/01-shell.md"),
      [
        "---",
        'id: "ticket-0001"',
        'epic: "epic-0001"',
        "status: done",
        "blocked_by: []",
        "---",
        "# Shell Chrome",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(appDir, ".tickets/journal-slice/02-editor.md"),
      [
        "---",
        'id: "ticket-0002"',
        'epic: "epic-0001"',
        "status: todo",
        "blocked_by: []",
        "---",
        "# RichTextEditor",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(appDir, ".tickets/journal-slice/03-journal-screen.md"),
      [
        "---",
        'id: "ticket-0003"',
        'epic: "epic-0001"',
        "status: todo",
        "blocked_by:",
        "  - ticket-0001",
        "  - ticket-0002",
        "---",
        "# Journal Screen",
      ].join("\n"),
      "utf8",
    );

    writeFileSync(
      join(appDir, ".local-loop.yaml"),
      [
        "kind: app",
        "innerLoop:",
        "  maxIterations: 3",
        "  gateCommand: test -f journal.txt",
        "server:",
        "  url: http://127.0.0.1:8080",
        "  startCommand: python3 -m http.server 8080",
        "delivery:",
        "  landOnPass: branch",
        "",
      ].join("\n"),
      "utf8",
    );
    execFileSync("git", ["-C", appDir, "add", "-A"]);
    execFileSync("git", [
      "-C",
      appDir,
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-q",
      "-m",
      "initial",
    ]);

    writeFileSync(
      join(specDir, ".local-loop.yaml"),
      ["kind: spec", "passingScore: 1.0", "maxOuterAttempts: 2", ""].join("\n"),
      "utf8",
    );
    writeFileSync(join(specDir, "JUDGE.md"), "# Judge Protocol\n", "utf8");
    writeFileSync(
      join(specDir, "scenarios/01.feature"),
      [
        "Feature: Journal",
        '  @hint-1("When I refreshed my journal entry, my latest edits had disappeared.")',
        "  Scenario: Auto-save across refresh",
        "    Given I write in my journal",
      ].join("\n"),
      "utf8",
    );

    const brokenDir = join(root, "broken-yaml");
    mkdirSync(brokenDir, { recursive: true });
    writeFileSync(
      join(brokenDir, ".local-loop.yaml"),
      "kind: app\n  bad: [unclosed\n",
      "utf8",
    );
    assert.throws(() => loadAppConfig(brokenDir), /Invalid YAML/u);

    const discovered = discoverEpics(appDir);
    assert.equal(discovered.length, 1);
    assert.deepEqual(discovered[0].waves, [["ticket-0002"], ["ticket-0003"]]);
    assert.deepEqual(discovered[0].specFiles, [".specs/0001-journal-slice.md"]);
    assert.equal(selectEpicsToRun(discovered)[0].id, "epic-0001");

    const sandboxes = new Map();
    const epicSandboxesCreated = [];
    const gateSandboxesCreated = [];
    const appSandboxesCreated = [];
    const judgeSandboxesCreated = [];
    const publishedPorts = [];
    const allowedJudgeResources = [];
    let spawnedProcessesKilled = 0;
    let coordinatorCalls = 0;

    const fakeSbx = {
      detectTemplate: () => "local-loop-agy:toolchain",
      createSandbox(spec) {
        if (spec.sandboxName.startsWith("ll-epic-")) {
          epicSandboxesCreated.push(spec.sandboxName);
          assert.equal(spec.networkProfile, "docs");
          for (const m of spec.extraMounts) {
            assert.ok(
              !m.source.startsWith(specDir),
              "Epic sandbox must never mount specDir",
            );
          }
        } else if (spec.sandboxName.startsWith("ll-gate-")) {
          gateSandboxesCreated.push(spec.sandboxName);
          assert.equal(spec.clone, true);
          assert.equal(spec.networkProfile, "balanced");
          assert.deepEqual(
            spec.extraMounts,
            [],
            "Gate sandbox must never mount specDir",
          );
        } else if (spec.sandboxName.startsWith("ll-app-")) {
          appSandboxesCreated.push(spec.sandboxName);
          assert.equal(spec.clone, true);
          assert.deepEqual(
            spec.extraMounts,
            [],
            "Candidate app sandbox must never mount specDir or judge files",
          );
        } else if (spec.sandboxName.startsWith("ll-judge-")) {
          judgeSandboxesCreated.push(spec.sandboxName);
          assert.deepEqual(spec.extraMounts, [
            { source: specDir, target: "/workspace/spec", mode: "ro" },
          ]);
        }

        const workTree = makeTempDir(`fake-vm-${spec.sandboxName}-`);
        if (spec.clone) {
          rmSync(workTree, { recursive: true, force: true });
          execFileSync("git", [
            "clone",
            "--quiet",
            "--local",
            spec.primaryWorkspace,
            workTree,
          ]);
        }
        const mounts = Object.fromEntries(
          spec.extraMounts.map((m) => [m.target, m.source]),
        );
        sandboxes.set(spec.sandboxName, {
          workTree,
          mounts,
        });
        return {
          sandboxName: spec.sandboxName,
          template: "local-loop-agy:toolchain",
        };
      },
      applyNetworkProfile() {},
      allowNetworkResource(sandboxName, resource) {
        assert.ok(sandboxName.startsWith("ll-judge-"));
        allowedJudgeResources.push({ sandboxName, resource });
      },
      publishPort(sandboxName, sandboxPort) {
        assert.ok(sandboxName.startsWith("ll-app-"));
        const hostPort = 33000 + publishedPorts.length;
        publishedPorts.push({ sandboxName, sandboxPort, hostPort });
        return {
          hostIp: "127.0.0.1",
          hostPort,
          sandboxPort,
          protocol: "tcp4",
        };
      },
      spawnInSandbox(sandboxName, _script, opts = {}) {
        assert.notEqual(
          opts.user,
          "root",
          `${sandboxName} must never spawn processes as root`,
        );
        return {
          pid: 99999,
          exited: Promise.resolve({ status: 0, stdout: "", stderr: "" }),
          kill() {
            spawnedProcessesKilled += 1;
          },
        };
      },
      copyToSandbox() {
        assert.fail(
          "copyToSandbox must not be used to place candidate app code into the Judge sandbox",
        );
      },
      execInSandbox(sandboxName, script, opts = {}) {
        assert.notEqual(
          opts.user,
          "root",
          `${sandboxName} must never execute commands as root`,
        );
        const vm = sandboxes.get(sandboxName);

        if (
          !script.includes("OUT_FILE=") &&
          (script.startsWith("git checkout -B ") ||
            script.includes("git bundle create /tmp/local-loop-head.bundle") ||
            script.startsWith("if [ -n \"$(git status --porcelain)\"") ||
            script.includes("python3 - ") ||
            script === "test -f journal.txt")
        ) {
          try {
            const out = execFileSync("bash", ["-c", script], {
              cwd: vm.workTree,
              encoding: "utf8",
              stdio: ["ignore", "pipe", "pipe"],
            });
            return { status: 0, stdout: out, stderr: "" };
          } catch (err) {
            return {
              status: err.status ?? 1,
              stdout: String(err.stdout ?? ""),
              stderr: String(err.stderr ?? ""),
            };
          }
        }

        if (sandboxName.startsWith("ll-epic-")) {
          coordinatorCalls += 1;
          const inputDir = vm.mounts["/workspace/loop-input"];
          const manifest = JSON.parse(
            readFileSync(join(inputDir, "epic-manifest.json"), "utf8"),
          );
          assert.equal(manifest.epicId, "epic-0001");
          assert.deepEqual(manifest.waves, [["ticket-0002"], ["ticket-0003"]]);

          if (coordinatorCalls === 1) {
            // Initial Epic Orchestrator call: verify all 4 subagents were rendered from prompts/subagents/*.md
            assert.match(script, /ticket-refiner/u);
            assert.match(script, /ticket-implementer/u);
            assert.match(script, /adversarial-reviewer/u);
            assert.match(script, /architecture-reviewer/u);
            assert.match(script, /\.docs\/ARCHITECTURE\.md/u);
            const archSubagentMd = readFileSync(
              join(inputDir, "subagents/architecture-reviewer.md"),
              "utf8",
            );
            assert.match(archSubagentMd, /\.docs\/ARCHITECTURE\.md/u);
            assert.match(archSubagentMd, /\.docs\/CODING_GUIDELINES\.md/u);
            // Intentionally forget journal.txt so host deterministic gate resumes coordinator once!
            writeFileSync(join(vm.workTree, "partial.txt"), "wave1\n", "utf8");
          } else if (coordinatorCalls === 2) {
            // Resumed same conversation for deterministic gate retry!
            assert.match(script, /'-r' 'conv-epic-coord'/u);
            assert.match(script, /Deterministic Host Verification Gate Failed/u);
            writeFileSync(join(vm.workTree, "journal.txt"), "v1-no-reload\n", "utf8");
          } else if (coordinatorCalls === 3) {
            // Outer Attempt 2: resumed same conversation with sanitized Blind Judge feedback!
            assert.match(script, /'-r' 'conv-epic-coord'/u);
            const fb = JSON.parse(
              readFileSync(join(inputDir, "judge-feedback.json"), "utf8"),
            );
            assert.deepEqual(fb, {
              attempt: 1,
              satisfaction: 0.7,
              passingScore: 1.0,
              hints: [
                "When I refreshed my journal entry, my latest edits had disappeared.",
              ],
            });
            writeFileSync(
              join(vm.workTree, "journal.txt"),
              "v2-durable-reload\n",
              "utf8",
            );
          }

          return {
            status: 0,
            stdout: JSON.stringify({
              conversation_id: "conv-epic-coord",
              structured_output: {
                summary: `Coordinator pass ${coordinatorCalls}`,
                completedTickets: ["ticket-0002", "ticket-0003"],
              },
            }),
            stderr: "",
          };
        }

        if (sandboxName.startsWith("ll-app-")) {
          if (script.includes("/tmp/local-loop-bridges.json")) {
            return {
              status: 0,
              stdout: JSON.stringify({ 8080: 45123 }),
              stderr: "",
            };
          }
          return { status: 0, stdout: "", stderr: "" };
        }

        if (sandboxName.startsWith("ll-judge-")) {
          if (script.includes("playwright-mcp")) {
            return { status: 0, stdout: "OFFLINE_READY\n", stderr: "" };
          }
          if (script.includes("/tmp/local-loop-proxy.ready")) {
            return { status: 0, stdout: "", stderr: "" };
          }
          assert.equal(opts.workdir, "/workspace/spec");
          const isAttempt1 = sandboxName.endsWith("-a1");
          return {
            status: 0,
            stdout: JSON.stringify({
              conversation_id: "conv-judge",
              structured_output: isAttempt1
                ? {
                    satisfaction: 0.7,
                    hints: [
                      "When I refreshed my journal entry, my latest edits had disappeared.",
                    ],
                  }
                : {
                    satisfaction: 1.0,
                    hints: [],
                  },
            }),
            stderr: "",
          };
        }

        return { status: 0, stdout: "", stderr: "" };
      },
      removeSandbox(name) {
        const vm = sandboxes.get(name);
        if (vm) {
          rmSync(vm.workTree, { recursive: true, force: true });
          sandboxes.delete(name);
        }
      },
    };

    const result = await runLocalLoop({
      appDir,
      specDir,
      runsRootDir: runsDir,
      runId: "epictest1",
      sbxDriver: fakeSbx,
      logger: () => {},
    });

    assert.equal(result.passed, true);
    assert.equal(result.epicsCompleted, 1);
    assert.equal(epicSandboxesCreated.length, 1);
    assert.equal(gateSandboxesCreated.length, 3);
    assert.equal(appSandboxesCreated.length, 2);
    assert.equal(judgeSandboxesCreated.length, 2);
    assert.equal(publishedPorts.length, 2);
    assert.deepEqual(allowedJudgeResources, [
      { sandboxName: judgeSandboxesCreated[0], resource: "localhost:33000" },
      { sandboxName: judgeSandboxesCreated[1], resource: "localhost:33001" },
    ]);
    assert.equal(spawnedProcessesKilled, 4);
    assert.equal(sandboxes.size, 0);
    assert.equal(coordinatorCalls, 3);
    assert.equal(result.epics[0].attemptsUsed, 2);
    assert.equal(result.epics[0].attempts[0].gateRetriesUsed, 1);

    // Winning branch landed in appDir without touching appDir's checked-out main working tree
    assert.equal(existsSync(join(appDir, "journal.txt")), false);
    const landedJournal = execFileSync(
      "git",
      ["-C", appDir, "show", "local-loop/journal-slice-epictest1:journal.txt"],
      { encoding: "utf8" },
    );
    assert.equal(landedJournal.trim(), "v2-durable-reload");

    // EPIC.md was marked status: done on the landed branch!
    const landedEpicMd = execFileSync(
      "git",
      [
        "-C",
        appDir,
        "show",
        "local-loop/journal-slice-epictest1:.tickets/journal-slice/EPIC.md",
      ],
      { encoding: "utf8" },
    );
    assert.match(landedEpicMd, /status:\s*done/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runStandaloneVerify runs gateCommand in an isolated ll-gate-* sandbox with gateNetwork and cleans up", async () => {
  const root = makeTempDir("ll-verify-test-");
  const appDir = join(root, "my-app");
  const runsDir = join(root, "runs");

  try {
    mkdirSync(appDir, { recursive: true });
    execFileSync("git", ["-C", appDir, "init", "-q", "-b", "main"]);
    writeFileSync(join(appDir, "ok.txt"), "ready\n", "utf8");
    writeFileSync(
      join(appDir, ".local-loop.yml"),
      [
        "kind: app",
        "sandbox:",
        "  coderNetwork: docs",
        "  gateNetwork: balanced",
        "innerLoop:",
        "  gateCommand: test -f ok.txt",
        "server:",
        "  url: http://127.0.0.1:8080",
        "  startCommand: python3 -m http.server 8080",
        "",
      ].join("\n"),
      "utf8",
    );
    execFileSync("git", ["-C", appDir, "add", "-A"]);
    execFileSync("git", [
      "-C",
      appDir,
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-q",
      "-m",
      "init",
    ]);

    const sandboxes = new Map();
    const createdSpecs = [];
    const fakeSbx = {
      createSandbox(spec) {
        createdSpecs.push(spec);
        const workTree = makeTempDir(`fake-gate-${spec.sandboxName}-`);
        rmSync(workTree, { recursive: true, force: true });
        execFileSync("git", [
          "clone",
          "--quiet",
          "--local",
          spec.primaryWorkspace,
          workTree,
        ]);
        sandboxes.set(spec.sandboxName, { workTree });
        return { sandboxName: spec.sandboxName };
      },
      execInSandbox(sandboxName, script, opts = {}) {
        assert.notEqual(opts.user, "root");
        const vm = sandboxes.get(sandboxName);
        try {
          const out = execFileSync("bash", ["-c", script], {
            cwd: vm.workTree,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
          });
          return { status: 0, stdout: out, stderr: "" };
        } catch (err) {
          return {
            status: err.status ?? 1,
            stdout: String(err.stdout ?? ""),
            stderr: String(err.stderr ?? ""),
          };
        }
      },
      removeSandbox(name) {
        const vm = sandboxes.get(name);
        if (vm) {
          rmSync(vm.workTree, { recursive: true, force: true });
          sandboxes.delete(name);
        }
      },
    };

    const passRes = await runStandaloneVerify({
      appDir,
      runsRootDir: runsDir,
      runId: "vpass1",
      sbxDriver: fakeSbx,
      logger: () => {},
    });
    assert.equal(passRes.passed, true);
    assert.equal(passRes.exitCode, 0);
    assert.equal(passRes.networkProfile, "balanced");
    assert.equal(createdSpecs[0].networkProfile, "balanced");
    assert.equal(createdSpecs[0].clone, true);
    assert.deepEqual(createdSpecs[0].extraMounts, []);
    assert.equal(sandboxes.size, 0);

    const failRes = await runStandaloneVerify({
      appDir,
      commandOverride: "test -f missing.txt",
      runsRootDir: runsDir,
      runId: "vfail1",
      sbxDriver: fakeSbx,
      logger: () => {},
    });
    assert.equal(failRes.passed, false);
    assert.equal(failRes.exitCode, 1);
    assert.equal(sandboxes.size, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
