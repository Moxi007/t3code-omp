import { assert, it } from "@effect/vitest";
import { withUsageAccess } from "@t3tools/provider-core/server/usageLimits";
import * as Effect from "effect/Effect";
import { parseOmpUsageLimitsJson } from "./usageLimits.ts";

const CHECKED_AT = "2026-12-27T00:00:00.000Z";

it.effect("parses multi-provider OMP usage JSON into normalized T3 windows", () =>
  Effect.sync(() => {
    const limits = parseOmpUsageLimitsJson(
      JSON.stringify({
        generatedAt: 1_700_000_000_000,
        reports: [
          {
            provider: "anthropic",
            fetchedAt: 1_700_000_000_000,
            metadata: { accountId: "acct-123456" },
            limits: [
              {
                id: "5h",
                label: "5 Hour",
                scope: { provider: "anthropic" },
                window: {
                  id: "5h",
                  label: "5 Hour",
                  durationMs: 5 * 3_600_000,
                  resetsAt: 1_700_003_600_000,
                },
                amount: { usedFraction: 0.42, unit: "percent" },
              },
              {
                id: "retry-after",
                label: "Cooldown",
                scope: { provider: "anthropic" },
                window: { id: "retry-after", label: "Retry" },
                amount: { unit: "unknown" },
                status: "ok",
              },
            ],
          },
          {
            provider: "openai-codex",
            fetchedAt: 1_700_000_000_000,
            limits: [
              {
                id: "7d",
                label: "OpenAI Codex Weekly",
                scope: { provider: "openai-codex", modelId: "gpt-5" },
                window: { id: "7d", label: "7 Day", durationMs: 7 * 86_400_000 },
                amount: { remainingFraction: 0.25, unit: "percent" },
              },
            ],
          },
        ],
      }),
      CHECKED_AT,
    );
    assert.isUndefined(limits.unavailable);
    assert.lengthOf(limits.windows, 2);
    assert.equal(limits.windows[0]?.kind, "session");
    assert.equal(limits.windows[0]?.usedPercent, 42);
    assert.deepEqual(limits.windows[0]?.providerIds, ["anthropic"]);
    assert.equal(limits.windows[0]?.label, "anthropic 5 Hour");
    assert.equal(limits.windows[1]?.kind, "weekly");
    assert.equal(limits.windows[1]?.usedPercent, 75);
    assert.deepEqual(limits.windows[1]?.modelIds, ["openai-codex/gpt-5"]);
  }),
);

it.effect("keeps same-named windows for different models on one upstream", () =>
  Effect.sync(() => {
    const limits = parseOmpUsageLimitsJson(
      JSON.stringify({
        reports: [
          {
            provider: "vendor",
            limits: ["one", "vendor/two"].map((modelId) => ({
              id: "week",
              scope: { modelId },
              status: "exhausted",
            })),
          },
        ],
      }),
      CHECKED_AT,
    );
    assert.deepEqual(
      limits.windows.map((w) => w.modelIds),
      [["vendor/one"], ["vendor/two"]],
    );
    assert.notEqual(limits.windows[0]?.id, limits.windows[1]?.id);
  }),
);

it.effect("returns unsupported when reports are empty and probeFailed on bad JSON", () =>
  Effect.gen(function* () {
    assert.equal(
      parseOmpUsageLimitsJson('{"reports":[]}', CHECKED_AT).unavailable?.reason,
      "unsupported",
    );
    assert.equal(
      parseOmpUsageLimitsJson("not json", CHECKED_AT).unavailable?.reason,
      "probeFailed",
    );
    const gated = yield* withUsageAccess(
      Effect.succeed(false),
      Effect.sync(() => parseOmpUsageLimitsJson('{"reports":[]}', CHECKED_AT)),
    );
    assert.equal(gated.needsUsageAccess, true);

    const overflow = parseOmpUsageLimitsJson(
      JSON.stringify({
        reports: [
          {
            provider: "anthropic",
            limits: [
              {
                id: "5h",
                window: { id: "5h", resetsAt: 1e20 },
                amount: { usedFraction: 0.5 },
              },
            ],
          },
        ],
      }),
      CHECKED_AT,
    );
    assert.lengthOf(overflow.windows, 1);
    assert.isUndefined(overflow.windows[0]?.resetsAt);
  }),
);
