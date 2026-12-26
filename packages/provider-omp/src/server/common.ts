import type { ProviderAdapterRuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

export function safeEpochDateTime(value: unknown): DateTime.Utc | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? Option.getOrUndefined(DateTime.make(value))
    : undefined;
}

export function approvalFlag(policy: ProviderAdapterRuntimePolicy) {
  const unrestricted =
    policy.runtimeMode === "full-access" &&
    policy.approvalPolicy === undefined &&
    policy.sandboxPolicy === undefined &&
    (policy.maxRuntimeMode === undefined || policy.maxRuntimeMode === "full-access");
  return unrestricted ? "--approval-mode=yolo" : "--approval-mode=always-ask";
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
