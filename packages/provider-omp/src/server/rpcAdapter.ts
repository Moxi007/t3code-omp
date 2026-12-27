import {
  parseGoalCommand,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderGoal,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { capabilities } from "./capabilities.ts";
import * as Adapter from "@t3tools/provider-core/server/ProviderAdapter";
import { IdAllocatorV2 } from "@t3tools/provider-core/server/IdAllocator";
import { ProviderHost } from "@t3tools/provider-core/server/ProviderHost";
import { McpProviderSessions } from "@t3tools/provider-core/server/McpProviderSessions";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import { providerMessageTextWithAttachmentPaths } from "@t3tools/provider-core/server/attachmentPrompt";
import { stripT3PromptInstructions } from "@t3tools/provider-core/server/orchestrationInstructions";
import {
  canSuggestPrompt,
  makeLatestPromptSampler,
  offerablePromptSuggestion,
  promptSuggestionSource,
} from "@t3tools/provider-core/server/promptSuggestion";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import { makeComposerControls } from "./composer.ts";
import type { ProviderThreadId } from "@t3tools/contracts/baseSchemas";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { ProviderMcpSignInError } from "@t3tools/contracts/provider";
import { isUnsupportedOmpCommand, rewriteOmpSkills, safeEpochDateTime } from "./common.ts";
import {
  makeOmpBackgroundCompaction,
  ompCompactionThreshold,
  type PreparedOmpCopy,
} from "./compaction.ts";
import { launchOmp, type OmpAdapterOptions } from "./connection.ts";
import { field, modelSelector, resolveModel, stringField } from "./generation.ts";
import { ompGoalFromValue, ompGoalsEqual } from "./goals.ts";
import { makeOmpPlanning } from "./planning.ts";
import { makeOmpRequests } from "./requests.ts";
import type { Frame } from "./rpc.ts";
import {
  contentText,
  makeOmpTurn,
  reference,
  type OmpSubagentThread,
  type OmpTurn,
} from "./rpcEvents.ts";
import { OMP_PROVIDER as driver, readOmpCommands } from "./status.ts";
import { ompAgentDirectory } from "./usage.ts";
import { ompTurnFailure } from "./usageLimit.ts";

const isTurnStartError = Schema.is(Adapter.ProviderAdapterTurnStartError);
const decodeHandles = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);
const protocol = (detail: string, cause?: unknown) =>
  new Adapter.ProviderAdapterProtocolError({ driver, detail, cause });

const STATE_CHANGING_ENTRY_TYPES = new Set(["compaction", "branch_summary", "clear_context"]);

function inspectEntries(page: unknown, targetEntryId: string) {
  const entries = field(page, "entries");
  const leafId = stringField(page, "leafId");
  if (!Array.isArray(entries)) return { found: false, isLatestMessage: false };
  const byId = new Map<string, unknown>();
  for (const entry of entries) {
    const id = stringField(entry, "id");
    if (id) byId.set(id, entry);
  }
  if (!byId.has(targetEntryId)) return { found: false, isLatestMessage: false };
  let cursor = leafId;
  const visited = new Set<string>();
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor);
    const entry = byId.get(cursor);
    if (!entry) break;
    const entryType = field(entry, "type");
    if (typeof entryType === "string" && STATE_CHANGING_ENTRY_TYPES.has(entryType)) {
      return { found: true, isLatestMessage: false };
    }
    if (entryType === "message") {
      return { found: true, isLatestMessage: cursor === targetEntryId };
    }
    cursor = stringField(entry, "parentId");
  }
  return { found: true, isLatestMessage: false };
}

function isNoGoalError(error: { readonly detail?: string | undefined }) {
  return /no (?:active |paused )?goal/i.test(error.detail ?? "");
}

export const makeOmpRpcAdapter = Effect.fn("Omp.rpcAdapter")(function* (
  options: OmpAdapterOptions,
) {
  const { instanceId } = options;
  const spawn = yield* ChildProcessSpawner.ChildProcessSpawner;
  const ids = yield* IdAllocatorV2;
  const host = yield* ProviderHost;
  const mcpSessions = yield* McpProviderSessions;
  const fs = yield* FileSystem.FileSystem;
  const random = yield* SecureRandom.SecureRandom;
  const path = yield* Path.Path;
  const agentDir = yield* ompAgentDirectory(options.environment);
  // Older T3 imports may carry an OMP handle moved by an extension. Read only
  // the local alias table, never start another transport to resolve it.
  const resolveSession = Effect.fn("Omp.resolveSession")(function* (id: string) {
    if (!agentDir) return id;
    const file = yield* fs
      .readFileString(path.join(agentDir, "acp-session-handles.json"))
      .pipe(Effect.option);
    const handles = Option.getOrUndefined(Option.flatMap(file, decodeHandles));
    return handles && Object.hasOwn(handles, id) ? (handles[id] ?? id) : id;
  });
  return Adapter.ProviderAdapter.of({
    driver,
    instanceId,
    getCapabilities: Effect.fn("Omp.capabilities")(() => Effect.succeed(capabilities)),
    planSelectionTransition: Effect.fn("Omp.selectionTransition")(() =>
      Effect.succeed(turnScopedSelectionTransition()),
    ),
    openSession: Effect.fn("Omp.openSession")(
      function* (open: Adapter.ProviderAdapterOpenSessionInput) {
        const { threadId, providerSessionId, runtimePolicy } = open;
        const scope = yield* Effect.scope;
        const cwd = runtimePolicy.cwd ?? host.paths.cwd;
        const connect = Effect.fn("Omp.connect")(function* (
          policy: Adapter.ProviderAdapterRuntimePolicy,
          config: McpProviderSessionConfig | undefined,
        ) {
          const child = yield* Scope.fork(scope, "sequential");
          return yield* launchOmp(
            options,
            open,
            policy.cwd ?? host.paths.cwd,
            policy,
            config,
            mcpSessions,
            host.snapshotMcpApp,
          ).pipe(
            Effect.provideService(SecureRandom.SecureRandom, random),
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawn),
            Scope.provide(child),
            Effect.map((connection) => ({ ...connection, scope: child })),
            Effect.onError(() => Scope.close(child, Exit.void)),
          );
        });
        let connection = yield* connect(runtimePolicy, yield* mcpSessions.read(threadId));
        let { rpc, apply, sessionId } = connection;
        const track = host.trackAgent;
        if (track)
          yield* Effect.acquireRelease(Effect.sync(track), (release) => Effect.sync(release));
        const createdAt = yield* DateTime.now;
        let providerSession: OrchestrationV2ProviderSession = {
          id: providerSessionId,
          driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd,
          model: open.modelSelection.model,
          capabilities,
          extensionStatuses: [],
          createdAt,
          updatedAt: createdAt,
          lastError: null,
        };
        const events = yield* Queue.unbounded<
          Adapter.ProviderAdapterEvent,
          Adapter.ProviderAdapterError
        >();
        const emit = (event: Adapter.ProviderAdapterEvent) => {
          Queue.offerUnsafe(events, event);
        };
        const allowedPlanRoots = (policy: Adapter.ProviderAdapterRuntimePolicy) => [
          policy.cwd ?? host.paths.cwd,
          ...(policy.workspace?.extraRoots ?? []),
          ...(agentDir ? [agentDir] : []),
        ];
        const planning = makeOmpPlanning({ threadId, ids, emit });
        let requests = makeOmpRequests(open, rpc, connection.scope, ids, emit, {
          fs,
          path,
          planning,
          cwd: connection.policy.cwd ?? host.paths.cwd,
          allowedRoots: allowedPlanRoots(connection.policy),
        });
        const sample = makeLatestPromptSampler(scope, "OMP suggestion failed");
        const suggestions = open.promptSuggestions ?? Effect.succeed(false);
        const backgroundCompactionEnabled = open.backgroundCompaction ?? Effect.succeed(false);
        const preparedCopies = new Map<string, PreparedOmpCopy>();
        const compaction = makeOmpBackgroundCompaction({
          binaryPath: options.settings.binaryPath,
          fs,
          path,
          random,
          spawner: spawn,
          connect: options.connect,
          preparedCopies,
        });
        const sessionAutoCompact = new Map<
          string,
          {
            readonly enabled: boolean;
            readonly contextWindow: number | undefined;
            readonly model: string | null;
          }
        >();
        const allSubagentThreads = new Map<ProviderThreadId, OmpSubagentThread>();
        const backfillFibers = new Set<Fiber.Fiber<void>>();
        let thread: OrchestrationV2ProviderThread | undefined;
        let active: (OmpTurn & { sent: Deferred.Deferred<void> }) | undefined;
        let saved = false;
        let cursor: string | undefined;

        function recordAutoCompact(id: string, state: unknown) {
          if (state === undefined) return;
          const contextWindow = field(field(state, "contextUsage"), "contextWindow");
          sessionAutoCompact.set(id, {
            enabled: field(state, "autoCompactionEnabled") !== false,
            model: providerSession.model,
            contextWindow:
              typeof contextWindow === "number" &&
              Number.isFinite(contextWindow) &&
              contextWindow > 0
                ? contextWindow
                : providerSession.model
                  ? options.windows.get(providerSession.model)
                  : undefined,
          });
        }

        function onModelChanged(id: string, nextModel: string | null) {
          const prev = sessionAutoCompact.get(id);
          if (prev === undefined || prev.model === nextModel) return;
          sessionAutoCompact.set(id, {
            enabled: prev.enabled,
            contextWindow: nextModel ? options.windows.get(nextModel) : undefined,
            model: nextModel,
          });
        }

        function currentContextWindow(id: string): number | undefined {
          const info = sessionAutoCompact.get(id);
          const currentModel = providerSession.model;
          if (
            info !== undefined &&
            info.model === currentModel &&
            info.contextWindow !== undefined
          ) {
            return info.contextWindow;
          }
          return currentModel ? options.windows.get(currentModel) : info?.contextWindow;
        }

        function currentThreshold(id: string): number | undefined {
          const info = sessionAutoCompact.get(id);
          return ompCompactionThreshold(currentContextWindow(id), info?.enabled);
        }

        function markBackgroundWorkPending(turn: OmpTurn) {
          if (turn.backgroundWorkPending) return;
          turn.backgroundWorkPending = true;
          emit({
            type: "background_work.updated",
            driver,
            providerTurnId: turn.turn.id,
            pending: true,
          });
        }

        function syncGoal(nextGoal: OrchestrationV2ProviderGoal | null, now: DateTime.Utc) {
          if (!thread || ompGoalsEqual(thread.goal, nextGoal)) return;
          thread = { ...thread, goal: nextGoal, updatedAt: now };
          emit({ type: "provider_thread.updated", driver, providerThread: thread });
        }

        // Only a message entry on the current branch is a safe native fork point.
        const checkpoint = Effect.fn("Omp.checkpoint")(function* () {
          const page = yield* rpc
            .request({ type: "get_entries", ...(cursor ? { since: cursor } : {}) }, 5000)
            .pipe(Effect.option);
          if (Option.isNone(page)) {
            cursor = undefined;
            return;
          }
          const entries = field(page.value, "entries");
          let id = stringField(page.value, "leafId");
          cursor = id;
          if (!Array.isArray(entries)) return;
          for (let i = entries.length - 1; i >= 0 && id; i--) {
            const entry = entries[i];
            if (field(entry, "id") !== id) continue;
            if (field(entry, "type") === "message") return reference(id);
            id = stringField(entry, "parentId");
          }
        });

        // Each RPC prompt with streamingBehavior has a correlated prompt_result,
        // including an abort when OMP drops a queued steer unread.
        interface PendingOmpSteer {
          readonly input: Adapter.ProviderAdapterSteerInput;
          readonly sentText: string;
          readonly contextEntries: ReadonlyArray<{ readonly key: string; readonly text: string }>;
          accepted: boolean;
          sendFailed: boolean;
        }
        const steers = new Map<string, PendingOmpSteer>();
        function emitSteerStatus(
          input: Adapter.ProviderAdapterSteerInput,
          status: "pending" | "completed" | "cancelled",
          atPromptStart = false,
        ) {
          emit({
            type: "steer.updated",
            driver,
            threadId: input.threadId,
            runId: input.runId,
            messageId: input.message.messageId,
            status,
            ...(atPromptStart ? { atPromptStart: true } : {}),
          });
        }
        function markSteerAccepted(
          turn: OmpTurn,
          pending: PendingOmpSteer,
          now: DateTime.Utc,
          atPromptStart: boolean,
        ) {
          if (pending.accepted) return;
          pending.accepted = true;
          for (const entry of pending.contextEntries) deliveredContext.set(entry.key, entry.text);
          if (pending.input.message.delegatedCompletion === undefined) {
            turn.lastSteer = pending.input.message;
          }
          if (atPromptStart) turn.flushStreamedParts(now);
          emitSteerStatus(pending.input, "completed", atPromptStart);
        }
        function acceptQueuedSteer(turn: OmpTurn, message: unknown, now: DateTime.Utc) {
          const candidates = [...steers.values()].filter((s) => !s.accepted && !s.sendFailed);
          if (candidates.length === 0) return;
          const incomingText = contentText(field(message, "content")).trim();
          const matched =
            candidates.find((c) => c.sentText === incomingText) ??
            (field(message, "attribution") !== "agent" ? candidates[0] : undefined);
          if (matched) markSteerAccepted(turn, matched, now, true);
        }
        let dead = false;
        const composer = makeComposerControls({
          threadId,
          instanceId,
          suggestions,
          live: () => (dead || thread?.appThreadId !== threadId ? undefined : rpc),
        });
        let generation = 0;
        let supportsPromptPrediction = true;
        const deliveredContext = new Map<string, string>();
        const admission = yield* Semaphore.make(1);
        const request = (frame: Frame, timeout?: number) =>
          rpc
            .request(frame, timeout)
            .pipe(Effect.mapError((cause) => protocol(cause.message, cause)));

        const backfillSubagent = Effect.fn("Omp.backfillSubagent")(function* (
          record: OmpSubagentThread,
        ) {
          if (record.backfilled || record.hasAssistantText) return;
          record.backfilled = true;
          const data = yield* rpc
            .request({ type: "get_subagent_messages", subagentId: record.id }, 5_000)
            .pipe(Effect.orElseSucceed(() => undefined));
          const rows = field(data, "messages");
          if (!Array.isArray(rows) || rows.length === 0) return;
          const now = yield* DateTime.now;
          let index = 0;
          for (const row of rows) {
            const role = field(row, "role");
            if (role !== "user" && role !== "assistant") continue;
            const text = contentText(field(row, "content"));
            if (!text) continue;
            const ts = field(row, "timestamp");
            const time = safeEpochDateTime(ts) ?? now;
            if (
              role === "user" &&
              index === 0 &&
              record.promptSent !== undefined &&
              text === record.promptSent
            ) {
              continue;
            }
            record.emitBackfillMessage(role, text, index++, time);
          }
        });

        const prediction = Effect.fn("Omp.suggest")(function* (
          source: ReturnType<typeof promptSuggestionSource>,
          leafId: string | undefined,
          epoch: number,
        ) {
          if (!supportsPromptPrediction || !(yield* suggestions)) return;
          const data = yield* rpc
            .request(
              { type: "predict_prompt", ...(leafId ? { expectedLeafId: leafId } : {}) },
              30_000,
            )
            .pipe(
              Effect.catchIf(isUnsupportedOmpCommand, () => {
                supportsPromptPrediction = false;
                return Effect.undefined;
              }),
            );
          const list = field(data, "suggestions");
          const raw = Array.isArray(list) && typeof list[0] === "string" ? list[0] : undefined;
          if (raw === undefined) return;
          const suggestion = offerablePromptSuggestion(source, raw);
          if (suggestion && (yield* suggestions) && epoch === generation && !dead)
            emit({
              type: "prompt_suggestion.updated",
              driver,
              threadId: source.threadId,
              runId: source.runId,
              text: suggestion,
            });
        });

        function update(status: "active" | "idle", now: DateTime.Utc, error: string | null = null) {
          if (!thread) return;
          thread = {
            ...thread,
            status,
            updatedAt: now,
            ...(active
              ? {
                  firstRunOrdinal: thread.firstRunOrdinal ?? active.input.runOrdinal,
                  lastRunOrdinal: active.input.runOrdinal,
                }
              : {}),
          };
          providerSession = {
            ...providerSession,
            status: error ? "error" : status === "active" ? "running" : "ready",
            updatedAt: now,
            lastError: error,
          };
          emit({ type: "provider_thread.updated", driver, providerThread: thread });
          emit({ type: "provider_session.updated", driver, providerSession });
        }

        const finish = Effect.fn("Omp.finish")(function* (turn: OmpTurn, broken = false) {
          if (active !== turn) return;
          const interrupted = turn.interrupted || turn.result?.status === "aborted";
          const disconnected = broken || turn.result?.transportLost === true;
          const error = broken
            ? "Oh My Pi RPC disconnected."
            : turn.result?.status === "error"
              ? stringField(turn.result.error, "message") || "OMP request failed"
              : turn.lastFailure;
          const status = interrupted ? "interrupted" : error ? "failed" : "completed";
          const state = disconnected
            ? undefined
            : yield* rpc
                .request({ type: "get_state" }, 5000)
                .pipe(Effect.orElseSucceed(() => undefined));
          const currentId = stringField(state, "sessionId");
          if (currentId && currentId !== sessionId && thread) {
            sessionId = currentId;
            thread = { ...thread, nativeThreadRef: reference(sessionId) };
            cursor = undefined;
            deliveredContext.clear();
          }
          if (state !== undefined) {
            recordAutoCompact(sessionId, state);
            if (field(state, "loop") !== undefined) composer.updateLoop(field(state, "loop"));
          }
          const boundary = !disconnected && turn.lastAnswer ? yield* checkpoint() : undefined;
          const leafId = cursor;
          if (turn.lastAnswer || boundary || turn.agentInvoked) saved = true;
          if (thread) {
            const nextGoal =
              state !== undefined ? ompGoalFromValue(field(state, "goal")) : thread.goal;
            thread = {
              ...thread,
              ...(boundary ? { nativeConversationHeadRef: boundary } : {}),
              ...(state !== undefined ? { goal: nextGoal } : {}),
            };
          }
          const now = yield* DateTime.now;
          const context = field(state, "contextUsage");
          const usedTokens = field(context, "tokens");
          const maxTokens = field(context, "contextWindow");
          const autoCompactThreshold = currentThreshold(sessionId);
          steers.clear();
          turn.flush(now);
          if (!disconnected) {
            if (backfillFibers.size > 0) {
              yield* Fiber.awaitAll([...backfillFibers]).pipe(Effect.timeoutOption("5 seconds"));
              backfillFibers.clear();
            }
            const missing = turn.subagentsMissingTranscript();
            if (missing.length > 0) {
              yield* Effect.forEach(missing, backfillSubagent, {
                concurrency: 4,
                discard: true,
              });
            }
          }
          requests.cancelAll(now);
          if (turn.backgroundWorkPending) {
            turn.backgroundWorkPending = false;
            emit({
              type: "background_work.updated",
              driver,
              providerTurnId: turn.turn.id,
              pending: false,
            });
          }
          const { turn: entity, input } = turn;
          emit({
            type: "provider_turn.updated",
            driver,
            threadId: input.threadId,
            providerTurn: {
              ...entity,
              ...(boundary
                ? { nativeTurnRef: boundary, nativeThreadRef: reference(sessionId) }
                : {}),
              status,
              completedAt: now,
              ...(typeof usedTokens === "number"
                ? {
                    tokenUsage: {
                      usedTokens,
                      ...(typeof maxTokens === "number" ? { maxTokens } : {}),
                      ...(autoCompactThreshold === undefined ? {} : { autoCompactThreshold }),
                      updatedAt: DateTime.formatIso(now),
                    },
                  }
                : {}),
              turnTokenUsage: {
                usageScope: "main_agent",
                usageStatus:
                  turn.usage.inputTokens + turn.usage.outputTokens === 0
                    ? "unavailable"
                    : status === "completed"
                      ? "complete"
                      : "partial",
                hasSubagents: turn.agents.size > 0,
                ...turn.usage,
              },
            },
          });
          update("idle", now, error ?? null);
          active = undefined;
          const common = {
            driver,
            providerThreadId: entity.providerThreadId,
            providerTurnId: entity.id,
            runOrdinal: input.runOrdinal,
            threadDisposition: disconnected ? ("broken" as const) : ("reusable" as const),
          };
          if (status === "failed")
            emit({
              type: "turn.terminal",
              ...common,
              status,
              failureItemOrdinal: turn.ordinal("failure"),
              failure: ompTurnFailure({
                state,
                error: turn.result?.error,
                message: error ?? "OMP request failed",
                now,
              }),
            });
          else emit({ type: "turn.terminal", ...common, status, failure: null });
          if (disconnected) composer.updateLoop(null);
          if (disconnected && !broken) {
            dead = true;
            yield* rpc.terminate;
          }
          if (status === "completed" && turn.lastAnswer) {
            const suggestionSource = promptSuggestionSource(input, turn.lastSteer);
            if (
              !suggestionSource.message.text.trimStart().startsWith("/") &&
              canSuggestPrompt(suggestionSource)
            )
              yield* sample(threadId, prediction(suggestionSource, leafId, generation));
          }
        });

        // Streaming deltas already run under the reader's scope.
        const receive = Effect.fnUntraced(function* (frame: Frame) {
          if (frame.type === "available_commands_update") {
            const commands = readOmpCommands(frame.commands);
            if (commands) {
              const existing = options.catalogs.get(cwd);
              const preserved =
                connection.disabled.size > 0 && existing
                  ? existing.skills.filter(
                      (skill) =>
                        connection.disabled.has(skill.name) &&
                        !commands.skills.some((next) => next.name === skill.name),
                    )
                  : [];
              options.catalogs.set(
                cwd,
                preserved.length > 0
                  ? { ...commands, skills: [...commands.skills, ...preserved] }
                  : commands,
              );
            }
            return;
          }
          if (frame.type === "host_tool_call" || frame.type === "host_tool_cancel") {
            yield* connection.mcp.handle(frame);
            return;
          }
          const now = yield* DateTime.now;
          if (frame.type === "loop_updated") {
            composer.updateLoop(frame.loop);
            return;
          }
          if (frame.type === "goal_updated") {
            syncGoal(ompGoalFromValue(frame), now);
            return;
          }
          if (frame.type === "todo_auto_clear") {
            planning.clearTodoList();
            return;
          }
          const turn = active;
          if (frame.type === "extension_ui_request" && frame.method !== "notify") {
            if (
              !turn &&
              typeof frame.id === "string" &&
              ["select", "confirm", "ask", "form", "input", "editor"].includes(String(frame.method))
            ) {
              yield* rpc.send({ type: "extension_ui_response", id: frame.id, cancelled: true });
              return;
            }
            yield* requests.receive(frame, turn, now);
            return;
          }
          if (!turn) return;
          if (frame.type === "agent_start") {
            turn.sessionSettledSeen = false;
            return;
          }
          if (frame.type === "todo_updated" && Array.isArray(frame.phases)) {
            yield* planning.publishTodoList(
              turn,
              `todo-update:${turn.ordinal("todo-update")}`,
              frame.phases,
              now,
            );
            return;
          }
          if (frame.type === "tool_execution_update" || frame.type === "tool_execution_end") {
            const callId = stringField(frame, "toolCallId");
            const resolvedToolName =
              stringField(frame, "toolName") ?? (callId ? turn.toolName(callId) : undefined);
            if (resolvedToolName === "todo" || resolvedToolName === "todo_write") {
              const result =
                frame.type === "tool_execution_end" ? frame.result : frame.partialResult;
              const details = field(result, "details");
              const phases = field(details, "phases");
              if (
                !frame.isError &&
                field(details, "uncommitted") === undefined &&
                Array.isArray(phases)
              ) {
                yield* planning.publishTodoList(
                  turn,
                  `todo:${callId ?? String(turn.ordinal("todo"))}`,
                  phases,
                  now,
                );
                turn.handle(frame, now);
                return;
              }
            }
          }
          if (
            turn.isNativeResume &&
            frame.type === "response" &&
            frame.id === turn.nativeTurnId &&
            frame.success === false
          ) {
            turn.result = {
              type: "prompt_result",
              id: turn.nativeTurnId,
              status: "error",
              error: { message: stringField(frame, "error") || "OMP resume failed" },
              sessionSettled: true,
            };
            yield* finish(turn);
            return;
          }
          if (turn.isNativeResume && frame.type === "agent_end") {
            const state = yield* rpc
              .request({ type: "get_state" }, 5_000)
              .pipe(Effect.orElseSucceed(() => undefined));
            if (active !== turn) return;
            const settled = field(state, "isSettled") !== false || turn.sessionSettledSeen === true;
            turn.result = {
              type: "prompt_result",
              id: turn.nativeTurnId,
              status: turn.interrupted ? "aborted" : turn.lastFailure ? "error" : "completed",
              sessionSettled: settled,
            };
            if (!settled) {
              markBackgroundWorkPending(turn);
            } else if (!steers.size) {
              yield* finish(turn);
            }
            return;
          }
          if (frame.type === "prompt_result") {
            if (typeof frame.id === "string" && steers.has(frame.id)) {
              const pending = steers.get(frame.id)!;
              steers.delete(frame.id);
              if (pending.sendFailed) {
                if (!pending.accepted) {
                  emitSteerStatus(
                    pending.input,
                    pending.input.requeuedIfUnread === true ? "cancelled" : "completed",
                  );
                }
                if (turn.result && turn.result.sessionSettled !== false && !steers.size) {
                  yield* finish(turn);
                }
                return;
              }
              if (!pending.accepted) {
                if (
                  frame.status === "completed" ||
                  (frame.status === "error" && frame.agentInvoked !== false)
                ) {
                  markSteerAccepted(turn, pending, now, false);
                }
                // If status === "aborted" (or failed before agent invocation), OMP dropped the steer unread:
                // leave the T3 turn item `pending` so Orchestrator.requeueUnreadSteers either requeues it
                // after the turn ends or cancels it with a notice if Stop was pressed (matching Codex/Claude).
              }
              if (frame.status === "error" && turn.result)
                turn.result = { ...turn.result, status: "error", error: frame.error };
              if (
                frame.sessionSettled === false &&
                turn.result &&
                turn.result.sessionSettled !== false
              ) {
                turn.result = { ...turn.result, sessionSettled: false };
                markBackgroundWorkPending(turn);
              }
              if (
                turn.result &&
                turn.result.sessionSettled !== false &&
                !steers.size &&
                frame.sessionSettled !== false
              )
                yield* finish(turn);
              return;
            }
            if (frame.id !== turn.nativeTurnId) return;
            turn.result = frame;
            // A yielded answer may still have a running goal, loop or background agent.
            if (frame.sessionSettled === false && !turn.sessionSettledSeen)
              markBackgroundWorkPending(turn);
            else if (!steers.size) yield* finish(turn);
          } else if (frame.type === "session_settled") {
            turn.sessionSettledSeen = true;
            if (turn.result && !steers.size) yield* finish(turn);
          } else if (frame.type === "rpc_frame_error") {
            return yield* protocol("OMP exceeded the negotiated RPC frame limit.");
          } else {
            if (
              frame.type === "message_start" &&
              field(frame.message, "role") === "user" &&
              field(frame.message, "steering") === true
            ) {
              acceptQueuedSteer(turn, frame.message, now);
            }
            turn.handle(frame, now);
            if (
              frame.type === "message_end" &&
              turn.lastMessageUsage !== undefined &&
              turn.lastMessageUsage.usedTokens !== turn.lastReportedUsedTokens
            ) {
              turn.lastReportedUsedTokens = turn.lastMessageUsage.usedTokens;
              const maxTokens = currentContextWindow(sessionId);
              const autoCompactThreshold = currentThreshold(sessionId);
              emit({
                type: "provider_turn.updated",
                driver,
                threadId: turn.input.threadId,
                providerTurn: {
                  ...turn.turn,
                  tokenUsage: {
                    usedTokens: turn.lastMessageUsage.usedTokens,
                    ...(maxTokens !== undefined && maxTokens > 0 ? { maxTokens } : {}),
                    ...(autoCompactThreshold === undefined ? {} : { autoCompactThreshold }),
                    inputTokens: turn.lastMessageUsage.inputTokens,
                    cachedInputTokens: turn.lastMessageUsage.cachedInputTokens,
                    outputTokens: turn.lastMessageUsage.outputTokens,
                    updatedAt: DateTime.formatIso(now),
                  },
                },
              });
            }
            for (const record of turn.subagentThreads.values()) {
              allSubagentThreads.set(record.childProviderThreadId, record);
              if (record.settled && !record.hasAssistantText && !record.backfilled) {
                const fiber = yield* backfillSubagent(record).pipe(Effect.forkIn(connection.scope));
                backfillFibers.add(fiber);
                yield* Fiber.await(fiber).pipe(
                  Effect.andThen(Effect.sync(() => backfillFibers.delete(fiber))),
                  Effect.forkIn(connection.scope),
                );
              }
            }
          }
        });

        const startReader = Effect.fn("Omp.startReader")(function* () {
          yield* Queue.take(rpc.events).pipe(
            Effect.flatMap(receive),
            Effect.forever,
            Effect.catch((cause) =>
              Effect.gen(function* () {
                dead = true;
                if (active) yield* finish(active, true);
                yield* Queue.fail(
                  events,
                  new Adapter.ProviderAdapterEventStreamError({ driver, providerSessionId, cause }),
                );
                yield* rpc.terminate;
              }),
            ),
            Effect.forkIn(connection.scope),
          );
        });
        yield* startReader();
        let initialId = open.initialNativeThreadId;
        const refresh = Effect.fn("Omp.refresh")(function* (
          policy: Adapter.ProviderAdapterRuntimePolicy,
          appThread?: Adapter.ProviderAdapterTurnInput["appThread"],
        ) {
          const current = yield* mcpSessions.read(threadId);
          const config =
            current?.refreshGatewayTools && appThread
              ? yield* current.refreshGatewayTools(appThread)
              : current;
          if (connection.matches(policy, config)) {
            connection.policy = policy;
            return false;
          }
          generation++;
          yield* sample(threadId, null);
          dead = true;
          backfillFibers.clear();
          allSubagentThreads.clear();
          yield* Scope.close(connection.scope, Exit.void);
          connection = yield* connect(policy, config).pipe(
            Effect.mapError((cause) =>
              protocol("Could not reopen OMP with the new permissions.", cause),
            ),
          );
          ({ rpc, apply, sessionId } = connection);
          composer.updateLoop(null);
          requests = makeOmpRequests(open, rpc, connection.scope, ids, emit, {
            fs,
            path,
            planning,
            cwd: connection.policy.cwd ?? host.paths.cwd,
            allowedRoots: allowedPlanRoots(connection.policy),
          });
          deliveredContext.clear();
          saved = false;
          cursor = undefined;
          dead = false;
          yield* startReader();
          return true;
        });

        // A failed transition can leave OMP on a different transcript. Never reuse that process.
        const invalidate = Effect.suspend(() => {
          dead = true;
          return rpc.terminate;
        });

        const activate = Effect.fn("Omp.activate")(
          function* (input: Adapter.ProviderAdapterEnsureThreadInput) {
            if (active || dead) return yield* protocol("OMP session is busy or disconnected.");
            const existing = input.existingProviderThread;
            const previousId = sessionId;
            const wasSaved = saved;
            const replaced = yield* refresh(input.runtimePolicy);
            const requested = existing?.nativeThreadRef?.nativeId ?? initialId;
            const wanted =
              !input.forceNewNativeThread &&
              requested &&
              !(replaced && requested === previousId && !wasSaved)
                ? requested === sessionId
                  ? requested
                  : yield* resolveSession(requested)
                : undefined;
            const reset =
              input.forceNewNativeThread ||
              (!wanted && thread !== undefined && thread.appThreadId !== input.threadId);
            const fresh = !replaced && reset;
            let loadedState: unknown;
            if (fresh || (wanted && wanted !== sessionId)) {
              const model =
                input.modelSelection.model === "default"
                  ? {}
                  : yield* resolveModel(rpc, input.modelSelection.model);
              const result = yield* request(
                fresh
                  ? { type: "new_session" }
                  : { type: "switch_session", sessionId: wanted, ...model },
              ).pipe(Effect.onError(() => invalidate));
              if (field(result, "cancelled"))
                return yield* protocol("OMP cancelled the session change.");
              const state = yield* request({ type: "get_state" }).pipe(
                Effect.onError(() => invalidate),
              );
              const id = stringField(state, "sessionId");
              // switch_session follows durable continuations and may return a different ID.
              if (!id || (fresh && id === sessionId))
                return yield* invalidate.pipe(
                  Effect.andThen(protocol("OMP did not activate the requested session.")),
                );
              sessionId = id;
              saved = !fresh;
              cursor = undefined;
              deliveredContext.clear();
              planning.reset();
              apply = modelSelector(rpc, state);
              loadedState = state;
            } else {
              loadedState = yield* rpc
                .request({ type: "get_state" }, 5_000)
                .pipe(Effect.orElseSucceed(() => undefined));
            }
            if (loadedState !== undefined) {
              recordAutoCompact(sessionId, loadedState);
              composer.updateLoop(field(loadedState, "loop"));
            }
            initialId = undefined;
            if (!sessionId) return yield* protocol("Missing OMP session ID.");
            const now = yield* DateTime.now;
            const nextGoal =
              loadedState !== undefined
                ? ompGoalFromValue(field(loadedState, "goal"))
                : (existing?.goal ?? null);
            thread = {
              ...(existing ?? {
                id: ids.derive.providerThread({
                  driver,
                  nativeThreadId: sessionId,
                  providerInstanceId: instanceId,
                }),
                driver,
                providerInstanceId: instanceId,
                appThreadId: input.threadId,
                ownerNodeId: null,
                nativeConversationHeadRef: null,
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                pendingBackgroundTasks: [],
                createdAt: now,
              }),
              providerSessionId,
              nativeThreadRef: reference(sessionId),
              status: "idle",
              updatedAt: now,
              goal: nextGoal,
              ...(reset ? { nativeConversationHeadRef: null, contextUsage: null } : {}),
            };
            yield* connection.mcp.bindThread(thread.id);
            return thread;
          },
          (effect) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new Adapter.ProviderAdapterEnsureThreadError({ driver, threadId, cause }),
              ),
            ),
        );

        const matches = (t: OrchestrationV2ProviderThread) =>
          !dead && t.id === thread?.id && t.nativeThreadRef?.nativeId === sessionId;

        const payload = Effect.fn("Omp.payload")(function* (
          message: Adapter.ProviderAdapterTurnMessage,
          context: Adapter.ProviderAdapterTurnInput["appContext"],
        ) {
          const skills = options.catalogs.get(cwd)?.skills;
          const text = skills
            ? rewriteOmpSkills(
                message.text,
                new Set(skills.map((s) => s.name).filter((name) => !connection.disabled.has(name))),
              )
            : message.text;
          const entries = text.trimStart().startsWith("/")
            ? []
            : (context?.filter((entry) => deliveredContext.get(entry.key) !== entry.text) ?? []);
          const notes = entries.map(
            (entry) => `<external_${entry.key}>${entry.text}</external_${entry.key}>`,
          );
          const value = yield* providerMessageTextWithAttachmentPaths({
            text: [...notes, text].join("\n\n"),
            attachments: message.attachments,
            resolveAttachmentPath: host.resolveAttachmentPath,
            resolveExtractedTextPath: host.resolveExtractedTextPath,
          });
          const images = [];
          for (const attachment of message.attachments) {
            if (attachment.type !== "image") continue;
            const path = host.resolveAttachmentPath(attachment);
            if (!path) return yield* protocol("Cannot locate the image attachment.");
            const bytes = yield* fs.readFile(path);
            images.push({
              type: "image",
              mimeType: imageMimeTypeFromBytes(bytes) ?? attachment.mimeType,
              data: Buffer.from(bytes).toString("base64"),
            });
          }
          return { data: { message: value, ...(images.length ? { images } : {}) }, entries };
        });

        const readMessages = Effect.fn("Omp.readMessages")(function* (
          targetThread: OrchestrationV2ProviderThread,
          rowsOverride?: ReadonlyArray<unknown>,
        ) {
          const messages: OrchestrationV2ConversationMessage[] = [];
          const appendRows = (rows: ReadonlyArray<unknown>) => {
            for (const row of rows) {
              const role = field(row, "role");
              if (role !== "user" && role !== "assistant") continue;
              const text = stripT3PromptInstructions(contentText(field(row, "content")));
              if (!text) continue;
              const timestamp = field(row, "timestamp");
              const time = safeEpochDateTime(timestamp) ?? createdAt;
              messages.push({
                id: ids.derive.messageFromProviderItem({
                  driver,
                  nativeItemId: `${targetThread.id}:history:${messages.length}`,
                }),
                threadId: targetThread.appThreadId ?? threadId,
                runId: null,
                nodeId: null,
                role,
                text,
                attachments: [],
                streaming: false,
                createdBy: role === "user" ? "user" : "agent",
                creationSource: "provider",
                createdAt: time,
                updatedAt: time,
              });
            }
          };
          if (rowsOverride !== undefined) {
            appendRows(rowsOverride);
            return messages;
          }
          let pageCursor: string | undefined;
          do {
            const page = yield* request({
              type: "get_messages_page",
              cursor: pageCursor,
              limit: 100,
            });
            const rows = field(page, "messages");
            if (!Array.isArray(rows)) return yield* protocol("Invalid OMP message page.");
            appendRows(rows);
            pageCursor = stringField(page, "nextCursor");
          } while (pageCursor);
          return messages;
        });

        const startTurn = Effect.fn("Omp.startTurn")(
          function* (input: Adapter.ProviderAdapterTurnInput, forceCompact = false) {
            if (!matches(input.providerThread) || active)
              return yield* protocol("OMP thread is not idle or not loaded.");
            const wasSaved = saved;
            if (yield* refresh(input.runtimePolicy, input.appThread)) {
              const previous = wasSaved
                ? input.providerThread
                : { ...input.providerThread, nativeThreadRef: null };
              const resumed = yield* activate({ ...input, existingProviderThread: previous });
              input = { ...input, providerThread: resumed };
            }
            generation++;
            yield* sample(threadId, null);
            yield* apply(input.modelSelection);
            const prefix = input.message.text.slice(0, input.inlineContextLength ?? 0);
            const body = input.message.text.slice(input.inlineContextLength ?? 0).trim();
            const compactMatch =
              forceCompact || input.message.attachments.length === 0
                ? /^\/compact(?:\s+([\s\S]*))?$/i.exec(
                    forceCompact ? body : input.message.text.trim(),
                  )
                : null;
            const isCompact = forceCompact || compactMatch !== null;
            const customInstructions = compactMatch
              ? compactMatch[1]?.trim() || undefined
              : forceCompact
                ? body || undefined
                : undefined;
            const goalCommand =
              !isCompact && input.message.attachments.length === 0
                ? parseGoalCommand({ text: body })
                : null;
            const isPureNativeResume =
              input.resume === true &&
              !isCompact &&
              goalCommand === null &&
              input.message.text.trim() === "" &&
              input.message.attachments.length === 0;
            const effectiveMessage =
              goalCommand?.type === "set" &&
              !/^\/goal\s+(?:drop|show|budget\b|set\b)/i.test(body) &&
              thread?.goal?.status === "active"
                ? { ...input.message, text: `${prefix}/goal set ${goalCommand.objective}` }
                : input.message;
            const isGoalRpcControl =
              goalCommand !== null &&
              (goalCommand.type === "show" ||
                goalCommand.type === "clear" ||
                goalCommand.type === "pause" ||
                goalCommand.type === "resume");
            const prepared =
              isCompact || isGoalRpcControl || isPureNativeResume
                ? undefined
                : yield* payload(effectiveMessage, input.appContext);
            const now = yield* DateTime.now;
            const turn = Object.assign(
              makeOmpTurn(input, instanceId, ids, now, emit, connection.mcp),
              {
                sent: yield* Deferred.make<void>(),
              },
            );
            if (isPureNativeResume) turn.isNativeResume = true;
            yield* connection.mcp.announcePendingSignIns;
            if (input.onPromptOffer) yield* input.onPromptOffer;
            active = turn;
            providerSession = { ...providerSession, model: input.modelSelection.model };
            onModelChanged(sessionId, input.modelSelection.model);
            emit({
              type: "provider_turn.updated",
              driver,
              threadId: input.threadId,
              providerTurn: turn.turn,
            });
            update("active", now);
            const currentConnection = connection;
            const turnSessionId = sessionId;
            const sent = Deferred.succeed(turn.sent, undefined).pipe(Effect.asVoid);

            if (isGoalRpcControl && goalCommand !== null) {
              const op =
                goalCommand.type === "show"
                  ? "get"
                  : goalCommand.type === "clear"
                    ? "drop"
                    : goalCommand.type;
              yield* rpc.request({ type: "goal", op, id: turn.nativeTurnId }, 15_000, sent).pipe(
                Effect.matchEffect({
                  onSuccess: Effect.fn("Omp.goalControlSuccess")(function* (data: unknown) {
                    const at = yield* DateTime.now;
                    syncGoal(op === "drop" ? null : ompGoalFromValue(data), at);
                    let sessionSettled = true;
                    if (op === "resume") {
                      const state = yield* rpc
                        .request({ type: "get_state" }, 5_000)
                        .pipe(Effect.orElseSucceed(() => undefined));
                      if (field(state, "isSettled") === false) sessionSettled = false;
                    }
                    yield* Queue.offer(rpc.events, {
                      type: "prompt_result",
                      id: turn.nativeTurnId,
                      status: "completed",
                      sessionSettled,
                    });
                  }),
                  onFailure: (cause) =>
                    (op === "drop" || op === "pause") && isNoGoalError(cause)
                      ? Effect.gen(function* () {
                          const at = yield* DateTime.now;
                          if (op === "drop") syncGoal(null, at);
                          yield* Queue.offer(rpc.events, {
                            type: "prompt_result",
                            id: turn.nativeTurnId,
                            status: "completed",
                            sessionSettled: true,
                          });
                        })
                      : Queue.offer(rpc.events, {
                          type: "prompt_result",
                          id: turn.nativeTurnId,
                          status: "error",
                          error: { message: cause.message },
                          sessionSettled: true,
                        }),
                }),
                Effect.ensuring(sent),
                Effect.interruptible,
                Effect.forkIn(connection.scope),
              );
              yield* Deferred.await(turn.sent);
              return;
            }

            if (isPureNativeResume) {
              yield* rpc.request({ type: "resume", id: turn.nativeTurnId }, 90_000, sent).pipe(
                Effect.catchIf(isUnsupportedOmpCommand, () => {
                  turn.isNativeResume = false;
                  if (turn.interrupted || active !== turn) {
                    return Effect.succeed({ __abortedBeforeFallback: true });
                  }
                  return rpc
                    .request(
                      {
                        type: "prompt",
                        id: turn.nativeTurnId,
                        message: "Continue from where you left off.",
                      },
                      90_000,
                      sent,
                    )
                    .pipe(
                      Effect.tap(() =>
                        turn.interrupted && active === turn
                          ? rpc.request({ type: "abort" }, 15_000).pipe(Effect.ignore)
                          : Effect.void,
                      ),
                    );
                }),
                Effect.matchEffect({
                  onSuccess: (result) => {
                    if (field(result, "__abortedBeforeFallback") === true) {
                      return Queue.offer(rpc.events, {
                        type: "prompt_result",
                        id: turn.nativeTurnId,
                        status: "aborted",
                        sessionSettled: true,
                      });
                    }
                    if (turn.isNativeResume) {
                      turn.agentInvoked = true;
                      if (connection === currentConnection && sessionId === turnSessionId)
                        saved = true;
                      return Effect.void;
                    }
                    if (field(result, "agentInvoked") !== false) {
                      turn.agentInvoked = true;
                      if (connection === currentConnection && sessionId === turnSessionId)
                        saved = true;
                      return Effect.void;
                    }
                    return Queue.offer(rpc.events, {
                      type: "prompt_result",
                      id: turn.nativeTurnId,
                      status: "completed",
                      sessionSettled: true,
                    });
                  },
                  onFailure: (cause) =>
                    Queue.offer(rpc.events, {
                      type: "prompt_result",
                      id: turn.nativeTurnId,
                      status: "error",
                      error: { message: cause.message },
                      transportLost: !cause.rejected,
                      sessionSettled: true,
                    }),
                }),
                Effect.ensuring(sent),
                Effect.interruptible,
                Effect.forkIn(connection.scope),
              );
              yield* Deferred.await(turn.sent);
              return;
            }

            // Admission is not completion. Queue local-only results behind command_output frames.
            const command = prepared
              ? { type: "prompt", ...prepared.data }
              : { type: "compact", ...(customInstructions ? { customInstructions } : {}) };
            yield* rpc
              .request({ ...command, id: turn.nativeTurnId }, isCompact ? 1_200_000 : 90_000, sent)
              .pipe(
                Effect.matchEffect({
                  onSuccess: (result) => {
                    if (prepared) {
                      for (const entry of prepared.entries)
                        deliveredContext.set(entry.key, entry.text);
                      if (field(result, "agentInvoked") !== false) {
                        turn.agentInvoked = true;
                        if (connection === currentConnection && sessionId === turnSessionId)
                          saved = true;
                        return Effect.void;
                      }
                    }
                    return Queue.offer(rpc.events, {
                      type: "prompt_result",
                      id: turn.nativeTurnId,
                      status: "completed",
                      sessionSettled: true,
                    });
                  },
                  onFailure: (cause) =>
                    Queue.offer(rpc.events, {
                      type: "prompt_result",
                      id: turn.nativeTurnId,
                      status: "error",
                      error: { message: cause.message },
                      // An unacknowledged prompt may still run. Its late frames cannot belong to another turn.
                      transportLost: !cause.rejected,
                      sessionSettled: true,
                    }),
                }),
                Effect.ensuring(sent),
                Effect.interruptible,
                Effect.forkIn(connection.scope),
              );
            yield* Deferred.await(turn.sent);
          },
          (effect, input, _forceCompact?: boolean) =>
            effect.pipe(
              Effect.mapError((cause) =>
                isTurnStartError(cause)
                  ? cause
                  : new Adapter.ProviderAdapterTurnStartError({
                      driver,
                      threadId,
                      providerThreadId: input.providerThread.id,
                      runId: input.runId,
                      cause,
                      refusedBeforePrompt: true,
                    }),
              ),
            ),
        );

        const appConnection = Effect.fn("Omp.mcpConnection")(function* (
          target: OrchestrationV2ProviderThread,
          server: string,
        ) {
          if (
            !matches(target) ||
            target.appThreadId !== threadId ||
            target.providerSessionId !== providerSessionId ||
            server === "t3-code"
          )
            return yield* protocol(
              "This MCP server has no active connection for this conversation.",
            );
          return connection.mcp;
        });
        const mcpApps: Adapter.ProviderAdapterMcpApps = {
          listTools: Effect.fn("Omp.listAppTools")(function* ({ providerThread, server }) {
            const bridge = yield* appConnection(providerThread, server);
            return bridge.listTools(server).map(({ name, inputSchema, _meta, annotations }) => ({
              name,
              inputSchema: inputSchema ?? {},
              _meta,
              annotations,
            }));
          }),
          callTool: Effect.fn("Omp.callAppTool")(function* ({
            providerThread,
            server,
            tool,
            arguments: args,
          }) {
            const bridge = yield* appConnection(providerThread, server);
            const result = yield* bridge
              .callAppTool(server, tool, args)
              .pipe(Effect.mapError((cause) => protocol("OMP MCP App tool call failed.", cause)));
            return {
              content: Array.isArray(result.content) ? result.content : [],
              ...(result.structuredContent === undefined
                ? {}
                : { structuredContent: result.structuredContent }),
              ...(result._meta === undefined ? {} : { _meta: result._meta }),
              isError: result.isError === true,
            };
          }),
          readResource: Effect.fn("Omp.readAppResource")(function* ({
            providerThread,
            server,
            uri,
          }) {
            const bridge = yield* appConnection(providerThread, server);
            return yield* bridge
              .readAppResource(server, uri)
              .pipe(
                Effect.mapError((cause) => protocol("OMP MCP App resource read failed.", cause)),
              );
          }),
        };
        const signInError = (server: string) => (error: { readonly detail?: string | undefined }) =>
          new ProviderMcpSignInError({
            server,
            detail: error.detail ?? "Oh My Pi could not connect to the MCP server.",
          });
        const mcpSignIn: Adapter.ProviderAdapterMcpSignIn = {
          start: ({ providerThread, server }) =>
            appConnection(providerThread, server).pipe(
              Effect.flatMap((bridge) =>
                bridge.startSignIn(server).pipe(Effect.mapError(signInError(server))),
              ),
            ),
          complete: ({ providerThread, server, callbackUrl }) =>
            appConnection(providerThread, server).pipe(
              Effect.flatMap((bridge) =>
                bridge
                  .completeSignIn(server, callbackUrl)
                  .pipe(Effect.mapError(signInError(server))),
              ),
            ),
          reconnect: ({ providerThread, server }) =>
            appConnection(providerThread, server).pipe(
              Effect.flatMap((bridge) =>
                bridge.reconnect(server).pipe(Effect.mapError(signInError(server))),
              ),
            ),
        };
        const runtime: Adapter.ProviderAdapterSessionRuntime = {
          driver,
          instanceId,
          providerSessionId,
          get providerSession() {
            return providerSession;
          },
          canResumeAfterRestart: true,
          reportsSteerAcceptance: true,
          events: Stream.fromQueue(events),
          backgroundTasksEndWithProcess: true,
          getModelContextWindow: (selection) => options.windows.get(selection.model),
          hasPendingBackgroundWork: Effect.sync(() => active?.backgroundWorkPending === true),
          // A paused or armed loop lives in the RPC process, never in the transcript.
          holdsSkillHooks: Effect.sync(() => composer.hasLoop),
          ensureThread: (input) => admission.withPermit(activate(input)),
          resumeThread: (input) =>
            admission.withPermit(
              Effect.suspend(() => {
                const subagent = allSubagentThreads.get(input.providerThread.id);
                if (subagent !== undefined) return Effect.succeed(subagent.providerThread);
                return activate({
                  threadId: input.threadId ?? threadId,
                  modelSelection: input.modelSelection ?? open.modelSelection,
                  runtimePolicy: input.runtimePolicy ?? connection.policy,
                  existingProviderThread: input.providerThread,
                });
              }),
            ),
          startTurn: (input) => admission.withPermit(startTurn(input)),
          resumeTurn: (input) => admission.withPermit(startTurn(Adapter.resumeTurnInput(input))),
          compactThread: (input) => admission.withPermit(startTurn(input, true)),
          compactionThreshold: (nativeThreadId) =>
            backgroundCompactionEnabled.pipe(
              Effect.map((enabled) => (enabled ? currentThreshold(nativeThreadId) : undefined)),
            ),
          prepareCompaction: Effect.fn("Omp.prepareCompaction")(function* (
            input: Parameters<
              NonNullable<Adapter.ProviderAdapterSessionRuntime["prepareCompaction"]>
            >[0],
          ) {
            if (dead) return yield* protocol("OMP session is disconnected.");
            if (!(yield* backgroundCompactionEnabled)) {
              return yield* protocol("Background compaction is off.");
            }
            const currentRpc = rpc;
            const currentCwd = connection.policy.cwd ?? host.paths.cwd;
            const currentEnv = connection.environment;
            const sourceId = sessionId;
            return yield* compaction.prepare({
              providerThread: input.providerThread,
              modelSelection: input.modelSelection,
              liveRpc: currentRpc,
              expectedSessionId: sourceId,
              cwd: currentCwd,
              env: currentEnv,
              backgroundCompactionEnabled,
              isCurrent: () => !dead && rpc === currentRpc && sessionId === sourceId,
            });
          }),
          applyPreparedCompaction: (input) =>
            admission.withPermit(
              Effect.gen(function* () {
                if (active || dead || !thread || input.providerThread.id !== thread.id) return null;
                const applied = yield* compaction.apply({
                  prepared: input.prepared,
                  liveRpc: rpc,
                  sessionId,
                  onLiveSessionDirty: invalidate,
                });
                if (applied === null) return null;
                sessionId = applied.sessionId;
                saved = true;
                cursor = undefined;
                deliveredContext.clear();
                planning.reset();
                apply = modelSelector(rpc, applied.state);
                recordAutoCompact(sessionId, applied.state);
                const now = yield* DateTime.now;
                thread = {
                  ...input.providerThread,
                  providerSessionId,
                  nativeThreadRef: reference(sessionId),
                  nativeConversationHeadRef: null,
                  contextUsage: null,
                  goal: ompGoalFromValue(field(applied.state, "goal")),
                  status: "idle",
                  updatedAt: now,
                };
                return thread;
              }),
            ),
          discardPreparedCompaction: (prepared) => compaction.discard(prepared),
          respondToRuntimeRequest: (input) => requests.respond(input),
          mcpApps,
          mcpSignIn,
          ompComposer: composer.request,
          applyModelSelection: Effect.fn("Omp.applyModel")(
            function* ({
              providerThread,
              modelSelection,
            }: Parameters<
              NonNullable<Adapter.ProviderAdapterSessionRuntime["applyModelSelection"]>
            >[0]) {
              if (active || !matches(providerThread))
                return yield* protocol("Cannot change an active or detached OMP model.");
              yield* apply(modelSelection).pipe(
                Effect.mapError((cause) => protocol("OMP rejected the selected model.", cause)),
              );
              providerSession = {
                ...providerSession,
                model: modelSelection.model,
                updatedAt: yield* DateTime.now,
              };
              onModelChanged(sessionId, modelSelection.model);
              emit({ type: "provider_session.updated", driver, providerSession });
            },
            (effect) => admission.withPermit(effect),
          ),
          applyThreadTitle: ({ title }) =>
            request({ type: "set_session_name", name: title }).pipe(Effect.asVoid),
          steerTurn: Effect.fn("Omp.steer")(function* (input: Adapter.ProviderAdapterSteerInput) {
            const subagent = allSubagentThreads.get(input.providerThread.id);
            if (subagent !== undefined) {
              if (dead || subagent.settled || subagent.childTurnId !== input.providerTurnId) {
                return yield* new Adapter.ProviderAdapterSteerDeclinedError({
                  driver,
                  providerThreadId: input.providerThread.id,
                  providerTurnId: input.providerTurnId,
                });
              }
              const { data } = yield* payload(input.message, input.appContext).pipe(
                Effect.mapError((cause) => protocol("Failed to read steer attachments.", cause)),
              );
              emit({
                type: "steer.updated",
                driver,
                threadId: input.threadId,
                runId: input.runId,
                messageId: input.message.messageId,
                status: "pending",
              });
              yield* request({
                type: "steer_subagent",
                subagentId: subagent.id,
                ...data,
              }).pipe(
                Effect.tapError(() =>
                  Effect.sync(() =>
                    emit({
                      type: "steer.updated",
                      driver,
                      threadId: input.threadId,
                      runId: input.runId,
                      messageId: input.message.messageId,
                      status: "cancelled",
                    }),
                  ),
                ),
              );
              emit({
                type: "steer.updated",
                driver,
                threadId: input.threadId,
                runId: input.runId,
                messageId: input.message.messageId,
                status: "completed",
              });
              return;
            }
            const turn = active;
            if (!turn || turn.turn.id !== input.providerTurnId || turn.interrupted || turn.result)
              return yield* new Adapter.ProviderAdapterSteerDeclinedError({
                driver,
                providerThreadId: input.providerThread.id,
                providerTurnId: input.providerTurnId,
              });
            const { data, entries } = yield* payload(input.message, input.appContext).pipe(
              Effect.mapError((cause) => protocol("Failed to read steer attachments.", cause)),
            );
            yield* Deferred.await(turn.sent);
            if (active !== turn || turn.interrupted || turn.result)
              return yield* new Adapter.ProviderAdapterSteerDeclinedError({
                driver,
                providerThreadId: input.providerThread.id,
                providerTurnId: input.providerTurnId,
              });
            const id = `steer:${input.message.messageId}`;
            turn.sessionSettledSeen = false;
            const pending: PendingOmpSteer = {
              input,
              sentText: data.message.trim(),
              contextEntries: entries,
              accepted: false,
              sendFailed: false,
            };
            steers.set(id, pending);
            emitSteerStatus(input, "pending");
            const reply = yield* request({
              type: "prompt",
              streamingBehavior: "steer",
              id,
              ...data,
            }).pipe(
              Effect.onError(() =>
                Effect.sync(() => {
                  pending.sendFailed = true;
                }).pipe(
                  Effect.andThen(
                    Queue.offer(rpc.events, {
                      type: "prompt_result",
                      id,
                      status: "aborted",
                      sessionSettled: true,
                    }).pipe(Effect.asVoid),
                  ),
                ),
              ),
            );
            if (field(reply, "agentInvoked") === false)
              yield* Queue.offer(rpc.events, {
                type: "prompt_result",
                id,
                status: "completed",
                sessionSettled: true,
              });
          }),
          interruptTurn: Effect.fn("Omp.interrupt")(function* ({
            providerTurnId,
          }: Adapter.ProviderAdapterInterruptInput) {
            if (!active || active.turn.id !== providerTurnId) return;
            const target = active;
            yield* Deferred.await(target.sent);
            if (active !== target) return;
            active.interrupted = true;
            yield* request({ type: "abort" }, 15000).pipe(Effect.onError(() => invalidate));
          }),
          stopSubagent: Effect.fn("Omp.stopSubagent")(function* ({
            nativeTaskId,
            requestedAt,
          }: Parameters<NonNullable<Adapter.ProviderAdapterSessionRuntime["stopSubagent"]>>[0]) {
            const agent = active?.agents.get(nativeTaskId);
            if (
              !agent ||
              agent.status !== "running" ||
              (requestedAt &&
                agent.startedAt &&
                DateTime.isGreaterThan(agent.startedAt, requestedAt))
            )
              return;
            yield* request({ type: "cancel_subagent", subagentId: nativeTaskId });
          }),
          readThreadSnapshot: Effect.fn("Omp.snapshot")(
            function* ({ providerThread }: Adapter.ProviderAdapterReadThreadSnapshotInput) {
              const subagent = allSubagentThreads.get(providerThread.id);
              if (subagent !== undefined) {
                const data = yield* request({
                  type: "get_subagent_messages",
                  subagentId: subagent.id,
                });
                const rows = field(data, "messages");
                if (!Array.isArray(rows)) {
                  return yield* protocol("Invalid OMP subagent message list.");
                }
                return {
                  providerThread: subagent.providerThread,
                  messages: yield* readMessages(subagent.providerThread, rows),
                  runtimeRequests: [],
                };
              }
              if (!matches(providerThread)) {
                if (
                  !providerThread.nativeThreadRef ||
                  active ||
                  (initialId && providerThread.nativeThreadRef.nativeId !== initialId)
                )
                  return yield* protocol("Requested OMP session is not loaded.");
                if (
                  open.requireExistingSession &&
                  open.initialNativeThreadId === providerThread.nativeThreadRef.nativeId &&
                  thread
                ) {
                  thread = {
                    ...providerThread,
                    providerSessionId,
                    nativeThreadRef: reference(sessionId),
                  };
                  providerThread = thread;
                } else
                  providerThread = yield* activate({
                    threadId,
                    runtimePolicy: connection.policy,
                    modelSelection: open.modelSelection,
                    existingProviderThread: providerThread,
                  });
              }
              const messages = yield* readMessages(providerThread);
              return {
                providerThread,
                messages,
                runtimeRequests: [...requests.pending.values()].map((p) => p.request),
              };
            },
            (effect) => admission.withPermit(effect),
          ),
          rollbackThread: Effect.fn("Omp.rollback")(
            function* ({ providerThread, target }: Adapter.ProviderAdapterRollbackThreadInput) {
              if (active || dead || (thread && providerThread.id !== thread.id))
                return yield* protocol("Cannot rewind an active or detached OMP thread.");
              if (!providerThread.nativeThreadRef && thread?.id === providerThread.id && !saved)
                return { providerThread, messages: [], runtimeRequests: [] };
              if (target.type === "thread_start") {
                const reset = yield* activate({
                  threadId,
                  runtimePolicy: connection.policy,
                  modelSelection: open.modelSelection,
                  existingProviderThread: providerThread,
                  forceNewNativeThread: true,
                });
                return { providerThread: reset, messages: [], runtimeRequests: [] };
              }
              const entryId =
                target.providerTurn.nativeTurnRef?.strength === "strong"
                  ? target.providerTurn.nativeTurnRef.nativeId
                  : undefined;
              if (!entryId) {
                return yield* protocol("This OMP turn has no durable rollback entry.");
              }
              const sourceRef =
                target.providerTurn.nativeThreadRef ?? providerThread.nativeThreadRef;
              let entriesPage =
                sourceRef && sourceRef.nativeId === sessionId
                  ? yield* rpc
                      .request({ type: "get_entries" }, 10_000)
                      .pipe(Effect.orElseSucceed(() => undefined))
                  : undefined;
              let check = inspectEntries(entriesPage, entryId);
              let switchedSession = false;
              if (!check.found && sourceRef && sourceRef.nativeId !== sessionId) {
                yield* activate({
                  threadId,
                  runtimePolicy: connection.policy,
                  modelSelection: open.modelSelection,
                  existingProviderThread: { ...providerThread, nativeThreadRef: sourceRef },
                });
                switchedSession = true;
                entriesPage = yield* request({ type: "get_entries" }, 10_000).pipe(
                  Effect.onError(() => invalidate),
                );
                check = inspectEntries(entriesPage, entryId);
              } else if (!check.found && entriesPage === undefined) {
                entriesPage = yield* request({ type: "get_entries" }, 10_000);
                check = inspectEntries(entriesPage, entryId);
              }
              if (!check.found) {
                if (switchedSession) yield* invalidate;
                return yield* protocol("OMP rollback entry was not found in the session.");
              }
              if (!check.isLatestMessage) {
                const forked = yield* request({ type: "fork", entryId }).pipe(
                  Effect.onError(() => invalidate),
                );
                if (field(forked, "cancelled")) {
                  return yield* invalidate.pipe(
                    Effect.andThen(protocol("OMP cancelled the rollback fork.")),
                  );
                }
                const state = yield* request({ type: "get_state" }).pipe(
                  Effect.onError(() => invalidate),
                );
                const nextId = stringField(state, "sessionId");
                if (!nextId || nextId === sessionId) {
                  return yield* invalidate.pipe(
                    Effect.andThen(protocol("OMP did not fork the session for rollback.")),
                  );
                }
                sessionId = nextId;
                saved = true;
                cursor = undefined;
                deliveredContext.clear();
                planning.reset();
                apply = modelSelector(rpc, state);
                recordAutoCompact(sessionId, state);
                const now = yield* DateTime.now;
                thread = {
                  ...providerThread,
                  providerSessionId,
                  nativeThreadRef: reference(sessionId),
                  nativeConversationHeadRef: reference(entryId),
                  status: "idle",
                  contextUsage: null,
                  goal: ompGoalFromValue(field(state, "goal")),
                  updatedAt: now,
                };
              } else {
                const now = yield* DateTime.now;
                thread = {
                  ...providerThread,
                  providerSessionId,
                  nativeThreadRef: reference(sessionId),
                  nativeConversationHeadRef: reference(entryId),
                  status: "idle",
                  updatedAt: now,
                };
              }
              const messages = yield* readMessages(thread);
              return { providerThread: thread, messages, runtimeRequests: [] };
            },
            (effect) => admission.withPermit(effect),
          ),
          forkThread: Effect.fn("Omp.fork")(
            function* ({
              sourceProviderThread: source,
              providerTurnId,
              sourceProviderTurns,
              modelSelection,
              runtimePolicy: policy,
              targetThreadId,
              ownerNodeId,
            }: Adapter.ProviderAdapterForkThreadInput) {
              if (active || dead || !source.nativeThreadRef)
                return yield* protocol("OMP needs a saved idle conversation to fork.");
              const turn = sourceProviderTurns?.find(
                (t) => t.id === providerTurnId && t.providerThreadId === source.id,
              );
              const entryId =
                turn?.nativeTurnRef?.strength === "strong"
                  ? turn.nativeTurnRef.nativeId
                  : undefined;
              if (providerTurnId && !entryId)
                return yield* protocol(
                  "This imported turn has no durable OMP entry. Use portable history.",
                );
              const sourceId = turn?.nativeThreadRef ?? source.nativeThreadRef;
              const loaded = yield* activate({
                threadId: targetThreadId,
                modelSelection: modelSelection ?? open.modelSelection,
                runtimePolicy: policy ?? connection.policy,
                existingProviderThread: { ...source, nativeThreadRef: sourceId },
              });
              const result = yield* request({ type: "fork", ...(entryId ? { entryId } : {}) }).pipe(
                Effect.onError(() => invalidate),
              );
              if (field(result, "cancelled"))
                return yield* invalidate.pipe(Effect.andThen(protocol("OMP cancelled the fork.")));
              const state = yield* request({ type: "get_state" }).pipe(
                Effect.onError(() => invalidate),
              );
              const child = stringField(state, "sessionId");
              if (!child || child === loaded.nativeThreadRef?.nativeId)
                return yield* invalidate.pipe(
                  Effect.andThen(protocol("OMP did not fork the session.")),
                );
              sessionId = child;
              saved = true;
              cursor = undefined;
              deliveredContext.clear();
              planning.reset();
              apply = modelSelector(rpc, state);
              recordAutoCompact(sessionId, state);
              const now = yield* DateTime.now;
              thread = {
                ...source,
                providerSessionId,
                providerInstanceId: instanceId,
                driver,
                status: "idle",
                handoffIds: [],
                nativeMetadata: null,
                contextUsage: null,
                goal: ompGoalFromValue(field(state, "goal")),
                forkedFrom: {
                  providerThreadId: source.id,
                  ...(providerTurnId ? { providerTurnId } : {}),
                },
                id: ids.derive.providerThread({
                  driver,
                  nativeThreadId: child,
                  providerInstanceId: instanceId,
                }),
                appThreadId: targetThreadId,
                ownerNodeId: ownerNodeId ?? null,
                pendingBackgroundTasks: [],
                nativeConversationHeadRef: null,
                nativeThreadRef: reference(child),
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                createdAt: now,
                updatedAt: now,
              };
              yield* connection.mcp.bindThread(thread.id);
              return thread;
            },
            (effect) => admission.withPermit(effect),
          ),
        };
        if (open.requireExistingSession) {
          if (!initialId) return yield* protocol("OMP import needs an existing session ID.");
          yield* activate({ threadId, modelSelection: open.modelSelection, runtimePolicy });
        }
        return runtime;
      },
      (effect, open) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new Adapter.ProviderAdapterOpenSessionError({
                driver,
                providerSessionId: open.providerSessionId,
                cause,
              }),
          ),
        ),
    ),
  });
});
