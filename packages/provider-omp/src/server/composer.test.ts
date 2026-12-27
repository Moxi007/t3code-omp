import { it, assert } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import { makeComposerControls } from "./composer.ts";
import type { Frame, OmpRpc, OmpRpcError } from "./rpc.ts";

const target = { threadId: ThreadId.make("thread"), instanceId: ProviderInstanceId.make("omp") };
const makeFixture = Effect.fn("Test.ompComposer")(function* () {
  const calls: Frame[] = [];
  const entered = yield* Deferred.make<void>();
  const answer = yield* Deferred.make<string>();
  let enabled = true;
  const events = yield* Queue.unbounded<Frame, OmpRpcError>();
  const live: OmpRpc = {
    events,
    terminate: Effect.void,
    send: () => Effect.die("Unexpected send"),
    request: Effect.fn("Test.rpc")(function* (frame: Frame) {
      calls.push(frame);
      if (frame.text === "first") {
        yield* Deferred.succeed(entered, undefined);
        return { suffix: yield* Deferred.await(answer) };
      }
      if (frame.type === "prompt") return { agentInvoked: false };
      return { suffix: "completion" };
    }),
  };
  const controls = makeComposerControls({
    ...target,
    suggestions: Effect.sync(() => enabled),
    live: () => live,
  });
  return {
    ...controls,
    calls,
    entered,
    answer,
    disable() {
      enabled = false;
    },
  };
});

it.effect(
  "only offers a prediction for the latest draft and preserves the UTF-16 cursor on feedback",
  () =>
    Effect.gen(function* () {
      const { request, calls, entered, answer, disable } = yield* makeFixture();
      const pending = yield* request({
        ...target,
        type: "predict_word",
        text: "first",
        cursor: 5,
      }).pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      const draft = { text: "𠮷 hello", cursor: 8 };
      const latest = yield* request({ ...target, type: "predict_word", ...draft });
      assert.equal(latest.suffix, "completion");
      yield* Deferred.succeed(answer, "stale");
      assert.deepEqual(yield* Fiber.join(pending), { suffix: null });
      for (const accepted of [false, true]) {
        const feedback = {
          type: "predict_word_feedback" as const,
          ...draft,
          suggestion: "completion",
          accepted,
        };
        yield* request({ ...target, ...feedback });
        assert.deepEqual(calls.at(-1), feedback);
      }
      disable();
      assert.deepEqual(yield* request({ ...target, type: "predict_word", ...draft }), {
        suffix: null,
      });
      assert.equal(calls.length, 4);
    }),
);

it.effect(
  "reports the current loop separately from goals and stops only the addressed session",
  () =>
    Effect.gen(function* () {
      const { request, calls, updateLoop } = yield* makeFixture();
      const loop = {
        state: "running",
        limit: { kind: "iterations", initial: 8, remaining: 5 },
        condition: { until: true, command: "test -e complete" },
      } as const;
      updateLoop(loop);
      assert.deepEqual(yield* request({ ...target, type: "loop_status" }), { loop });
      assert.isTrue(
        yield* Effect.isFailure(
          request({ ...target, threadId: ThreadId.make("other"), type: "loop_stop" }),
        ),
      );
      assert.equal(calls.length, 0);
      assert.deepEqual(yield* request({ ...target, type: "loop_stop" }), { loop: null });
      yield* request({ ...target, type: "loop_stop" });
      assert.deepEqual(calls, [{ type: "prompt", message: "/loop off" }]);
    }),
);
