import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { parse as parseYaml } from "yaml";

const FRONTMATTER_REGEX = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/u;
const HEADING_REGEX = /^#\s+(.+?)\s*$/mu;

export class EpicDiscoveryError extends Error {
  constructor(message) {
    super(message);
    this.name = "EpicDiscoveryError";
  }
}

export function parseMarkdownFrontmatter(markdown, filePath = "<markdown>") {
  const match = FRONTMATTER_REGEX.exec(markdown);
  if (!match) {
    return { frontmatter: {}, body: markdown };
  }
  let parsed;
  try {
    parsed = parseYaml(match[1] ?? "");
  } catch (err) {
    throw new EpicDiscoveryError(
      `Invalid YAML frontmatter in ${filePath}: ${err.message}`,
    );
  }
  const frontmatter =
    typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? parsed
      : {};
  const body = markdown.slice(match[0].length);
  return { frontmatter, body };
}

export function setFrontmatterStatus(markdown, nextStatus) {
  const match = FRONTMATTER_REGEX.exec(markdown);
  if (!match) {
    return markdown;
  }
  const fmBlock = match[1] ?? "";
  if (/^\s*status\s*:/mu.test(fmBlock)) {
    const updatedFm = fmBlock.replace(
      /^(\s*status\s*:\s*).*$/mu,
      `$1${nextStatus}`,
    );
    return `${match[0].replace(fmBlock, updatedFm)}${markdown.slice(match[0].length)}`;
  }
  return markdown;
}

function extractTitle(body, fallback) {
  const m = HEADING_REGEX.exec(body);
  return m?.[1]?.trim() || fallback;
}

function normalizeStringArray(val) {
  if (!Array.isArray(val)) {
    return [];
  }
  return val
    .filter((item) => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean);
}

function normalizeStatus(raw) {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "todo";
  if (s === "done" || s === "completed") {
    return "done";
  }
  if (s === "doing" || s === "in_progress" || s === "in-progress") {
    return "doing";
  }
  return "todo";
}

/**
 * Compute topological execution waves for items with `{ id, status, blockedBy }`.
 * Blockers that are already `done` or outside the item set (e.g. an earlier epic's ticket)
 * are treated as satisfied unless they refer to an active sibling ticket.
 */
export function computeExecutionWaves(items, label = "ticket") {
  const byId = new Map(items.map((item) => [item.id, item]));
  const remaining = items.filter((item) => item.status !== "done");
  const satisfied = new Set(
    items.filter((item) => item.status === "done").map((item) => item.id),
  );
  const waves = [];
  const pending = new Map(remaining.map((item) => [item.id, item]));

  while (pending.size > 0) {
    const ready = [];
    for (const item of pending.values()) {
      const hasUnsatisfiedSibling = item.blockedBy.some(
        (depId) => byId.has(depId) && !satisfied.has(depId),
      );
      if (!hasUnsatisfiedSibling) {
        ready.push(item);
      }
    }
    if (ready.length === 0) {
      const stuck = [...pending.values()]
        .map((i) => `${i.id} (blocked_by: ${i.blockedBy.join(", ")})`)
        .join("; ");
      throw new EpicDiscoveryError(
        `Dependency cycle or unresolvable ${label} blocked_by graph: ${stuck}`,
      );
    }
    waves.push(ready.map((r) => r.id));
    for (const item of ready) {
      satisfied.add(item.id);
      pending.delete(item.id);
    }
  }

  return waves;
}

function findMatchingSpecFiles(appDir, specsRelDir, epicSlug, epicId) {
  if (!specsRelDir) {
    return [];
  }
  const specsAbs = resolve(appDir, specsRelDir);
  if (!existsSync(specsAbs)) {
    return [];
  }
  const matches = [];
  for (const entry of readdirSync(specsAbs, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) {
      continue;
    }
    const lower = entry.name.toLowerCase();
    const numMatch = /(\d+)/u.exec(epicId ?? "");
    const numToken = numMatch ? numMatch[1].padStart(4, "0") : null;
    if (
      lower.includes(epicSlug.toLowerCase()) ||
      (numToken && lower.startsWith(`${numToken}-`))
    ) {
      matches.push(
        relative(appDir, join(specsAbs, entry.name)).replaceAll("\\", "/"),
      );
    }
  }
  return matches.sort();
}

export function loadEpicFromFolder(
  appDir,
  epicFolderAbs,
  { specsDir = ".specs" } = {},
) {
  const epicMdPath = join(epicFolderAbs, "EPIC.md");
  if (!existsSync(epicMdPath)) {
    throw new EpicDiscoveryError(`Missing EPIC.md in ${epicFolderAbs}`);
  }
  const slug = basename(epicFolderAbs);
  const rawEpic = readFileSync(epicMdPath, "utf8");
  const { frontmatter: epicFm, body: epicBody } = parseMarkdownFrontmatter(
    rawEpic,
    epicMdPath,
  );
  const epicId =
    typeof epicFm.id === "string" && epicFm.id.trim()
      ? epicFm.id.trim()
      : slug;
  const epicStatus = normalizeStatus(epicFm.status);
  const epicBlockedBy = normalizeStringArray(epicFm.blocked_by);
  const epicTitle = extractTitle(epicBody, slug);

  const ticketEntries = readdirSync(epicFolderAbs, { withFileTypes: true })
    .filter(
      (e) =>
        e.isFile() &&
        e.name.endsWith(".md") &&
        e.name.toUpperCase() !== "EPIC.MD",
    )
    .sort((a, b) => a.name.localeCompare(b.name));

  const tickets = ticketEntries.map((entry) => {
    const absPath = join(epicFolderAbs, entry.name);
    const relPath = relative(appDir, absPath).replaceAll("\\", "/");
    const raw = readFileSync(absPath, "utf8");
    const { frontmatter: fm, body } = parseMarkdownFrontmatter(raw, absPath);
    const fileStem = entry.name.replace(/\.md$/iu, "");
    return {
      id:
        typeof fm.id === "string" && fm.id.trim() ? fm.id.trim() : fileStem,
      title: extractTitle(body, fileStem),
      status: normalizeStatus(fm.status),
      blockedBy: normalizeStringArray(fm.blocked_by),
      relPath,
    };
  });

  const waves = computeExecutionWaves(tickets, `ticket in epic "${slug}"`);
  const specFiles = findMatchingSpecFiles(appDir, specsDir, slug, epicId);

  return {
    id: epicId,
    slug,
    title: epicTitle,
    status: epicStatus,
    blockedBy: epicBlockedBy,
    epicRelPath: relative(appDir, epicMdPath).replaceAll("\\", "/"),
    specFiles,
    tickets,
    waves,
    completedTickets: tickets.filter((t) => t.status === "done").length,
    remainingTickets: tickets.filter((t) => t.status !== "done").length,
  };
}

export function discoverEpics(
  appDir,
  { ticketsDir = ".tickets", specsDir = ".specs", ignoreDirs = ["templates"] } = {},
) {
  const resolvedApp = resolve(appDir);
  const ticketsRoot = resolve(resolvedApp, ticketsDir);
  if (!existsSync(ticketsRoot)) {
    return [];
  }
  const ignored = new Set(ignoreDirs.map((d) => d.toLowerCase()));
  const epics = [];

  for (const entry of readdirSync(ticketsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) {
      continue;
    }
    if (ignored.has(entry.name.toLowerCase())) {
      continue;
    }
    const folderAbs = join(ticketsRoot, entry.name);
    if (!existsSync(join(folderAbs, "EPIC.md"))) {
      continue;
    }
    epics.push(loadEpicFromFolder(resolvedApp, folderAbs, { specsDir }));
  }

  epics.sort((a, b) => a.id.localeCompare(b.id) || a.slug.localeCompare(b.slug));
  return epics;
}

export function selectEpicsToRun(epics, epicSelector, { allEpics = false } = {}) {
  const doneEpicIds = new Set(
    epics
      .filter((e) => e.status === "done" && e.remainingTickets === 0)
      .map((e) => e.id),
  );
  const doneEpicSlugs = new Set(
    epics
      .filter((e) => e.status === "done" && e.remainingTickets === 0)
      .map((e) => e.slug),
  );

  if (epicSelector) {
    const trimmed = epicSelector.trim();
    const match = epics.find(
      (e) =>
        e.id === trimmed ||
        e.slug === trimmed ||
        e.epicRelPath === trimmed ||
        e.epicRelPath.startsWith(`${trimmed}/`),
    );
    if (!match) {
      const available = epics.map((e) => `${e.slug} (${e.id})`).join(", ");
      throw new EpicDiscoveryError(
        `Epic "${trimmed}" not found. Available epics: ${available || "(none)"}`,
      );
    }
    return [match];
  }

  const actionable = epics.filter(
    (e) => e.status !== "done" || e.remainingTickets > 0,
  );
  if (actionable.length === 0) {
    return [];
  }

  if (allEpics) {
    // Topological order across remaining epics
    const waves = computeExecutionWaves(
      epics.map((e) => ({
        id: e.id,
        status: e.status === "done" && e.remainingTickets === 0 ? "done" : "todo",
        blockedBy: e.blockedBy,
      })),
      "epic",
    );
    const byId = new Map(epics.map((e) => [e.id, e]));
    return waves.flat().map((id) => byId.get(id)).filter(Boolean);
  }

  // Pick the first actionable epic whose epic-level blockers are satisfied
  const unblocked = actionable.find((e) =>
    e.blockedBy.every(
      (dep) =>
        doneEpicIds.has(dep) ||
        doneEpicSlugs.has(dep) ||
        !epics.some((other) => other.id === dep || other.slug === dep),
    ),
  );
  if (!unblocked) {
    const summary = actionable
      .map((e) => `${e.slug} (${e.id}, blocked_by: ${e.blockedBy.join(", ")})`)
      .join("; ");
    throw new EpicDiscoveryError(
      `No unblocked incomplete epics available to run: ${summary}`,
    );
  }
  return [unblocked];
}

export function createSyntheticAdHocEpic(taskText) {
  return {
    id: "epic-adhoc",
    slug: "adhoc-task",
    title: "Ad-hoc Epic Task",
    status: "todo",
    blockedBy: [],
    epicRelPath: null,
    specFiles: [],
    tickets: [
      {
        id: "ticket-adhoc-1",
        title: "Implement requested goal end-to-end",
        status: "todo",
        blockedBy: [],
        relPath: "/workspace/loop-input/task.md",
      },
    ],
    waves: [["ticket-adhoc-1"]],
    completedTickets: 0,
    remainingTickets: 1,
    adHocTaskText: taskText,
  };
}
