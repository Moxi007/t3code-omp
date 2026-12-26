import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import { ompTurnFailure, ompUsageLimitResetAt } from "./usageLimit.ts";

const NOW = DateTime.makeUnsafe("2026-12-26T18:26:00.000Z"); // 2026-12-27 02:26 UTC+8

describe("ompTurnFailure / ompUsageLimitResetAt", () => {
  it("extracts future resetAt from get_state.usageLimit.resetsAtSec and ignores past values", () => {
    const futureSec = Math.floor(DateTime.toEpochMillis(NOW) / 1_000) + 1_800;
    const future = ompTurnFailure({
      state: { usageLimit: { stage: "wrap_up", resetsAtSec: futureSec, extraUsage: false } },
      error: { httpStatus: 429, message: "limit" },
      message: "limit",
      now: NOW,
    });
    assert.equal(future.class, "usage_limit");
    assert.equal(future.retryable, true);
    assert.equal(future.resetAt, DateTime.formatIso(DateTime.makeUnsafe(futureSec * 1_000)));

    const past = ompUsageLimitResetAt({
      state: { usageLimit: { stage: "low_priority", resetsAtSec: futureSec - 3_600 } },
      error: undefined,
      message: "limit",
      now: NOW,
    });
    assert.isNull(past);
  });

  it("parses Magpie/ChatGPT verbatim 429 message using exact retry-after-ms", () => {
    const message =
      "429 ChatGPT: The usage limit has been reached (out of its allowance: not asked again before 03:19 UTC+8) (type=usage_limit_reached) retry-after-ms=3199000";
    const failure = ompTurnFailure({
      state: undefined,
      error: { httpStatus: 429, retryable: true },
      message,
      now: NOW,
    });
    assert.equal(failure.class, "usage_limit");
    assert.equal(failure.retryable, true);
    assert.equal(
      failure.resetAt,
      DateTime.formatIso(DateTime.makeUnsafe(DateTime.toEpochMillis(NOW) + 3_199_000)),
    );
  });

  it("parses clock time with explicit UTC+8 offset for same-day and midnight rollover", () => {
    const sameDay = ompUsageLimitResetAt({
      state: undefined,
      error: undefined,
      message: "not asked again before 03:19 UTC+8",
      now: NOW,
    });
    // 2026-12-27 03:19 UTC+8 + 1m buffer = 2026-12-26T19:20:00.000Z
    assert.equal(sameDay, "2026-12-26T19:20:00.000Z");

    const nextDay = ompUsageLimitResetAt({
      state: undefined,
      error: undefined,
      message: "not asked again before 01:00 UTC+8",
      now: NOW,
    });
    // 01:00 UTC+8 already passed relative to 02:26 UTC+8, so roll to 2026-12-28 01:01 UTC+8
    assert.equal(nextDay, "2026-12-27T17:01:00.000Z");
  });

  it("parses compound relative durations and Retry-After seconds", () => {
    const compound = ompUsageLimitResetAt({
      state: undefined,
      error: undefined,
      message: "Request rejected (429) (reset after 1h 2m 3s)",
      now: NOW,
    });
    assert.equal(
      compound,
      DateTime.formatIso(DateTime.makeUnsafe(DateTime.toEpochMillis(NOW) + 3_723_000)),
    );

    const shortWait = ompUsageLimitResetAt({
      state: undefined,
      error: undefined,
      message: "Rate limited, try again in 45s",
      now: NOW,
    });
    assert.equal(
      shortWait,
      DateTime.formatIso(DateTime.makeUnsafe(DateTime.toEpochMillis(NOW) + 45_000)),
    );

    const headerSec = ompUsageLimitResetAt({
      state: undefined,
      error: undefined,
      message: "Too many requests; Retry-After: 120",
      now: NOW,
    });
    assert.equal(
      headerSec,
      DateTime.formatIso(DateTime.makeUnsafe(DateTime.toEpochMillis(NOW) + 120_000)),
    );
  });

  it("parses explicit ISO-8601 timestamps with timezone", () => {
    const resetAt = ompUsageLimitResetAt({
      state: undefined,
      error: undefined,
      message: "Quota exhausted; resets at 2026-12-27T04:00:00Z",
      now: NOW,
    });
    assert.equal(resetAt, "2026-12-27T04:00:00.000Z");
  });

  it("parses Codex-style local clock times with an explicit zone", () => {
    const zone = DateTime.zoneMakeNamedUnsafe("Asia/Shanghai"); // UTC+8
    const today = ompUsageLimitResetAt({
      state: undefined,
      error: undefined,
      message: "You've hit your usage limit. Try again at 3:37 PM.",
      now: NOW,
      zone,
    });
    // 2026-12-27 15:37 UTC+8 + 1m buffer = 2026-12-27T07:38:00.000Z
    assert.equal(today, "2026-12-27T07:38:00.000Z");

    const dated = ompUsageLimitResetAt({
      state: undefined,
      error: undefined,
      message: "Upgrade, or try again at Dec 28th, 2026 12:05 AM.",
      now: NOW,
      zone,
    });
    // 2026-12-28 00:05 UTC+8 + 1m buffer = 2026-12-27T16:06:00.000Z
    assert.equal(dated, "2026-12-27T16:06:00.000Z");
  });

  it("keeps cost_cap and permanent billing walls as provider_error", () => {
    const costCap = ompTurnFailure({
      state: undefined,
      error: { code: "cost_cap", httpStatus: 429 },
      message: "Session cost cap reached retry-after-ms=60000",
      now: NOW,
    });
    assert.equal(costCap.class, "provider_error");
    assert.isUndefined(costCap.resetAt);

    const billingWall = ompTurnFailure({
      state: undefined,
      error: { httpStatus: 429 },
      message: "Your credit balance is too low to access the Anthropic API.",
      now: NOW,
    });
    assert.equal(billingWall.class, "provider_error");
    assert.isUndefined(billingWall.resetAt);
  });

  it("classifies text-only usage limit errors without httpStatus 429", () => {
    const failure = ompTurnFailure({
      state: undefined,
      error: { retryable: true },
      message: "The usage limit has been reached (type=usage_limit_reached) retry-after-ms=60000",
      now: NOW,
    });
    assert.equal(failure.class, "usage_limit");
    assert.equal(failure.retryable, true);
    assert.equal(
      failure.resetAt,
      DateTime.formatIso(DateTime.makeUnsafe(DateTime.toEpochMillis(NOW) + 60_000)),
    );
  });
});
