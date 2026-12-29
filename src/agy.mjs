import { shellQuote } from "./sbx.mjs";

export function buildAgyGuestScript({
  prompt,
  jsonSchema,
  conversationId,
  model,
  effort,
}) {
  if (typeof prompt !== "string" || prompt.trim().length === 0) {
    throw new Error("buildAgyGuestScript requires a non-empty prompt");
  }
  const flags = [
    "--no-server",
    "--dangerously-skip-permissions",
    "--output-format",
    "json",
  ];
  if (conversationId) {
    flags.push("-r", conversationId);
  }
  if (model) {
    flags.push("--model", model);
  }
  if (effort) {
    flags.push("--effort", effort);
  }
  if (jsonSchema) {
    flags.push(
      "--json-schema",
      typeof jsonSchema === "string" ? jsonSchema : JSON.stringify(jsonSchema),
    );
  }

  const quotedFlags = flags.map(shellQuote).join(" ");
  const quotedPrompt = shellQuote(prompt);

  return [
    "set -euo pipefail",
    'OUT_FILE="$(mktemp)"',
    'ERR_FILE="$(mktemp)"',
    'cleanup_agy_tmp() { rm -f "$OUT_FILE" "$ERR_FILE"; }',
    "trap cleanup_agy_tmp EXIT",
    "if agy login --status >/dev/null 2>&1; then",
    `  agy ${quotedFlags} -p ${quotedPrompt} </dev/null >"$OUT_FILE" 2>"$ERR_FILE" || { cat "$ERR_FILE" >&2; exit 1; }`,
    `elif [ "\${SBX_CRED_GOOGLE_MODE:-none}" != "none" ]; then`,
    `  agy --settings '{"modelProvider":"gemini"}' ${quotedFlags} -p ${quotedPrompt} </dev/null >"$OUT_FILE" 2>"$ERR_FILE" || { cat "$ERR_FILE" >&2; exit 1; }`,
    "else",
    '  echo "AGY_AUTH_MISSING: Run ./scripts/setup-sbx.sh auth (or configure sbx secret) so agy is authenticated inside sbx." >&2',
    "  exit 42",
    "fi",
    'cat "$OUT_FILE"',
  ].join("\n");
}

function tryParseJson(text) {
  try {
    const val = JSON.parse(text);
    return typeof val === "object" && val !== null && !Array.isArray(val)
      ? val
      : null;
  } catch {
    return null;
  }
}

export function parseJsonEnvelope(rawStdout, label = "agy") {
  const trimmed = String(rawStdout ?? "").trim();
  if (!trimmed) {
    throw new Error(`${label} produced empty output`);
  }
  const direct = tryParseJson(trimmed);
  if (direct) {
    return direct;
  }
  const lines = trimmed.split(/\r?\n/u);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const candidate = tryParseJson(lines[i].trim());
    if (candidate) {
      return candidate;
    }
  }
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    const sliced = tryParseJson(trimmed.slice(firstBrace, lastBrace + 1));
    if (sliced) {
      return sliced;
    }
  }
  throw new Error(
    `${label} output did not contain a valid JSON object:\n${trimmed.slice(0, 400)}`,
  );
}

export function extractAgyTurnResult(rawStdout, requiredKey = null, label = "agy") {
  const envelope = parseJsonEnvelope(rawStdout, label);
  const conversationId =
    typeof envelope.conversation_id === "string"
      ? envelope.conversation_id
      : typeof envelope.conversationId === "string"
        ? envelope.conversationId
        : null;

  const hasRequired = (obj) =>
    obj !== null &&
    typeof obj === "object" &&
    !Array.isArray(obj) &&
    (requiredKey === null || requiredKey in obj);

  if (hasRequired(envelope.structured_output)) {
    return { conversationId, structured: envelope.structured_output, envelope };
  }
  if (typeof envelope.response === "string") {
    const inner = tryParseJson(envelope.response.trim());
    if (hasRequired(inner)) {
      return { conversationId, structured: inner, envelope };
    }
  }
  if (hasRequired(envelope)) {
    return { conversationId, structured: envelope, envelope };
  }
  throw new Error(
    `Could not locate expected structured output${requiredKey ? ` ("${requiredKey}")` : ""} from ${label}: ${JSON.stringify(envelope).slice(0, 400)}`,
  );
}
