import { assert, it } from "@effect/vitest";
import {
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type {
  ProviderAdapterEvent,
  ProviderAdapterTurnInput,
} from "@t3tools/provider-core/server/ProviderAdapter";
import * as Harness from "@t3tools/provider-testing/adapterHarness";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import { makeOmpPlanning, parseOmpTodoPhases } from "./planning.ts";
import { makeOmpRequests } from "./requests.ts";
import type { Frame, OmpRpc, OmpRpcError } from "./rpc.ts";
import { makeOmpTurn, reference } from "./rpcEvents.ts";
import { OMP_PROVIDER } from "./status.ts";

const instanceId = ProviderInstanceId.make("ohMyPi-planning");
const threadId = ThreadId.make("thread:planning");
const modelSelection = { instanceId, model: "default" };
const now = DateTime.makeUnsafe(2_000);

const makeTurnFixture = Effect.gen(function* () {
  const ids = yield* IdAllocator.IdAllocatorV2;
  const events: ProviderAdapterEvent[] = [];
  const emit = (event: ProviderAdapterEvent) => {
    events.push(event);
  };
  const input: ProviderAdapterTurnInput = {
    appThread: Harness.appThread({ threadId, modelSelection, now }),
    threadId,
    runId: RunId.make("run:planning"),
    runOrdinal: 1,
    providerTurnOrdinal: 1,
    attemptId: RunAttemptId.make("attempt:planning"),
    rootNodeId: NodeId.make("node:planning:root"),
    providerThread: {
      id: ProviderThreadId.make("provider-thread:planning"),
      driver: OMP_PROVIDER,
      providerInstanceId: instanceId,
      providerSessionId: ProviderSessionId.make("provider-session:planning"),
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: reference("native-thread"),
      nativeConversationHeadRef: null,
      status: "active",
      firstRunOrdinal: null,
      lastRunOrdinal: null,
      handoffIds: [],
      forkedFrom: null,
      pendingBackgroundTasks: [],
      createdAt: now,
      updatedAt: now,
    },
    message: Harness.turnMessage("plan this"),
    modelSelection,
    runtimePolicy: { runtimeMode: "approval-required", interactionMode: "plan", cwd: "/tmp" },
  };
  const turn = makeOmpTurn(input, instanceId, ids, now, emit);
  const planning = makeOmpPlanning({ threadId, ids, emit });
  return { ids, events, emit, turn, planning };
}).pipe(Effect.provide(Harness.testLayer()));

it.effect(
  "parseOmpTodoPhases maps statuses, filters abandoned items, and prefixes multi-phase",
  () =>
    Effect.sync(() => {
      const single = parseOmpTodoPhases([
        {
          name: "Work",
          tasks: [
            { content: "Read files", status: "completed" },
            { content: "Edit code", status: "in_progress" },
            { content: "Skip me", status: "abandoned" },
            { content: "Run tests", status: "pending" },
          ],
        },
      ]);
      assert.deepEqual(single, [
        { id: "0:0", text: "Read files", status: "completed" },
        { id: "0:1", text: "Edit code", status: "running" },
        { id: "0:3", text: "Run tests", status: "pending" },
      ]);

      const multi = parseOmpTodoPhases([
        { name: "Phase 1", tasks: [{ content: "Inspect", status: "completed" }] },
        { name: "Phase 2", tasks: [{ content: "Verify", status: "pending" }] },
      ]);
      assert.deepEqual(multi, [
        { id: "0:0", text: "[Phase 1] Inspect", status: "completed" },
        { id: "1:0", text: "[Phase 2] Verify", status: "pending" },
      ]);
    }),
);

it.effect(
  "publishes todo_list, supersedes prior active plan, and completes on todo_auto_clear",
  () =>
    Effect.gen(function* () {
      const { events, turn, planning } = yield* makeTurnFixture;
      yield* planning.publishTodoList(
        turn,
        "todo:1",
        [{ name: "Main", tasks: [{ content: "Step A", status: "in_progress" }] }],
        now,
      );
      const firstPlan = events.find((e) => e.type === "plan.updated");
      assert.equal(firstPlan?.type, "plan.updated");
      if (firstPlan?.type === "plan.updated") {
        assert.equal(firstPlan.plan.kind, "todo_list");
        assert.equal(firstPlan.plan.status, "active");
      }

      yield* planning.publishTodoList(
        turn,
        "todo:2",
        [{ name: "Main", tasks: [{ content: "Step B", status: "pending" }] }],
        now,
      );
      const updates = events.filter(
        (e): e is Extract<ProviderAdapterEvent, { type: "plan.updated" }> =>
          e.type === "plan.updated",
      );
      assert.equal(updates[1]?.plan.status, "superseded");
      assert.equal(updates[2]?.plan.status, "active");

      planning.clearTodoList();
      const last = events.filter(
        (e): e is Extract<ProviderAdapterEvent, { type: "plan.updated" }> =>
          e.type === "plan.updated",
      );
      assert.equal(last.at(-1)?.plan.status, "completed");
    }),
);

it.effect("reads planFilePath for proposed_plan and marks it completed on approval", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const scope = yield* Scope.Scope;
    const dir = yield* fs.makeTempDirectoryScoped();
    const planFile = path.join(dir, "PLAN.md");
    yield* fs.writeFileString(planFile, "# Full Plan\n\n1. Do step one\n2. Do step two");

    const { ids, events, emit, turn, planning } = yield* makeTurnFixture;
    const sent: Frame[] = [];
    const rpc: OmpRpc = {
      events: yield* Queue.unbounded<Frame, OmpRpcError>(),
      terminate: Effect.void,
      request: () => Effect.succeed({}),
      send: (frame) =>
        Effect.sync(() => {
          sent.push(frame);
        }),
    };
    const requests = makeOmpRequests(
      {
        providerSessionId: ProviderSessionId.make("provider-session:planning"),
        threadId,
        modelSelection,
        runtimePolicy: turn.input.runtimePolicy,
      },
      rpc,
      scope,
      ids,
      emit,
      { fs, path, planning, cwd: dir, allowedRoots: [dir] },
    );
    yield* requests.receive(
      {
        type: "extension_ui_request",
        id: "plan-req-1",
        method: "select",
        approval: true,
        planFilePath: planFile,
        title: 'Approve plan "Test" and start implementation?\n\nPreview line',
        options: ["Approve and execute", "Refine plan"],
      },
      turn,
      now,
    );
    const planItem = events.find(
      (e): e is Extract<ProviderAdapterEvent, { type: "turn_item.updated" }> =>
        e.type === "turn_item.updated" && e.turnItem.type === "proposed_plan",
    );
    assert.isDefined(planItem);
    if (planItem?.turnItem.type === "proposed_plan") {
      assert.include(planItem.turnItem.markdown, "# Full Plan");
    }
    const req = RuntimeRequestId.make([...requests.pending.keys()][0]!);
    yield* requests.respond({ requestId: req, decision: "accept" });
    const completed = events
      .filter(
        (e): e is Extract<ProviderAdapterEvent, { type: "plan.updated" }> =>
          e.type === "plan.updated" && e.plan.kind === "proposed_plan",
      )
      .at(-1);
    assert.equal(completed?.plan.status, "completed");
    assert.equal(sent[0]?.value, "Approve and execute");
  }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect(
  "enforces planFilePath root boundaries, symlinks, relative cwd resolution, and byte cap",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const scope = yield* Scope.Scope;
      const root = yield* fs.makeTempDirectoryScoped();
      const outside = yield* fs.makeTempDirectoryScoped();
      const secretFile = path.join(outside, "secret.txt");
      yield* fs.writeFileString(secretFile, "TOP_SECRET");
      const escapeLink = path.join(root, "escape.md");
      yield* fs.symlink(secretFile, escapeLink);
      const relativePlan = path.join(root, "docs", "PLAN.md");
      yield* fs.makeDirectory(path.join(root, "docs"), { recursive: true });
      yield* fs.writeFileString(relativePlan, "# Relative Plan");
      const hugePlan = path.join(root, "huge.md");
      const chunk = "A".repeat(600 * 1024);
      yield* fs.writeFileString(hugePlan, chunk);

      const { ids, events, emit, turn, planning } = yield* makeTurnFixture;
      const rpc: OmpRpc = {
        events: yield* Queue.unbounded<Frame, OmpRpcError>(),
        terminate: Effect.void,
        request: () => Effect.succeed({}),
        send: () => Effect.void,
      };
      const requests = makeOmpRequests(
        {
          providerSessionId: ProviderSessionId.make("provider-session:planning"),
          threadId,
          modelSelection,
          runtimePolicy: turn.input.runtimePolicy,
        },
        rpc,
        scope,
        ids,
        emit,
        { fs, path, planning, cwd: root, allowedRoots: [root] },
      );

      for (const [reqId, planFilePath] of [
        ["outside-1", secretFile],
        ["symlink-1", escapeLink],
        ["rel-1", "docs/PLAN.md"],
        ["huge-1", hugePlan],
      ] as const) {
        yield* requests.receive(
          {
            type: "extension_ui_request",
            id: reqId,
            method: "select",
            approval: true,
            planFilePath,
            title: 'Approve plan "T" and start implementation?\n\nFallback preview',
            options: ["Approve and execute", "Refine plan"],
          },
          turn,
          now,
        );
      }

      const planMarkdown = (reqId: string) => {
        const hit = events.find(
          (e): e is Extract<ProviderAdapterEvent, { type: "turn_item.updated" }> =>
            e.type === "turn_item.updated" &&
            e.turnItem.type === "proposed_plan" &&
            e.turnItem.nativeItemRef?.nativeId === `plan:${reqId}`,
        );
        return hit?.turnItem.type === "proposed_plan" ? hit.turnItem.markdown : undefined;
      };
      assert.equal(planMarkdown("outside-1"), "Fallback preview");
      assert.equal(planMarkdown("symlink-1"), "Fallback preview");
      assert.equal(planMarkdown("rel-1"), "# Relative Plan");
      assert.equal(planMarkdown("huge-1")?.length, 512 * 1024);
    }).pipe(Effect.provide(Harness.testLayer())),
);
