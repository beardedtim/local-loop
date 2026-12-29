import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse as parseYaml } from "yaml";

export const CONFIG_FILENAMES = [
  ".local-loop.yaml",
  ".local-loop.yml",
  "local-loop.yaml",
  "local-loop.yml",
];
export const NETWORK_PROFILES = new Set([
  "locked",
  "deps-ro",
  "docs",
  "balanced",
  "open",
]);
export const SERVER_MODES = new Set(["judge-sbx", "host"]);
export const LAND_MODES = new Set(["branch", "merge", "bundle-only"]);

export const DEFAULT_REFINER_DOCS = [
  "AGENTS.md",
  ".docs/ARCHITECTURE.md",
  ".docs/adr",
  ".docs/GLOSSARY.md",
  ".docs/CODING_GUIDELINES.md",
  ".docs/TESTING_GUIDELINES.md",
];

export const DEFAULT_ADVERSARIAL_REVIEWER_DOCS = [
  "AGENTS.md",
  ".docs/TESTING_GUIDELINES.md",
  ".docs/GLOSSARY.md",
];

export const DEFAULT_ARCHITECTURE_REVIEWER_DOCS = [
  "AGENTS.md",
  ".docs/ARCHITECTURE.md",
  ".docs/adr",
  ".docs/CODING_GUIDELINES.md",
  ".docs/GLOSSARY.md",
  ".docs/GIT_WORKFLOW.md",
];

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "ConfigError";
  }
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asOptionalString(obj, key, label) {
  const val = obj?.[key];
  if (val === undefined || val === null) {
    return undefined;
  }
  if (typeof val !== "string") {
    throw new ConfigError(`${label}.${key} must be a string`);
  }
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asStringArray(obj, key, label, fallback = []) {
  const val = obj?.[key];
  if (val === undefined) {
    return fallback;
  }
  if (!Array.isArray(val) || !val.every((item) => typeof item === "string")) {
    throw new ConfigError(`${label}.${key} must be an array of strings`);
  }
  return val;
}

function asStringRecord(obj, key, label) {
  const val = obj?.[key];
  if (val === undefined) {
    return {};
  }
  if (
    !isPlainObject(val) ||
    !Object.values(val).every((v) => typeof v === "string")
  ) {
    throw new ConfigError(`${label}.${key} must be an object of string values`);
  }
  return { ...val };
}

function asNetworkProfile(obj, key, label, fallback) {
  const val = asOptionalString(obj, key, label) ?? fallback;
  if (!NETWORK_PROFILES.has(val)) {
    throw new ConfigError(
      `${label}.${key} "${val}" must be one of: ${[...NETWORK_PROFILES].join(", ")}`,
    );
  }
  return val;
}

function asPositiveInt(obj, key, label, fallback) {
  const val = obj?.[key];
  if (val === undefined) {
    return fallback;
  }
  if (!Number.isInteger(val) || val < 1) {
    throw new ConfigError(`${label}.${key} must be a positive integer`);
  }
  return val;
}

function parseReviewerBlock(rawBlock, label, defaultContextFiles) {
  const obj = isPlainObject(rawBlock) ? rawBlock : {};
  return {
    enabled: obj.enabled !== false,
    contextFiles: asStringArray(obj, "contextFiles", label, defaultContextFiles),
    instructions: asOptionalString(obj, "instructions", label) ?? "",
  };
}

export function locateProjectConfig(projectDir, explicitPath) {
  const resolvedDir = resolve(projectDir);
  if (!existsSync(resolvedDir)) {
    throw new ConfigError(`Project directory does not exist: ${resolvedDir}`);
  }
  if (explicitPath) {
    const full = resolve(explicitPath);
    if (!existsSync(full)) {
      throw new ConfigError(`Config file not found: ${full}`);
    }
    return full;
  }
  for (const name of CONFIG_FILENAMES) {
    const candidate = resolve(resolvedDir, name);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  throw new ConfigError(
    `Missing project configuration in ${resolvedDir} (expected ${CONFIG_FILENAMES.join(" or ")})`,
  );
}

function readYamlConfigFile(filePath) {
  let raw;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (err) {
    throw new ConfigError(`Unable to read ${filePath}: ${err.message}`);
  }
  let parsed;
  try {
    parsed = parseYaml(raw);
  } catch (err) {
    throw new ConfigError(`Invalid YAML in ${filePath}: ${err.message}`);
  }
  if (!isPlainObject(parsed)) {
    throw new ConfigError(`${filePath} must contain a top-level YAML mapping`);
  }
  return parsed;
}

export function parseAppConfigObject(raw, sourceLabel = "appConfig") {
  if (raw.kind !== undefined && raw.kind !== "app") {
    throw new ConfigError(
      `${sourceLabel}.kind must be "app" (received "${String(raw.kind)}")`,
    );
  }

  const sandbox = isPlainObject(raw.sandbox) ? raw.sandbox : {};
  const tickets = isPlainObject(raw.tickets) ? raw.tickets : {};
  const refiner = isPlainObject(raw.refiner) ? raw.refiner : {};
  const inner = isPlainObject(raw.innerLoop) ? raw.innerLoop : {};
  const reviewersObj = isPlainObject(inner.reviewers) ? inner.reviewers : {};
  const legacyReviewer = isPlainObject(inner.reviewer)
    ? inner.reviewer
    : undefined;
  const server = isPlainObject(raw.server) ? raw.server : null;
  const delivery = isPlainObject(raw.delivery) ? raw.delivery : {};

  if (!server) {
    throw new ConfigError(
      `${sourceLabel}.server is required so local-loop knows how to start the app for the Blind Judge`,
    );
  }
  const serverUrl = asOptionalString(server, "url", `${sourceLabel}.server`);
  const startCommand = asOptionalString(
    server,
    "startCommand",
    `${sourceLabel}.server`,
  );
  if (!serverUrl) {
    throw new ConfigError(`${sourceLabel}.server.url is required`);
  }
  if (!startCommand) {
    throw new ConfigError(`${sourceLabel}.server.startCommand is required`);
  }

  const serverMode =
    asOptionalString(server, "mode", `${sourceLabel}.server`) ?? "judge-sbx";
  if (!SERVER_MODES.has(serverMode)) {
    throw new ConfigError(
      `${sourceLabel}.server.mode "${serverMode}" must be one of: ${[...SERVER_MODES].join(", ")}`,
    );
  }

  const landOnPass =
    asOptionalString(delivery, "landOnPass", `${sourceLabel}.delivery`) ??
    "branch";
  if (!LAND_MODES.has(landOnPass)) {
    throw new ConfigError(
      `${sourceLabel}.delivery.landOnPass "${landOnPass}" must be one of: ${[...LAND_MODES].join(", ")}`,
    );
  }

  const readyUrls = asStringArray(
    server,
    "readyUrls",
    `${sourceLabel}.server`,
    [serverUrl],
  );

  const adversarialReviewer = parseReviewerBlock(
    reviewersObj.adversarial ?? legacyReviewer,
    `${sourceLabel}.innerLoop.reviewers.adversarial`,
    DEFAULT_ADVERSARIAL_REVIEWER_DOCS,
  );
  const architectureReviewer = parseReviewerBlock(
    reviewersObj.architecture,
    `${sourceLabel}.innerLoop.reviewers.architecture`,
    DEFAULT_ARCHITECTURE_REVIEWER_DOCS,
  );

  return {
    kind: "app",
    sandbox: {
      template: asOptionalString(sandbox, "template", `${sourceLabel}.sandbox`),
      bootstrapCommand: asOptionalString(
        sandbox,
        "bootstrapCommand",
        `${sourceLabel}.sandbox`,
      ),
      refinerNetwork: asNetworkProfile(
        sandbox,
        "refinerNetwork",
        `${sourceLabel}.sandbox`,
        "docs",
      ),
      coderNetwork: asNetworkProfile(
        sandbox,
        "coderNetwork",
        `${sourceLabel}.sandbox`,
        "docs",
      ),
      gateNetwork: asNetworkProfile(
        sandbox,
        "gateNetwork",
        `${sourceLabel}.sandbox`,
        "balanced",
      ),
      judgeServerNetwork: asNetworkProfile(
        sandbox,
        "judgeServerNetwork",
        `${sourceLabel}.sandbox`,
        "balanced",
      ),
      env: asStringRecord(sandbox, "env", `${sourceLabel}.sandbox`),
    },
    tickets: {
      dir:
        asOptionalString(tickets, "dir", `${sourceLabel}.tickets`) ??
        ".tickets",
      specsDir:
        asOptionalString(tickets, "specsDir", `${sourceLabel}.tickets`) ??
        ".specs",
      ignoreDirs: asStringArray(
        tickets,
        "ignoreDirs",
        `${sourceLabel}.tickets`,
        ["templates"],
      ),
    },
    refiner: {
      enabled: refiner.enabled !== false,
      contextFiles: asStringArray(
        refiner,
        "contextFiles",
        `${sourceLabel}.refiner`,
        DEFAULT_REFINER_DOCS,
      ),
      instructions:
        asOptionalString(refiner, "instructions", `${sourceLabel}.refiner`) ??
        "",
    },
    innerLoop: {
      maxIterations: asPositiveInt(
        inner,
        "maxIterations",
        `${sourceLabel}.innerLoop`,
        3,
      ),
      coderVerifyCommand: asOptionalString(
        inner,
        "coderVerifyCommand",
        `${sourceLabel}.innerLoop`,
      ),
      gateCommand: asOptionalString(
        inner,
        "gateCommand",
        `${sourceLabel}.innerLoop`,
      ),
      gateSandbox: inner.gateSandbox !== false,
      reviewers: {
        adversarial: adversarialReviewer,
        architecture: architectureReviewer,
      },
    },
    server: {
      mode: serverMode,
      url: serverUrl,
      setupCommand: asOptionalString(
        server,
        "setupCommand",
        `${sourceLabel}.server`,
      ),
      startCommand,
      readyUrls,
      readyCommand: asOptionalString(
        server,
        "readyCommand",
        `${sourceLabel}.server`,
      ),
      readyTimeoutSeconds: asPositiveInt(
        server,
        "readyTimeoutSeconds",
        `${sourceLabel}.server`,
        90,
      ),
      teardownCommand: asOptionalString(
        server,
        "teardownCommand",
        `${sourceLabel}.server`,
      ),
      env: asStringRecord(server, "env", `${sourceLabel}.server`),
    },
    delivery: {
      baseBranch:
        asOptionalString(delivery, "baseBranch", `${sourceLabel}.delivery`) ??
        "HEAD",
      branchPrefix:
        asOptionalString(delivery, "branchPrefix", `${sourceLabel}.delivery`) ??
        "local-loop/",
      landOnPass,
    },
  };
}

export function parseSpecConfigObject(raw, sourceLabel = "specConfig") {
  if (raw.kind !== undefined && raw.kind !== "spec") {
    throw new ConfigError(
      `${sourceLabel}.kind must be "spec" (received "${String(raw.kind)}")`,
    );
  }

  const passingScore = raw.passingScore ?? 1.0;
  if (
    typeof passingScore !== "number" ||
    Number.isNaN(passingScore) ||
    passingScore <= 0 ||
    passingScore > 1
  ) {
    throw new ConfigError(
      `${sourceLabel}.passingScore must be a number in (0, 1]`,
    );
  }

  const sandbox = isPlainObject(raw.sandbox) ? raw.sandbox : {};
  const browserMcp = isPlainObject(raw.browserMcp) ? raw.browserMcp : {};
  const judge = isPlainObject(raw.judge) ? raw.judge : {};

  return {
    kind: "spec",
    passingScore,
    maxOuterAttempts: asPositiveInt(
      raw,
      "maxOuterAttempts",
      sourceLabel,
      3,
    ),
    enforceVerbatimHints: raw.enforceVerbatimHints !== false,
    sandbox: {
      template: asOptionalString(sandbox, "template", `${sourceLabel}.sandbox`),
      judgeNetwork: asNetworkProfile(
        sandbox,
        "judgeNetwork",
        `${sourceLabel}.sandbox`,
        "locked",
      ),
    },
    browserMcp: {
      enabled: browserMcp.enabled !== false,
      name:
        asOptionalString(browserMcp, "name", `${sourceLabel}.browserMcp`) ??
        "playwright",
      command: asOptionalString(
        browserMcp,
        "command",
        `${sourceLabel}.browserMcp`,
      ),
      args:
        browserMcp.args !== undefined
          ? asStringArray(browserMcp, "args", `${sourceLabel}.browserMcp`)
          : undefined,
    },
    judge: {
      command: asOptionalString(judge, "command", `${sourceLabel}.judge`),
      promptFile:
        asOptionalString(judge, "promptFile", `${sourceLabel}.judge`) ??
        "JUDGE.md",
      defaultTarget:
        asOptionalString(judge, "defaultTarget", `${sourceLabel}.judge`) ??
        "all files in scenarios/",
      promptTemplate: asOptionalString(
        judge,
        "promptTemplate",
        `${sourceLabel}.judge`,
      ),
    },
  };
}

export function loadAppConfig(appDir, explicitPath) {
  const configPath = locateProjectConfig(appDir, explicitPath);
  return {
    appDir: resolve(appDir),
    configPath,
    config: parseAppConfigObject(readYamlConfigFile(configPath), configPath),
  };
}

export function loadSpecConfig(specDir, explicitPath) {
  const configPath = locateProjectConfig(specDir, explicitPath);
  return {
    specDir: resolve(specDir),
    configPath,
    config: parseSpecConfigObject(readYamlConfigFile(configPath), configPath),
  };
}
