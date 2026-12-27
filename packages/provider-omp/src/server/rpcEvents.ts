import type {
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  NodeId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { IdAllocatorV2 } from "@t3tools/provider-core/server/IdAllocator";
import type {
  ProviderAdapterEvent,
  ProviderAdapterTurnInput,
} from "@t3tools/provider-core/server/ProviderAdapter";
import { mcpToolPresentation } from "@t3tools/provider-core/server/mcpToolPresentation";
import { MCP_APP_OUTPUT_KEY, claudeMcpToolName } from "@t3tools/shared/mcpApp";
import {
  makeSubagentChildThread,
  makeSubagentConversationArtifacts,
  subagentThreadTitle,
} from "@t3tools/provider-core/server/subagentProjection";
import * as DateTime from "effect/DateTime";
import { field, stringField } from "./generation.ts";
import type { OmpMcpToolResult } from "./mcp.ts";
import type { Frame } from "./rpc.ts";
import { OMP_PROVIDER as driver } from "./status.ts";

export function reference(nativeId: string, strength: "weak" | "strong" = "strong") {
  return { driver, nativeId, strength };
}
export function contentText(content: unknown, kind = "text"): string {
  if (typeof content === "string") return kind === "text" ? content : "";
  return Array.isArray(content)
    ? content
        .map((block) => (field(block, "type") === kind ? stringField(block, kind) : ""))
        .join("")
    : "";
}

type ItemStatus =
  | "idle"
  | "pending"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "interrupted"
  | "cancelled";

const activeStatus = (status: ItemStatus) =>
  status === "pending" || status === "running" || status === "waiting";

interface Part {
  text: string;
  kind: "reasoning" | "assistant_message";
  startedAt: DateTime.Utc;
  lastPublished: number;
}

export interface OmpSubagentThread {
  readonly id: string;
  readonly childThreadId: ThreadId;
  readonly childRootNodeId: NodeId;
  readonly childProviderThreadId: ProviderThreadId;
  readonly childTurnId: ProviderTurnId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly providerTurn: OrchestrationV2ProviderTurn;
  readonly toolName: (toolCallId: string) => string | undefined;
  readonly handleEvent: (event: Frame, now: DateTime.Utc) => void;
  readonly flush: (now: DateTime.Utc, status: OrchestrationV2Subagent["status"]) => void;
  readonly emitBackfillMessage: (
    role: "user" | "assistant",
    text: string,
    index: number,
    now: DateTime.Utc,
  ) => void;
  hasAssistantText: boolean;
  backfilled: boolean;
  settled: boolean;
  promptSent: string | undefined;
  titleSent: string | null;
  modelSent: string | null;
}

function makeStreamProjector(config: {
  readonly threadId: ThreadId;
  readonly runId: ProviderAdapterTurnInput["runId"] | null;
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly rootNodeId: NodeId;
  readonly keyPrefix: string;
  readonly ordinalBase: number;
  readonly ids: IdAllocatorV2["Service"];
  readonly emit: (event: ProviderAdapterEvent) => void;
  readonly skipTodoTool?: boolean;
  /** Trusted T3-side results recorded by T3 for one host tool call. */
  readonly takeToolResult?: (toolCallId: string) => OmpMcpToolResult | undefined;
}) {
  const { ids, emit, threadId, runId, providerThreadId, providerTurnId, rootNodeId } = config;
  const ordinals = new Map<string, number>();
  function ordinal(key: string) {
    const index = ordinals.get(key) ?? config.ordinalBase + ordinals.size + 1;
    ordinals.set(key, index);
    return index;
  }
  const keyFor = (key: string) => ({ driver, nativeItemId: `${config.keyPrefix}:${key}` });
  const common = { threadId, runId, providerThreadId, providerTurnId };
  const parts = new Map<string, Part>();
  const tools = new Map<string, { name: string; args: unknown; start: DateTime.Utc }>();
  const settledTools = new Set<string>();
  // Keep task call args after tool_execution_end so detached/async children still resolve metadata.
  const taskCalls = new Map<string, unknown>();
  let messageIndex = 0;
  let lastAnswer = "";
  let lastFailure: string | undefined;
  let usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
  let lastMessageUsage:
    | {
        readonly usedTokens: number;
        readonly inputTokens: number;
        readonly cachedInputTokens: number;
        readonly outputTokens: number;
      }
    | undefined;

  function item(
    key: string,
    kind: OrchestrationV2ExecutionNode["kind"],
    status: ItemStatus,
    start: DateTime.Utc,
    now: DateTime.Utc,
    parent?: string,
    completedAtOverride?: DateTime.Utc,
  ) {
    const native = keyFor(key);
    const nodeId = ids.derive.nodeFromProviderItem(native);
    const nativeItemRef = reference(native.nativeItemId);
    const completedAt = activeStatus(status) ? null : (completedAtOverride ?? now);
    emit({
      type: "node.updated",
      driver,
      node: {
        ...common,
        id: nodeId,
        rootNodeId,
        parentNodeId: parent ? ids.derive.nodeFromProviderItem(keyFor(parent)) : rootNodeId,
        kind,
        status,
        countsForRun: false,
        nativeItemRef,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: start,
        completedAt,
      },
    });
    return {
      ...common,
      id: ids.derive.turnItemFromProviderItem(native),
      nodeId,
      nativeItemRef,
      parentItemId: parent ? ids.derive.turnItemFromProviderItem(keyFor(parent)) : null,
      ordinal: ordinal(key),
      startedAt: start,
      updatedAt: now,
      status,
      completedAt,
    };
  }

  function publish(key: string, part: Part, now: DateTime.Utc, streaming: boolean) {
    if (!part.text) return;
    const ms = DateTime.toEpochMillis(now);
    if (streaming && part.lastPublished && ms - part.lastPublished < 45) return;
    part.lastPublished = ms;
    const base = item(key, part.kind, streaming ? "running" : "completed", part.startedAt, now);
    const { text } = part;
    if (part.kind === "assistant_message") {
      if (!streaming) lastAnswer = text;
      const messageId = ids.derive.messageFromProviderItem(keyFor(key));
      emit({
        type: "message.updated",
        driver,
        message: {
          id: messageId,
          threadId,
          runId,
          nodeId: base.nodeId,
          role: "assistant",
          text,
          attachments: [],
          streaming,
          createdBy: "agent",
          creationSource: "provider",
          createdAt: part.startedAt,
          updatedAt: now,
        },
      });
      emit({
        type: "turn_item.updated",
        driver,
        turnItem: { ...base, type: part.kind, messageId, text, title: null, streaming },
      });
    } else
      emit({
        type: "turn_item.updated",
        driver,
        turnItem: { ...base, type: part.kind, text, title: null, streaming },
      });
  }

  function message(event: Frame, now: DateTime.Utc) {
    if (field(event.message, "role") !== "assistant") return false;
    const id = stringField(event, "messageId") ?? String(messageIndex);
    const delta = event.assistantMessageEvent;
    const final = event.type === "message_end";
    if (final) {
      ++messageIndex;
      lastFailure =
        field(event.message, "stopReason") === "error"
          ? (stringField(event.message, "errorMessage") ?? "OMP model request failed")
          : undefined;
      const nativeUsage = field(event.message, "usage");
      const count = (name: string) => {
        const n = field(nativeUsage, name);
        return typeof n === "number" && n >= 0 ? n : 0;
      };
      const msgInput = count("input") + count("cacheRead") + count("cacheWrite");
      const msgCached = count("cacheRead");
      const msgOutput = count("output");
      const totalTokens = count("totalTokens") || msgInput + msgOutput;
      usage = {
        inputTokens: usage.inputTokens + msgInput,
        cachedInputTokens: usage.cachedInputTokens + msgCached,
        outputTokens: usage.outputTokens + msgOutput,
      };
      if (totalTokens > 0) {
        lastMessageUsage = {
          usedTokens: Math.trunc(totalTokens),
          inputTokens: Math.trunc(msgInput),
          cachedInputTokens: Math.trunc(msgCached),
          outputTokens: Math.trunc(msgOutput),
        };
      }
    }
    let emittedText = false;
    for (const kind of ["thinking", "text"] as const) {
      if (!final && field(delta, "type") !== `${kind}_delta`) continue;
      const key = `message:${id}:${kind}`;
      const part: Part = parts.get(key) ?? {
        kind: kind === "text" ? "assistant_message" : "reasoning",
        startedAt: now,
        text: "",
        lastPublished: 0,
      };
      if (final) {
        const full = contentText(field(event.message, "content"), kind);
        if (full) part.text = full;
        parts.delete(key);
      } else {
        part.text += stringField(delta, "delta") ?? "";
        parts.set(key, part);
      }
      if (kind === "text" && part.text) emittedText = true;
      publish(key, part, now, !final);
    }
    return emittedText;
  }

  function isTodoSnapshot(event: Frame, toolName: string): boolean {
    if (toolName !== "todo" && toolName !== "todo_write") return false;
    if (event.type === "tool_execution_start") return true;
    const result = event.type === "tool_execution_end" ? event.result : event.partialResult;
    const details = field(result, "details");
    return (
      !event.isError &&
      field(details, "uncommitted") === undefined &&
      Array.isArray(field(details, "phases"))
    );
  }

  function tool(event: Frame, now: DateTime.Utc, interrupted = false) {
    const id = stringField(event, "toolCallId");
    if (!id) return;
    if (!interrupted && settledTools.has(id)) return;
    const entry = tools.get(id) ?? {
      name: stringField(event, "toolName") ?? "tool",
      args: event.args,
      start: now,
    };
    const result = event.type === "tool_execution_end" ? event.result : event.partialResult;
    // OMP async tools (e.g. `task`, background `bash`) return `tool_execution_end` with
    // `details.async.state === "running"` when spawned, then deliver terminal state via
    // `tool_execution_update` (`completed` / `failed` / `cancelled`) without a second end frame.
    const asyncState = interrupted
      ? undefined
      : stringField(field(field(result, "details"), "async"), "state");
    const asyncTerminal =
      asyncState === "completed" || asyncState === "failed" || asyncState === "cancelled";
    const asyncRunning = asyncState === "running" && event.isError !== true;
    const final =
      interrupted ||
      (event.type === "tool_execution_end" && !asyncRunning) ||
      (event.type === "tool_execution_update" && asyncTerminal);
    if (entry.name === "task" && entry.args !== undefined) taskCalls.set(id, entry.args);
    if (final) {
      tools.delete(id);
      settledTools.add(id);
    } else {
      tools.set(id, entry);
    }
    if (config.skipTodoTool && !interrupted && isTodoSnapshot(event, entry.name)) {
      return;
    }
    const status: ItemStatus = interrupted
      ? "interrupted"
      : !final
        ? "running"
        : asyncState === "cancelled"
          ? "cancelled"
          : asyncState === "failed" || event.isError === true
            ? "failed"
            : "completed";
    const key = `tool:${id}`;
    const base = item(key, "tool_call", status, entry.start, now);
    const output = contentText(field(result, "content")).slice(-65536);
    const { name, args } = entry;
    const path = stringField(args, "path");
    // Never trust upstream `details` or echoed metadata: the app reference and raw result
    // come from the record T3 wrote for this toolCallId when it ran the host call.
    const toolResult = final ? config.takeToolResult?.(id) : undefined;
    const appReference = interrupted ? undefined : toolResult?.app;
    let turnItem: OrchestrationV2TurnItem;
    if (name === "bash" || name === "powershell") {
      const code = field(field(result, "details"), "exitCode");
      turnItem = {
        ...base,
        type: "command_execution",
        title: name,
        input: stringField(args, "command") ?? "",
        output,
        ...(typeof code === "number" ? { exitCode: code } : {}),
      };
    } else if ((name === "edit" || name === "write") && path) {
      const diffStr = stringField(field(result, "details"), "patch");
      const newStr = stringField(args, "content");
      turnItem = {
        ...base,
        type: "file_change",
        title: name,
        fileName: path,
        ...(diffStr ? { diffStr } : {}),
        ...(newStr ? { newStr } : {}),
        ...(name === "edit" ? { operation: "edit" } : {}),
      };
    } else {
      const appToolName =
        appReference === undefined
          ? name
          : claudeMcpToolName(appReference.server, appReference.tool);
      turnItem = {
        ...base,
        type: "dynamic_tool",
        title: name,
        toolName: appToolName,
        input: args ?? {},
        ...mcpToolPresentation({ toolName: appToolName }),
        ...(appReference === undefined
          ? output
            ? { output }
            : {}
          : {
              output: {
                [MCP_APP_OUTPUT_KEY]: appReference,
                result: {
                  content: toolResult?.result.content ?? [],
                  ...(toolResult?.result.structuredContent === undefined
                    ? {}
                    : { structuredContent: toolResult.result.structuredContent }),
                  ...(toolResult?.result._meta === undefined
                    ? {}
                    : { _meta: toolResult.result._meta }),
                  ...(toolResult?.result.isError === true || event.isError === true
                    ? { isError: true }
                    : {}),
                },
              },
            }),
      };
    }
    emit({ type: "turn_item.updated", driver, turnItem });
  }

  function flushTextParts(now: DateTime.Utc) {
    for (const [key, part] of parts) publish(key, part, now, false);
    parts.clear();
  }

  function flushParts(now: DateTime.Utc) {
    flushTextParts(now);
    for (const toolCallId of tools.keys()) tool({ toolCallId }, now, true);
  }

  return {
    ordinal,
    keyFor,
    item,
    message,
    tool,
    toolName: (toolCallId: string) => tools.get(toolCallId)?.name,
    taskAt(toolCallId: string, index: unknown): unknown {
      const args = taskCalls.get(toolCallId);
      if (args === undefined) return;
      const tasks = field(args, "tasks");
      if (!Array.isArray(tasks)) return args;
      if (typeof index === "number" && Number.isSafeInteger(index)) return tasks[index];
    },
    flushTextParts,
    flushParts,
    ordinalsSize: () => ordinals.size,
    get usage() {
      return usage;
    },
    get lastMessageUsage() {
      return lastMessageUsage;
    },
    get lastAnswer() {
      return lastAnswer;
    },
    get lastFailure() {
      return lastFailure;
    },
  };
}

export interface OmpTurn {
  readonly input: ProviderAdapterTurnInput;
  readonly turn: OrchestrationV2ProviderTurn;
  readonly nativeTurnId: string;
  readonly ordinal: (key: string) => number;
  readonly toolName: (toolCallId: string) => string | undefined;
  readonly handle: (frame: Frame, now: DateTime.Utc) => void;
  readonly flushStreamedParts: (now: DateTime.Utc) => void;
  readonly flush: (now: DateTime.Utc) => void;
  readonly agents: ReadonlyMap<string, OrchestrationV2Subagent>;
  readonly subagentThreads: ReadonlyMap<string, OmpSubagentThread>;
  readonly subagentByProviderThreadId: ReadonlyMap<ProviderThreadId, OmpSubagentThread>;
  readonly subagentsMissingTranscript: () => ReadonlyArray<OmpSubagentThread>;
  readonly usage: { inputTokens: number; outputTokens: number; cachedInputTokens: number };
  readonly lastMessageUsage:
    | {
        readonly usedTokens: number;
        readonly inputTokens: number;
        readonly cachedInputTokens: number;
        readonly outputTokens: number;
      }
    | undefined;
  readonly lastAnswer: string;
  readonly lastFailure: string | undefined;
  interrupted?: boolean;
  agentInvoked?: boolean;
  isNativeResume?: boolean;
  lastReportedUsedTokens?: number;
  sessionSettledSeen?: boolean;
  backgroundWorkPending?: boolean;
  lastSteer?: ProviderAdapterTurnInput["message"];
  result?: Frame;
}

export interface OmpTurnMcpResults {
  readonly takeToolResult: (toolCallId: string) => OmpMcpToolResult | undefined;
}

export function makeOmpTurn(
  input: ProviderAdapterTurnInput,
  instanceId: ProviderInstanceId,
  ids: IdAllocatorV2["Service"],
  startedAt: DateTime.Utc,
  emit: (event: ProviderAdapterEvent) => void,
  mcp?: OmpTurnMcpResults,
): OmpTurn {
  const { threadId, runId, rootNodeId, providerThread } = input;
  const nativeTurnId = `${providerThread.id}:attempt:${input.attemptId}`;
  const turn: OrchestrationV2ProviderTurn = {
    id: ids.derive.providerTurn({ driver, nativeTurnId }),
    providerThreadId: providerThread.id,
    nodeId: rootNodeId,
    runAttemptId: input.attemptId,
    nativeTurnRef: reference(nativeTurnId, "weak"),
    ...(providerThread.nativeThreadRef ? { nativeThreadRef: providerThread.nativeThreadRef } : {}),
    ordinal: input.providerTurnOrdinal,
    status: "running",
    startedAt,
    completedAt: null,
  };
  const main = makeStreamProjector({
    threadId,
    runId,
    providerThreadId: providerThread.id,
    providerTurnId: turn.id,
    rootNodeId,
    keyPrefix: nativeTurnId,
    ordinalBase: input.providerTurnOrdinal * 100,
    ids,
    emit,
    skipTodoTool: true,
    ...(mcp === undefined ? {} : { takeToolResult: mcp.takeToolResult }),
  });
  const agents = new Map<string, OrchestrationV2Subagent>();
  const agentParents = new Map<string, string>();
  const subagentThreads = new Map<string, OmpSubagentThread>();
  const subagentByProviderThreadId = new Map<ProviderThreadId, OmpSubagentThread>();
  const common = { threadId, runId, providerThreadId: providerThread.id, providerTurnId: turn.id };
  let compactionState: { key: string; startedAt: DateTime.Utc } | undefined;

  function ensureSubagentThread(
    id: string,
    subagentNodeId: NodeId,
    meta: {
      readonly title: string | null;
      readonly prompt: string;
      readonly model: string | null;
      readonly startedAt: DateTime.Utc;
    },
    now: DateTime.Utc,
  ): OmpSubagentThread {
    let record = subagentThreads.get(id);
    const model = meta.model ?? input.modelSelection.model;
    const title = subagentThreadTitle({
      parentTitle: input.appThread.title,
      title: meta.title,
      prompt: meta.prompt,
      ordinal: subagentThreads.size + 1,
    });
    if (record === undefined) {
      const childThreadId = ids.derive.subagentThread({
        driver,
        nativeThreadId: `${nativeTurnId}:${id}`,
        providerInstanceId: instanceId,
      });
      const childProviderThreadId = ids.derive.providerThread({
        driver,
        nativeThreadId: `subagent:${nativeTurnId}:${id}`,
        providerInstanceId: instanceId,
      });
      const childRootNodeId = ids.derive.nodeFromProviderItem(main.keyFor(`child:${id}:root`));
      const childNativeTurnId = `${nativeTurnId}:child:${id}`;
      const childTurnId = ids.derive.providerTurn({ driver, nativeTurnId: childNativeTurnId });
      const childProviderThread: OrchestrationV2ProviderThread = {
        id: childProviderThreadId,
        driver,
        providerInstanceId: instanceId,
        providerSessionId: providerThread.providerSessionId,
        appThreadId: childThreadId,
        ownerNodeId: subagentNodeId,
        nativeThreadRef: reference(id),
        nativeConversationHeadRef: null,
        status: "active",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: [],
        createdAt: meta.startedAt,
        updatedAt: now,
      };
      const childTurn: OrchestrationV2ProviderTurn = {
        id: childTurnId,
        providerThreadId: childProviderThreadId,
        nodeId: childRootNodeId,
        runAttemptId: null,
        nativeTurnRef: reference(childNativeTurnId, "weak"),
        ordinal: 1,
        status: "running",
        startedAt: meta.startedAt,
        completedAt: null,
      };
      const childProjector = makeStreamProjector({
        threadId: childThreadId,
        runId: null,
        providerThreadId: childProviderThreadId,
        providerTurnId: childTurnId,
        rootNodeId: childRootNodeId,
        keyPrefix: childNativeTurnId,
        ordinalBase: 100,
        ids,
        emit,
        ...(mcp === undefined ? {} : { takeToolResult: mcp.takeToolResult }),
      });
      let currentProviderThread = childProviderThread;
      let currentProviderTurn = childTurn;
      record = {
        id,
        childThreadId,
        childRootNodeId,
        childProviderThreadId,
        childTurnId,
        get providerThread() {
          return currentProviderThread;
        },
        get providerTurn() {
          return currentProviderTurn;
        },
        hasAssistantText: false,
        backfilled: false,
        settled: false,
        promptSent: undefined,
        titleSent: title,
        modelSent: model,
        toolName: childProjector.toolName,
        handleEvent: (event, at) => {
          switch (event.type) {
            case "message_update":
            case "message_end":
              if (childProjector.message(event, at) && record) record.hasAssistantText = true;
              break;
            case "tool_execution_start":
            case "tool_execution_update":
            case "tool_execution_end":
              childProjector.tool(event, at);
              break;
          }
        },
        flush: (at, status) => {
          if (!record || record.settled) return;
          record.settled = true;
          childProjector.flushParts(at);
          const turnStatus =
            status === "completed"
              ? "completed"
              : status === "failed"
                ? "failed"
                : status === "cancelled"
                  ? "cancelled"
                  : "interrupted";
          emit({
            type: "node.updated",
            driver,
            node: {
              id: childRootNodeId,
              threadId: childThreadId,
              runId: null,
              parentNodeId: null,
              rootNodeId: childRootNodeId,
              kind: "root_turn",
              status,
              countsForRun: false,
              providerThreadId: childProviderThreadId,
              providerTurnId: childTurnId,
              nativeItemRef: reference(childNativeTurnId, "weak"),
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: meta.startedAt,
              completedAt: at,
            },
          });
          currentProviderTurn = { ...currentProviderTurn, status: turnStatus, completedAt: at };
          emit({
            type: "provider_turn.updated",
            driver,
            threadId: childThreadId,
            providerTurn: currentProviderTurn,
          });
          currentProviderThread = {
            ...currentProviderThread,
            status: "idle",
            updatedAt: at,
          };
          emit({
            type: "provider_thread.updated",
            driver,
            providerThread: currentProviderThread,
          });
        },
        emitBackfillMessage: (role, text, index, at) => {
          const nativeId = `${childNativeTurnId}:backfill:${index}`;
          const artifacts = makeSubagentConversationArtifacts({
            messageId: ids.derive.messageFromProviderItem({ driver, nativeItemId: nativeId }),
            ...(role === "user" ? { senderThreadId: threadId } : {}),
            turnItemId: ids.derive.turnItemFromProviderItem({ driver, nativeItemId: nativeId }),
            threadId: childThreadId,
            rootNodeId: childRootNodeId,
            providerThreadId: childProviderThreadId,
            providerTurnId: childTurnId,
            nativeItemRef: reference(nativeId, "weak"),
            role,
            text,
            ordinal: childProjector.ordinal(`backfill:${index}`),
            now: at,
          });
          if (role === "assistant" && record) record.hasAssistantText = true;
          emit({ type: "message.updated", driver, message: artifacts.message });
          emit({ type: "turn_item.updated", driver, turnItem: artifacts.turnItem });
        },
      };
      subagentThreads.set(id, record);
      subagentByProviderThreadId.set(childProviderThreadId, record);
      emit({
        type: "app_thread.created",
        driver,
        runId,
        appThread: makeSubagentChildThread({
          parentThread: input.appThread,
          childThreadId,
          parentNodeId: subagentNodeId,
          activeProviderThreadId: childProviderThreadId,
          providerInstanceId: instanceId,
          modelSelection: { instanceId, model },
          title,
          now: meta.startedAt,
          createdBy: "agent",
          creationSource: "provider",
        }),
      });
      emit({
        type: "provider_thread.updated",
        driver,
        providerThread: childProviderThread,
      });
      emit({
        type: "node.updated",
        driver,
        node: {
          id: childRootNodeId,
          threadId: childThreadId,
          runId: null,
          parentNodeId: null,
          rootNodeId: childRootNodeId,
          kind: "root_turn",
          status: "running",
          countsForRun: false,
          providerThreadId: childProviderThreadId,
          providerTurnId: childTurnId,
          nativeItemRef: reference(childNativeTurnId, "weak"),
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: meta.startedAt,
          completedAt: null,
        },
      });
      emit({
        type: "provider_turn.updated",
        driver,
        threadId: childThreadId,
        providerTurn: childTurn,
      });
    } else if (record.titleSent !== title || record.modelSent !== model) {
      record.titleSent = title;
      record.modelSent = model;
      emit({
        type: "app_thread.created",
        driver,
        runId,
        appThread: makeSubagentChildThread({
          parentThread: input.appThread,
          childThreadId: record.childThreadId,
          parentNodeId: subagentNodeId,
          activeProviderThreadId: record.childProviderThreadId,
          providerInstanceId: instanceId,
          modelSelection: { instanceId, model },
          title,
          now: meta.startedAt,
          createdBy: "agent",
          creationSource: "provider",
        }),
      });
    }
    if (meta.prompt && record.promptSent !== meta.prompt) {
      record.promptSent = meta.prompt;
      const nativeId = `${nativeTurnId}:child:${id}:prompt`;
      const artifacts = makeSubagentConversationArtifacts({
        messageId: ids.derive.messageFromProviderItem({ driver, nativeItemId: nativeId }),
        senderThreadId: threadId,
        turnItemId: ids.derive.turnItemFromProviderItem({ driver, nativeItemId: nativeId }),
        threadId: record.childThreadId,
        rootNodeId: record.childRootNodeId,
        providerThreadId: record.childProviderThreadId,
        providerTurnId: record.childTurnId,
        nativeItemRef: reference(nativeId, "weak"),
        role: "user",
        text: meta.prompt,
        ordinal: 100,
        now,
      });
      emit({ type: "message.updated", driver, message: artifacts.message });
      emit({ type: "turn_item.updated", driver, turnItem: artifacts.turnItem });
    }
    return record;
  }

  function subagentStatus(value: unknown): OrchestrationV2Subagent["status"] {
    switch (value) {
      case "pending":
        return "pending";
      case "completed":
        return "completed";
      case "failed":
        return "failed";
      case "aborted":
        return "cancelled";
      case "interrupted":
        return "interrupted";
      case "cancelled":
        return "cancelled";
      default:
        return "running";
    }
  }

  function writeSubagent(
    id: string,
    status: OrchestrationV2Subagent["status"],
    now: DateTime.Utc,
    meta: {
      readonly parent: string | undefined;
      readonly agentRole: string | undefined;
      readonly prompt: string;
      readonly title: string | null;
      readonly model: string | null;
      readonly result: string | null;
      readonly progress: string | undefined;
      readonly startedAt: DateTime.Utc;
      readonly completedAt?: DateTime.Utc;
    },
  ) {
    const parentKey = meta.parent === undefined ? undefined : `tool:${meta.parent}`;
    const subagentNodeId = ids.derive.nodeFromProviderItem(main.keyFor(`child:${id}`));
    const childRecord = ensureSubagentThread(id, subagentNodeId, meta, now);
    const base = main.item(
      `child:${id}`,
      "subagent",
      status,
      meta.startedAt,
      now,
      parentKey,
      meta.completedAt,
    );
    const shared = {
      origin: "provider_native" as const,
      driver,
      providerInstanceId: instanceId,
      childThreadId: childRecord.childThreadId,
      ...(meta.agentRole ? { agentRole: meta.agentRole } : {}),
      title: meta.title,
      prompt: meta.prompt,
      result: meta.result,
      ...(meta.progress === undefined ? {} : { progress: meta.progress }),
    };
    const sub: OrchestrationV2Subagent = {
      ...common,
      ...shared,
      id: base.nodeId,
      parentNodeId: parentKey
        ? ids.derive.nodeFromProviderItem(main.keyFor(parentKey))
        : rootNodeId,
      createdBy: "agent",
      nativeTaskRef: reference(id),
      model: meta.model,
      status,
      startedAt: base.startedAt,
      updatedAt: now,
      completedAt: base.completedAt,
    };
    agents.set(id, sub);
    emit({ type: "subagent.updated", driver, subagent: sub });
    emit({
      type: "turn_item.updated",
      driver,
      turnItem: { ...base, ...shared, type: "subagent", subagentId: sub.id },
    });
    if (!activeStatus(status)) {
      childRecord.flush(meta.completedAt ?? now, status);
    }
  }

  function taskPrompt(task: unknown): string | undefined {
    const direct = stringField(task, "task")?.trim();
    if (direct) return direct;
    const steps = field(task, "steps");
    if (!Array.isArray(steps)) return undefined;
    const joined = steps
      .map((step) => (typeof step === "string" ? step.trim() : ""))
      .filter(Boolean)
      .join("\n");
    return joined || undefined;
  }

  function subagent(
    kind: "subagent_lifecycle" | "subagent_progress",
    payload: unknown,
    now: DateTime.Utc,
  ) {
    const progress = kind === "subagent_progress" ? field(payload, "progress") : undefined;
    const source = kind === "subagent_progress" ? progress : payload;
    const id = stringField(source, "id");
    if (!id) return;
    const prev = agents.get(id);
    const nextStatus = subagentStatus(field(source, "status"));
    const settled = prev !== undefined && !activeStatus(prev.status);
    // A settled subagent stays settled: late progress and duplicate lifecycle frames cannot revive it.
    if (settled && (kind === "subagent_lifecycle" || activeStatus(nextStatus))) return;
    const parent = stringField(payload, "parentToolCallId") ?? agentParents.get(id);
    if (parent !== undefined) agentParents.set(id, parent);
    const status = settled ? prev.status : nextStatus;
    // The parent call carries the requested name. OMP can suffix its native id
    // to resolve collisions, and lifecycle updates can omit the assignment.
    const task = parent ? main.taskAt(parent, field(payload, "index")) : undefined;
    const title = stringField(task, "name")?.trim() || prev?.title || id;
    const agentRole =
      stringField(payload, "agent")?.trim() ||
      stringField(progress, "agent")?.trim() ||
      prev?.agentRole ||
      stringField(task, "agent")?.trim();
    const prompt =
      taskPrompt(task) ||
      stringField(payload, "assignment")?.trim() ||
      stringField(progress, "assignment")?.trim() ||
      stringField(payload, "task")?.trim() ||
      stringField(progress, "task")?.trim() ||
      prev?.prompt ||
      stringField(payload, "description")?.trim() ||
      stringField(progress, "description")?.trim() ||
      "";
    const detail =
      stringField(progress, "lastIntent") ??
      stringField(progress, "lastTool") ??
      stringField(progress, "currentTool") ??
      prev?.progress;
    const result = stringField(progress, "result") ?? prev?.result ?? null;
    const model =
      stringField(progress, "resolvedModel")?.trim() ||
      stringField(progress, "model")?.trim() ||
      stringField(progress, "modelOverride")?.trim() ||
      prev?.model ||
      null;
    const startedAt = prev?.startedAt ?? now;
    const parentNodeId = parent
      ? ids.derive.nodeFromProviderItem(main.keyFor(`tool:${parent}`))
      : rootNodeId;
    if (
      settled &&
      prev.status === status &&
      prev.prompt === prompt &&
      prev.title === title &&
      prev.agentRole === agentRole &&
      prev.model === model &&
      prev.result === result &&
      prev.progress === detail &&
      prev.parentNodeId === parentNodeId
    )
      return;
    const completedAt = settled && prev.completedAt !== null ? prev.completedAt : undefined;
    writeSubagent(id, status, now, {
      parent,
      agentRole,
      prompt,
      title,
      model,
      result,
      progress: detail,
      startedAt,
      ...(completedAt === undefined ? {} : { completedAt }),
    });
  }

  function handleCompaction(event: Frame, now: DateTime.Utc) {
    if (event.type === "auto_compaction_start") {
      const key = `compaction:${main.ordinalsSize()}`;
      compactionState = { key, startedAt: now };
      const base = main.item(key, "system", "running", now, now);
      emit({
        type: "turn_item.updated",
        driver,
        turnItem: { ...base, type: "compaction", driver, title: "Context compacted" },
      });
      return;
    }
    const state = compactionState ?? { key: `compaction:${main.ordinalsSize()}`, startedAt: now };
    compactionState = undefined;
    const failed = event.aborted === true || Boolean(stringField(event, "errorMessage"));
    const result = field(event, "result");
    const summary = stringField(result, "summary");
    const beforeTokenCount = field(result, "tokensBefore");
    const base = main.item(
      state.key,
      "system",
      failed ? "failed" : "completed",
      state.startedAt,
      now,
    );
    emit({
      type: "turn_item.updated",
      driver,
      turnItem: {
        ...base,
        type: "compaction",
        driver,
        title: "Context compacted",
        ...(summary ? { summary } : {}),
        ...(typeof beforeTokenCount === "number" && beforeTokenCount >= 0
          ? { beforeTokenCount: Math.trunc(beforeTokenCount) }
          : {}),
      },
    });
  }

  function handle(event: Frame, now: DateTime.Utc) {
    switch (event.type) {
      case "message_update":
      case "message_end":
        main.message(event, now);
        break;
      case "tool_execution_start":
      case "tool_execution_update":
      case "tool_execution_end":
        main.tool(event, now);
        break;
      case "subagent_lifecycle":
      case "subagent_progress":
        subagent(event.type, event.payload, now);
        break;
      case "subagent_event": {
        const payload = event.payload;
        const id = stringField(payload, "id");
        const inner = field(payload, "event");
        if (!id || !inner || typeof inner !== "object") break;
        const record = subagentThreads.get(id);
        if (record) record.handleEvent(inner as Frame, now);
        break;
      }
      case "auto_compaction_start":
      case "auto_compaction_end":
        handleCompaction(event, now);
        break;
      case "command_output":
      case "notice":
      case "extension_error":
      case "extension_ui_request": {
        const text =
          stringField(event, "text") ??
          stringField(event, "message") ??
          stringField(event, "error");
        if (!text) return;
        const base = main.item(`notice:${main.ordinalsSize()}`, "system", "completed", now, now);
        emit({
          type: "turn_item.updated",
          driver,
          turnItem: {
            ...base,
            type: "system_notice",
            title: null,
            message: text,
            level: event.level === "error" || event.type === "extension_error" ? "error" : "info",
          },
        });
        break;
      }
    }
  }

  function flush(now: DateTime.Utc) {
    main.flushParts(now);
    for (const [id, agent] of agents) {
      if (!activeStatus(agent.status)) continue;
      writeSubagent(id, "interrupted", now, {
        parent: agentParents.get(id),
        agentRole: agent.agentRole,
        prompt: agent.prompt,
        title: agent.title,
        model: agent.model,
        result: agent.result,
        progress: agent.progress,
        startedAt: agent.startedAt ?? now,
      });
    }
  }

  return {
    input,
    turn,
    nativeTurnId,
    ordinal: main.ordinal,
    toolName: (toolCallId: string) => {
      const own = main.toolName(toolCallId);
      if (own !== undefined) return own;
      for (const child of subagentThreads.values()) {
        const found = child.toolName(toolCallId);
        if (found !== undefined) return found;
      }
      return undefined;
    },
    handle,
    flushStreamedParts: (now: DateTime.Utc) => main.flushTextParts(now),
    flush,
    agents,
    subagentThreads,
    subagentByProviderThreadId,
    subagentsMissingTranscript: () =>
      [...subagentThreads.values()].filter(
        (record) => record.settled && !record.hasAssistantText && !record.backfilled,
      ),
    get usage() {
      return main.usage;
    },
    get lastMessageUsage() {
      return main.lastMessageUsage;
    },
    get lastAnswer() {
      return main.lastAnswer;
    },
    get lastFailure() {
      return main.lastFailure;
    },
  };
}
