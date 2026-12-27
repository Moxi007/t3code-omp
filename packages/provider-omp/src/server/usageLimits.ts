import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import {
  providerProbeEnvironment,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import { safeEpochDateTime } from "./common.ts";
import { field, stringField } from "./generation.ts";

const decodePayload = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

function resolveUsedPercent(limit: Record<string, unknown>): number | undefined {
  const amount = field(limit, "amount");
  const usedFraction = field(amount, "usedFraction");
  if (typeof usedFraction === "number" && Number.isFinite(usedFraction)) {
    return clampPercent(usedFraction * 100);
  }
  const remainingFraction = field(amount, "remainingFraction");
  if (typeof remainingFraction === "number" && Number.isFinite(remainingFraction)) {
    return clampPercent((1 - remainingFraction) * 100);
  }
  const used = field(amount, "used");
  const max = field(amount, "limit");
  if (
    typeof used === "number" &&
    typeof max === "number" &&
    Number.isFinite(used) &&
    Number.isFinite(max) &&
    max > 0
  ) {
    return clampPercent((used / max) * 100);
  }
  if (stringField(limit, "status") === "exhausted") return 100;
  return undefined;
}

function windowKind(
  windowId: string,
  durationMs: number | undefined,
): ServerProviderUsageWindow["kind"] {
  const lower = windowId.toLowerCase();
  if (lower.includes("5h") || lower.includes("session") || lower.includes("rolling")) {
    return "session";
  }
  if (lower.includes("7d") || lower.includes("week")) return "weekly";
  if (lower.includes("month") || lower.includes("30d")) return "monthly";
  if (durationMs !== undefined && Number.isFinite(durationMs) && durationMs > 0) {
    if (durationMs <= 12 * 3_600_000) return "session";
    if (durationMs <= 8 * 86_400_000) return "weekly";
    if (durationMs <= 35 * 86_400_000) return "monthly";
  }
  return "other";
}

function shortAccountSuffix(
  report: Record<string, unknown>,
  limit: Record<string, unknown>,
): string {
  const metadata = field(report, "metadata");
  const scope = field(limit, "scope");
  const raw =
    stringField(scope, "accountId") ??
    stringField(metadata, "accountId") ??
    stringField(metadata, "email");
  if (!raw) return "";
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 8);
  return cleaned ? `:${cleaned}` : "";
}

export function parseOmpUsageLimitsJson(
  stdout: string,
  checkedAt: string,
): ServerProviderUsageLimits {
  const parsed = decodePayload(stdout);
  if (Option.isNone(parsed) || !Predicate.isObject(parsed.value)) {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: "T3 Code could not read the Oh My Pi usage response.",
    });
  }
  const reports = field(parsed.value, "reports");
  if (!Array.isArray(reports)) {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: "T3 Code could not read the Oh My Pi usage reports.",
    });
  }
  const windows: ServerProviderUsageWindow[] = [];
  const seen = new Set<string>();
  for (const rawReport of reports) {
    if (!Predicate.isObject(rawReport)) continue;
    const provider = stringField(rawReport, "provider")?.trim();
    const limits = field(rawReport, "limits");
    if (!provider || !Array.isArray(limits)) continue;
    for (const rawLimit of limits) {
      if (!Predicate.isObject(rawLimit)) continue;
      const limitId = stringField(rawLimit, "id")?.trim();
      if (!limitId) continue;
      const win = field(rawLimit, "window");
      const winId = stringField(win, "id")?.trim() ?? limitId;
      const usedPercent = resolveUsedPercent(rawLimit);
      if (winId === "retry-after" && usedPercent === undefined) continue;
      if (usedPercent === undefined) continue;
      const suffix = shortAccountSuffix(rawReport, rawLimit);
      const modelId = stringField(field(rawLimit, "scope"), "modelId")?.trim();
      const slug = modelId
        ? modelId.startsWith(`${provider}/`)
          ? modelId
          : `${provider}/${modelId}`
        : undefined;
      const id = `${provider}${suffix}:${limitId}${slug ? `:${slug}` : ""}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const durationMsRaw = field(win, "durationMs");
      const durationMs =
        typeof durationMsRaw === "number" && Number.isFinite(durationMsRaw) && durationMsRaw > 0
          ? durationMsRaw
          : undefined;
      const resetsAtMs = field(win, "resetsAt");
      const resetsAtDate =
        typeof resetsAtMs === "number" && resetsAtMs > 0
          ? safeEpochDateTime(resetsAtMs)
          : undefined;
      const resetsAt = resetsAtDate ? DateTime.formatIso(resetsAtDate) : undefined;
      const rawLabel = stringField(rawLimit, "label")?.trim() || limitId;
      const label = rawLabel.toLowerCase().includes(provider.toLowerCase())
        ? rawLabel
        : `${provider} ${rawLabel}`;
      windows.push({
        id,
        kind: windowKind(winId, durationMs),
        label,
        providerIds: [provider],
        ...(slug ? { modelIds: [slug] } : {}),
        usedPercent,
        ...(resetsAt === undefined ? {} : { resetsAt }),
        ...(durationMs === undefined
          ? {}
          : { windowDurationMins: Math.round(durationMs / 60_000) }),
      });
    }
  }
  if (windows.length === 0) {
    return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
  }
  return makeUsageLimits({ checkedAt, windows });
}

export const readOmpUsageLimits = Effect.fn("Omp.readUsageLimits")(function* (input: {
  readonly binaryPath: string;
  readonly enabled: boolean;
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd: string;
}) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  if (!input.enabled) {
    return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
  }
  const fsOption = yield* Effect.serviceOption(FileSystem.FileSystem);
  if (Option.isSome(fsOption)) {
    yield* fsOption.value.makeDirectory(input.cwd, { recursive: true }).pipe(Effect.ignore);
  }
  const env = providerProbeEnvironment(input.environment);
  const output = yield* Effect.gen(function* () {
    const command = yield* resolveSpawnCommand(
      input.binaryPath,
      ["usage", "--json", "--no-extensions"],
      { env },
    );
    return yield* spawnAndCollect(
      input.binaryPath,
      ChildProcess.make(command.command, command.args, {
        cwd: input.cwd,
        env,
        extendEnv: false,
        shell: command.shell,
        stdin: "ignore",
      }),
    );
  }).pipe(Effect.timeout("12 seconds"), Effect.option);
  if (Option.isNone(output)) {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: "The Oh My Pi usage check timed out after 12 seconds.",
    });
  }
  if (output.value.code !== 0) {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: `Oh My Pi usage check exited with code ${output.value.code}.`,
    });
  }
  return parseOmpUsageLimitsJson(output.value.stdout, checkedAt);
});
