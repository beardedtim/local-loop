import { execFileSync, spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";

export const AGY_WORKLOAD = "sbx/antigravity:latest";
export const PREFERRED_TEMPLATES = [
  "local-loop-agy:toolchain",
  "local-loop-agy:authed",
  "yahs-agy:toolchain",
  "yahs-agy:authed",
];

const ESSENTIAL_GLOBAL_RULE_IDS = new Set([
  "default-ai-services",
  "default-cert-validation",
]);

const ALL_HTTP_METHODS = [
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
];

const NETWORK_PROFILE_DEFS = {
  locked: {
    strictAllowlist: true,
    allowHosts: [
      "generativelanguage.googleapis.com:443",
      "daily-cloudcode-pa.googleapis.com:443",
      "cloudcode-pa.googleapis.com:443",
      "oauth2.googleapis.com:443",
      "api.anthropic.com:443",
      "api.openai.com:443",
    ],
    allowHttp: [],
    denyHosts: [
      "github.com",
      "api.github.com",
      "registry.npmjs.org",
      "*.npmjs.org",
    ],
    denyHttp: [],
  },
  "deps-ro": {
    extends: "locked",
    strictAllowlist: true,
    allowHosts: [],
    allowHttp: [
      { host: "registry.npmjs.org:443", methods: "GET,HEAD", path: "/**" },
    ],
    denyHosts: ["github.com", "api.github.com"],
    denyHttp: [],
  },
  docs: {
    extends: "deps-ro",
    strictAllowlist: true,
    allowHosts: [
      "developer.mozilla.org:443",
      "nodejs.org:443",
      "effect.website:443",
      "playwright.dev:443",
      "vitest.dev:443",
      "opentelemetry.io:443",
      "open-telemetry.github.io:443",
      "grafana.com:443",
    ],
    allowHttp: [],
  },
  balanced: {
    strictAllowlist: false,
    allowHosts: [],
    allowHttp: [],
    denyHosts: ["github.com"],
    denyHttp: [
      {
        host: "api.github.com:443",
        methods: "POST,PUT,PATCH,DELETE",
        path: "/**",
      },
    ],
  },
  open: {
    strictAllowlist: false,
    allowHosts: ["**"],
    allowHttp: [],
    denyHosts: [],
    denyHttp: [],
  },
};

export function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

export function sanitizeSandboxName(rawName) {
  const cleaned = String(rawName)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .replace(/-{2,}/gu, "-")
    .slice(0, 63)
    .replace(/-+$/gu, "");
  if (cleaned.length < 2 || cleaned === "default") {
    throw new Error(`Invalid sandbox name derived from "${rawName}"`);
  }
  return cleaned;
}

export function assertDisjointDirectories(appDir, specDir) {
  const appAbs = resolve(appDir);
  const specAbs = resolve(specDir);
  const relA = relative(appAbs, specAbs).replaceAll("\\", "/");
  const relB = relative(specAbs, appAbs).replaceAll("\\", "/");
  const nested =
    appAbs === specAbs ||
    relA === "" ||
    (!relA.startsWith("../") && relA !== "..") ||
    relB === "" ||
    (!relB.startsWith("../") && relB !== "..");
  if (nested) {
    throw new Error(
      `Airlock violation: app folder (${appAbs}) and spec folder (${specAbs}) must be completely separate non-nested directories.`,
    );
  }
}

export function parseTemplateTagPresent(templateLsOutput, tag) {
  const [repo, tagPart = "latest"] = tag.split(":", 2);
  return String(templateLsOutput)
    .split(/\r?\n/u)
    .some((line) => {
      const cols = line.trim().split(/\s+/u);
      const first = cols[0];
      return (
        first !== undefined &&
        (first === repo || first.endsWith(`/${repo}`)) &&
        cols[1] === tagPart
      );
    });
}

export function resolvePreferredTemplate(
  templateLsOutput,
  preferred = PREFERRED_TEMPLATES,
) {
  for (const tag of preferred) {
    if (parseTemplateTagPresent(templateLsOutput, tag)) {
      return tag;
    }
  }
  return undefined;
}

function splitHostPort(resource) {
  const trimmed = String(resource).trim().toLowerCase();
  if (trimmed === "**") {
    return { host: "**", port: null };
  }
  const idx = trimmed.lastIndexOf(":");
  if (idx > 0 && /^\d+$/u.test(trimmed.slice(idx + 1))) {
    return { host: trimmed.slice(0, idx), port: trimmed.slice(idx + 1) };
  }
  return { host: trimmed, port: null };
}

function normalizeHostPort(resource) {
  const { host, port } = splitHostPort(resource);
  return host === "**" ? "**" : `${host}:${port ?? "443"}`;
}

function sbxPatternMatchesHost(patternResource, targetResource) {
  const pat = splitHostPort(patternResource);
  const tgt = splitHostPort(targetResource);
  if (pat.port !== null && pat.port !== (tgt.port ?? "443")) {
    return false;
  }
  if (pat.host === "**") {
    return true;
  }
  if (tgt.host === "**") {
    return false;
  }
  const regexBody = pat.host
    .replace(/[.+?^${}()|[\]\\]/gu, "\\$&")
    .replace(/\*\*/gu, "\0MULTI\0")
    .replace(/\*/gu, "[^.]+")
    .replace(/\0MULTI\0/gu, ".+");
  return new RegExp(`^${regexBody}$`, "u").test(tgt.host);
}

function resolveNetworkProfile(name) {
  const def = NETWORK_PROFILE_DEFS[name];
  if (!def) {
    throw new Error(`Unknown network profile: ${name}`);
  }
  const parent = def.extends
    ? resolveNetworkProfile(def.extends)
    : {
        strictAllowlist: false,
        allowHosts: [],
        allowHttp: [],
        denyHosts: [],
        denyHttp: [],
      };
  const allowHosts = [...new Set([...parent.allowHosts, ...def.allowHosts])];
  const allowHttp = [...parent.allowHttp, ...def.allowHttp];
  const permitted = [...allowHosts, ...allowHttp.map((r) => r.host)];
  const baseDeny = def.denyHosts ?? parent.denyHosts;
  const denyHosts = baseDeny.filter(
    (denyPat) => !permitted.some((ok) => sbxPatternMatchesHost(denyPat, ok)),
  );
  return {
    strictAllowlist: Boolean(def.strictAllowlist || parent.strictAllowlist),
    allowHosts,
    allowHttp,
    denyHosts,
    denyHttp: def.denyHttp ?? parent.denyHttp,
  };
}

function chunkList(items, size = 40) {
  const chunks = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

export function planNetworkPolicyCommands(
  sandboxName,
  profileName,
  globalRules = [],
) {
  const resolved = resolveNetworkProfile(profileName);
  if (resolved.allowHosts.includes("**")) {
    return [
      [
        "policy",
        "allow",
        "network",
        "--no-input",
        "--sandbox",
        sandboxName,
        "--protocol",
        "tcp,udp",
        "**",
      ],
    ];
  }

  const activeGlobals = globalRules.filter(
    (r) =>
      r.scope === "global" &&
      r.decision === "allow" &&
      r.resource_type === "network" &&
      r.status === "active",
  );
  const globalPatterns = [];
  const essential = [];
  const nonEssential = [];
  for (const rule of activeGlobals) {
    const isEssential = rule.id && ESSENTIAL_GLOBAL_RULE_IDS.has(rule.id);
    for (const res of rule.resources ?? []) {
      globalPatterns.push(res);
      (isEssential ? essential : nonEssential).push(res);
    }
  }

  const commands = [];
  const missingAllows = resolved.allowHosts.filter(
    (h) =>
      !globalPatterns.some((pat) =>
        sbxPatternMatchesHost(pat, normalizeHostPort(h)),
      ),
  );
  for (const chunk of chunkList(missingAllows)) {
    commands.push([
      "policy",
      "allow",
      "network",
      "--no-input",
      "--sandbox",
      sandboxName,
      chunk.join(","),
    ]);
  }

  for (const httpRule of resolved.allowHttp) {
    const target = normalizeHostPort(httpRule.host);
    const allowedMethods = new Set(
      (httpRule.methods ?? "GET,HEAD")
        .split(",")
        .map((m) => m.trim().toUpperCase())
        .filter(Boolean),
    );
    const pathGlob = httpRule.path ?? "/**";
    const alreadyGloballyAllowed = globalPatterns.some((pat) =>
      sbxPatternMatchesHost(pat, target),
    );
    if (alreadyGloballyAllowed) {
      const blocked = ALL_HTTP_METHODS.filter((m) => !allowedMethods.has(m));
      if (blocked.length > 0) {
        commands.push([
          "policy",
          "deny",
          "network",
          "--no-input",
          "--sandbox",
          sandboxName,
          "--method",
          blocked.join(","),
          "--path",
          pathGlob,
          target,
        ]);
      }
    } else {
      commands.push([
        "policy",
        "allow",
        "network",
        "--no-input",
        "--sandbox",
        sandboxName,
        "--method",
        [...allowedMethods].join(","),
        "--path",
        pathGlob,
        target,
      ]);
    }
  }

  const protectedHosts = [
    ...resolved.allowHosts.map(normalizeHostPort),
    ...resolved.allowHttp.map((r) => normalizeHostPort(r.host)),
    ...essential,
  ];
  const denySet = new Set(resolved.denyHosts);
  if (resolved.strictAllowlist) {
    for (const res of nonEssential) {
      if (!protectedHosts.some((ok) => sbxPatternMatchesHost(res, ok))) {
        denySet.add(res);
      }
    }
  }
  for (const chunk of chunkList([...denySet])) {
    commands.push([
      "policy",
      "deny",
      "network",
      "--no-input",
      "--sandbox",
      sandboxName,
      chunk.join(","),
    ]);
  }
  for (const denyRule of resolved.denyHttp) {
    commands.push([
      "policy",
      "deny",
      "network",
      "--no-input",
      "--sandbox",
      sandboxName,
      "--method",
      denyRule.methods ?? "POST,PUT,PATCH,DELETE",
      "--path",
      denyRule.path ?? "/**",
      normalizeHostPort(denyRule.host),
    ]);
  }
  return commands;
}

export function planSbxCreateArgs({
  sandboxName,
  primaryWorkspace,
  extraMounts = [],
  template,
  clone = false,
  env = {},
}) {
  const args = ["create", "--no-input", "--name", sandboxName];
  if (template) {
    args.push("--pull", "never", "-t", template);
  }
  if (clone) {
    args.push("--clone");
  }
  for (const [key, val] of Object.entries(env)) {
    args.push("-e", `${key}=${val}`);
  }
  args.push(AGY_WORKLOAD, resolve(primaryWorkspace));
  for (const mount of extraMounts) {
    const src = resolve(mount.source);
    const modeSuffix = mount.mode === "rw" ? "" : ":ro";
    args.push(`${src}:${mount.target}${modeSuffix}`);
  }
  return args;
}

export function parsePublishedPortOutput(stdout, expectedSandboxPort) {
  let parsed;
  try {
    parsed = JSON.parse(String(stdout).trim());
  } catch (err) {
    throw new Error(
      `Failed to parse sbx port publish JSON output: ${err.message}\n${String(stdout).trim()}`,
    );
  }
  const entries = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.ports)
      ? parsed.ports
      : [];
  const match =
    entries.find(
      (entry) =>
        expectedSandboxPort !== undefined &&
        Number(entry?.sandbox_port) === Number(expectedSandboxPort),
    ) ?? entries[0];
  const hostPort = Number(match?.host_port);
  if (!match || !Number.isInteger(hostPort) || hostPort < 1) {
    throw new Error(
      `sbx port publish did not return a valid host_port for sandbox port ${expectedSandboxPort}:\n${String(stdout).trim()}`,
    );
  }
  return {
    hostIp: match.host_ip ?? "127.0.0.1",
    hostPort,
    sandboxPort: Number(match.sandbox_port ?? expectedSandboxPort),
    protocol: match.protocol ?? "tcp4",
  };
}

export function createHostProcessRunner() {
  return {
    run(command, args, options = {}) {
      const res = spawnSync(command, args, {
        encoding: "utf8",
        cwd: options.cwd,
        env: options.env ? { ...process.env, ...options.env } : process.env,
        maxBuffer: 64 * 1024 * 1024,
        timeout: options.timeoutMs,
        stdio: ["ignore", "pipe", "pipe"],
      });
      if (res.error) {
        return {
          status: 1,
          stdout: String(res.stdout ?? ""),
          stderr: `${res.stderr ?? ""}\n${res.error.message}`.trim(),
        };
      }
      return {
        status: res.status ?? 1,
        stdout: String(res.stdout ?? ""),
        stderr: String(res.stderr ?? ""),
      };
    },
    runAsync(command, args, options = {}) {
      return new Promise((resolvePromise) => {
        const child = spawn(command, args, {
          cwd: options.cwd,
          env: options.env ? { ...process.env, ...options.env } : process.env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        const outChunks = [];
        const errChunks = [];
        let timer;
        if (options.timeoutMs) {
          timer = setTimeout(() => {
            child.kill("SIGTERM");
          }, options.timeoutMs);
          timer.unref?.();
        }
        child.stdout?.on("data", (c) => outChunks.push(c));
        child.stderr?.on("data", (c) => errChunks.push(c));
        child.on("error", (err) => {
          if (timer) clearTimeout(timer);
          resolvePromise({
            status: 1,
            stdout: Buffer.concat(outChunks).toString("utf8"),
            stderr: `${Buffer.concat(errChunks).toString("utf8")}\n${err.message}`.trim(),
          });
        });
        child.on("close", (code) => {
          if (timer) clearTimeout(timer);
          resolvePromise({
            status: code ?? 1,
            stdout: Buffer.concat(outChunks).toString("utf8"),
            stderr: Buffer.concat(errChunks).toString("utf8"),
          });
        });
      });
    },
    spawn(command, args, options = {}) {
      const child = spawn(command, args, {
        cwd: options.cwd,
        env: options.env ? { ...process.env, ...options.env } : process.env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const outChunks = [];
      const errChunks = [];
      child.stdout?.on("data", (c) => outChunks.push(c));
      child.stderr?.on("data", (c) => errChunks.push(c));
      const exited = new Promise((resolvePromise) => {
        child.on("error", (err) => {
          resolvePromise({
            status: 1,
            stdout: Buffer.concat(outChunks).toString("utf8"),
            stderr: `${Buffer.concat(errChunks).toString("utf8")}\n${err.message}`.trim(),
          });
        });
        child.on("close", (code) => {
          resolvePromise({
            status: code ?? 1,
            stdout: Buffer.concat(outChunks).toString("utf8"),
            stderr: Buffer.concat(errChunks).toString("utf8"),
          });
        });
      });
      return {
        pid: child.pid,
        exited,
        kill(signal = "SIGTERM") {
          try {
            child.kill(signal);
          } catch {
            // Already exited.
          }
        },
      };
    },
  };
}

export function makeSbxDriver({
  sbxBin = "sbx",
  runner = createHostProcessRunner(),
} = {}) {
  function runChecked(cmd, args, label) {
    const res = runner.run(cmd, args);
    if (res.status !== 0) {
      throw new Error(
        `${label} failed (exit ${res.status}):\n${(res.stderr || res.stdout).trim()}`,
      );
    }
    return res.stdout;
  }

  function listGlobalRules() {
    const res = runner.run(sbxBin, ["policy", "ls", "--json", "--no-input"]);
    if (res.status !== 0) {
      return [];
    }
    try {
      const parsed = JSON.parse(res.stdout);
      return Array.isArray(parsed?.rules) ? parsed.rules : [];
    } catch {
      return [];
    }
  }

  function detectTemplate(explicitTemplate) {
    if (explicitTemplate) {
      return explicitTemplate;
    }
    const res = runner.run(sbxBin, ["template", "ls", "--no-input"]);
    return res.status === 0
      ? resolvePreferredTemplate(res.stdout)
      : undefined;
  }

  function applyNetworkProfile(sandboxName, profileName) {
    const rules = listGlobalRules();
    const commands = planNetworkPolicyCommands(sandboxName, profileName, rules);
    for (const cmd of commands) {
      runChecked(sbxBin, cmd, `sbx policy (${profileName}) ${sandboxName}`);
    }
  }

  function removeSandbox(sandboxName) {
    runner.run(sbxBin, ["rm", "--force", "--no-input", sandboxName]);
  }

  function createSandbox({
    sandboxName,
    primaryWorkspace,
    extraMounts = [],
    template,
    clone = false,
    networkProfile = "locked",
    env = {},
  }) {
    const resolvedTemplate = detectTemplate(template);
    removeSandbox(sandboxName);
    const createArgs = planSbxCreateArgs({
      sandboxName,
      primaryWorkspace,
      extraMounts,
      template: resolvedTemplate,
      clone,
      env,
    });
    runChecked(sbxBin, createArgs, `sbx create ${sandboxName}`);
    try {
      applyNetworkProfile(sandboxName, networkProfile);
    } catch (err) {
      removeSandbox(sandboxName);
      throw err;
    }
    return { sandboxName, template: resolvedTemplate };
  }

  function buildExecArgs(sandboxName, script, { user, workdir, env = {} } = {}) {
    const args = ["exec", "--no-progress"];
    if (user) {
      args.push("-u", user);
    }
    if (workdir) {
      args.push("-w", workdir);
    }
    for (const [key, val] of Object.entries(env)) {
      args.push("-e", `${key}=${val}`);
    }
    args.push(sandboxName, "bash", "-c", script);
    return args;
  }

  function execInSandbox(sandboxName, script, options = {}) {
    return runner.run(sbxBin, buildExecArgs(sandboxName, script, options), {
      timeoutMs: options.timeoutMs,
    });
  }

  function execInSandboxAsync(sandboxName, script, options = {}) {
    if (typeof runner.runAsync === "function") {
      return runner.runAsync(
        sbxBin,
        buildExecArgs(sandboxName, script, options),
        { timeoutMs: options.timeoutMs },
      );
    }
    return Promise.resolve(execInSandbox(sandboxName, script, options));
  }

  function spawnInSandbox(sandboxName, script, options = {}) {
    if (typeof runner.spawn !== "function") {
      throw new Error("Process runner does not support spawn()");
    }
    return runner.spawn(sbxBin, buildExecArgs(sandboxName, script, options));
  }

  function publishPort(sandboxName, sandboxPort) {
    const out = runChecked(
      sbxBin,
      [
        "port",
        "publish",
        sandboxName,
        String(sandboxPort),
        "--json",
        "--no-input",
      ],
      `sbx port publish ${sandboxName}:${sandboxPort}`,
    );
    return parsePublishedPortOutput(out, sandboxPort);
  }

  function allowNetworkResource(sandboxName, resource) {
    runChecked(
      sbxBin,
      [
        "policy",
        "allow",
        "network",
        "--no-input",
        "--sandbox",
        sandboxName,
        resource,
      ],
      `sbx policy allow network (${resource}) ${sandboxName}`,
    );
  }

  function copyToSandbox(hostPath, sandboxName, destAbsPath) {
    runChecked(
      sbxBin,
      ["cp", resolve(hostPath), `${sandboxName}:${destAbsPath}`],
      `sbx cp -> ${sandboxName}:${destAbsPath}`,
    );
  }

  return {
    detectTemplate,
    createSandbox,
    applyNetworkProfile,
    allowNetworkResource,
    publishPort,
    execInSandbox,
    execInSandboxAsync,
    spawnInSandbox,
    copyToSandbox,
    removeSandbox,
  };
}

/**
 * Stage an isolated Git repository in `destDir` from `appDir` (whether `appDir`
 * is already a Git repository or a plain directory) without mutating `appDir`.
 */
export function stageSeedGitRepo(appDir, destDir, baseBranch = "HEAD") {
  rmSync(destDir, { recursive: true, force: true });
  mkdirSync(dirname(destDir), { recursive: true });

  const isGit =
    spawnSync("git", ["-C", appDir, "rev-parse", "--is-inside-work-tree"], {
      encoding: "utf8",
    }).status === 0;

  if (isGit) {
    const cloneArgs = ["clone", "--quiet", "--local"];
    if (baseBranch && baseBranch !== "HEAD") {
      cloneArgs.push("--branch", baseBranch);
    }
    cloneArgs.push(resolve(appDir), resolve(destDir));
    execFileSync("git", cloneArgs, { stdio: "pipe" });
  } else {
    cpSync(resolve(appDir), resolve(destDir), {
      recursive: true,
      filter: (src) => !src.endsWith("/.runs") && !src.includes("/.runs/"),
    });
    execFileSync("git", ["-C", destDir, "init", "-q", "-b", "main"], {
      stdio: "pipe",
    });
    execFileSync("git", ["-C", destDir, "add", "-A"], { stdio: "pipe" });
    execFileSync(
      "git",
      [
        "-C",
        destDir,
        "-c",
        "user.name=local-loop",
        "-c",
        "user.email=local-loop@local",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "seed workspace",
      ],
      { stdio: "pipe" },
    );
  }

  const baseSha = execFileSync("git", ["-C", destDir, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  return { stagedRepoDir: resolve(destDir), baseSha, sourceWasGit: isGit };
}

/**
 * Export all commits and uncommitted changes inside an Inner Loop sandbox as a
 * git bundle and apply them onto a clean host checkout at `candidateOutDir`.
 */
export function exportCandidateFromSandbox({
  sbx,
  sandboxName,
  seedRepoDir,
  bundlePath,
  candidateOutDir,
  branchName,
  commitMessage,
}) {
  const exportScript = [
    "set -euo pipefail",
    'if [ -n "$(git status --porcelain)" ]; then',
    `  git add -A && git -c user.name='local-loop' -c user.email='local-loop@local' commit -q -m ${shellQuote(commitMessage)}`,
    "fi",
    "git bundle create /tmp/local-loop-head.bundle --all >/dev/null 2>&1",
    "base64 /tmp/local-loop-head.bundle",
    "rm -f /tmp/local-loop-head.bundle",
  ].join("\n");

  const res = sbx.execInSandbox(sandboxName, exportScript);
  if (res.status !== 0) {
    throw new Error(
      `Failed to export candidate bundle from ${sandboxName}:\n${res.stderr || res.stdout}`,
    );
  }
  const b64 = res.stdout.trim();
  mkdirSync(dirname(bundlePath), { recursive: true });
  writeFileSync(bundlePath, Buffer.from(b64, "base64"));

  rmSync(candidateOutDir, { recursive: true, force: true });
  execFileSync("git", ["clone", "--quiet", "--local", seedRepoDir, candidateOutDir], {
    stdio: "pipe",
  });
  execFileSync("git", ["-C", candidateOutDir, "fetch", "--quiet", bundlePath, "HEAD"], {
    stdio: "pipe",
  });
  execFileSync(
    "git",
    ["-C", candidateOutDir, "checkout", "-q", "-B", branchName, "FETCH_HEAD"],
    { stdio: "pipe" },
  );

  const headSha = execFileSync(
    "git",
    ["-C", candidateOutDir, "rev-parse", "HEAD"],
    { encoding: "utf8" },
  ).trim();
  return { bundlePath, candidateOutDir, headSha };
}

/**
 * Package `candidateRepoDir` into a tar archive without `.git` (optional) or with
 * full tree so `/root/candidate-app` in the Judge sandbox can build and serve it.
 */
export function createCandidateTarball(candidateRepoDir, tarPath) {
  mkdirSync(dirname(tarPath), { recursive: true });
  if (existsSync(tarPath)) {
    rmSync(tarPath, { force: true });
  }
  execFileSync("tar", ["-cf", tarPath, "-C", candidateRepoDir, "."], {
    stdio: "pipe",
  });
  return tarPath;
}

export function landWinningCandidate({
  appDir,
  sourceWasGit,
  candidateRepoDir,
  bundlePath,
  branchName,
  landMode,
}) {
  if (landMode === "bundle-only" || !sourceWasGit) {
    return {
      mode: sourceWasGit ? "bundle-only" : "staged-dir",
      location: sourceWasGit ? bundlePath : candidateRepoDir,
    };
  }
  execFileSync(
    "git",
    ["-C", appDir, "fetch", "--quiet", "--force", candidateRepoDir, `${branchName}:refs/heads/${branchName}`],
    { stdio: "pipe" },
  );
  if (landMode === "merge") {
    execFileSync("git", ["-C", appDir, "merge", "--ff-only", branchName], {
      stdio: "pipe",
    });
  }
  return { mode: landMode, branchName, location: appDir };
}
