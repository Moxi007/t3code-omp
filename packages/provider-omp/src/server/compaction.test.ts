import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSessionId, ProviderThreadId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Harness from "@t3tools/provider-testing/adapterHarness";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import {
  buildOmpCompactionTailLines,
  lastCompactionEntryId,
  makeOmpBackgroundCompaction,
  ompCompactionThreshold,
  selectOmpCompactionCutPoint,
  type PreparedOmpCopy,
} from "./compaction.ts";
import { type Frame, type OmpRpc, OmpRpcError } from "./rpc.ts";
import { reference } from "./rpcEvents.ts";
import { OMP_PROVIDER } from "./status.ts";

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

it.effect("computes threshold and selects a completed assistant message cut point", () =>
  Effect.sync(() => {
    assert.equal(ompCompactionThreshold(200_000, true), 200_000 - 16_384);
    assert.equal(ompCompactionThreshold(200_000, false), undefined);
    assert.equal(ompCompactionThreshold(20_000, true), 17_000);
    assert.isUndefined(ompCompactionThreshold(undefined, true));

    const jsonl = [
      encode({ type: "title", title: "Chat" }),
      encode({ type: "session", id: "src-1", cwd: "/tmp" }),
      encode({
        type: "message",
        id: "m1",
        parentId: null,
        message: { role: "user", content: [{ type: "text", text: "hi" }] },
      }),
      encode({
        type: "message",
        id: "m2",
        parentId: "m1",
        message: { role: "assistant", stopReason: "stop" },
      }),
      encode({
        type: "message",
        id: "m3",
        parentId: "m2",
        message: { role: "assistant", stopReason: "toolUse" },
      }),
    ].join("\n");

    const cut = selectOmpCompactionCutPoint(jsonl);
    assert.isDefined(cut);
    assert.equal(cut?.cutPoint, "m2");
    assert.equal(cut?.headerIndex, 1);
    assert.lengthOf(cut?.prefixLines ?? [], 4);
  }),
);

it.effect("rewrites first tail parentId onto compaction entry and rejects invalidated tails", () =>
  Effect.sync(() => {
    const rewritten = buildOmpCompactionTailLines(
      [
        { type: "message", id: "m3", parentId: "m2", message: { role: "user" } },
        { type: "message", id: "m4", parentId: "m3", message: { role: "assistant" } },
      ],
      "m2",
      "cmp-1",
    );
    assert.isDefined(rewritten);
    assert.lengthOf(rewritten ?? [], 2);
    assert.include(rewritten![0]!, '"parentId":"cmp-1"');
    assert.include(rewritten![1]!, '"parentId":"m3"');

    assert.isUndefined(
      buildOmpCompactionTailLines(
        [{ type: "compaction", id: "c2", parentId: "m2" }],
        "m2",
        "cmp-1",
      ),
    );
    assert.isUndefined(
      buildOmpCompactionTailLines(
        [{ type: "message", id: "m3", parentId: "other-branch" }],
        "m2",
        "cmp-1",
      ),
    );
  }),
);

it.effect("prepares, applies with tail splicing, and discards background compaction copies", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const random = yield* SecureRandom.SecureRandom;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const dir = yield* fs.makeTempDirectoryScoped();
    const sessionFile = path.join(dir, "2026-12-26_src-1.jsonl");
    yield* fs.writeFileString(
      sessionFile,
      [
        encode({ type: "session", id: "src-1", cwd: dir }),
        encode({ type: "message", id: "m1", parentId: null, message: { role: "user" } }),
        encode({
          type: "message",
          id: "m2",
          parentId: "m1",
          message: { role: "assistant", stopReason: "stop" },
        }),
      ].join("\n") + "\n",
    );
    const preparedCopies = new Map<string, PreparedOmpCopy>();
    let activeSessionId = "src-1";
    let switchedPath: string | undefined;
    const liveRpc: OmpRpc = {
      events: yield* Queue.unbounded<Frame, OmpRpcError>(),
      terminate: Effect.void,
      send: () => Effect.void,
      request: (frame: Frame) => {
        if (frame.type === "get_state") {
          return Effect.succeed({
            sessionId: activeSessionId,
            sessionFile,
            model: { provider: "openai", id: "gpt-5" },
            configuredThinkingLevel: "high",
          });
        }
        if (frame.type === "get_entries" && frame.since === "m2") {
          return Effect.succeed({
            entries: [{ type: "message", id: "m3", parentId: "m2", message: { role: "user" } }],
          });
        }
        if (frame.type === "switch_session") {
          switchedPath = String(frame.sessionPath);
          const match = /_([^/_]+)\.jsonl$/.exec(switchedPath);
          if (match?.[1]) activeSessionId = match[1];
          return Effect.succeed({ cancelled: false });
        }
        return Effect.succeed({});
      },
    };
    const compaction = makeOmpBackgroundCompaction({
      binaryPath: "omp",
      fs,
      path,
      random,
      spawner,
      preparedCopies,
      connect: (opts) =>
        Effect.gen(function* () {
          const workerEvents = yield* Queue.unbounded<Frame, OmpRpcError>();
          const workerRpc: OmpRpc = {
            events: workerEvents,
            terminate: Effect.void,
            send: () => Effect.void,
            request: Effect.fnUntraced(function* (frame: Frame) {
              if (frame.type === "compact") {
                const sessionArgIdx = opts.args.indexOf("--session");
                const copyPath = opts.args[sessionArgIdx + 1]!;
                const prev = yield* fs
                  .readFileString(copyPath)
                  .pipe(Effect.mapError((cause) => new OmpRpcError({ operation: "read", cause })));
                yield* fs
                  .writeFileString(
                    copyPath,
                    `${prev}${encode({ type: "compaction", id: "cmp-99", parentId: "m2", summary: "ok" })}\n`,
                  )
                  .pipe(Effect.mapError((cause) => new OmpRpcError({ operation: "write", cause })));
                return { tokensBefore: 90_000 };
              }
              if (frame.type === "get_state") {
                return { contextUsage: { tokens: 12_000 } };
              }
              return {};
            }),
          };
          return workerRpc;
        }),
    });

    const instanceId = ProviderInstanceId.make("ohMyPi-compact");
    const now = DateTime.makeUnsafe(1_000);
    const prepared = yield* Effect.scoped(
      compaction.prepare({
        liveRpc,
        expectedSessionId: "src-1",
        cwd: dir,
        env: {},
        backgroundCompactionEnabled: Effect.succeed(true),
        isCurrent: () => true,
        modelSelection: { instanceId, model: "openai/gpt-5" },
        providerThread: {
          id: ProviderThreadId.make("pt:compact"),
          driver: OMP_PROVIDER,
          providerInstanceId: instanceId,
          providerSessionId: ProviderSessionId.make("ps:compact"),
          appThreadId: ThreadId.make("t:compact"),
          ownerNodeId: null,
          nativeThreadRef: reference("src-1"),
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          pendingBackgroundTasks: [],
          createdAt: now,
          updatedAt: now,
        },
      }),
    );
    assert.isNotNull(prepared);
    assert.equal(prepared?.cutPoint, "m2");
    assert.equal(prepared?.tokensAtCut, 90_000);
    assert.equal(prepared?.afterTokenCount, 12_000);
    assert.equal(
      lastCompactionEntryId(
        yield* fs.readFileString(preparedCopies.get(prepared!.nativeThreadId)!.copyPath),
      ),
      "cmp-99",
    );

    const applied = yield* compaction.apply({
      prepared: prepared!,
      liveRpc,
      sessionId: "src-1",
    });
    assert.isNotNull(applied);
    assert.equal(applied?.sessionId, prepared?.nativeThreadId);
    assert.isDefined(switchedPath);
    const finalContent = yield* fs.readFileString(switchedPath!);
    assert.include(finalContent, '"parentId":"cmp-99"');
    assert.isEmpty(preparedCopies);

    yield* compaction.discard(prepared!);
  }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect("rejects prepare when model or session drifts and cleans up apply failures", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const random = yield* SecureRandom.SecureRandom;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const dir = yield* fs.makeTempDirectoryScoped();
    const sessionFile = path.join(dir, "2026-12-26_src-2.jsonl");
    yield* fs.writeFileString(
      sessionFile,
      [
        encode({ type: "session", id: "src-2", cwd: dir }),
        encode({ type: "message", id: "m1", parentId: null, message: { role: "user" } }),
        encode({
          type: "message",
          id: "m2",
          parentId: "m1",
          message: { role: "assistant", stopReason: "stop" },
        }),
      ].join("\n") + "\n",
    );
    const preparedCopies = new Map<string, PreparedOmpCopy>();
    let liveModelId = "gpt-5";
    let switchShouldFail = false;
    let dirtyCalls = 0;
    let lastSwitchedPath: string | undefined;
    const liveRpc: OmpRpc = {
      events: yield* Queue.unbounded<Frame, OmpRpcError>(),
      terminate: Effect.void,
      send: () => Effect.void,
      request: (frame: Frame) => {
        if (frame.type === "get_state") {
          return Effect.succeed({
            sessionId: "src-2",
            sessionFile,
            model: { provider: "openai", id: liveModelId },
          });
        }
        if (frame.type === "get_entries") {
          return Effect.succeed({ entries: [] });
        }
        if (frame.type === "switch_session") {
          lastSwitchedPath = String(frame.sessionPath);
          if (switchShouldFail) {
            return Effect.fail(new OmpRpcError({ operation: "switch_session", detail: "boom" }));
          }
          return Effect.succeed({ cancelled: false });
        }
        return Effect.succeed({});
      },
    };
    const compaction = makeOmpBackgroundCompaction({
      binaryPath: "omp",
      fs,
      path,
      random,
      spawner,
      preparedCopies,
      connect: (opts) =>
        Effect.gen(function* () {
          const workerEvents = yield* Queue.unbounded<Frame, OmpRpcError>();
          const workerRpc: OmpRpc = {
            events: workerEvents,
            terminate: Effect.void,
            send: () => Effect.void,
            request: Effect.fnUntraced(function* (frame: Frame) {
              if (frame.type === "compact") {
                const copyPath = opts.args[opts.args.indexOf("--session") + 1]!;
                const prev = yield* fs
                  .readFileString(copyPath)
                  .pipe(Effect.mapError((cause) => new OmpRpcError({ operation: "read", cause })));
                yield* fs
                  .writeFileString(
                    copyPath,
                    `${prev}${encode({ type: "compaction", id: "cmp-drift", parentId: "m2" })}\n`,
                  )
                  .pipe(Effect.mapError((cause) => new OmpRpcError({ operation: "write", cause })));
                if (!switchShouldFail) liveModelId = "gpt-5-mini";
                return { tokensBefore: 50_000 };
              }
              return { contextUsage: { tokens: 10_000 } };
            }),
          };
          return workerRpc;
        }),
    });

    const instanceId = ProviderInstanceId.make("ohMyPi-compact-2");
    const now = DateTime.makeUnsafe(1_000);
    const providerThread = {
      id: ProviderThreadId.make("pt:compact-2"),
      driver: OMP_PROVIDER,
      providerInstanceId: instanceId,
      providerSessionId: ProviderSessionId.make("ps:compact-2"),
      appThreadId: ThreadId.make("t:compact-2"),
      ownerNodeId: null,
      nativeThreadRef: reference("src-2"),
      nativeConversationHeadRef: null,
      status: "idle" as const,
      firstRunOrdinal: null,
      lastRunOrdinal: null,
      handoffIds: [],
      forkedFrom: null,
      pendingBackgroundTasks: [],
      createdAt: now,
      updatedAt: now,
    };

    const drifted = yield* Effect.exit(
      Effect.scoped(
        compaction.prepare({
          liveRpc,
          expectedSessionId: "src-2",
          cwd: dir,
          env: {},
          backgroundCompactionEnabled: Effect.succeed(true),
          isCurrent: () => true,
          modelSelection: { instanceId, model: "openai/gpt-5" },
          providerThread,
        }),
      ),
    );
    assert.isTrue(drifted._tag === "Failure");
    assert.isEmpty(preparedCopies);

    switchShouldFail = true;
    liveModelId = "gpt-5";
    const prepared = yield* Effect.scoped(
      compaction.prepare({
        liveRpc,
        expectedSessionId: "src-2",
        cwd: dir,
        env: {},
        backgroundCompactionEnabled: Effect.succeed(true),
        isCurrent: () => true,
        modelSelection: { instanceId, model: "openai/gpt-5" },
        providerThread,
      }),
    );
    assert.isNotNull(prepared);
    const applied = yield* Effect.exit(
      compaction.apply({
        prepared: prepared!,
        liveRpc,
        sessionId: "src-2",
        onLiveSessionDirty: Effect.sync(() => {
          dirtyCalls++;
        }),
      }),
    );
    assert.isTrue(applied._tag === "Failure");
    assert.equal(dirtyCalls, 1);
    assert.isEmpty(preparedCopies);
    assert.isDefined(lastSwitchedPath);
    assert.isFalse(yield* fs.exists(lastSwitchedPath!));
  }).pipe(Effect.provide(Harness.testLayer())),
);
