import type { OrchestrationV2OmpLoop } from "@t3tools/contracts/orchestrationV2";

/** `--while` continues while the command succeeds; `--until` continues while it fails. */
export type OmpLoopConditionMode = "until" | "while";

export type OmpLoopCommandInput = {
  /** A positive count (`5`) or a duration token (`30s`, `10m`, `1h30m`). */
  readonly limit?: string | null;
  readonly condition?: string | null;
  readonly conditionMode?: OmpLoopConditionMode;
  readonly prompt?: string | null;
};

export type OmpLoopCommandError = "invalid-limit" | "flag-prompt" | "numeric-prompt";

export type OmpLoopCommandResult =
  | { readonly ok: true; readonly command: string }
  | { readonly ok: false; readonly error: OmpLoopCommandError };

const LOOP_TIME_UNITS: Record<string, true> = {
  s: true,
  sec: true,
  secs: true,
  second: true,
  seconds: true,
  m: true,
  min: true,
  mins: true,
  minute: true,
  minutes: true,
  h: true,
  hr: true,
  hrs: true,
  hour: true,
  hours: true,
};

/** One shell word, quoted for OMP's `/loop` argument parser. */
export function quoteLoopArgument(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Normalizes a count or compact duration token (`10m`, `1h30m`), matching OMP's `/loop` parser. */
function normalizeLoopLimit(raw: string): string | null {
  const token = raw.trim();
  if (token.length === 0) return null;
  if (/^\d+$/.test(token)) {
    const count = Number(token);
    return Number.isSafeInteger(count) && count > 0 ? String(count) : null;
  }
  const normalized = token.toLowerCase();
  if (!/^(?:\d+[a-z]+)+$/.test(normalized)) return null;
  let totalMs = 0;
  for (const segment of normalized.match(/\d+[a-z]+/g) ?? []) {
    const match = /^(\d+)([a-z]+)$/.exec(segment);
    if (match === null || LOOP_TIME_UNITS[match[2] ?? ""] !== true) return null;
    const amount = Number(match[1]);
    if (!Number.isSafeInteger(amount) || amount <= 0) return null;
    totalMs += amount;
  }
  return totalMs > 0 ? normalized : null;
}

/**
 * Builds the real `/loop` message the composer sends. The composer draft becomes the loop prompt
 * when present; without one, `/loop` enables loop mode and waits for the next message. Prompts that
 * OMP's parser would read as a limit or flag are rejected instead of silently misparsed.
 */
export function buildOmpLoopCommand(input: OmpLoopCommandInput): OmpLoopCommandResult {
  const rawLimit = input.limit?.trim() ?? "";
  const limit = rawLimit.length === 0 ? null : normalizeLoopLimit(rawLimit);
  if (rawLimit.length > 0 && limit === null) return { ok: false, error: "invalid-limit" };
  const condition = input.condition?.trim() ?? "";
  const prompt = input.prompt?.trim() ?? "";
  if (prompt.startsWith("--")) return { ok: false, error: "flag-prompt" };
  // Without a limit or condition in front, a leading number-shaped prompt would parse as the limit.
  if (limit === null && condition.length === 0 && /^[+-]?\d/.test(prompt)) {
    return { ok: false, error: "numeric-prompt" };
  }
  const parts = ["/loop"];
  if (limit !== null) parts.push(limit);
  if (condition.length > 0) {
    parts.push(
      input.conditionMode === "while" ? "--while" : "--until",
      quoteLoopArgument(condition),
    );
  }
  if (prompt.length > 0) parts.push(prompt);
  return { ok: true, command: parts.join(" ") };
}

/** Milliseconds left on a duration-limited loop, from its runtime deadline. */
export function ompLoopRemainingMs(loop: OrchestrationV2OmpLoop, nowMs: number): number | null {
  if (loop.limit?.kind !== "duration") return null;
  return Math.max(0, loop.limit.deadlineMs - nowMs);
}
