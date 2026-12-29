import { readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";

export const JUDGE_VERDICT_SCHEMA = {
  type: "object",
  properties: {
    satisfaction: { type: "number", minimum: 0, maximum: 1 },
    hints: {
      type: "array",
      items: { type: "string" },
    },
  },
  required: ["satisfaction", "hints"],
  additionalProperties: false,
};

const TEXT_EXTENSIONS = new Set([
  ".feature",
  ".md",
  ".yaml",
  ".yml",
  ".json",
  ".txt",
]);

const HINT_TAG_REGEX = /@hint(?:[-:]\d+)?\(\s*"((?:[^"\\]|\\.)*)"\s*\)/gu;

export class AirlockLeakError extends Error {
  constructor(message) {
    super(message);
    this.name = "AirlockLeakError";
  }
}

function unescapeHintString(raw) {
  return raw
    .replace(/\\"/gu, '"')
    .replace(/\\n/gu, "\n")
    .replace(/\\\\/gu, "\\")
    .trim();
}

export function collectAllowedSpecHints(specDir) {
  const featureHints = new Set();
  const otherHints = new Set();

  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) {
        continue;
      }
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const ext = extname(entry.name);
        if (!TEXT_EXTENSIONS.has(ext)) {
          continue;
        }
        const bucket = ext === ".feature" ? featureHints : otherHints;
        const text = readFileSync(full, "utf8");
        for (const match of text.matchAll(HINT_TAG_REGEX)) {
          const decoded = unescapeHintString(match[1] ?? "");
          if (decoded.length > 0) {
            bucket.add(decoded);
          }
        }
      }
    }
  }

  walk(specDir);
  return featureHints.size > 0 ? featureHints : otherHints;
}

/**
 * Strip all Judge output down to strictly `{ attempt, satisfaction, passingScore, passed, hints }`
 * and optionally verify every emitted hint is a verbatim human-authored `@hint-*("...")` tag
 * from `specDir`.
 */
export function sanitizeAndVerifyJudgeVerdict(
  rawVerdict,
  {
    specDir,
    attempt,
    passingScore = 1.0,
    enforceVerbatimHints = true,
  },
) {
  if (
    typeof rawVerdict !== "object" ||
    rawVerdict === null ||
    Array.isArray(rawVerdict)
  ) {
    throw new AirlockLeakError("Judge verdict must be a JSON object");
  }

  const rawScore = rawVerdict.satisfaction;
  if (
    typeof rawScore !== "number" ||
    Number.isNaN(rawScore) ||
    !Number.isFinite(rawScore) ||
    rawScore < 0 ||
    rawScore > 1
  ) {
    throw new AirlockLeakError(
      `Judge verdict "satisfaction" must be a number in [0, 1] (got ${String(rawScore)})`,
    );
  }

  if (!Array.isArray(rawVerdict.hints)) {
    throw new AirlockLeakError('Judge verdict "hints" must be an array');
  }

  const allowedHints =
    enforceVerbatimHints && specDir ? collectAllowedSpecHints(specDir) : null;

  const dedupedHints = [];
  const seen = new Set();
  for (const item of rawVerdict.hints) {
    if (typeof item !== "string") {
      throw new AirlockLeakError("Every entry in Judge hints must be a string");
    }
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    if (allowedHints && allowedHints.size > 0 && !allowedHints.has(trimmed)) {
      throw new AirlockLeakError(
        `Airlock blocked non-verbatim Judge hint not present in spec @hint tags: "${trimmed.slice(0, 120)}"`,
      );
    }
    seen.add(trimmed);
    dedupedHints.push(trimmed);
  }

  const satisfaction = Math.round(rawScore * 1000) / 1000;
  const passed = satisfaction >= passingScore;

  return {
    attempt,
    satisfaction,
    passingScore,
    passed,
    hints: passed ? [] : dedupedHints,
  };
}

/**
 * Build the strictly redacted payload handed into the next Inner Loop sandbox.
 */
export function toCoderJudgeFeedback(verdict) {
  return {
    attempt: verdict.attempt,
    satisfaction: verdict.satisfaction,
    passingScore: verdict.passingScore,
    hints: [...verdict.hints],
  };
}
