import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Harness from "@t3tools/provider-testing/adapterHarness";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import { OmpSettings } from "../settings.ts";
import { generateOmpText, OMP_INVESTIGATION_TOOLS } from "./generation.ts";
import type { Frame, OmpRpc, OmpRpcError } from "./rpc.ts";

const settings = Schema.decodeSync(OmpSettings)({ enabled: true });
const selection = { instanceId: ProviderInstanceId.make("ohMyPi-gen"), model: "default" };

it.effect("runs read-only investigation with --tools read,grep,glob and cancels UI prompts", () =>
  Effect.gen(function* () {
    const capturedArgs: string[][] = [];
    const uiReplies: Frame[] = [];
    const run = (investigate?: { readonly timeoutMs: number; readonly projectCwd: string }) =>
      generateOmpText(settings, {}, "/repo", selection, "Summarize diff", {
        investigate,
        connect: (opts) =>
          Effect.gen(function* () {
            capturedArgs.push([...opts.args]);
            const events = yield* Queue.unbounded<Frame, OmpRpcError>();
            const rpc: OmpRpc = {
              events,
              terminate: Effect.void,
              send: (frame) =>
                Effect.sync(() => {
                  uiReplies.push(frame);
                }),
              request: (frame) => {
                if (frame.type === "get_state") return Effect.succeed({});
                if (frame.type === "prompt") {
                  Queue.offerUnsafe(events, {
                    type: "extension_ui_request",
                    id: "unexpected-dialog",
                    method: "confirm",
                  });
                  Queue.offerUnsafe(events, {
                    type: "prompt_result",
                    id: frame.id,
                    status: "completed",
                  });
                  return Effect.succeed({ agentInvoked: true });
                }
                if (frame.type === "get_last_assistant_text") {
                  return Effect.succeed({ text: '{"ok":true}' });
                }
                return Effect.succeed({});
              },
            };
            return rpc;
          }),
      });

    assert.equal(yield* run(), '{"ok":true}');
    assert.notInclude(capturedArgs[0]!, "--tools");
    assert.notInclude(capturedArgs[0]!, "--approval-mode=yolo");
    uiReplies.length = 0;

    assert.equal(yield* run({ timeoutMs: 30_000, projectCwd: "/repo" }), '{"ok":true}');
    assert.include(capturedArgs[1]!, "--no-tools");
    assert.include(capturedArgs[1]!, "--tools");
    assert.include(capturedArgs[1]!, OMP_INVESTIGATION_TOOLS);
    assert.include(capturedArgs[1]!, "--approval-mode=yolo");
    assert.deepEqual(uiReplies, [
      { type: "extension_ui_response", id: "unexpected-dialog", cancelled: true },
    ]);
  }).pipe(Effect.provide(Harness.testLayer())),
);
