import type {
  OrchestrationV2ProviderGoal,
  OrchestrationV2ProviderGoalStatus,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Predicate from "effect/Predicate";
import { safeEpochDateTime } from "./common.ts";
import { field, stringField } from "./generation.ts";

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : undefined;
}

function mapGoalStatus(raw: unknown): OrchestrationV2ProviderGoalStatus | undefined {
  switch (raw) {
    case "active":
      return "active";
    case "paused":
      return "paused";
    case "budget-limited":
    case "budget_limited":
      return "budget_limited";
    case "complete":
      return "complete";
    default:
      return undefined;
  }
}

export function ompGoalFromValue(input: unknown): OrchestrationV2ProviderGoal | null {
  if (!Predicate.isObject(input)) return null;
  const candidate =
    "goal" in input
      ? input["goal"]
      : "state" in input && Predicate.isObject(input["state"])
        ? input["state"]["goal"]
        : input;
  if (!Predicate.isObject(candidate)) return null;
  const objective = stringField(candidate, "objective")?.trim();
  const statusRaw = stringField(candidate, "status");
  if (!objective || statusRaw === "dropped") return null;
  const status = mapGoalStatus(statusRaw);
  if (status === undefined) return null;
  const createdAtDate = safeEpochDateTime(field(candidate, "createdAt"));
  const startedAt = createdAtDate ? DateTime.formatIso(createdAtDate) : undefined;
  const tokensUsed = nonNegativeInt(field(candidate, "tokensUsed"));
  const rawBudget = field(candidate, "tokenBudget");
  const tokenBudget = rawBudget === null ? null : nonNegativeInt(rawBudget);
  const timeUsedSeconds = nonNegativeInt(field(candidate, "timeUsedSeconds"));
  return {
    objective,
    status,
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(tokensUsed === undefined ? {} : { tokensUsed }),
    ...(tokenBudget === undefined ? {} : { tokenBudget }),
    ...(timeUsedSeconds === undefined ? {} : { timeUsedSeconds }),
  };
}

export function ompGoalsEqual(
  left: OrchestrationV2ProviderGoal | null | undefined,
  right: OrchestrationV2ProviderGoal | null | undefined,
): boolean {
  const a = left ?? null;
  const b = right ?? null;
  if (a === b) return true;
  if (a === null || b === null) return false;
  return (
    a.objective === b.objective &&
    a.status === b.status &&
    a.startedAt === b.startedAt &&
    a.tokensUsed === b.tokensUsed &&
    a.tokenBudget === b.tokenBudget &&
    a.timeUsedSeconds === b.timeUsedSeconds &&
    a.checks === b.checks &&
    a.lastCheck === b.lastCheck &&
    a.resumeOnWake === b.resumeOnWake
  );
}
