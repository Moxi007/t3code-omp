import type { ProviderAdapterRuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

export function safeEpochDateTime(value: unknown): DateTime.Utc | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? Option.getOrUndefined(DateTime.make(value))
    : undefined;
}

export function permitsToolOnce(policy: ProviderAdapterRuntimePolicy, fileChange: boolean) {
  if (
    policy.approvalPolicy !== undefined ||
    policy.sandboxPolicy !== undefined ||
    policy.interactionMode === "plan"
  )
    return false;
  const allows = (mode: ProviderAdapterRuntimePolicy["runtimeMode"]) =>
    mode === "full-access" || (mode === "auto-accept-edits" && fileChange);
  return (
    allows(policy.runtimeMode) &&
    (policy.maxRuntimeMode === undefined || allows(policy.maxRuntimeMode))
  );
}

export function ompLaunchApprovalMode(policy: ProviderAdapterRuntimePolicy): "yolo" | "always-ask" {
  return permitsToolOnce(policy, false) ? "yolo" : "always-ask";
}

export function rewriteOmpSkills(text: string, skills: ReadonlySet<string>) {
  return text.replace(SKILL_MENTION_PATTERN, (match, prefix: string, name: string) =>
    skills.has(name) && match[prefix.length] === "$" ? prefix + "/skill:" + name : match,
  );
}

export function isUnsupportedOmpCommand(error: {
  readonly rejected?: boolean | undefined;
  readonly detail?: string | undefined;
}) {
  return (
    error.rejected === true &&
    /unknown command|unsupported|not supported|unavailable|not implemented/i.test(
      error.detail ?? "",
    )
  );
}
