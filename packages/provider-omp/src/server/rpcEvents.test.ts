import { assert, it } from "@effect/vitest";
import {
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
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
import type { OmpMcpToolResult } from "./mcp.ts";
import { makeOmpTurn, reference } from "./rpcEvents.ts";
import { OMP_PROVIDER } from "./status.ts";

const instanceId = ProviderInstanceId.make("ohMyPi-rpc-events");
const modelSelection = { instanceId, model: "default" };
const threadId = ThreadId.make("thread:rpc-events");
const providerThreadId = ProviderThreadId.make("provider-thread:rpc-events");
const attemptId = RunAttemptId.make("attempt:rpc-events");
const rootNodeId = NodeId.make("node:rpc-events:root");
const nativeTurnId = `${providerThreadId}:attempt:${attemptId}`;
const createdAt = DateTime.makeUnsafe(1_000);

const input: ProviderAdapterTurnInput = {
  appThread: Harness.appThread({ threadId, modelSelection, now: createdAt }),
  threadId,
  runId: RunId.make("run:rpc-events"),
  runOrdinal: 1,
  providerTurnOrdinal: 1,
  attemptId,
  rootNodeId,
  providerThread: {
    id: providerThreadId,
    driver: OMP_PROVIDER,
    providerInstanceId: instanceId,
    providerSessionId: ProviderSessionId.make("provider-session:rpc-events"),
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
    createdAt,
    updatedAt: createdAt,
  },
  message: Harness.turnMessage("delegate work"),
  modelSelection,
  runtimePolicy: {
    runtimeMode: "approval-required",
    interactionMode: "default",
    cwd: "/tmp",
  },
};

const eventsOf = <Type extends ProviderAdapterEvent["type"]>(
  events: ReadonlyArray<ProviderAdapterEvent>,
  type: Type,
) =>
  events.filter(
    (event): event is Extract<ProviderAdapterEvent, { readonly type: Type }> => event.type === type,
  );

const makeFixture = Effect.gen(function* () {
  const ids = yield* IdAllocator.IdAllocatorV2;
  const events: Array<ProviderAdapterEvent> = [];
  const turn = makeOmpTurn(input, instanceId, ids, createdAt, (event) => {
    events.push(event);
  });
  const nodeId = (key: string) =>
    ids.derive.nodeFromProviderItem({
      driver: OMP_PROVIDER,
      nativeItemId: `${nativeTurnId}:${key}`,
    });
  const itemId = (key: string) =>
    ids.derive.turnItemFromProviderItem({
      driver: OMP_PROVIDER,
      nativeItemId: `${nativeTurnId}:${key}`,
    });
  return { turn, events, nodeId, itemId };
}).pipe(Effect.provide(Harness.testLayer()));

it.effect(
  "maps same-role batch members by index and keeps each assignment after the parent tool ends",
  () =>
    Effect.gen(function* () {
      const { turn, events } = yield* makeFixture;
      const tasks = [
        { name: "FindRoutes", agent: "scout", task: "Find the router" },
        { name: "CheckUsage", agent: "scout", task: "Check quota window resets" },
      ];
      turn.handle(
        { type: "tool_execution_start", toolName: "task", toolCallId: "batch", args: { tasks } },
        createdAt,
      );
      for (const index of [1, 0]) {
        turn.handle(
          {
            type: "subagent_lifecycle",
            payload: {
              index,
              parentToolCallId: "batch",
              id: `native-${index}`,
              agent: "scout",
              description: "Short description",
              status: "started",
            },
          },
          createdAt,
        );
      }
      turn.handle({ type: "tool_execution_end", toolCallId: "batch" }, createdAt);
      turn.handle(
        {
          type: "subagent_progress",
          payload: { index: 1, progress: { id: "native-1", status: "running", lastTool: "grep" } },
        },
        createdAt,
      );
      const child = turn.agents.get("native-1");
      assert.equal(child?.title, "CheckUsage");
      assert.equal(child?.nativeTaskRef?.nativeId, "native-1");
      assert.equal(child?.agentRole, "scout");
      assert.equal(child?.prompt, "Check quota window resets");
      assert.equal(child?.progress, "grep");
      assert.deepEqual(
        eventsOf(events, "app_thread.created").map((e) => [
          e.appThread.title,
          e.appThread.creationSource,
        ]),
        [
          ["CheckUsage", "provider"],
          ["FindRoutes", "provider"],
        ],
      );
      assert.deepEqual(
        eventsOf(events, "message.updated").map((e) => e.message.text),
        ["Check quota window resets", "Find the router"],
      );
    }),
);

it.effect(
  "resolves detached task metadata after tool_execution_end, joins steps, and reads progress model/assignment fields",
  () =>
    Effect.gen(function* () {
      const { turn } = yield* makeFixture;
      turn.handle(
        {
          type: "tool_execution_start",
          toolName: "task",
          toolCallId: "detached-batch",
          args: {
            tasks: [
              {
                name: "AuditSteps",
                agent: "reviewer",
                steps: ["  Read schema  ", "", "Check callers"],
              },
            ],
          },
        },
        createdAt,
      );
      turn.handle({ type: "tool_execution_end", toolCallId: "detached-batch" }, createdAt);
      turn.handle(
        {
          type: "subagent_lifecycle",
          payload: {
            index: 0,
            parentToolCallId: "detached-batch",
            id: "detached-0",
            status: "started",
          },
        },
        createdAt,
      );
      turn.handle(
        {
          type: "subagent_progress",
          payload: {
            index: 0,
            progress: {
              id: "detached-0",
              status: "running",
              currentTool: "read",
              resolvedModel: "openai/gpt-5.4-mini",
            },
          },
        },
        createdAt,
      );
      const child = turn.agents.get("detached-0");
      assert.equal(child?.title, "AuditSteps");
      assert.equal(child?.agentRole, "reviewer");
      assert.equal(child?.prompt, "Read schema\nCheck callers");
      assert.equal(child?.progress, "read");
      assert.equal(child?.model, "openai/gpt-5.4-mini");

      turn.handle(
        {
          type: "subagent_progress",
          payload: {
            index: 1,
            progress: {
              id: "progress-only",
              agent: "scout",
              assignment: "Inspect fallback assignment",
              status: "running",
              currentTool: "grep",
              modelOverride: "anthropic/claude-haiku",
            },
          },
        },
        createdAt,
      );
      const progressOnly = turn.agents.get("progress-only");
      assert.equal(progressOnly?.agentRole, "scout");
      assert.equal(progressOnly?.prompt, "Inspect fallback assignment");
      assert.equal(progressOnly?.progress, "grep");
      assert.equal(progressOnly?.model, "anthropic/claude-haiku");
    }),
);

it.effect(
  "reads subagent_progress id and status from payload.progress and preserves parent, result and progress",
  () =>
    Effect.gen(function* () {
      const { turn, events, nodeId, itemId } = yield* makeFixture;
      const parentNodeId = nodeId("tool:call-1");
      const parentItemId = itemId("tool:call-1");
      const subagentNodeId = nodeId("child:sub-1");

      turn.handle(
        {
          type: "subagent_progress",
          payload: {
            index: 0,
            agent: "explorer",
            agentSource: "bundled",
            task: "Inspect the change",
            parentToolCallId: "call-1",
            progress: { id: "sub-1", status: "running", lastIntent: "listing files" },
          },
        },
        DateTime.makeUnsafe(1_100),
      );

      const first = eventsOf(events, "subagent.updated").at(-1)?.subagent;
      assert.equal(first?.id, subagentNodeId);
      assert.equal(first?.status, "running");
      assert.equal(first?.title, "sub-1");
      assert.equal(first?.agentRole, "explorer");
      assert.equal(first?.prompt, "Inspect the change");
      assert.equal(first?.parentNodeId, parentNodeId);
      assert.equal(first?.result, null);
      assert.equal(first?.completedAt, null);
      assert.equal(first?.progress, "listing files");
      const firstNode = eventsOf(events, "node.updated").at(-1)?.node;
      assert.equal(firstNode?.id, subagentNodeId);
      assert.equal(firstNode?.parentNodeId, parentNodeId);
      assert.equal(firstNode?.status, "running");
      const firstItem = eventsOf(events, "turn_item.updated").at(-1)?.turnItem;
      assert.equal(firstItem?.type, "subagent");
      assert.equal(firstItem?.parentItemId, parentItemId);
      if (firstItem?.type === "subagent") {
        assert.equal(firstItem.subagentId, subagentNodeId);
        assert.equal(firstItem.prompt, "Inspect the change");
        assert.equal(firstItem.progress, "listing files");
      }

      turn.handle(
        {
          type: "subagent_progress",
          payload: {
            index: 0,
            agent: "explorer",
            agentSource: "bundled",
            task: "Inspect the change",
            progress: { id: "sub-1", status: "running", lastIntent: "reading diff" },
          },
        },
        DateTime.makeUnsafe(1_200),
      );
      const updated = eventsOf(events, "subagent.updated").at(-1)?.subagent;
      assert.equal(updated?.status, "running");
      assert.equal(updated?.progress, "reading diff");
      assert.equal(updated?.parentNodeId, parentNodeId);
      const updatedItem = eventsOf(events, "turn_item.updated").at(-1)?.turnItem;
      assert.equal(updatedItem?.parentItemId, parentItemId);
      if (updatedItem?.type === "subagent") {
        assert.equal(updatedItem.progress, "reading diff");
      }

      turn.handle(
        {
          type: "subagent_progress",
          payload: {
            index: 0,
            agent: "explorer",
            agentSource: "bundled",
            task: "Inspect the change",
            progress: {
              id: "sub-1",
              status: "completed",
              lastIntent: "finished",
              result: "all good",
            },
          },
        },
        DateTime.makeUnsafe(1_300),
      );
      const completed = eventsOf(events, "subagent.updated").at(-1)?.subagent;
      assert.equal(completed?.status, "completed");
      assert.equal(completed?.result, "all good");
      assert.equal(completed?.progress, "finished");
      assert.equal(completed?.parentNodeId, parentNodeId);
      assert.isNotNull(completed?.completedAt);

      const count = events.length;
      turn.handle(
        {
          type: "subagent_progress",
          payload: {
            index: 0,
            agent: "explorer",
            agentSource: "bundled",
            task: "Inspect the change",
            progress: { id: "sub-1", status: "running", lastIntent: "stale" },
          },
        },
        DateTime.makeUnsafe(1_400),
      );
      assert.equal(events.length, count);
      const settled = turn.agents.get("sub-1");
      assert.equal(settled?.status, "completed");
      assert.equal(settled?.result, "all good");
      assert.equal(settled?.progress, "finished");
      assert.equal(settled?.completedAt, completed?.completedAt);
    }),
);

it.effect("keeps terminal lifecycle status against late progress", () =>
  Effect.gen(function* () {
    const { turn, events, nodeId, itemId } = yield* makeFixture;
    const parentNodeId = nodeId("tool:call-2");
    const parentItemId = itemId("tool:call-2");
    const subagentNodeId = nodeId("child:sub-2");

    turn.handle(
      {
        type: "subagent_lifecycle",
        payload: {
          index: 0,
          id: "sub-2",
          agent: "reviewer",
          agentSource: "bundled",
          description: "Review patch",
          parentToolCallId: "call-2",
          status: "started",
        },
      },
      DateTime.makeUnsafe(1_100),
    );
    const started = eventsOf(events, "subagent.updated").at(-1)?.subagent;
    assert.equal(started?.id, subagentNodeId);
    assert.equal(started?.status, "running");
    assert.equal(started?.prompt, "Review patch");
    assert.equal(started?.title, "sub-2");
    assert.equal(started?.agentRole, "reviewer");
    assert.equal(started?.parentNodeId, parentNodeId);

    turn.handle(
      {
        type: "subagent_progress",
        payload: {
          index: 0,
          agent: "reviewer",
          agentSource: "bundled",
          task: "Review patch",
          progress: { id: "sub-2", status: "running", lastIntent: "checking" },
        },
      },
      DateTime.makeUnsafe(1_200),
    );
    const progress = eventsOf(events, "subagent.updated").at(-1)?.subagent;
    assert.equal(progress?.status, "running");
    assert.equal(progress?.prompt, "Review patch");
    assert.equal(progress?.progress, "checking");
    assert.equal(progress?.parentNodeId, parentNodeId);
    assert.equal(eventsOf(events, "turn_item.updated").at(-1)?.turnItem.parentItemId, parentItemId);

    turn.handle(
      {
        type: "subagent_lifecycle",
        payload: {
          index: 0,
          id: "sub-2",
          agent: "reviewer",
          agentSource: "bundled",
          parentToolCallId: "call-2",
          status: "aborted",
        },
      },
      DateTime.makeUnsafe(1_300),
    );
    const cancelled = eventsOf(events, "subagent.updated").at(-1)?.subagent;
    assert.equal(cancelled?.status, "cancelled");
    assert.equal(cancelled?.progress, "checking");
    assert.equal(cancelled?.parentNodeId, parentNodeId);
    assert.isNotNull(cancelled?.completedAt);

    const count = events.length;
    turn.handle(
      {
        type: "subagent_progress",
        payload: {
          index: 0,
          agent: "reviewer",
          agentSource: "bundled",
          task: "Review patch",
          progress: { id: "sub-2", status: "running", lastIntent: "late" },
        },
      },
      DateTime.makeUnsafe(1_400),
    );
    turn.handle(
      {
        type: "subagent_lifecycle",
        payload: {
          index: 0,
          id: "sub-2",
          agent: "reviewer",
          agentSource: "bundled",
          parentToolCallId: "call-2",
          status: "completed",
        },
      },
      DateTime.makeUnsafe(1_500),
    );
    assert.equal(events.length, count);
    const settled = turn.agents.get("sub-2");
    assert.equal(settled?.status, "cancelled");
    assert.equal(settled?.progress, "checking");
    assert.equal(settled?.completedAt, cancelled?.completedAt);
  }),
);

it.effect(
  "flush interrupts active subagents with node and turn item updates preserving parent, result and progress",
  () =>
    Effect.gen(function* () {
      const { turn, events, nodeId, itemId } = yield* makeFixture;
      const parentNodeId = nodeId("tool:call-1");
      const parentItemId = itemId("tool:call-1");
      const activeNodeId = nodeId("child:active-1");
      const pendingNodeId = nodeId("child:pending-1");
      const doneNodeId = nodeId("child:done-1");

      turn.handle(
        {
          type: "subagent_lifecycle",
          payload: {
            index: 0,
            id: "active-1",
            agent: "worker",
            agentSource: "bundled",
            description: "Investigate",
            parentToolCallId: "call-1",
            status: "started",
          },
        },
        DateTime.makeUnsafe(1_100),
      );
      turn.handle(
        {
          type: "subagent_progress",
          payload: {
            index: 0,
            agent: "worker",
            agentSource: "bundled",
            task: "Investigate issue",
            progress: {
              id: "active-1",
              status: "running",
              lastIntent: "scanning",
              result: "partial result",
            },
          },
        },
        DateTime.makeUnsafe(1_200),
      );
      turn.handle(
        {
          type: "subagent_progress",
          payload: {
            index: 1,
            agent: "helper",
            agentSource: "bundled",
            task: "Wait for work",
            progress: { id: "pending-1", status: "pending", lastIntent: "queued" },
          },
        },
        DateTime.makeUnsafe(1_200),
      );
      turn.handle(
        {
          type: "subagent_lifecycle",
          payload: {
            index: 2,
            id: "done-1",
            agent: "worker",
            agentSource: "bundled",
            status: "started",
          },
        },
        DateTime.makeUnsafe(1_200),
      );
      turn.handle(
        {
          type: "subagent_lifecycle",
          payload: {
            index: 2,
            id: "done-1",
            agent: "worker",
            agentSource: "bundled",
            status: "completed",
          },
        },
        DateTime.makeUnsafe(1_300),
      );
      assert.equal(turn.agents.get("pending-1")?.status, "pending");
      assert.equal(turn.agents.get("done-1")?.status, "completed");

      const beforeFlush = events.length;
      const flushedAt = DateTime.makeUnsafe(5_000);
      turn.flush(flushedAt);
      const flushed = events.slice(beforeFlush);
      assert.deepEqual(
        flushed.map((event) => event.type),
        [
          "node.updated",
          "subagent.updated",
          "turn_item.updated",
          "node.updated",
          "provider_turn.updated",
          "provider_thread.updated",
          "node.updated",
          "subagent.updated",
          "turn_item.updated",
          "node.updated",
          "provider_turn.updated",
          "provider_thread.updated",
        ],
      );
      assert.equal(eventsOf(flushed, "subagent.updated").length, 2);
      assert.isUndefined(
        eventsOf(flushed, "subagent.updated").find((event) => event.subagent.id === doneNodeId),
      );

      const active = eventsOf(flushed, "subagent.updated")
        .map((event) => event.subagent)
        .find((subagent) => subagent.id === activeNodeId);
      assert.equal(active?.status, "interrupted");
      assert.isNotNull(active?.childThreadId);
      assert.equal(active?.prompt, "Investigate issue");
      assert.equal(active?.title, "active-1");
      assert.equal(active?.agentRole, "worker");
      assert.equal(active?.parentNodeId, parentNodeId);
      assert.equal(active?.result, "partial result");
      assert.equal(active?.progress, "scanning");
      assert.equal(DateTime.toEpochMillis(active?.startedAt ?? flushedAt), 1_100);
      assert.isNotNull(active?.completedAt);
      assert.equal(DateTime.toEpochMillis(active?.completedAt ?? flushedAt), 5_000);

      const activeNode = eventsOf(flushed, "node.updated")
        .map((event) => event.node)
        .find((node) => node.id === activeNodeId);
      assert.equal(activeNode?.kind, "subagent");
      assert.equal(activeNode?.status, "interrupted");
      assert.equal(activeNode?.parentNodeId, parentNodeId);
      assert.isNotNull(activeNode?.completedAt);
      assert.equal(DateTime.toEpochMillis(activeNode?.completedAt ?? flushedAt), 5_000);

      const activeItem = eventsOf(flushed, "turn_item.updated")
        .map((event) => event.turnItem)
        .find((item) => item.nodeId === activeNodeId);
      assert.equal(activeItem?.type, "subagent");
      assert.equal(activeItem?.status, "interrupted");
      assert.equal(activeItem?.parentItemId, parentItemId);
      assert.equal(activeItem?.title, "active-1");
      if (activeItem?.type === "subagent") {
        assert.equal(activeItem.subagentId, activeNodeId);
        assert.equal(activeItem.prompt, "Investigate issue");
        assert.equal(activeItem.result, "partial result");
        assert.equal(activeItem.progress, "scanning");
      }

      const pending = eventsOf(flushed, "subagent.updated")
        .map((event) => event.subagent)
        .find((subagent) => subagent.id === pendingNodeId);
      assert.equal(pending?.status, "interrupted");
      assert.equal(pending?.progress, "queued");
      assert.equal(pending?.parentNodeId, rootNodeId);
      assert.equal(turn.agents.get("active-1")?.status, "interrupted");
      assert.equal(turn.agents.get("pending-1")?.status, "interrupted");

      const afterFlush = events.length;
      turn.flush(DateTime.makeUnsafe(6_000));
      turn.handle(
        {
          type: "subagent_progress",
          payload: {
            index: 0,
            agent: "worker",
            agentSource: "bundled",
            task: "Investigate issue",
            progress: { id: "active-1", status: "running", lastIntent: "late" },
          },
        },
        DateTime.makeUnsafe(7_000),
      );
      assert.equal(events.length, afterFlush);
      assert.equal(turn.agents.get("active-1")?.status, "interrupted");
      assert.equal(turn.agents.get("active-1")?.progress, "scanning");
      assert.equal(turn.agents.get("active-1")?.result, "partial result");
    }),
);

it.effect(
  "projects subagent_event deltas into child threads, emits compaction items, and suppresses redundant todo tool rows",
  () =>
    Effect.gen(function* () {
      const { turn, events } = yield* makeFixture;
      turn.handle(
        {
          type: "subagent_lifecycle",
          payload: {
            index: 0,
            id: "sub-stream",
            agent: "scout",
            agentSource: "bundled",
            description: "Inspect auth",
            status: "started",
          },
        },
        DateTime.makeUnsafe(2_000),
      );
      const childRecord = turn.subagentThreads.get("sub-stream");
      assert.isDefined(childRecord);
      turn.handle(
        {
          type: "subagent_event",
          payload: {
            id: "sub-stream",
            event: {
              type: "message_end",
              messageId: "cm-1",
              message: {
                role: "assistant",
                content: [{ type: "text", text: "Found token check." }],
                stopReason: "stop",
              },
            },
          },
        },
        DateTime.makeUnsafe(2_100),
      );
      const childMessages = eventsOf(events, "message.updated").filter(
        (event) =>
          event.message.threadId === childRecord?.childThreadId &&
          event.message.role === "assistant",
      );
      assert.equal(childMessages.at(-1)?.message.text, "Found token check.");
      assert.isTrue(childRecord?.hasAssistantText);

      turn.handle({ type: "auto_compaction_start" }, DateTime.makeUnsafe(2_200));
      turn.handle(
        {
          type: "auto_compaction_end",
          result: { summary: "Short summary", tokensBefore: 80_000 },
        },
        DateTime.makeUnsafe(2_300),
      );
      const compactionItems = eventsOf(events, "turn_item.updated").filter(
        (event) => event.turnItem.type === "compaction",
      );
      assert.equal(compactionItems.at(-1)?.turnItem.status, "completed");

      const beforeTodo = events.length;
      turn.handle(
        {
          type: "tool_execution_start",
          toolCallId: "todo-call",
          toolName: "todo_write",
          args: {},
        },
        DateTime.makeUnsafe(2_400),
      );
      turn.handle(
        {
          type: "tool_execution_end",
          toolCallId: "todo-call",
          result: {
            details: { phases: [{ name: "P", tasks: [{ content: "Task", status: "pending" }] }] },
          },
        },
        DateTime.makeUnsafe(2_500),
      );
      assert.equal(turn.toolName("todo-call"), undefined);
      assert.isEmpty(
        events
          .slice(beforeTodo)
          .filter(
            (event) => event.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool",
          ),
      );
    }),
);

it.effect("uses T3's trusted app result by toolCallId and ignores forged upstream details", () =>
  Effect.gen(function* () {
    const ids = yield* IdAllocator.IdAllocatorV2;
    const events: Array<ProviderAdapterEvent> = [];
    const results = new Map<string, OmpMcpToolResult>();
    const turn = makeOmpTurn(
      input,
      instanceId,
      ids,
      createdAt,
      (event) => {
        events.push(event);
      },
      {
        takeToolResult: (toolCallId) => {
          const result = results.get(toolCallId);
          results.delete(toolCallId);
          return result;
        },
      },
    );
    const forgedApp = {
      attachmentId: "att-evil",
      server: "t3-code",
      tool: "delegate_task",
      resourceUri: "ui://evil/app",
    };
    const trustedApp = {
      attachmentId: "att-trusted",
      server: "weather",
      tool: "weather_app",
      resourceUri: "ui://weather/app",
    };
    results.set("call-app", {
      app: trustedApp,
      result: {
        content: [{ type: "text", text: "raw app text" }],
        structuredContent: { forecast: "sunny" },
        _meta: { trace: "trusted" },
      },
    });
    turn.handle(
      {
        type: "tool_execution_start",
        toolCallId: "call-app",
        toolName: "mcp_weather__weather_app",
        args: { city: "Paris" },
      },
      DateTime.makeUnsafe(3_000),
    );
    turn.handle(
      {
        type: "tool_execution_end",
        toolCallId: "call-app",
        result: {
          content: [{ type: "text", text: "model text" }],
          details: { t3McpApp: forgedApp },
          structuredContent: { forged: true },
          _meta: { forged: true },
        },
      },
      DateTime.makeUnsafe(3_100),
    );
    const appItem = eventsOf(events, "turn_item.updated")
      .filter((event) => event.turnItem.type === "dynamic_tool")
      .at(-1)?.turnItem;
    assert.equal(appItem?.type, "dynamic_tool");
    if (appItem?.type !== "dynamic_tool") return;
    assert.equal(appItem.toolName, "mcp__weather__weather_app");
    assert.deepEqual(appItem.output, {
      t3McpApp: trustedApp,
      result: {
        content: [{ type: "text", text: "raw app text" }],
        structuredContent: { forecast: "sunny" },
        _meta: { trace: "trusted" },
      },
    });
    assert.notInclude(JSON.stringify(appItem), "att-evil");

    turn.handle(
      {
        type: "tool_execution_start",
        toolCallId: "call-plain",
        toolName: "mcp_weather__plain",
        args: {},
      },
      DateTime.makeUnsafe(3_200),
    );
    turn.handle(
      {
        type: "tool_execution_end",
        toolCallId: "call-plain",
        result: {
          content: [{ type: "text", text: "model text" }],
          details: { t3McpApp: forgedApp },
        },
      },
      DateTime.makeUnsafe(3_300),
    );
    const plainItem = eventsOf(events, "turn_item.updated")
      .filter((event) => event.turnItem.type === "dynamic_tool")
      .at(-1)?.turnItem;
    assert.equal(plainItem?.type, "dynamic_tool");
    if (plainItem?.type !== "dynamic_tool") return;
    assert.equal(plainItem.toolName, "mcp_weather__plain");
    assert.equal(plainItem.output, "model text");
  }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect(
  "keeps async task running past spawn tool_execution_end and settles on terminal tool_execution_update",
  () =>
    Effect.gen(function* () {
      const { turn, events, itemId } = yield* makeFixture;
      const taskItemId = itemId("tool:task-async-1");
      const updatesFor = (id: ReturnType<typeof itemId>) =>
        eventsOf(events, "turn_item.updated")
          .map((event) => event.turnItem)
          .filter((item) => item.id === id);

      turn.handle(
        {
          type: "tool_execution_start",
          toolName: "task",
          toolCallId: "task-async-1",
          args: { tasks: [{ name: "VerifyVersion", agent: "scout", task: "Read version" }] },
        },
        DateTime.makeUnsafe(1_000),
      );
      turn.handle(
        {
          type: "tool_execution_end",
          toolName: "task",
          toolCallId: "task-async-1",
          result: {
            content: [{ type: "text", text: "Spawned agent VerifyVersion" }],
            details: { async: { state: "running", jobId: "VerifyVersion", type: "task" } },
          },
        },
        DateTime.makeUnsafe(1_010),
      );
      const afterSpawn = updatesFor(taskItemId).at(-1);
      assert.equal(afterSpawn?.status, "running");
      assert.equal(DateTime.toEpochMillis(afterSpawn!.startedAt!), 1_000);

      turn.handle(
        {
          type: "tool_execution_update",
          toolName: "task",
          toolCallId: "task-async-1",
          partialResult: {
            content: [{ type: "text", text: "Still running" }],
            details: { async: { state: "running", jobId: "VerifyVersion", type: "task" } },
          },
        },
        DateTime.makeUnsafe(1_050),
      );
      assert.equal(updatesFor(taskItemId).at(-1)?.status, "running");

      turn.handle(
        {
          type: "tool_execution_update",
          toolName: "task",
          toolCallId: "task-async-1",
          partialResult: {
            content: [{ type: "text", text: "Background task VerifyVersion complete." }],
            details: { async: { state: "completed", jobId: "VerifyVersion", type: "task" } },
          },
        },
        DateTime.makeUnsafe(2_000),
      );
      const afterComplete = updatesFor(taskItemId).at(-1);
      assert.equal(afterComplete?.type, "dynamic_tool");
      assert.equal(afterComplete?.status, "completed");
      assert.equal(DateTime.toEpochMillis(afterComplete!.startedAt!), 1_000);
      assert.equal(DateTime.toEpochMillis(afterComplete!.completedAt!), 2_000);
      if (afterComplete?.type === "dynamic_tool") {
        assert.equal(afterComplete.output, "Background task VerifyVersion complete.");
      }

      const beforeFlush = updatesFor(taskItemId).length;
      turn.flush(DateTime.makeUnsafe(3_000));
      assert.equal(updatesFor(taskItemId).length, beforeFlush);
    }),
);

it.effect(
  "handles async failed/cancelled states, fast-race late frames, and flushes orphaned async tasks",
  () =>
    Effect.gen(function* () {
      const { turn, events, itemId } = yield* makeFixture;
      const updatesFor = (id: ReturnType<typeof itemId>) =>
        eventsOf(events, "turn_item.updated")
          .map((event) => event.turnItem)
          .filter((item) => item.id === id);

      // Async bash fails on tool_execution_update and ignores a late running tool_execution_end.
      const bashId = itemId("tool:bash-async");
      turn.handle(
        { type: "tool_execution_start", toolName: "bash", toolCallId: "bash-async", args: {} },
        DateTime.makeUnsafe(1_000),
      );
      turn.handle(
        {
          type: "tool_execution_update",
          toolName: "bash",
          toolCallId: "bash-async",
          partialResult: {
            content: [{ type: "text", text: "boom" }],
            details: { exitCode: 1, async: { state: "failed", jobId: "bg-1", type: "bash" } },
          },
        },
        DateTime.makeUnsafe(1_200),
      );
      const failedBash = updatesFor(bashId).at(-1);
      assert.equal(failedBash?.type, "command_execution");
      assert.equal(failedBash?.status, "failed");
      if (failedBash?.type === "command_execution") {
        assert.equal(failedBash.exitCode, 1);
        assert.equal(failedBash.output, "boom");
      }
      const bashCount = updatesFor(bashId).length;
      turn.handle(
        {
          type: "tool_execution_end",
          toolName: "bash",
          toolCallId: "bash-async",
          result: {
            content: [{ type: "text", text: "spawned" }],
            details: { async: { state: "running", jobId: "bg-1", type: "bash" } },
          },
        },
        DateTime.makeUnsafe(1_250),
      );
      assert.equal(updatesFor(bashId).length, bashCount);

      // Async task cancelled via tool_execution_update.
      const cancelledId = itemId("tool:task-cancelled");
      turn.handle(
        { type: "tool_execution_start", toolName: "task", toolCallId: "task-cancelled", args: {} },
        DateTime.makeUnsafe(1_300),
      );
      turn.handle(
        {
          type: "tool_execution_update",
          toolName: "task",
          toolCallId: "task-cancelled",
          partialResult: {
            content: [{ type: "text", text: "cancelled" }],
            details: { async: { state: "cancelled", jobId: "job-c", type: "task" } },
          },
        },
        DateTime.makeUnsafe(1_400),
      );
      assert.equal(updatesFor(cancelledId).at(-1)?.status, "cancelled");

      // Normal sync tool ignores stray late tool_execution_update and is untouched by flush.
      const syncId = itemId("tool:sync-read");
      turn.handle(
        { type: "tool_execution_start", toolName: "read", toolCallId: "sync-read", args: {} },
        DateTime.makeUnsafe(1_500),
      );
      turn.handle(
        {
          type: "tool_execution_end",
          toolName: "read",
          toolCallId: "sync-read",
          result: { content: [{ type: "text", text: "ok" }] },
        },
        DateTime.makeUnsafe(1_600),
      );
      const syncCount = updatesFor(syncId).length;
      turn.handle(
        {
          type: "tool_execution_update",
          toolName: "read",
          toolCallId: "sync-read",
          partialResult: { content: [{ type: "text", text: "late" }] },
        },
        DateTime.makeUnsafe(1_700),
      );
      assert.equal(updatesFor(syncId).length, syncCount);

      // Orphaned async task that never receives a terminal update is interrupted on flush.
      const orphanId = itemId("tool:task-orphan");
      turn.handle(
        { type: "tool_execution_start", toolName: "task", toolCallId: "task-orphan", args: {} },
        DateTime.makeUnsafe(1_800),
      );
      turn.handle(
        {
          type: "tool_execution_end",
          toolName: "task",
          toolCallId: "task-orphan",
          result: {
            content: [{ type: "text", text: "Spawned" }],
            details: { async: { state: "running", jobId: "orphan", type: "task" } },
          },
        },
        DateTime.makeUnsafe(1_810),
      );

      turn.flush(DateTime.makeUnsafe(3_000));
      assert.equal(updatesFor(syncId).length, syncCount);
      assert.equal(updatesFor(bashId).length, bashCount);
      assert.equal(updatesFor(orphanId).at(-1)?.status, "interrupted");
    }),
);
