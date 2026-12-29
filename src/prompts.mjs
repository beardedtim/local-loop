import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseMarkdownFrontmatter } from "./epics.mjs";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PROMPTS_DIR = resolve(THIS_DIR, "../prompts");

export function loadPromptFile(relPath, promptsDir = DEFAULT_PROMPTS_DIR) {
  const fullPath = resolve(promptsDir, relPath);
  if (!existsSync(fullPath)) {
    throw new Error(`Prompt file not found: ${fullPath}`);
  }
  const raw = readFileSync(fullPath, "utf8");
  const { frontmatter, body } = parseMarkdownFrontmatter(raw, fullPath);
  return {
    filePath: fullPath,
    frontmatter,
    template: body.trim(),
  };
}

export function interpolateTemplate(
  templateText,
  values,
  declaredVariables = [],
  sourceLabel = "<prompt>",
) {
  for (const key of declaredVariables) {
    if (!(key in values)) {
      throw new Error(
        `Missing required prompt variable "{{${key}}}" when rendering ${sourceLabel}`,
      );
    }
  }
  let rendered = String(templateText);
  for (const [key, val] of Object.entries(values)) {
    rendered = rendered.replaceAll(`{{${key}}}`, String(val ?? ""));
  }
  return rendered
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

export function renderPromptFile(
  relPath,
  values,
  promptsDir = DEFAULT_PROMPTS_DIR,
) {
  const loaded = loadPromptFile(relPath, promptsDir);
  const declared = Array.isArray(loaded.frontmatter.variables)
    ? loaded.frontmatter.variables
    : [];
  const prompt = interpolateTemplate(
    loaded.template,
    values,
    declared,
    loaded.filePath,
  );
  return {
    prompt,
    frontmatter: loaded.frontmatter,
    outputSchema: loaded.frontmatter.outputSchema ?? null,
    filePath: loaded.filePath,
  };
}

function formatDocsList(files) {
  if (!files || files.length === 0) {
    return "`AGENTS.md`, `.docs/*`";
  }
  return files.map((f) => `\`${f}\``).join(", ");
}

function formatOptionalNote(prefix, text) {
  const trimmed = String(text ?? "").trim();
  return trimmed ? `${prefix}: ${trimmed}` : "";
}

function enabledReviewerNamesLabel(appConfig) {
  const names = [];
  if (appConfig.innerLoop.reviewers.adversarial.enabled) {
    names.push("`adversarial-reviewer`");
  }
  if (appConfig.innerLoop.reviewers.architecture.enabled) {
    names.push("`architecture-reviewer`");
  }
  return names.length > 0 ? names.join(" and ") : "verification checks";
}

/**
 * Render all active subagent Markdown definitions (`prompts/subagents/*.md`) and
 * stage them into `<destDir>/<name>.md` so `/workspace/loop-input/subagents/*.md`
 * contains human-readable YAML+Markdown specs for `define_subagent`.
 */
export function stageRenderedSubagents({
  appConfig,
  destDir,
  promptsDir = DEFAULT_PROMPTS_DIR,
}) {
  mkdirSync(destDir, { recursive: true });
  const verifyCmd =
    appConfig.innerLoop.coderVerifyCommand ??
    appConfig.innerLoop.gateCommand ??
    "task verify:fast";

  const specs = [
    {
      relPath: "subagents/ticket-refiner.md",
      enabled: true,
      vars: {
        REFINER_DOCS: formatDocsList(appConfig.refiner.contextFiles),
        REFINER_INSTRUCTIONS: formatOptionalNote(
          "Project planning guidance",
          appConfig.refiner.instructions,
        ),
      },
    },
    {
      relPath: "subagents/ticket-implementer.md",
      enabled: true,
      vars: {
        VERIFY_COMMAND: verifyCmd,
      },
    },
    {
      relPath: "subagents/adversarial-reviewer.md",
      enabled: appConfig.innerLoop.reviewers.adversarial.enabled,
      vars: {
        ADVERSARIAL_DOCS: formatDocsList(
          appConfig.innerLoop.reviewers.adversarial.contextFiles,
        ),
        ADVERSARIAL_INSTRUCTIONS: formatOptionalNote(
          "Project adversarial review guidance",
          appConfig.innerLoop.reviewers.adversarial.instructions,
        ),
      },
    },
    {
      relPath: "subagents/architecture-reviewer.md",
      enabled: appConfig.innerLoop.reviewers.architecture.enabled,
      vars: {
        ARCHITECTURE_DOCS: formatDocsList(
          appConfig.innerLoop.reviewers.architecture.contextFiles,
        ),
        ARCHITECTURE_INSTRUCTIONS: formatOptionalNote(
          "Project architecture review guidance",
          appConfig.innerLoop.reviewers.architecture.instructions,
        ),
      },
    },
  ];

  const staged = [];
  for (const entry of specs) {
    if (!entry.enabled) {
      continue;
    }
    const rendered = renderPromptFile(entry.relPath, entry.vars, promptsDir);
    const fm = rendered.frontmatter;
    const name = String(fm.name);
    const outFile = join(destDir, `${name}.md`);
    const fileContents = [
      "---",
      `name: ${JSON.stringify(name)}`,
      `description: ${JSON.stringify(String(fm.description ?? ""))}`,
      `enableWriteTools: ${Boolean(fm.enableWriteTools)}`,
      `enableSubagentTools: ${Boolean(fm.enableSubagentTools)}`,
      "---",
      "",
      rendered.prompt,
      "",
    ].join("\n");
    writeFileSync(outFile, fileContents, "utf8");
    staged.push({
      name,
      description: String(fm.description ?? ""),
      enableWriteTools: Boolean(fm.enableWriteTools),
      enableSubagentTools: Boolean(fm.enableSubagentTools),
      sandboxPath: `/workspace/loop-input/subagents/${name}.md`,
    });
  }
  return staged;
}

export function renderEpicCoordinatorInitialPrompt({
  epic,
  branchName,
  appConfig,
  stagedSubagents,
  hasExtraTaskNote = false,
  promptsDir = DEFAULT_PROMPTS_DIR,
}) {
  const verifyCmd =
    appConfig.innerLoop.coderVerifyCommand ??
    appConfig.innerLoop.gateCommand ??
    "task verify:fast";
  const gateCmd = appConfig.innerLoop.gateCommand ?? verifyCmd;

  const contextBullets = [
    epic.epicRelPath ? `- Epic definition: \`${epic.epicRelPath}\`` : null,
    epic.specFiles.length > 0
      ? `- Matching product specification(s): ${epic.specFiles.map((s) => `\`${s}\``).join(", ")}`
      : null,
    hasExtraTaskNote
      ? "- Additional operator instructions: `/workspace/loop-input/task.md`"
      : null,
  ]
    .filter(Boolean)
    .join("\n");

  const subagentBullets = stagedSubagents
    .map(
      (s, idx) =>
        `${idx + 1}. **\`${s.name}\`** (\`${s.sandboxPath}\`, \`EnableWriteTools: ${s.enableWriteTools}\`): ${s.description}`,
    )
    .join("\n");

  return renderPromptFile(
    "epic-orchestrator.md",
    {
      EPIC_ID: epic.id,
      EPIC_TITLE: epic.title,
      BRANCH_NAME: branchName,
      EPIC_CONTEXT_BULLETS: contextBullets,
      REFINER_DOCS: formatDocsList(appConfig.refiner.contextFiles),
      SUBAGENT_MANIFEST_LIST: subagentBullets,
      ENABLED_REVIEWER_NAMES: enabledReviewerNamesLabel(appConfig),
      MAX_INNER_ITERATIONS: appConfig.innerLoop.maxIterations,
      VERIFY_COMMAND: verifyCmd,
      GATE_COMMAND: gateCmd,
    },
    promptsDir,
  );
}

export function renderEpicCoordinatorGateRetryPrompt({
  branchName,
  gateCommand,
  gateOutput,
  retryIndex,
  maxRetries,
  appConfig,
  promptsDir = DEFAULT_PROMPTS_DIR,
}) {
  return renderPromptFile(
    "epic-gate-retry.md",
    {
      BRANCH_NAME: branchName,
      GATE_COMMAND: gateCommand,
      GATE_OUTPUT: String(gateOutput).slice(-8000),
      RETRY_INDEX: retryIndex,
      MAX_RETRIES: maxRetries,
      ENABLED_REVIEWER_NAMES: enabledReviewerNamesLabel(appConfig),
    },
    promptsDir,
  );
}

export function renderEpicCoordinatorJudgeFeedbackPrompt({
  epic,
  branchName,
  outerAttempt,
  appConfig,
  promptsDir = DEFAULT_PROMPTS_DIR,
}) {
  const verifyCmd =
    appConfig.innerLoop.gateCommand ??
    appConfig.innerLoop.coderVerifyCommand ??
    "task verify:fast";

  return renderPromptFile(
    "epic-judge-feedback.md",
    {
      EPIC_ID: epic.id,
      BRANCH_NAME: branchName,
      OUTER_ATTEMPT: outerAttempt,
      VERIFY_COMMAND: verifyCmd,
      MAX_INNER_ITERATIONS: appConfig.innerLoop.maxIterations,
      ENABLED_REVIEWER_NAMES: enabledReviewerNamesLabel(appConfig),
    },
    promptsDir,
  );
}

export function renderBlindJudgePrompt({
  specConfig,
  target,
  appUrl,
  attempt,
  previousHints = [],
  promptsDir = DEFAULT_PROMPTS_DIR,
}) {
  const vars = {
    PROMPT_FILE: specConfig.judge.promptFile,
    MCP_NAME: specConfig.browserMcp.name,
    TARGET: target,
    APP_URL: appUrl,
    ATTEMPT: attempt,
    PREVIOUS_HINTS: JSON.stringify(previousHints),
  };
  const base = renderPromptFile("blind-judge.md", vars, promptsDir);
  if (specConfig.judge.promptTemplate) {
    return {
      ...base,
      prompt: interpolateTemplate(specConfig.judge.promptTemplate, vars),
    };
  }
  return base;
}
