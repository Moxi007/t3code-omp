import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { ompGoalFromValue, ompGoalsEqual } from "./goals.ts";

it.effect("maps OMP Goal, GoalModeState, and goal_updated payloads accurately", () =>
  Effect.sync(() => {
    const createdAt = 1_700_000_000_000;
    const expectedIso = DateTime.formatIso(DateTime.makeUnsafe(createdAt));
    const parsed = ompGoalFromValue({
      type: "goal_updated",
      goal: {
        id: "g1",
        objective: "Ship all features",
        status: "budget-limited",
        tokenBudget: 50_000,
        tokensUsed: 50_100,
        timeUsedSeconds: 120,
        createdAt,
      },
    });
    assert.deepEqual(parsed, {
      objective: "Ship all features",
      status: "budget_limited",
      startedAt: expectedIso,
      tokensUsed: 50_100,
      tokenBudget: 50_000,
      timeUsedSeconds: 120,
    });
    assert.isTrue(ompGoalsEqual(parsed, { ...parsed! }));
    assert.isFalse(ompGoalsEqual(parsed, { ...parsed!, status: "active" }));

    assert.isNull(ompGoalFromValue({ goal: null }));
    assert.isNull(ompGoalFromValue({ id: "g2", objective: "Gone", status: "dropped" }));
    assert.equal(
      ompGoalFromValue({ state: { goal: { objective: "Nested", status: "paused" } } })?.status,
      "paused",
    );
    assert.equal(ompGoalFromValue({ objective: "Done", status: "complete" })?.status, "complete");
    assert.isUndefined(
      ompGoalFromValue({ objective: "Overflow", status: "active", createdAt: 1e20 })?.startedAt,
    );
  }),
);
