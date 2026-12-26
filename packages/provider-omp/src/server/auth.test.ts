import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Harness from "@t3tools/provider-testing/adapterHarness";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { makeOmpAuth } from "./auth.ts";
import type { Frame, OmpRpc, OmpRpcError } from "./rpc.ts";

it.effect(
  "lists login providers, handles open_url + code input callback, and logs out accounts",
  () =>
    Effect.gen(function* () {
      const loggedOut: Array<{ providerId: string; credentialId: number }> = [];
      let refreshed = 0;
      const replies: Frame[] = [];
      const callbackSent = yield* Deferred.make<void>();
      const auth = yield* makeOmpAuth({
        instanceId: ProviderInstanceId.make("ohMyPi-auth"),
        enabled: true,
        binaryPath: "omp",
        environment: {},
        cwd: "/tmp",
        agentDir: "/tmp/.omp/agent",
        onChanged: Effect.sync(() => {
          refreshed++;
        }),
        connect: () =>
          Effect.gen(function* () {
            const events = yield* Queue.unbounded<Frame, OmpRpcError>();
            const rpc: OmpRpc = {
              events,
              terminate: Effect.void,
              send: (frame) =>
                Effect.sync(() => {
                  replies.push(frame);
                }).pipe(Effect.andThen(Deferred.succeed(callbackSent, undefined))),
              request: (frame) => {
                if (frame.type === "get_login_providers") {
                  return Effect.succeed({
                    providers: [
                      { id: "anthropic", name: "Claude", available: true, authenticated: true },
                      { id: "openai", name: "ChatGPT", available: true, authenticated: false },
                    ],
                  });
                }
                if (frame.type === "get_logout_accounts") {
                  return Effect.succeed({ accounts: [{ credentialId: 7 }] });
                }
                if (frame.type === "logout") {
                  loggedOut.push({
                    providerId: String(frame.providerId),
                    credentialId: Number(frame.credentialId),
                  });
                  return Effect.succeed({ remainingSource: null });
                }
                if (frame.type === "login") {
                  Queue.offerUnsafe(events, {
                    type: "extension_ui_request",
                    id: "open-1",
                    method: "open_url",
                    url: "https://example.com/auth",
                  });
                  Queue.offerUnsafe(events, {
                    type: "extension_ui_request",
                    id: "input-1",
                    method: "input",
                    title: "Paste code",
                  });
                  return Deferred.await(callbackSent).pipe(
                    Effect.as({ providerId: frame.providerId }),
                  );
                }
                return Effect.succeed({});
              },
            };
            return rpc;
          }),
      });

      const initial = yield* auth.subscribe("owner-1").pipe(
        Stream.filter((s) => (s.methods?.length ?? 0) === 2),
        Stream.runHead,
      );
      assert.isTrue(Option.isSome(initial));
      if (Option.isSome(initial)) {
        assert.deepEqual(
          initial.value.methods?.map((m) => [m.id, m.canRemove === true]),
          [
            ["anthropic", true],
            ["openai", false],
          ],
        );
      }

      yield* auth.start("owner-1", Effect.void, "openai");
      const waiting = yield* auth.subscribe("owner-1").pipe(
        Stream.filter(
          (s) => s.interaction?.type === "browser" && s.interaction.acceptsCallback === true,
        ),
        Stream.runHead,
      );
      assert.isTrue(Option.isSome(waiting));
      if (!Option.isSome(waiting)) return;
      const flowId = waiting.value.flowId!;
      yield* auth.complete("owner-1", { flowId, callbackUrl: "code-123" });
      const succeeded = yield* auth.subscribe("owner-1").pipe(
        Stream.filter((s) => s.phase === "succeeded"),
        Stream.runHead,
      );
      assert.isTrue(Option.isSome(succeeded));
      assert.deepEqual(replies[0], {
        type: "extension_ui_response",
        id: "input-1",
        value: "code-123",
      });

      yield* auth.removeMethod!("anthropic");
      assert.deepEqual(loggedOut, [{ providerId: "anthropic", credentialId: 7 }]);

      yield* auth.logout(Effect.void);
      assert.isAtLeast(loggedOut.length, 2);
      assert.isAtLeast(refreshed, 2);
    }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect("prioritizes authenticated and preferred login providers within the 32-method cap", () =>
  Effect.gen(function* () {
    const auth = yield* makeOmpAuth({
      instanceId: ProviderInstanceId.make("ohMyPi-auth-cap"),
      enabled: true,
      binaryPath: "omp",
      environment: {},
      cwd: "/tmp",
      agentDir: "/tmp/.omp/agent",
      onChanged: Effect.void,
      connect: () =>
        Effect.gen(function* () {
          const events = yield* Queue.unbounded<Frame, OmpRpcError>();
          const filler = Array.from({ length: 40 }, (_, i) => ({
            id: `vendor-${i}`,
            name: `Vendor ${i}`,
            available: true,
            authenticated: i === 35,
          }));
          const rpc: OmpRpc = {
            events,
            terminate: Effect.void,
            send: () => Effect.void,
            request: (frame) =>
              frame.type === "get_login_providers"
                ? Effect.succeed({
                    providers: [
                      ...filler,
                      { id: "openai-codex", name: "Codex", available: true, authenticated: false },
                      { id: "anthropic", name: "Claude", available: true, authenticated: false },
                    ],
                  })
                : Effect.succeed({}),
          };
          return rpc;
        }),
    });
    const state = yield* auth.subscribe("owner-cap").pipe(
      Stream.filter((s) => (s.methods?.length ?? 0) > 0),
      Stream.runHead,
    );
    assert.isTrue(Option.isSome(state));
    if (Option.isSome(state)) {
      const ids = (state.value.methods ?? []).map((m) => m.id);
      assert.lengthOf(ids, 32);
      assert.equal(ids[0], "vendor-35");
      assert.equal(ids[1], "anthropic");
      assert.equal(ids[2], "openai-codex");
    }
  }).pipe(Effect.provide(Harness.testLayer())),
);
