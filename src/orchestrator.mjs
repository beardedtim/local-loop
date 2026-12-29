import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  buildAgyGuestScript,
  extractAgyTurnResult,
  parseJsonEnvelope,
} from "./agy.mjs";
import {
  JUDGE_VERDICT_SCHEMA,
  sanitizeAndVerifyJudgeVerdict,
  toCoderJudgeFeedback,
} from "./airlock.mjs";
import { loadAppConfig, loadSpecConfig } from "./config.mjs";
import {
  createSyntheticAdHocEpic,
  discoverEpics,
  selectEpicsToRun,
} from "./epics.mjs";
import {
  renderBlindJudgePrompt,
  renderEpicCoordinatorGateRetryPrompt,
  renderEpicCoordinatorInitialPrompt,
  renderEpicCoordinatorJudgeFeedbackPrompt,
  stageRenderedSubagents,
} from "./prompts.mjs";
import {
  assertDisjointDirectories,
  createCandidateTarball,
  createHostProcessRunner,
  exportCandidateFromSandbox,
  landWinningCandidate,
  makeSbxDriver,
  sanitizeSandboxName,
  shellQuote,
  stageSeedGitRepo,
} from "./sbx.mjs";

function makeRunId() {
  const ts = new Date()
    .toISOString()
    .replace(/[-:TZ.]/gu, "")
    .slice(0, 14);
  const rand = Math.random().toString(36).slice(2, 6);
  return `${ts}-${rand}`;
}

function logStep(logger, message) {
  logger(`[local-loop] ${message}`);
}

function buildServerWaitScript(readyUrls, readyCommand, timeoutSeconds) {
  const checks = [
    ...readyUrls.map((u) => `curl -fsS ${shellQuote(u)} >/dev/null 2>&1`),
    ...(readyCommand ? [`(${readyCommand}) >/dev/null 2>&1`] : []),
  ];
  const condition = checks.length > 0 ? checks.join(" && ") : "true";
  const maxPolls = Math.max(1, Math.ceil(timeoutSeconds * 2));
  return [
    "set -euo pipefail",
    `for _ in $(seq 1 ${maxPolls}); do`,
    `  if [ -f /root/server.pid ] && ! kill -0 "$(cat /root/server.pid)" 2>/dev/null; then`,
    '    echo "App server exited prematurely:" >&2',
    "    cat /root/server.log >&2 || true",
    "    exit 23",
    "  fi",
    `  if ${condition}; then`,
    "    exit 0",
    "  fi",
    "  sleep 0.5",
    "done",
    'echo "Timed out waiting for app server readiness:" >&2',
    "cat /root/server.log >&2 || true",
    "exit 24",
  ].join("\n");
}

function buildBrowserMcpSetupScript(browserMcp) {
  if (!browserMcp.enabled) {
    return { script: "true", requiresNpmFallback: false };
  }
  const nameQuoted = shellQuote(browserMcp.name);
  if (browserMcp.command) {
    const argsQuoted = (browserMcp.args ?? []).map(shellQuote).join(" ");
    return {
      script: `agy mcp add ${nameQuoted} -- ${shellQuote(browserMcp.command)} ${argsQuoted} >/dev/null`,
      requiresNpmFallback: browserMcp.command === "npx",
    };
  }
  return {
    script: [
      "set -euo pipefail",
      "if command -v playwright-mcp >/dev/null 2>&1; then",
      "  CHROME_ARGS=(--isolated --headless --no-sandbox)",
      "  if [ -x /usr/bin/chromium ]; then CHROME_ARGS+=(--executable-path /usr/bin/chromium); fi",
      `  agy mcp add ${nameQuoted} -- playwright-mcp "\${CHROME_ARGS[@]}" >/dev/null`,
      '  echo "OFFLINE_READY"',
      "else",
      `  agy mcp add ${nameQuoted} -- npx -y @playwright/mcp@latest --isolated --headless --no-sandbox >/dev/null`,
      '  echo "NPX_FALLBACK"',
      "fi",
    ].join("\n"),
    requiresNpmFallback: false,
  };
}

function buildMarkEpicDoneScript(epicRelPath, epicId) {
  const quotedPath = shellQuote(epicRelPath);
  const commitMsg = shellQuote(`chore(tickets): mark ${epicId} done\n\nMark epic ${epicId} status as done after passing Blind Holdout Judge evaluation.`);
  return [
    "set -euo pipefail",
    `if [ -f ${quotedPath} ]; then`,
    `  python3 - ${quotedPath} <<'PY'`,
    "import pathlib, re, sys",
    "p = pathlib.Path(sys.argv[1])",
    "txt = p.read_text(encoding='utf-8')",
    "m = re.match(r'^---[ \\t]*\\r?\\n([\\s\\S]*?)\\r?\\n---[ \\t]*(?:\\r?\\n|$)', txt)",
    "if m:",
    "    fm = m.group(1)",
    "    new_fm = re.sub(r'^(\\s*status\\s*:\\s*).*$', r'\\1done', fm, count=1, flags=re.M)",
    "    if new_fm != fm:",
    "        p.write_text(m.group(0).replace(fm, new_fm, 1) + txt[m.end():], encoding='utf-8')",
    "PY",
    '  if [ -n "$(git status --porcelain)" ]; then',
    `    git add ${quotedPath} && git -c user.name='local-loop' -c user.email='local-loop@local' commit -q -m ${commitMsg}`,
    "  fi",
    "fi",
  ].join("\n");
}

async function runBlindJudgeInSbx({
  sbx,
  runId,
  epicSlug,
  attempt,
  attemptDir,
  candidateRepoDir,
  specDir,
  appConfig,
  specConfig,
  targetOverride,
  previousHints,
  model,
  effort,
  keepSandboxes,
  logger,
}) {
  const scratchDir = join(attemptDir, "judge-scratch");
  mkdirSync(scratchDir, { recursive: true });
  const tarPath = createCandidateTarball(
    candidateRepoDir,
    join(attemptDir, "candidate-app.tar"),
  );

  const sbxName = sanitizeSandboxName(
    `ll-judge-${epicSlug.slice(0, 18)}-${runId}-a${attempt}`,
  );
  logStep(
    logger,
    `Blind Judge [${epicSlug}, attempt ${attempt}]: creating isolated Judge sandbox ${sbxName}...`,
  );
  sbx.createSandbox({
    sandboxName: sbxName,
    primaryWorkspace: scratchDir,
    extraMounts: [{ source: specDir, target: "/workspace/spec", mode: "ro" }],
    template: specConfig.sandbox.template ?? appConfig.sandbox.template,
    clone: false,
    networkProfile: appConfig.sandbox.judgeServerNetwork,
  });

  try {
    sbx.copyToSandbox(tarPath, sbxName, "/root/candidate.tar");
    rmSync(tarPath, { force: true });

    const stageAndStartScript = [
      "set -euo pipefail",
      "chmod 0700 /root",
      "rm -rf /root/candidate-app && mkdir -p /root/candidate-app && chmod 0700 /root/candidate-app",
      "tar -xf /root/candidate.tar -C /root/candidate-app && rm -f /root/candidate.tar",
      "cd /root/candidate-app",
      appConfig.server.setupCommand ? appConfig.server.setupCommand : "true",
      `setsid bash -c ${shellQuote(appConfig.server.startCommand)} </dev/null >/root/server.log 2>&1 &`,
      "echo $! >/root/server.pid",
    ].join("\n");

    logStep(
      logger,
      `Blind Judge [${epicSlug}, attempt ${attempt}]: starting candidate server in root-isolated /root/candidate-app...`,
    );
    const startRes = sbx.execInSandbox(sbxName, stageAndStartScript, {
      user: "root",
      env: appConfig.server.env,
    });
    if (startRes.status !== 0) {
      throw new Error(
        `Candidate server setup/start failed in ${sbxName}:\n${startRes.stderr || startRes.stdout}`,
      );
    }

    const waitScript = buildServerWaitScript(
      appConfig.server.readyUrls,
      appConfig.server.readyCommand,
      appConfig.server.readyTimeoutSeconds,
    );
    const waitRes = sbx.execInSandbox(sbxName, waitScript, {
      user: "root",
      env: appConfig.server.env,
    });
    if (waitRes.status !== 0) {
      writeFileSync(
        join(attemptDir, "judge-server-failure.log"),
        `${waitRes.stdout}\n${waitRes.stderr}\n`,
        "utf8",
      );
      throw new Error(
        `Candidate server failed readiness checks (${appConfig.server.readyUrls.join(", ")}):\n${waitRes.stderr || waitRes.stdout}`,
      );
    }

    const mcpPlan = buildBrowserMcpSetupScript(specConfig.browserMcp);
    const mcpRes = sbx.execInSandbox(sbxName, mcpPlan.script);
    if (mcpRes.status !== 0) {
      throw new Error(
        `Failed to configure browser MCP in ${sbxName}:\n${mcpRes.stderr || mcpRes.stdout}`,
      );
    }
    const usedNpxFallback =
      mcpPlan.requiresNpmFallback || mcpRes.stdout.includes("NPX_FALLBACK");
    const effectiveJudgeNet =
      usedNpxFallback && specConfig.sandbox.judgeNetwork === "locked"
        ? "deps-ro"
        : specConfig.sandbox.judgeNetwork;
    sbx.applyNetworkProfile(sbxName, effectiveJudgeNet);

    const target = targetOverride ?? specConfig.judge.defaultTarget;
    logStep(
      logger,
      `Blind Judge [${epicSlug}, attempt ${attempt}]: evaluating "${target}" against ${appConfig.server.url}...`,
    );

    let judgeRes;
    if (specConfig.judge.command) {
      judgeRes = sbx.execInSandbox(sbxName, specConfig.judge.command, {
        workdir: "/workspace/spec",
        env: {
          APP_URL: appConfig.server.url,
          ATTEMPT: String(attempt),
          TARGET: target,
          PREVIOUS_HINTS_JSON: JSON.stringify(previousHints),
        },
      });
    } else {
      const renderedJudge = renderBlindJudgePrompt({
        specConfig,
        target,
        appUrl: appConfig.server.url,
        attempt,
        previousHints,
      });
      const judgeGuestScript = buildAgyGuestScript({
        prompt: renderedJudge.prompt,
        jsonSchema: renderedJudge.outputSchema ?? JUDGE_VERDICT_SCHEMA,
        model,
        effort,
      });
      judgeRes = sbx.execInSandbox(sbxName, judgeGuestScript, {
        workdir: "/workspace/spec",
      });
    }

    if (judgeRes.status !== 0) {
      throw new Error(
        `Blind Judge execution failed (exit ${judgeRes.status}):\n${judgeRes.stderr || judgeRes.stdout}`,
      );
    }

    const rawStructured = specConfig.judge.command
      ? parseJsonEnvelope(judgeRes.stdout, "Blind Judge command")
      : extractAgyTurnResult(judgeRes.stdout, "satisfaction", "Blind Judge")
          .structured;

    return sanitizeAndVerifyJudgeVerdict(rawStructured, {
      specDir,
      attempt,
      passingScore: specConfig.passingScore,
      enforceVerbatimHints: specConfig.enforceVerbatimHints,
    });
  } finally {
    const teardownLines = [
      "set +e",
      'if [ -f /root/server.pid ]; then PID="$(cat /root/server.pid)"; kill -- "-$PID" 2>/dev/null || kill "$PID" 2>/dev/null || true; fi',
      appConfig.server.teardownCommand
        ? `cd /root/candidate-app 2>/dev/null && (${appConfig.server.teardownCommand}) >/dev/null 2>&1 || true`
        : "true",
    ].join("\n");
    sbx.execInSandbox(sbxName, teardownLines, {
      user: "root",
      env: appConfig.server.env,
    });
    if (!keepSandboxes) {
      sbx.removeSandbox(sbxName);
    }
  }
}

async function runBlindJudgeOnHost({
  runner,
  epicSlug,
  attempt,
  attemptDir,
  candidateRepoDir,
  specDir,
  appConfig,
  specConfig,
  targetOverride,
  previousHints,
  model,
  effort,
  logger,
}) {
  if (appConfig.server.setupCommand) {
    const setupRes = runner.run("bash", ["-c", appConfig.server.setupCommand], {
      cwd: candidateRepoDir,
      env: appConfig.server.env,
    });
    if (setupRes.status !== 0) {
      throw new Error(
        `Host candidate server setupCommand failed:\n${setupRes.stderr || setupRes.stdout}`,
      );
    }
  }

  const serverChild = spawn("bash", ["-c", appConfig.server.startCommand], {
    cwd: candidateRepoDir,
    env: { ...process.env, ...appConfig.server.env },
    detached: true,
    stdio: "ignore",
  });
  serverChild.unref();

  try {
    const waitHostScript = [
      "set -euo pipefail",
      `for _ in $(seq 1 ${Math.max(1, appConfig.server.readyTimeoutSeconds * 2)}); do`,
      `  if ${appConfig.server.readyUrls.map((u) => `curl -fsS ${shellQuote(u)} >/dev/null 2>&1`).join(" && ")}${appConfig.server.readyCommand ? ` && (${appConfig.server.readyCommand}) >/dev/null 2>&1` : ""}; then exit 0; fi`,
      "  sleep 0.5",
      "done",
      "exit 24",
    ].join("\n");
    const waitRes = runner.run("bash", ["-c", waitHostScript], {
      cwd: candidateRepoDir,
      env: appConfig.server.env,
    });
    if (waitRes.status !== 0) {
      throw new Error(
        `Host candidate server failed readiness checks: ${appConfig.server.readyUrls.join(", ")}`,
      );
    }

    const target = targetOverride ?? specConfig.judge.defaultTarget;
    logStep(
      logger,
      `Host Blind Judge [${epicSlug}, attempt ${attempt}]: evaluating "${target}" against ${appConfig.server.url}...`,
    );
    let judgeRes;
    if (specConfig.judge.command) {
      judgeRes = runner.run("bash", ["-c", specConfig.judge.command], {
        cwd: specDir,
        env: {
          APP_URL: appConfig.server.url,
          ATTEMPT: String(attempt),
          TARGET: target,
          PREVIOUS_HINTS_JSON: JSON.stringify(previousHints),
        },
      });
    } else {
      const renderedJudge = renderBlindJudgePrompt({
        specConfig,
        target,
        appUrl: appConfig.server.url,
        attempt,
        previousHints,
      });
      judgeRes = runner.run(
        "bash",
        [
          "-c",
          buildAgyGuestScript({
            prompt: renderedJudge.prompt,
            jsonSchema: renderedJudge.outputSchema ?? JUDGE_VERDICT_SCHEMA,
            model,
            effort,
          }),
        ],
        { cwd: specDir },
      );
    }
    if (judgeRes.status !== 0) {
      throw new Error(
        `Host Blind Judge failed (exit ${judgeRes.status}):\n${judgeRes.stderr || judgeRes.stdout}`,
      );
    }
    const rawStructured = specConfig.judge.command
      ? parseJsonEnvelope(judgeRes.stdout, "Blind Judge command")
      : extractAgyTurnResult(judgeRes.stdout, "satisfaction", "Blind Judge")
          .structured;

    writeFileSync(
      join(attemptDir, "raw-host-verdict.json"),
      `${JSON.stringify(rawStructured, null, 2)}\n`,
      "utf8",
    );

    return sanitizeAndVerifyJudgeVerdict(rawStructured, {
      specDir,
      attempt,
      passingScore: specConfig.passingScore,
      enforceVerbatimHints: specConfig.enforceVerbatimHints,
    });
  } finally {
    if (serverChild.pid) {
      try {
        process.kill(-serverChild.pid, "SIGTERM");
      } catch {
        // Already exited.
      }
    }
    if (appConfig.server.teardownCommand) {
      runner.run("bash", ["-c", appConfig.server.teardownCommand], {
        cwd: candidateRepoDir,
        env: appConfig.server.env,
      });
    }
  }
}

async function runSingleEpicOuterLoop({
  epic,
  sbx,
  runner,
  runId,
  epicRunDir,
  seedRepoDir,
  sourceWasGit,
  appDir,
  specDir,
  appConfig,
  specConfig,
  extraTaskText,
  targetOverride,
  model,
  effort,
  keepSandboxes,
  logger,
}) {
  mkdirSync(epicRunDir, { recursive: true });
  const inputDir = join(epicRunDir, "epic-input");
  mkdirSync(inputDir, { recursive: true });

  const manifest = {
    epicId: epic.id,
    epicSlug: epic.slug,
    epicTitle: epic.title,
    epicRelPath: epic.epicRelPath,
    specFiles: epic.specFiles,
    tickets: epic.tickets,
    waves: epic.waves,
  };
  writeFileSync(
    join(inputDir, "epic-manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );
  const stagedSubagents = stageRenderedSubagents({
    appConfig,
    destDir: join(inputDir, "subagents"),
  });

  const effectiveTaskNote = epic.adHocTaskText ?? extraTaskText;
  if (effectiveTaskNote) {
    writeFileSync(
      join(inputDir, "task.md"),
      `${effectiveTaskNote.trim()}\n`,
      "utf8",
    );
  }

  const branchName = `${appConfig.delivery.branchPrefix}${epic.slug}-${runId}`;
  const epicSbxName = sanitizeSandboxName(
    `ll-epic-${epic.slug.slice(0, 20)}-${runId}`,
  );

  logStep(
    logger,
    `Epic "${epic.slug}" (${epic.id}, ${epic.remainingTickets}/${epic.tickets.length} ticket(s) to execute across ${epic.waves.length} wave(s)): creating persistent epic sandbox ${epicSbxName}...`,
  );

  sbx.createSandbox({
    sandboxName: epicSbxName,
    primaryWorkspace: seedRepoDir,
    extraMounts: [{ source: inputDir, target: "/workspace/loop-input", mode: "ro" }],
    template: appConfig.sandbox.template,
    clone: true,
    networkProfile: appConfig.sandbox.coderNetwork,
    env: appConfig.sandbox.env,
  });

  try {
    const branchRes = sbx.execInSandbox(
      epicSbxName,
      `git checkout -B ${shellQuote(branchName)}`,
    );
    if (branchRes.status !== 0) {
      throw new Error(
        `Failed to create branch ${branchName} in ${epicSbxName}:\n${branchRes.stderr || branchRes.stdout}`,
      );
    }

    if (appConfig.sandbox.bootstrapCommand) {
      logStep(logger, `Running bootstrapCommand inside ${epicSbxName}...`);
      const bootRes = sbx.execInSandbox(
        epicSbxName,
        appConfig.sandbox.bootstrapCommand,
      );
      if (bootRes.status !== 0) {
        throw new Error(
          `bootstrapCommand failed in ${epicSbxName}:\n${bootRes.stderr || bootRes.stdout}`,
        );
      }
    }

    let coordinatorConversationId = null;
    let accumulatedHints = [];
    const attemptsHistory = [];
    const maxOuter = specConfig.maxOuterAttempts;
    const maxGateRetries = appConfig.innerLoop.maxIterations;

    for (let attempt = 1; attempt <= maxOuter; attempt += 1) {
      const attemptDir = join(epicRunDir, `attempt-${attempt}`);
      mkdirSync(attemptDir, { recursive: true });

      const renderedCoord =
        attempt === 1
          ? renderEpicCoordinatorInitialPrompt({
              epic,
              branchName,
              appConfig,
              stagedSubagents,
              hasExtraTaskNote: Boolean(effectiveTaskNote),
            })
          : renderEpicCoordinatorJudgeFeedbackPrompt({
              epic,
              branchName,
              outerAttempt: attempt,
              appConfig,
            });

      logStep(
        logger,
        `Epic "${epic.slug}" [outer attempt ${attempt}/${maxOuter}]: running Epic Orchestrator (with subagents for refine, implement, adversarial review, and architecture review)...`,
      );

      const coordScript = buildAgyGuestScript({
        prompt: renderedCoord.prompt,
        jsonSchema: renderedCoord.outputSchema,
        conversationId: coordinatorConversationId,
        model,
        effort,
      });
      const coordRes = sbx.execInSandbox(epicSbxName, coordScript);
      if (coordRes.status !== 0) {
        throw new Error(
          `Epic Orchestrator failed on outer attempt ${attempt} (exit ${coordRes.status}):\n${coordRes.stderr || coordRes.stdout}`,
        );
      }
      const coordParsed = extractAgyTurnResult(
        coordRes.stdout,
        "completedTickets",
        "Epic Orchestrator",
      );
      if (coordParsed.conversationId) {
        coordinatorConversationId = coordParsed.conversationId;
      }
      writeFileSync(
        join(attemptDir, "coordinator-report.json"),
        `${JSON.stringify(coordParsed.structured, null, 2)}\n`,
        "utf8",
      );

      // Host-enforced deterministic gate check before handing off to Blind Judge
      let gateRetriesUsed = 0;
      if (appConfig.innerLoop.gateCommand) {
        for (let g = 1; g <= maxGateRetries; g += 1) {
          sbx.execInSandbox(
            epicSbxName,
            `if [ -n "$(git status --porcelain)" ]; then git add -A && git -c user.name='local-loop' -c user.email='local-loop@local' commit -q -m 'chore: checkpoint uncommitted work'; fi`,
          );
          logStep(
            logger,
            `Epic "${epic.slug}" [outer attempt ${attempt}]: running deterministic gate (${appConfig.innerLoop.gateCommand})...`,
          );
          const gateRes = sbx.execInSandbox(
            epicSbxName,
            appConfig.innerLoop.gateCommand,
          );
          const combinedGateOut = `${gateRes.stdout}\n${gateRes.stderr}`.trim();
          writeFileSync(
            join(attemptDir, `gate-check-${g}.log`),
            `${combinedGateOut}\n`,
            "utf8",
          );
          if (gateRes.status === 0) {
            break;
          }
          gateRetriesUsed = g;
          const failureReport = [
            `Command: ${appConfig.innerLoop.gateCommand} (exit ${gateRes.status})`,
            combinedGateOut || "(no stdout/stderr output)",
          ].join("\n");
          if (g === maxGateRetries) {
            throw new Error(
              `Deterministic gate failed after ${maxGateRetries} retries on epic "${epic.slug}":\n${failureReport.slice(-3000)}`,
            );
          }
          logStep(
            logger,
            `Deterministic gate failed (retry ${g}/${maxGateRetries}); resuming Epic Orchestrator to dispatch subagent fix...`,
          );
          const renderedFix = renderEpicCoordinatorGateRetryPrompt({
            branchName,
            gateCommand: appConfig.innerLoop.gateCommand,
            gateOutput: failureReport,
            retryIndex: g,
            maxRetries: maxGateRetries,
            appConfig,
          });
          const fixScript = buildAgyGuestScript({
            prompt: renderedFix.prompt,
            jsonSchema: renderedFix.outputSchema,
            conversationId: coordinatorConversationId,
            model,
            effort,
          });
          const fixRes = sbx.execInSandbox(epicSbxName, fixScript);
          if (fixRes.status !== 0) {
            throw new Error(
              `Epic Orchestrator gate-retry turn failed (exit ${fixRes.status}):\n${fixRes.stderr || fixRes.stdout}`,
            );
          }
          const fixParsed = extractAgyTurnResult(
            fixRes.stdout,
            "completedTickets",
            "Epic Orchestrator (gate retry)",
          );
          if (fixParsed.conversationId) {
            coordinatorConversationId = fixParsed.conversationId;
          }
        }
      }

      // Export candidate epic bundle & hand across the airlock to the Blind Judge
      let exported = exportCandidateFromSandbox({
        sbx,
        sandboxName: epicSbxName,
        seedRepoDir,
        bundlePath: join(attemptDir, "candidate.bundle"),
        candidateOutDir: join(attemptDir, "candidate-app"),
        branchName,
        commitMessage: `feat(${epic.slug}): checkpoint outer attempt ${attempt}`,
      });

      const verdict =
        appConfig.server.mode === "host"
          ? await runBlindJudgeOnHost({
              runner,
              epicSlug: epic.slug,
              attempt,
              attemptDir,
              candidateRepoDir: exported.candidateOutDir,
              specDir,
              appConfig,
              specConfig,
              targetOverride,
              previousHints: accumulatedHints,
              model,
              effort,
              logger,
            })
          : await runBlindJudgeInSbx({
              sbx,
              runId,
              epicSlug: epic.slug,
              attempt,
              attemptDir,
              candidateRepoDir: exported.candidateOutDir,
              specDir,
              appConfig,
              specConfig,
              targetOverride,
              previousHints: accumulatedHints,
              model,
              effort,
              keepSandboxes,
              logger,
            });

      writeFileSync(
        join(attemptDir, "verdict.json"),
        `${JSON.stringify(verdict, null, 2)}\n`,
        "utf8",
      );

      logStep(
        logger,
        `Epic "${epic.slug}" [outer attempt ${attempt}/${maxOuter}] Blind Judge verdict: satisfaction=${verdict.satisfaction} (target=${verdict.passingScore}, passed=${verdict.passed}, hints=${verdict.hints.length})`,
      );

      if (verdict.passed) {
        if (epic.epicRelPath) {
          sbx.execInSandbox(
            epicSbxName,
            buildMarkEpicDoneScript(epic.epicRelPath, epic.id),
          );
          exported = exportCandidateFromSandbox({
            sbx,
            sandboxName: epicSbxName,
            seedRepoDir,
            bundlePath: join(attemptDir, "candidate-final.bundle"),
            candidateOutDir: join(attemptDir, "candidate-app-final"),
            branchName,
            commitMessage: `chore(tickets): mark ${epic.id} done`,
          });
        }

        const delivery = landWinningCandidate({
          appDir,
          sourceWasGit,
          candidateRepoDir: exported.candidateOutDir,
          bundlePath: exported.bundlePath,
          branchName,
          landMode: appConfig.delivery.landOnPass,
        });

        attemptsHistory.push({
          attempt,
          gateRetriesUsed,
          completedTickets: coordParsed.structured.completedTickets,
          headSha: exported.headSha,
          bundlePath: exported.bundlePath,
          verdict,
        });

        return {
          epicId: epic.id,
          epicSlug: epic.slug,
          passed: true,
          attemptsUsed: attempt,
          satisfaction: verdict.satisfaction,
          passingScore: verdict.passingScore,
          branchName,
          candidateRepoDir: exported.candidateOutDir,
          delivery,
          attempts: attemptsHistory,
        };
      }

      attemptsHistory.push({
        attempt,
        gateRetriesUsed,
        completedTickets: coordParsed.structured.completedTickets,
        headSha: exported.headSha,
        bundlePath: exported.bundlePath,
        verdict,
      });

      // Stage strictly sanitized { attempt, satisfaction, passingScore, hints } for next outer turn
      writeFileSync(
        join(inputDir, "judge-feedback.json"),
        `${JSON.stringify(toCoderJudgeFeedback(verdict), null, 2)}\n`,
        "utf8",
      );
      accumulatedHints = verdict.hints;
    }

    const lastVerdict = attemptsHistory.at(-1)?.verdict ?? null;
    return {
      epicId: epic.id,
      epicSlug: epic.slug,
      passed: false,
      attemptsUsed: maxOuter,
      satisfaction: lastVerdict?.satisfaction ?? 0,
      passingScore: specConfig.passingScore,
      hints: lastVerdict?.hints ?? [],
      branchName,
      attempts: attemptsHistory,
    };
  } finally {
    if (!keepSandboxes) {
      sbx.removeSandbox(epicSbxName);
    }
  }
}

export async function runLocalLoop({
  appDir,
  specDir,
  appConfigPath,
  specConfigPath,
  epicSelector,
  allEpics = false,
  taskText,
  targetOverride,
  runsRootDir = resolve(process.cwd(), ".runs"),
  runId = makeRunId(),
  model,
  effort,
  keepSandboxes = false,
  sbxDriver,
  processRunner,
  logger = (msg) => process.stderr.write(`${msg}\n`),
}) {
  const loadedApp = loadAppConfig(appDir, appConfigPath);
  const loadedSpec = loadSpecConfig(specDir, specConfigPath);
  assertDisjointDirectories(loadedApp.appDir, loadedSpec.specDir);

  const discoveredEpics = discoverEpics(loadedApp.appDir, {
    ticketsDir: loadedApp.config.tickets.dir,
    specsDir: loadedApp.config.tickets.specsDir,
    ignoreDirs: loadedApp.config.tickets.ignoreDirs,
  });

  let selectedEpics;
  if (epicSelector || allEpics || discoveredEpics.length > 0) {
    selectedEpics = selectEpicsToRun(discoveredEpics, epicSelector, {
      allEpics,
    });
    if (selectedEpics.length === 0 && taskText) {
      selectedEpics = [createSyntheticAdHocEpic(taskText)];
    }
  } else if (taskText && taskText.trim().length > 0) {
    selectedEpics = [createSyntheticAdHocEpic(taskText)];
  } else {
    throw new Error(
      `No epics found in ${join(loadedApp.appDir, loadedApp.config.tickets.dir)} and no --task was provided.`,
    );
  }

  if (selectedEpics.length === 0) {
    return {
      runId,
      passed: true,
      message: "All discovered epics are already marked done.",
      epics: [],
    };
  }

  const runner = processRunner ?? createHostProcessRunner();
  const sbx = sbxDriver ?? makeSbxDriver({ runner });

  const runDir = resolve(runsRootDir, runId);
  mkdirSync(runDir, { recursive: true });

  const initialSeed = stageSeedGitRepo(
    loadedApp.appDir,
    join(runDir, "seed-app"),
    loadedApp.config.delivery.baseBranch,
  );

  let currentSeedRepoDir = initialSeed.stagedRepoDir;
  const epicResults = [];

  for (const epic of selectedEpics) {
    const epicResult = await runSingleEpicOuterLoop({
      epic,
      sbx,
      runner,
      runId,
      epicRunDir: join(runDir, epic.slug),
      seedRepoDir: currentSeedRepoDir,
      sourceWasGit: initialSeed.sourceWasGit,
      appDir: loadedApp.appDir,
      specDir: loadedSpec.specDir,
      appConfig: loadedApp.config,
      specConfig: loadedSpec.config,
      extraTaskText: epic.adHocTaskText ? undefined : taskText,
      targetOverride,
      model,
      effort,
      keepSandboxes,
      logger,
    });
    epicResults.push(epicResult);

    if (!epicResult.passed) {
      const failSummary = {
        runId,
        runDir,
        passed: false,
        failedEpic: epic.slug,
        satisfaction: epicResult.satisfaction,
        passingScore: epicResult.passingScore,
        hints: epicResult.hints ?? [],
        epics: epicResults,
      };
      writeFileSync(
        join(runDir, "summary.json"),
        `${JSON.stringify(failSummary, null, 2)}\n`,
        "utf8",
      );
      return failSummary;
    }

    currentSeedRepoDir = epicResult.candidateRepoDir;
  }

  const lastEpic = epicResults.at(-1);
  const summary = {
    runId,
    runDir,
    passed: true,
    epicsCompleted: epicResults.length,
    satisfaction: lastEpic?.satisfaction ?? 1,
    passingScore: loadedSpec.config.passingScore,
    branchName: lastEpic?.branchName,
    delivery: lastEpic?.delivery,
    epics: epicResults,
  };
  writeFileSync(
    join(runDir, "summary.json"),
    `${JSON.stringify(summary, null, 2)}\n`,
    "utf8",
  );
  return summary;
}
