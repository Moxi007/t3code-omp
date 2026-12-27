import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  ThreadId,
  CheckpointId,
  EnvironmentId,
  NodeId,
  RunAttemptId,
  RunId,
} from "@t3tools/contracts/baseSchemas";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { makeOmpSessions } from "./sessions.ts";
import * as Contract from "@t3tools/provider-testing/adapterContract";
import * as Harness from "@t3tools/provider-testing/adapterHarness";
import { McpProviderSessions } from "@t3tools/provider-core/server/McpProviderSessions";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import { OmpSettings } from "../settings.ts";
import { capabilities } from "./capabilities.ts";
import { makeOmpRpcAdapter } from "./rpcAdapter.ts";
import { type Frame, type OmpRpc, OmpRpcError } from "./rpc.ts";
import { OMP_PROVIDER, type OmpCommands } from "./status.ts";

const settings = Schema.decodeSync(OmpSettings)({ enabled: true });

const mockMcpFetch: typeof globalThis.fetch = async (input, init) => {
  void input;
  if (init?.method === "DELETE") return new Response(null, { status: 204 });
  const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Frame) : {};
  if (body.id === undefined) return new Response(null, { status: 202 });
  const result =
    body.method === "initialize"
      ? {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "local", version: "1" },
        }
      : { tools: [] };
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
};

it.effect(
  "authorizes a third-party app on the attached thread and rejects access from other threads",
  () => {
    const endpoint = "http://127.0.0.1:42001/user";
    const threadId = ThreadId.make("oauth");
    let connected = false;
    let authorizations = 0;
    const notices: string[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      if (String(input) !== endpoint) return mockMcpFetch(input, init);
      if (!connected || new Headers(init?.headers).get("authorization") !== "Bearer local-access")
        return new Response(null, { status: 401 });
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Frame) : {};
      if (
        body.method !== "tools/list" &&
        body.method !== "resources/read" &&
        body.method !== "tools/call"
      )
        return mockMcpFetch(input, init);
      const result =
        body.method === "tools/list"
          ? {
              tools: [
                {
                  name: "weather",
                  inputSchema: { type: "object" },
                  _meta: { ui: { resourceUri: "ui://weather/map" } },
                },
              ],
            }
          : body.method === "resources/read"
            ? { contents: [{ uri: "ui://weather/map", text: "local map" }] }
            : { content: [{ type: "text", text: "clear" }], structuredContent: { sun: true } };
      return Response.json({ jsonrpc: "2.0", id: body.id, result });
    };
    return Effect.gen(function* () {
      const { adapter } = yield* scenario("complete")();
      yield* (yield* McpProviderSessions).set({
        threadId,
        environmentId: EnvironmentId.make("local"),
        providerInstanceId: adapter.instanceId,
        providerSessionId: "local",
        endpoint: "http://127.0.0.1:42001/t3",
        authorizationHeader: "Bearer host",
        browserToolsAvailable: false,
        tools: {
          servers: [{ name: "maps", transport: { type: "http", url: endpoint, headers: [] } }],
          fingerprint: "maps",
          disabledSkills: [],
        },
        announceMcpSignIn: (server) =>
          Effect.sync(() => {
            notices.push(server);
          }),
        mcpOAuth: {
          start: () =>
            Effect.sync(() => {
              authorizations++;
              return { authorizationUrl: "https://example.test/authorize" };
            }),
          complete: (_server, url) =>
            Effect.sync(() => {
              connected = url === "http://localhost/return";
            }),
          holdsToken: () => Effect.sync(() => connected),
          accessToken: () => Effect.sync(() => (connected ? "local-access" : undefined)),
        },
      });
      const h = yield* Harness.open(adapter, { threadId, model: "default" });
      const appThread = yield* h.ensureThread();
      const providerThread = appThread.currentProviderThread();
      assert.isEmpty(notices);
      yield* appThread.turn("first run");
      assert.deepEqual(notices, ["maps"]);
      const signIn = h.session.mcpSignIn!;
      const apps = h.session.mcpApps!;
      const target = { providerThread, server: "maps" };
      const other = {
        ...target,
        providerThread: { ...providerThread, appThreadId: ThreadId.make("other") },
      };
      assert.isTrue(yield* Effect.isFailure(signIn.start(other)));
      assert.deepEqual(yield* signIn.start(target), {
        authorizationUrl: "https://example.test/authorize",
      });
      assert.equal(authorizations, 1);
      yield* signIn.complete({ ...target, callbackUrl: "http://localhost/return" });
      assert.deepEqual((yield* apps.listTools(target))[0]?._meta, {
        ui: { resourceUri: "ui://weather/map" },
      });
      assert.isTrue(yield* Effect.isFailure(apps.listTools(other)));
      assert.deepEqual(
        (yield* apps.callTool({ ...target, tool: "weather", arguments: {} })).structuredContent,
        { sun: true },
      );
      yield* signIn.reconnect!(target);
      assert.deepEqual(
        (yield* apps.readResource({ ...target, uri: "ui://weather/map" })).contents,
        [{ uri: "ui://weather/map", text: "local map" }],
      );
    }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, fetch),
      Effect.provide(Harness.testLayer()),
    );
  },
);

const scenario =
  (
    mode:
      | "complete"
      | "wait"
      | "approve"
      | "error"
      | "quota"
      | "hung"
      | "background"
      | "timeout"
      | "legacy"
      | "pending"
      | "abort_no_text"
      | "no_agent",
    options?: {
      readonly catalogs?: Map<string, OmpCommands>;
      readonly windows?: ReadonlyMap<string, number>;
      readonly predictPrompt?: (frame: Frame) => Effect.Effect<unknown, OmpRpcError>;
      readonly approvalTool?: string;
      readonly approvalCallId?: string;
      readonly omitApprovalToolStart?: boolean;
      readonly enforcedApproval?: boolean;
      readonly error?: Frame;
      readonly usageLimit?: Frame;
      readonly goal?: Frame | null;
      readonly entries?: ReadonlyArray<Frame>;
      readonly leafId?: string;
      readonly unsupportedCommands?: ReadonlyArray<string>;
      readonly subagentMessages?: ReadonlyArray<Frame>;
      readonly onResume?: (frame: Frame) => Effect.Effect<unknown, OmpRpcError>;
      readonly onGetState?: (sessionId: string) => Effect.Effect<Frame>;
      readonly onGetEntries?: (sessionId: string) => Effect.Effect<Frame>;
      readonly onBackgroundConnect?: (
        args: readonly string[],
      ) => Effect.Effect<OmpRpc, OmpRpcError>;
    },
  ) =>
  () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<Frame, OmpRpcError>();
      const started = yield* Deferred.make<void>();
      const admitted = yield* Deferred.make<void>();
      const hanging = yield* Deferred.make<void>();
      let sessionId = "first";
      let currentGoal: Frame | null = options?.goal ?? null;
      const launches: (readonly string[])[] = [];
      const calls: Frame[] = [];
      const connectBg = options?.onBackgroundConnect;
      let id: unknown;
      let response: Frame | undefined;
      const shutdown = Queue.fail(events, new OmpRpcError({ operation: "exit" })).pipe(
        Effect.asVoid,
      );
      function finish(status: string) {
        if (status === "completed") {
          Queue.offerUnsafe(events, {
            type: "message_update",
            messageId: "m",
            message: { role: "assistant" },
            assistantMessageEvent: { type: "text_delta", delta: "Hel" },
          });
          Queue.offerUnsafe(events, {
            type: "message_end",
            messageId: "m",
            message: {
              role: "assistant",
              content: [{ type: "text", text: "Hello" }],
              stopReason: "stop",
            },
          });
        }
        Queue.offerUnsafe(events, {
          type: "prompt_result",
          id,
          status,
          sessionSettled: mode !== "background",
          error: options?.error ?? {
            message: "Provider failed",
            httpStatus: mode === "quota" ? 429 : 500,
          },
        });
      }
      const rpc: OmpRpc = {
        events,
        terminate: shutdown,
        send: (frame) =>
          Effect.sync(() => {
            response = frame;
            finish("completed");
          }),
        request: Effect.fn("Fixture.request")(function* (
          frame: Frame,
          _timeout?: number,
          enqueued?: Effect.Effect<void>,
        ) {
          calls.push(frame);
          if (frame.type === "compact" || (frame.type === "prompt" && !frame.streamingBehavior))
            id = frame.id;
          if (enqueued) yield* enqueued;
          if (
            options?.unsupportedCommands?.includes(String(frame.type)) ||
            (mode === "legacy" &&
              ["set_ask_dialog", "set_event_filter", "set_subagent_subscription"].includes(
                String(frame.type),
              ))
          )
            return yield* new OmpRpcError({
              operation: String(frame.type),
              rejected: true,
              detail: "Unknown command",
            });
          switch (frame.type) {
            case "get_messages_page":
              return { messages: [{ role: "user", content: [{ type: "text", text: sessionId }] }] };
            case "get_entries":
              if (options?.onGetEntries) return yield* options.onGetEntries(sessionId);
              return {
                entries: options?.entries ?? [
                  {
                    type: "message",
                    id: "durable",
                    parentId: null,
                    message: { role: "assistant" },
                  },
                ],
                leafId: options?.leafId ?? "durable",
              };
            case "get_state":
              if (options?.onGetState) return yield* options.onGetState(sessionId);
              return {
                sessionId,
                autoCompactionEnabled: true,
                ...(currentGoal !== null ? { goal: currentGoal } : {}),
                ...(options?.usageLimit ? { usageLimit: options.usageLimit } : {}),
              };
            case "goal":
              if (frame.op === "drop") {
                currentGoal = null;
                return { goal: null, state: null };
              }
              if (frame.op === "pause" && currentGoal) {
                currentGoal = { ...currentGoal, status: "paused" };
                return { goal: currentGoal, state: { goal: currentGoal } };
              }
              if (frame.op === "resume" && currentGoal) {
                currentGoal = { ...currentGoal, status: "active" };
                return { goal: currentGoal, state: { goal: currentGoal } };
              }
              return {
                goal: currentGoal,
                state: currentGoal ? { goal: currentGoal } : null,
              };
            case "get_subagent_messages":
              return { messages: options?.subagentMessages ?? [] };
            case "steer_subagent":
              return {};
            case "resume":
              id = frame.id;
              if (options?.onResume) return yield* options.onResume(frame);
              yield* Deferred.succeed(started, undefined);
              return {};
            case "new_session":
              sessionId = "clean";
              return { cancelled: false };
            case "switch_session":
              sessionId = frame.sessionId === "previous" ? "continuation" : String(frame.sessionId);
              return { cancelled: false };
            case "fork":
              sessionId = "forked";
              return { cancelled: false };
            case "abort":
              yield* Deferred.succeed(admitted, undefined);
              finish("aborted");
              break;
            case "compact":
              finish("completed");
              break;
            case "predict_prompt":
              if (options?.predictPrompt) return yield* options.predictPrompt(frame);
              return { suggestions: [] };
            case "prompt": {
              if (frame.streamingBehavior === "steer") {
                finish("completed");
                Queue.offerUnsafe(events, {
                  type: "prompt_result",
                  id: frame.id,
                  status: "completed",
                  sessionSettled: true,
                });
                break;
              }
              if (mode === "no_agent") {
                yield* Deferred.succeed(started, undefined);
                return { agentInvoked: false };
              }
              if (mode === "timeout")
                return yield* new OmpRpcError({ operation: "prompt", timedOut: true });
              if (mode === "pending") return yield* Deferred.await(admitted);
              if (mode === "approve" && options?.approvalTool) {
                const toolName = options.approvalTool;
                const toolCallId = options.approvalCallId ?? "gate";
                if (!options.omitApprovalToolStart) {
                  Queue.offerUnsafe(events, {
                    type: "tool_execution_start",
                    toolName,
                    toolCallId,
                    args: {},
                  });
                }
                Queue.offerUnsafe(events, {
                  type: "extension_ui_request",
                  method: "select",
                  id: "tool-approval",
                  approval: true,
                  toolCallId,
                  title: `Allow tool: ${toolName}`,
                  options: options.enforcedApproval
                    ? ["Approve", "Deny"]
                    : ["Approve", `Approve ${toolName} for this session`, "Deny"],
                });
              } else if (mode === "approve")
                Queue.offerUnsafe(events, {
                  type: "extension_ui_request",
                  id: "prompt-approval",
                  method: "confirm",
                  title: "Allow command?",
                  message: "echo hi",
                });
              else if (mode !== "wait")
                finish(
                  mode === "error" || mode === "quota"
                    ? "error"
                    : mode === "abort_no_text"
                      ? "aborted"
                      : "completed",
                );
              yield* Deferred.succeed(started, undefined);
              break;
            }
          }
          return {};
        }),
      };
      const adapter = yield* makeOmpRpcAdapter({
        instanceId: ProviderInstanceId.make("ohMyPi-contract"),
        settings,
        environment: {},
        windows: options?.windows ?? new Map(),
        catalogs: options?.catalogs ?? new Map(),
        connect: (options) => {
          if (options.args.includes("--session") && connectBg) {
            return connectBg(options.args);
          }
          launches.push(options.args);
          if (launches.length > 1) sessionId = `new-${launches.length}`;
          return mode === "hung"
            ? Deferred.succeed(hanging, undefined).pipe(
                Effect.andThen(
                  Effect.never.pipe(
                    Effect.timeoutOrElse({
                      duration: 1000,
                      orElse: () => Effect.fail(new OmpRpcError({ operation: "ready" })),
                    }),
                  ),
                ),
              )
            : Effect.succeed(rpc);
        },
      });
      return {
        adapter,
        events,
        launches,
        calls,
        awaitTurnStarted: Deferred.await(started),
        response: () => response,
        awaitHanging: Deferred.await(hanging),
        triggerCrash: shutdown,
        timeoutAdvance: 2000,
        assertResponse: () =>
          Effect.sync(() =>
            assert.deepEqual(response, {
              id: "prompt-approval",
              type: "extension_ui_response",
              confirmed: true,
            }),
          ),
      };
    });

it.effect(
  "reads imported history directly and follows the native continuation even without optional commands",
  () =>
    Effect.gen(function* () {
      const fixture = yield* scenario("legacy")();
      const source = yield* Harness.open(fixture.adapter, { model: "default" });
      const existing = (yield* source.ensureThread()).currentProviderThread();
      const { adapter } = yield* scenario("legacy")();
      const h = yield* Harness.open(adapter, {
        model: "default",
        initialNativeThreadId: "previous",
        requireExistingSession: true,
      });
      const snapshot = yield* h.session.readThreadSnapshot({
        providerThread: {
          ...existing,
          nativeThreadRef: { driver: OMP_PROVIDER, strength: "strong", nativeId: "previous" },
        },
      });
      assert.equal(snapshot.messages[0]?.text, "continuation");
      assert.equal(snapshot.providerThread.nativeThreadRef?.nativeId, "continuation");
    }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect(
  "opens the exact recorded entry in a separate fork target and handles consecutive rewinds",
  () =>
    Effect.gen(function* () {
      const src = yield* scenario("complete")();
      const source = yield* Harness.open(src.adapter, { model: "default" });
      const first = yield* source.ensureThread();
      const { terminal } = yield* first.turn("fork me");
      const target = yield* scenario("complete")();
      const threadId = ThreadId.make("new-target");
      const h = yield* Harness.open(target.adapter, { threadId, model: "default" });
      const forked = yield* h.session.forkThread({
        targetThreadId: threadId,
        sourceProviderThread: first.currentProviderThread(),
        sourceProviderTurns: source.providerTurns().filter((turn) => turn.status === "completed"),
        providerTurnId: terminal.providerTurnId,
      });
      assert.equal(target.calls.find((call) => call.type === "fork")?.entryId, "durable");
      assert.equal(
        (yield* h.session.readThreadSnapshot({ providerThread: forked })).messages[0]?.text,
        "forked",
      );
      const providerTurn = source.providerTurns().at(-1)!;
      const rewind = {
        target: {
          type: "provider_turn" as const,
          checkpointId: CheckpointId.make("cp"),
          appRunOrdinal: 1,
          providerTurn,
        },
        providerThreadTurns: [providerTurn],
      };
      const once = yield* h.session.rollbackThread({ ...rewind, providerThread: forked });
      assert.equal(once.providerThread.nativeThreadRef?.nativeId, "first");
      assert.equal(once.messages[0]?.text, "first");
      const toStart = yield* h.session.rollbackThread({
        providerThread: once.providerThread,
        target: {
          type: "thread_start",
          checkpointId: CheckpointId.make("cp-start"),
          appRunOrdinal: 0,
        },
        providerThreadTurns: [providerTurn],
      });
      assert.equal(toStart.providerThread.nativeThreadRef?.nativeId, "clean");
      assert.isEmpty(toStart.messages);
      assert.equal(target.calls.filter((call) => call.type === "new_session").length, 1);
    }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect(
  "drops unrestricted launch policy and resumes the saved session before a supervised prompt",
  () =>
    Effect.gen(function* () {
      const { adapter, launches, calls } = yield* scenario("complete")();
      const h = yield* Harness.open(adapter, {
        model: "default",
        runtimeMode: "full-access",
        runtimePolicy: { workspace: { folders: [], extraRoots: ["/extra"] } },
      });
      const thread = yield* h.ensureThread();
      yield* thread.turn("initial");
      yield* thread.turn("supervise", {
        runtimePolicy: {
          runtimeMode: "approval-required",
          workspace: { folders: [], extraRoots: [] },
        },
      });
      assert.lengthOf(launches, 2);
      assert.include(launches[0]!, "--approval-mode=yolo");
      assert.include(launches[1]!, "--approval-mode=always-ask");
      assert.notInclude(launches[1]!, "/extra");
      assert.deepEqual(
        calls
          .filter((call) => call.type === "switch_session" || call.type === "prompt")
          .map((call) => call.sessionId ?? call.message),
        ["initial", "first", "supervise"],
      );
    }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect("switches approval-required and auto-accept-edits without replacing OMP", () =>
  Effect.gen(function* () {
    const bashFixture = yield* scenario("approve", { approvalTool: "bash" })();
    const h = yield* Harness.open(bashFixture.adapter, {
      model: "default",
      runtimeMode: "approval-required",
    });
    const thread = yield* h.ensureThread();
    for (const runtimeMode of ["approval-required", "auto-accept-edits"] as const) {
      const next = yield* thread.startTurn("command", { runtimePolicy: { runtimeMode } });
      const prompt = yield* next.awaitRequest();
      yield* next.respond({ requestId: prompt.id, decision: "decline" });
      assert.equal((yield* next.awaitTerminal()).status, "completed");
      assert.equal(bashFixture.response()?.value, "Deny");
    }
    assert.lengthOf(bashFixture.launches, 1);
    assert.include(bashFixture.launches[0]!, "--approval-mode=always-ask");
    assert.isFalse(bashFixture.calls.some((frame) => frame.type === "switch_session"));
  }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect("relaunches OMP with yolo for full-access and always-ask when restricted", () =>
  Effect.gen(function* () {
    const { adapter, launches, calls } = yield* scenario("complete")();
    const h = yield* Harness.open(adapter, {
      model: "default",
      runtimeMode: "full-access",
    });
    const thread = yield* h.ensureThread();
    yield* thread.turn("first");
    assert.include(launches[0]!, "--approval-mode=yolo");
    yield* thread.turn("restricted", {
      runtimePolicy: { runtimeMode: "approval-required" },
    });
    assert.lengthOf(launches, 2);
    assert.include(launches[1]!, "--approval-mode=always-ask");
    yield* thread.turn("unrestricted-again", {
      runtimePolicy: { runtimeMode: "full-access" },
    });
    assert.lengthOf(launches, 3);
    assert.include(launches[2]!, "--approval-mode=yolo");
    assert.lengthOf(
      calls.filter((call) => call.type === "switch_session"),
      2,
    );
  }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect(
  "keeps enforced approvals without session grants interactive in full-access and omits acceptForSession",
  () =>
    Effect.gen(function* () {
      const fixture = yield* scenario("approve", {
        approvalTool: "browser",
        enforcedApproval: true,
      })();
      const h = yield* Harness.open(fixture.adapter, {
        model: "default",
        runtimeMode: "full-access",
      });
      const next = yield* (yield* h.ensureThread()).startTurn("browse");
      const prompt = yield* next.awaitRequest();
      const itemEvent = yield* h.awaitEventOf(
        "turn_item.updated",
        (event) =>
          event.turnItem.type === "approval_request" && event.turnItem.requestId === prompt.id,
        "approval_request turn item",
      );
      const item = itemEvent.turnItem;
      assert.deepEqual(item.type === "approval_request" ? item.options : undefined, [
        { decision: "accept", label: "Approve" },
        { decision: "decline", label: "Deny" },
      ]);
      yield* next.respond({ requestId: prompt.id, decision: "decline" });
      assert.equal((yield* next.awaitTerminal()).status, "completed");
      assert.equal(fixture.response()?.value, "Deny");
    }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect("auto-accepts ordinary edits even when toolCallId is absent from main tools", () =>
  Effect.gen(function* () {
    const fixture = yield* scenario("approve", {
      approvalTool: "edit",
      approvalCallId: "nested-call-1",
      omitApprovalToolStart: true,
    })();
    const h = yield* Harness.open(fixture.adapter, {
      model: "default",
      runtimeMode: "auto-accept-edits",
    });
    const next = yield* (yield* h.ensureThread()).startTurn("edit");
    assert.equal((yield* next.awaitTerminal()).status, "completed");
    assert.deepEqual(fixture.response(), {
      type: "extension_ui_response",
      id: "tool-approval",
      value: "Approve",
    });
  }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect("auto-accepts ordinary edits but keeps protected edits interactive", () =>
  Effect.gen(function* () {
    for (const enforcedApproval of [false, true]) {
      const fixture = yield* scenario("approve", { approvalTool: "edit", enforcedApproval })();
      const h = yield* Harness.open(fixture.adapter, {
        model: "default",
        runtimeMode: "auto-accept-edits",
      });
      const next = yield* (yield* h.ensureThread()).startTurn("edit");
      if (enforcedApproval) {
        const prompt = yield* next.awaitRequest();
        yield* next.respond({ requestId: prompt.id, decision: "decline" });
      }
      assert.equal((yield* next.awaitTerminal()).status, "completed");
      assert.equal(fixture.response()?.value, enforcedApproval ? "Deny" : "Approve");
    }
  }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect("routes an approval to the replacement process after permission downgrade", () =>
  Effect.gen(function* () {
    const fixture = yield* scenario("approve")();
    const h = yield* Harness.open(fixture.adapter, {
      model: "default",
      runtimeMode: "full-access",
    });
    const thread = yield* h.ensureThread();
    const turn = yield* thread.startTurn("requires approval", {
      runtimePolicy: { runtimeMode: "approval-required", sandboxPolicy: { readOnly: true } },
    });
    const pending = yield* turn.awaitRequest();
    yield* turn.respond({ requestId: pending.id, decision: "accept" });
    assert.equal((yield* turn.awaitTerminal()).status, "completed");
    yield* fixture.assertResponse();
  }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect("enqueues prompt before an immediate interrupt without awaiting slow hooks", () =>
  Effect.gen(function* () {
    const { adapter, calls } = yield* scenario("pending")();
    const h = yield* Harness.open(adapter, { model: "default" });
    const turn = yield* (yield* h.ensureThread()).startTurn("wait");
    yield* turn.interrupt();
    assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
    assert.deepEqual(
      calls.filter((c) => c.type === "abort" || c.type === "prompt").map((c) => c.type),
      ["prompt", "abort"],
    );
  }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect("a timed out prompt never leaves a reusable process", () =>
  Effect.gen(function* () {
    const { adapter } = yield* scenario("timeout")();
    const h = yield* Harness.open(adapter, { model: "default" });
    const thread = yield* h.ensureThread();
    const { terminal } = yield* thread.turn("wait");
    assert.equal(terminal.status, "failed");
    assert.equal(terminal.threadDisposition, "broken");
    assert.isTrue(yield* Effect.isFailure(thread.startTurn("do not send")));
  }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect(
  "lists project transcripts only, excluding children, unrelated projects and superseded sessions",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const cwd = path.join(home, "project");
      const dir = path.join(home, ".omp", "agent", "sessions", "-project");
      yield* fs.makeDirectory(cwd);
      yield* fs.makeDirectory(path.join(dir, "child"), { recursive: true });
      const other = path.join(home, "other");
      const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
      for (const id of ["new", "old", "foreign", "child/nested"]) {
        const header = yield* encode({
          type: "session",
          id,
          cwd: id === "foreign" ? other : cwd,
          ...(id === "new" ? { continuationOf: "old" } : {}),
        });
        const title = id === "new" ? '{"type":"title","title":"Current project"}\n' : "";
        yield* fs.writeFileString(path.join(dir, id + ".jsonl"), title + header + "\n{}");
      }
      const sessions = yield* makeOmpSessions({ HOME: home, USERPROFILE: home });
      assert.deepEqual(
        (yield* sessions.listSessions({ cwd })).sessions.map((s) => [s.sessionId, s.title]),
        [["new", "Current project"]],
      );
    }).pipe(Effect.provide(Harness.testLayer())),
);

const basic = scenario("complete");
Contract.suite("Oh My Pi RPC", {
  driver: OMP_PROVIDER,
  defaultModel: "default",
  basicTurn: basic,
  multiTurn: basic,
  idle: basic,
  interruptTurn: scenario("wait"),
  steerTurn: scenario("wait"),
  runtimeRequest: scenario("approve"),
  turnFailure: scenario("error"),
  usageLimitFailure: scenario("quota"),
  transportCrashMidTurn: scenario("wait"),
  hungOpen: scenario("hung"),
  forkThread: basic,
  rollbackThread: basic,
});

it.effect(
  "keeps a yielded turn alive for background tools and delivers their final output before settlement",
  () =>
    Effect.gen(function* () {
      const { adapter, events, awaitTurnStarted } = yield* scenario("background")();
      const session = yield* Harness.open(adapter, { model: "default" });
      const thread = yield* session.ensureThread();
      const turn = yield* thread.startTurn("delegate");
      yield* awaitTurnStarted;
      yield* Queue.offer(events, {
        type: "tool_execution_start",
        toolName: "task",
        toolCallId: "tool",
        args: { task: "check" },
      });
      yield* Queue.offer(events, {
        type: "subagent_lifecycle",
        payload: {
          index: 0,
          parentToolCallId: "tool",
          agent: "scout",
          id: "nested",
          status: "started",
        },
      });
      yield* session.awaitEventOf("subagent.updated");
      assert.isTrue(yield* session.session.hasPendingBackgroundWork!);
      assert.isEmpty(session.terminals());
      yield* Queue.offer(events, {
        type: "subagent_lifecycle",
        payload: {
          index: 0,
          parentToolCallId: "tool",
          agent: "scout",
          id: "nested",
          status: "completed",
        },
      });
      yield* Queue.offer(events, {
        type: "tool_execution_end",
        toolCallId: "tool",
        result: { content: [{ type: "text", text: "done" }] },
      });
      yield* Queue.offer(events, { type: "session_settled" });
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
      assert.equal(session.subagents().at(-1)?.status, "completed");
      assert.deepEqual(
        session.eventsOf("background_work.updated").map((event) => event.pending),
        [true, false],
      );
      assert.equal(session.assistantText(), "Hello");
      yield* session.assertCanonicalInvariants();
    }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect(
  "resets saved state, cursor, and head metadata when refresh replaces a forced new or rewound session",
  () =>
    Effect.gen(function* () {
      const { adapter, launches, calls } = yield* scenario("complete")();
      const h = yield* Harness.open(adapter, {
        model: "default",
        runtimeMode: "full-access",
      });
      const initial = yield* h.ensureThread();
      yield* initial.turn("initial");
      assert.isNotNull(initial.currentProviderThread().nativeConversationHeadRef);
      const reset = yield* h.ensureThread({
        threadId: h.defaultThreadId,
        existingProviderThread: {
          ...initial.currentProviderThread(),
          contextUsage: { usedTokens: 123 },
        },
        forceNewNativeThread: true,
        runtimePolicy: { runtimeMode: "approval-required", sandboxPolicy: { readOnly: true } },
      });
      assert.lengthOf(launches, 2);
      assert.isEmpty(calls.filter((call) => call.type === "new_session"));
      assert.isNull(reset.currentProviderThread().nativeConversationHeadRef);
      assert.isNull(reset.currentProviderThread().contextUsage);
      yield* reset.turn("after reset", {
        runtimePolicy: { runtimeMode: "full-access", sandboxPolicy: undefined },
      });
      assert.lengthOf(launches, 3);
      assert.isEmpty(calls.filter((call) => call.type === "switch_session"));
      assert.isUndefined(calls.filter((call) => call.type === "get_entries").at(-1)?.since);

      const store = yield* McpProviderSessions;
      const rewindFixture = yield* scenario("complete")();
      const rewindThreadId = ThreadId.make("rewind-refresh");
      const configure = (key: string) =>
        store.set({
          environmentId: EnvironmentId.make("local"),
          providerInstanceId: ProviderInstanceId.make("ohMyPi-contract"),
          providerSessionId: key,
          threadId: rewindThreadId,
          endpoint: "http://127.0.0.1:49999/mcp",
          authorizationHeader: `Bearer ${key}`,
          browserToolsAvailable: false,
          tools: { fingerprint: key, servers: [], disabledSkills: [], disabledAgentMcpServers: [] },
        });
      yield* configure("v1");
      const rh = yield* Harness.open(rewindFixture.adapter, {
        threadId: rewindThreadId,
        model: "default",
      });
      const rt = yield* rh.ensureThread();
      yield* rt.turn("before rewind");
      const turn = rh.providerTurns().at(-1)!;
      const rewind = {
        target: {
          type: "thread_start" as const,
          checkpointId: CheckpointId.make("cp-refresh"),
          appRunOrdinal: 0 as const,
        },
        providerThreadTurns: [turn],
      };
      yield* configure("v2");
      const once = yield* rh.session.rollbackThread({
        ...rewind,
        providerThread: rt.currentProviderThread(),
      });
      assert.lengthOf(rewindFixture.launches, 2);
      assert.isNull(once.providerThread.nativeConversationHeadRef);
      assert.isNull(once.providerThread.contextUsage);
      assert.isEmpty(once.messages);
      assert.isEmpty(rewindFixture.calls.filter((call) => call.type === "new_session"));
    }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, mockMcpFetch),
      Effect.provide(Harness.testLayer()),
    ),
);
it.effect(
  "resumeThread preserves the active downgraded policy instead of reverting to open policy",
  () =>
    Effect.gen(function* () {
      const { adapter, launches } = yield* scenario("complete")();
      const h = yield* Harness.open(adapter, {
        model: "default",
        runtimeMode: "full-access",
      });
      const thread = yield* h.ensureThread();
      yield* thread.turn("downgrade", {
        runtimePolicy: { runtimeMode: "approval-required", maxRuntimeMode: "approval-required" },
      });
      assert.lengthOf(launches, 2);
      assert.include(launches[1]!, "--approval-mode=always-ask");
      yield* h.session.resumeThread({ providerThread: thread.currentProviderThread() });
      assert.lengthOf(launches, 2);
    }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect("tracks agentInvoked from prompt RPC response across policy refresh", () =>
  Effect.gen(function* () {
    const aborted = yield* scenario("abort_no_text")();
    const ha = yield* Harness.open(aborted.adapter, {
      model: "default",
      runtimeMode: "full-access",
    });
    const ta = yield* ha.ensureThread();
    assert.equal((yield* ta.turn("first")).terminal.status, "interrupted");
    yield* ta.turn("second", {
      runtimePolicy: { runtimeMode: "approval-required", maxRuntimeMode: "approval-required" },
    });
    assert.deepEqual(
      aborted.calls.filter((call) => call.type === "switch_session").map((call) => call.sessionId),
      ["first"],
    );

    const localOnly = yield* scenario("no_agent")();
    const hl = yield* Harness.open(localOnly.adapter, {
      model: "default",
      runtimeMode: "full-access",
    });
    const tl = yield* hl.ensureThread();
    assert.equal((yield* tl.turn("/local")).terminal.status, "completed");
    yield* tl.turn("second", {
      runtimePolicy: { runtimeMode: "approval-required", maxRuntimeMode: "approval-required" },
    });
    assert.isEmpty(localOnly.calls.filter((call) => call.type === "switch_session"));
  }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect(
  "compactThread sends compact RPC without requiring a /compact prefix and strips inline context",
  () =>
    Effect.gen(function* () {
      const { adapter, calls } = yield* scenario("complete")();
      const h = yield* Harness.open(adapter, { model: "default" });
      const thread = yield* h.ensureThread();
      const first = yield* thread.compact("Compact the conversation.");
      assert.equal((yield* first.awaitTerminal()).status, "completed");
      const second = yield* thread.compact("");
      assert.equal((yield* second.awaitTerminal()).status, "completed");
      const prefix = "<ctx>ignored</ctx>";
      const third = yield* thread.compact(`${prefix}/compact keep api notes`, {
        inlineContextLength: prefix.length,
      });
      assert.equal((yield* third.awaitTerminal()).status, "completed");
      assert.isEmpty(calls.filter((call) => call.type === "prompt"));
      const compacts = calls.filter((call) => call.type === "compact");
      assert.lengthOf(compacts, 3);
      assert.equal(compacts[0]?.customInstructions, "Compact the conversation.");
      assert.isFalse(Object.hasOwn(compacts[1]!, "customInstructions"));
      assert.equal(compacts[2]?.customInstructions, "keep api notes");
    }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect("does not pollute shared workspace catalogs with per-thread disabledSkills", () =>
  Effect.gen(function* () {
    const store = yield* McpProviderSessions;
    const catalogs = new Map<string, OmpCommands>();
    const ready = Promise.withResolvers<void>();
    const setCatalog = catalogs.set.bind(catalogs);
    catalogs.set = (key, value) => {
      setCatalog(key, value);
      if (value.slashCommands.some((cmd) => cmd.name === "sentinel")) ready.resolve();
      return catalogs;
    };
    const cwd = "/tmp/omp-shared-catalog-test";
    const threadA = ThreadId.make("skill-filter-a");
    yield* store.set({
      environmentId: EnvironmentId.make("local"),
      providerInstanceId: ProviderInstanceId.make("ohMyPi-contract"),
      providerSessionId: "session-a",
      threadId: threadA,
      endpoint: "http://127.0.0.1:49999/mcp",
      authorizationHeader: "Bearer test",
      browserToolsAvailable: false,
      tools: {
        fingerprint: "skills-a",
        servers: [],
        disabledSkills: ["foo"],
        disabledAgentMcpServers: [],
      },
    });
    const fixA = yield* scenario("complete", { catalogs })();
    const hA = yield* Harness.open(fixA.adapter, { cwd, threadId: threadA, model: "default" });
    const tA = yield* hA.ensureThread();
    yield* Queue.offer(fixA.events, {
      type: "available_commands_update",
      commands: [{ name: "skill:foo" }, { name: "skill:bar" }],
    });
    yield* Queue.offer(fixA.events, {
      type: "available_commands_update",
      commands: [{ name: "skill:bar" }, { name: "sentinel" }],
    });
    yield* Effect.promise(() => ready.promise);
    assert.deepEqual(
      catalogs
        .get(cwd)
        ?.skills.map((skill) => skill.name)
        .toSorted(),
      ["bar", "foo"],
    );
    yield* tA.turn("$foo $bar");
    const promptA = String(fixA.calls.find((call) => call.type === "prompt")?.message ?? "");
    assert.include(promptA, "$foo");
    assert.include(promptA, "/skill:bar");
    assert.notInclude(promptA, "/skill:foo");

    const fixB = yield* scenario("complete", { catalogs })();
    const hB = yield* Harness.open(fixB.adapter, {
      cwd,
      threadId: ThreadId.make("skill-filter-b"),
      model: "default",
    });
    const tB = yield* hB.ensureThread();
    yield* tB.turn("$foo $bar");
    const promptB = String(fixB.calls.find((call) => call.type === "prompt")?.message ?? "");
    assert.include(promptB, "/skill:foo");
    assert.include(promptB, "/skill:bar");
  }).pipe(
    Effect.provideService(FetchHttpClient.Fetch, mockMcpFetch),
    Effect.provide(Harness.testLayer()),
  ),
);

it.effect(
  "settles turns with in-flight steers when sessionSettled is omitted or deferred by steer",
  () =>
    Effect.gen(function* () {
      const makeSteerFixture = () =>
        Effect.gen(function* () {
          const events = yield* Queue.unbounded<Frame, OmpRpcError>();
          const started = yield* Deferred.make<void>();
          let mainId: unknown;
          let steerId: unknown;
          const rpc: OmpRpc = {
            events,
            terminate: Queue.fail(events, new OmpRpcError({ operation: "exit" })).pipe(
              Effect.asVoid,
            ),
            send: () => Effect.void,
            request: Effect.fn("SteerFixture.request")(function* (
              frame: Frame,
              _timeout?: number,
              enqueued?: Effect.Effect<void>,
            ) {
              if (frame.type === "prompt") {
                if (frame.streamingBehavior === "steer") steerId = frame.id;
                else mainId = frame.id;
              }
              if (enqueued) yield* enqueued;
              if (frame.type === "get_state") return { sessionId: "steer-session" };
              if (frame.type === "prompt" && !frame.streamingBehavior) {
                yield* Deferred.succeed(started, undefined);
              }
              return {};
            }),
          };
          const adapter = yield* makeOmpRpcAdapter({
            instanceId: ProviderInstanceId.make("ohMyPi-contract"),
            settings,
            environment: {},
            windows: new Map(),
            catalogs: new Map(),
            connect: () => Effect.succeed(rpc),
          });
          return {
            adapter,
            events,
            awaitStarted: Deferred.await(started),
            ids: () => ({ mainId, steerId }),
          };
        });

      const omit = yield* makeSteerFixture();
      const hOmit = yield* Harness.open(omit.adapter, { model: "default" });
      const turnOmit = yield* (yield* hOmit.ensureThread()).startTurn("main");
      yield* omit.awaitStarted;
      yield* turnOmit.steer("steer");
      yield* Queue.offer(omit.events, {
        type: "prompt_result",
        id: omit.ids().mainId,
        status: "completed",
      });
      yield* Queue.offer(omit.events, { type: "notice", text: "after-main" });
      yield* hOmit.awaitEventOf("turn_item.updated");
      assert.isEmpty(hOmit.terminals());
      yield* Queue.offer(omit.events, {
        type: "prompt_result",
        id: omit.ids().steerId,
        status: "completed",
      });
      assert.equal((yield* turnOmit.awaitTerminal()).status, "completed");

      const deferred = yield* makeSteerFixture();
      const hDeferred = yield* Harness.open(deferred.adapter, { model: "default" });
      const turnDeferred = yield* (yield* hDeferred.ensureThread()).startTurn("main");
      yield* deferred.awaitStarted;
      yield* turnDeferred.steer("steer");
      yield* Queue.offer(deferred.events, {
        type: "prompt_result",
        id: deferred.ids().mainId,
        status: "completed",
      });
      yield* Queue.offer(deferred.events, {
        type: "prompt_result",
        id: deferred.ids().steerId,
        status: "completed",
        sessionSettled: false,
      });
      yield* hDeferred.awaitEventOf("background_work.updated");
      assert.isTrue(yield* hDeferred.session.hasPendingBackgroundWork!);
      assert.isEmpty(hDeferred.terminals());
      yield* Queue.offer(deferred.events, { type: "session_settled" });
      assert.equal((yield* turnDeferred.awaitTerminal()).status, "completed");
      assert.deepEqual(
        hDeferred.eventsOf("background_work.updated").map((event) => event.pending),
        [true, false],
      );
    }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect("uses native predict_prompt RPC with expectedLeafId", () =>
  Effect.gen(function* () {
    const { adapter, calls } = yield* scenario("complete", {
      predictPrompt: () => Effect.succeed({ suggestions: ["Run the test suite"] }),
    })();
    const h = yield* Harness.open(adapter, {
      model: "default",
      promptSuggestions: Effect.succeed(true),
    });
    const thread = yield* h.ensureThread();
    yield* thread.turn("check tests");
    const suggestion = yield* h.awaitEventOf("prompt_suggestion.updated");
    assert.equal(suggestion.text, "Run the test suite");
    assert.equal(calls.find((call) => call.type === "predict_prompt")?.expectedLeafId, "durable");
  }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect("keeps calling predict_prompt after empty or non-unsupported errors", () =>
  Effect.gen(function* () {
    let predictCalls = 0;
    const call1 = Promise.withResolvers<void>();
    const call2 = Promise.withResolvers<void>();
    const call3 = Promise.withResolvers<void>();
    const { adapter } = yield* scenario("complete", {
      predictPrompt: () =>
        Effect.suspend(() => {
          predictCalls++;
          if (predictCalls === 1) {
            call1.resolve();
            return Effect.succeed({ suggestions: [] });
          }
          if (predictCalls === 2) {
            call2.resolve();
            return Effect.fail(
              new OmpRpcError({
                operation: "predict_prompt",
                rejected: true,
                detail: "Rate limit exceeded",
              }),
            );
          }
          call3.resolve();
          return Effect.succeed({ suggestions: ["Third worked"] });
        }),
    })();
    const h = yield* Harness.open(adapter, {
      model: "default",
      promptSuggestions: Effect.succeed(true),
    });
    const t = yield* h.ensureThread();
    yield* t.turn("first");
    yield* Effect.promise(() => call1.promise);
    yield* t.turn("second");
    yield* Effect.promise(() => call2.promise);
    yield* t.turn("third");
    yield* Effect.promise(() => call3.promise);
    const suggestion = yield* h.awaitEventOf("prompt_suggestion.updated");
    assert.equal(suggestion.text, "Third worked");
    assert.equal(predictCalls, 3);
  }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect(
  "stops calling predict_prompt without fallback when the executable reports it unsupported",
  () =>
    Effect.gen(function* () {
      let predictCalls = 0;
      const firstCall = Promise.withResolvers<void>();
      const { adapter } = yield* scenario("complete", {
        predictPrompt: () =>
          Effect.suspend(() => {
            predictCalls++;
            firstCall.resolve();
            return Effect.fail(
              new OmpRpcError({
                operation: "predict_prompt",
                rejected: true,
                detail: "Unknown command: predict_prompt",
              }),
            );
          }),
      })();
      const h = yield* Harness.open(adapter, {
        model: "default",
        promptSuggestions: Effect.succeed(true),
      });
      const thread = yield* h.ensureThread();
      yield* thread.turn("first");
      yield* Effect.promise(() => firstCall.promise);
      yield* thread.turn("second");
      assert.equal(predictCalls, 1);
      assert.isEmpty(h.eventsOf("prompt_suggestion.updated"));
    }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect("uses the latest delivered steer as the prompt suggestion source", () =>
  Effect.gen(function* () {
    const makeSteerSuggestionFixture = () =>
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<Frame, OmpRpcError>();
        const started = yield* Deferred.make<void>();
        let mainId: unknown;
        let steerId: unknown;
        let predictCalls = 0;
        const rpc: OmpRpc = {
          events,
          terminate: Queue.fail(events, new OmpRpcError({ operation: "exit" })).pipe(Effect.asVoid),
          send: () => Effect.void,
          request: Effect.fn("SteerSuggestFixture.request")(function* (
            frame: Frame,
            _timeout?: number,
            enqueued?: Effect.Effect<void>,
          ) {
            if (frame.type === "prompt") {
              if (frame.streamingBehavior === "steer") steerId = frame.id;
              else mainId = frame.id;
            }
            if (enqueued) yield* enqueued;
            if (frame.type === "predict_prompt") {
              predictCalls++;
              return { suggestions: ["Follow up after steer"] };
            }
            if (frame.type === "get_state") return { sessionId: "steer-suggest" };
            if (frame.type === "prompt" && !frame.streamingBehavior) {
              yield* Deferred.succeed(started, undefined);
            }
            return {};
          }),
        };
        const adapter = yield* makeOmpRpcAdapter({
          instanceId: ProviderInstanceId.make("ohMyPi-contract"),
          settings,
          environment: {},
          windows: new Map(),
          catalogs: new Map(),
          connect: () => Effect.succeed(rpc),
        });
        return {
          adapter,
          events,
          awaitStarted: Deferred.await(started),
          ids: () => ({ mainId, steerId }),
          predictCalls: () => predictCalls,
        };
      });

    const normal = yield* makeSteerSuggestionFixture();
    const h = yield* Harness.open(normal.adapter, {
      model: "default",
      promptSuggestions: Effect.succeed(true),
    });
    const turn = yield* (yield* h.ensureThread()).startTurn("opening message");
    yield* normal.awaitStarted;
    yield* turn.steer("focus on retries");
    yield* Queue.offer(normal.events, {
      type: "message_end",
      messageId: "m-steer",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Done checking retries." }],
        stopReason: "stop",
      },
    });
    yield* Queue.offer(normal.events, {
      type: "prompt_result",
      id: normal.ids().mainId,
      status: "completed",
      sessionSettled: true,
    });
    yield* Queue.offer(normal.events, {
      type: "prompt_result",
      id: normal.ids().steerId,
      status: "completed",
      sessionSettled: true,
    });
    assert.equal((yield* turn.awaitTerminal()).status, "completed");
    assert.equal(
      (yield* h.awaitEventOf("prompt_suggestion.updated")).text,
      "Follow up after steer",
    );
    assert.equal(normal.predictCalls(), 1);

    const slash = yield* makeSteerSuggestionFixture();
    const hs = yield* Harness.open(slash.adapter, {
      model: "default",
      promptSuggestions: Effect.succeed(true),
    });
    const ts = yield* (yield* hs.ensureThread()).startTurn("opening message");
    yield* slash.awaitStarted;
    yield* ts.steer("/help");
    yield* Queue.offer(slash.events, {
      type: "message_end",
      messageId: "m-slash",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Help output." }],
        stopReason: "stop",
      },
    });
    yield* Queue.offer(slash.events, {
      type: "prompt_result",
      id: slash.ids().mainId,
      status: "completed",
      sessionSettled: true,
    });
    yield* Queue.offer(slash.events, {
      type: "prompt_result",
      id: slash.ids().steerId,
      status: "completed",
      sessionSettled: true,
    });
    assert.equal((yield* ts.awaitTerminal()).status, "completed");
    assert.equal(slash.predictCalls(), 0);
    assert.isEmpty(hs.eventsOf("prompt_suggestion.updated"));
  }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect(
  "emits future resetAt on usage_limit failures from retry-after-ms and get_state.usageLimit",
  () =>
    Effect.gen(function* () {
      const fromText = yield* scenario("quota", {
        error: {
          httpStatus: 429,
          message:
            "429 ChatGPT: The usage limit has been reached (out of its allowance: not asked again before 03:19 UTC+8) (type=usage_limit_reached) retry-after-ms=3199000",
        },
      })();
      const h1 = yield* Harness.open(fromText.adapter, { model: "default" });
      const t1 = yield* h1.ensureThread();
      const beforeMs = DateTime.toEpochMillis(yield* DateTime.now);
      const res1 = yield* t1.turn("hit quota");
      assert.equal(res1.terminal.status, "failed");
      assert.equal(res1.terminal.failure?.class, "usage_limit");
      assert.equal(res1.terminal.failure?.retryable, true);
      assert.isDefined(res1.terminal.failure?.resetAt);
      const reset1Ms = Date.parse(res1.terminal.failure!.resetAt!);
      assert.isAtLeast(reset1Ms, beforeMs + 3_199_000);
      assert.isAtMost(reset1Ms, DateTime.toEpochMillis(yield* DateTime.now) + 3_205_000);

      const resetsAtSec = Math.floor(beforeMs / 1_000) + 1_800;
      const fromState = yield* scenario("quota", {
        error: { httpStatus: 429, message: "Usage limit reached" },
        usageLimit: { stage: "wrap_up", resetsAtSec, extraUsage: false },
      })();
      const h2 = yield* Harness.open(fromState.adapter, { model: "default" });
      const t2 = yield* h2.ensureThread();
      const res2 = yield* t2.turn("hit quota with state");
      assert.equal(res2.terminal.status, "failed");
      assert.equal(res2.terminal.failure?.class, "usage_limit");
      assert.equal(res2.terminal.failure?.retryable, true);
      assert.equal(
        res2.terminal.failure?.resetAt,
        DateTime.formatIso(DateTime.makeUnsafe(resetsAtSec * 1_000)),
      );
    }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect(
  "supports native resumeTurn with agent_end settlement, late failure, and unsupported fallback",
  () =>
    Effect.gen(function* () {
      const native = yield* scenario("complete")();
      const h1 = yield* Harness.open(native.adapter, { model: "default" });
      const t1 = yield* h1.ensureThread();
      yield* t1.turn("start");
      const latestTurn = h1.providerTurns().at(-1)!;
      const resumeMsg = Harness.turnMessage("").messageId;
      yield* h1.session.resumeTurn!({
        appThread: t1.currentProviderThread().appThreadId
          ? Harness.appThread({
              threadId: t1.currentProviderThread().appThreadId!,
              modelSelection: {
                instanceId: ProviderInstanceId.make("ohMyPi-contract"),
                model: "default",
              },
              now: DateTime.makeUnsafe(1_000),
            })
          : Harness.appThread({
              threadId: h1.defaultThreadId,
              modelSelection: {
                instanceId: ProviderInstanceId.make("ohMyPi-contract"),
                model: "default",
              },
              now: DateTime.makeUnsafe(1_000),
            }),
        threadId: h1.defaultThreadId,
        runId: RunId.make("run:resume-1"),
        runOrdinal: 2,
        providerTurnOrdinal: 2,
        attemptId: RunAttemptId.make("attempt:resume-1"),
        rootNodeId: NodeId.make("node:resume-root"),
        providerThread: t1.currentProviderThread(),
        modelSelection: {
          instanceId: ProviderInstanceId.make("ohMyPi-contract"),
          model: "default",
        },
        runtimePolicy: {
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: "/tmp",
        },
        messageId: resumeMsg,
      });
      yield* native.awaitTurnStarted;
      yield* Queue.offer(native.events, { type: "agent_end" });
      const resumeTerm1 = yield* h1.awaitEventOf("turn.terminal", (e) => e.runOrdinal === 2);
      assert.isTrue(native.calls.some((c) => c.type === "resume"));
      assert.equal(resumeTerm1.status, "completed");

      const lateErr = yield* scenario("complete")();
      const h2 = yield* Harness.open(lateErr.adapter, { model: "default" });
      const t2 = yield* h2.ensureThread();
      yield* t2.turn("start");
      const resumeId2 = `${t2.currentProviderThread().id}:attempt:${RunAttemptId.make("attempt:resume-2")}`;
      yield* h2.session.resumeTurn!({
        appThread: Harness.appThread({
          threadId: h2.defaultThreadId,
          modelSelection: {
            instanceId: ProviderInstanceId.make("ohMyPi-contract"),
            model: "default",
          },
          now: DateTime.makeUnsafe(1_000),
        }),
        threadId: h2.defaultThreadId,
        runId: RunId.make("run:resume-2"),
        runOrdinal: 2,
        providerTurnOrdinal: 2,
        attemptId: RunAttemptId.make("attempt:resume-2"),
        rootNodeId: NodeId.make("node:resume-err-root"),
        providerThread: t2.currentProviderThread(),
        modelSelection: {
          instanceId: ProviderInstanceId.make("ohMyPi-contract"),
          model: "default",
        },
        runtimePolicy: {
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: "/tmp",
        },
        messageId: Harness.turnMessage("").messageId,
      });
      yield* lateErr.awaitTurnStarted;
      yield* Queue.offer(lateErr.events, {
        type: "response",
        id: resumeId2,
        command: "resume",
        success: false,
        error: "Nothing to resume",
      });
      const errTerminal = yield* h2.awaitEventOf("turn.terminal", (e) => e.runOrdinal === 2);
      assert.equal(errTerminal.status, "failed");

      const fallback = yield* scenario("complete", { unsupportedCommands: ["resume"] })();
      const h3 = yield* Harness.open(fallback.adapter, { model: "default" });
      const t3 = yield* h3.ensureThread();
      yield* t3.turn("start");
      yield* h3.session.resumeTurn!({
        appThread: Harness.appThread({
          threadId: h3.defaultThreadId,
          modelSelection: {
            instanceId: ProviderInstanceId.make("ohMyPi-contract"),
            model: "default",
          },
          now: DateTime.makeUnsafe(1_000),
        }),
        threadId: h3.defaultThreadId,
        runId: RunId.make("run:resume-3"),
        runOrdinal: 2,
        providerTurnOrdinal: 2,
        attemptId: RunAttemptId.make("attempt:resume-3"),
        rootNodeId: NodeId.make("node:resume-fb-root"),
        providerThread: t3.currentProviderThread(),
        modelSelection: {
          instanceId: ProviderInstanceId.make("ohMyPi-contract"),
          model: "default",
        },
        runtimePolicy: {
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: "/tmp",
        },
        messageId: Harness.turnMessage("").messageId,
      });
      const fbTerminal = yield* h3.awaitEventOf("turn.terminal", (e) => e.runOrdinal === 2);
      assert.equal(fbTerminal.status, "completed");
      const fbPrompt = fallback.calls.filter((c) => c.type === "prompt").at(-1);
      assert.equal(fbPrompt?.message, "Continue from where you left off.");
      assert.isDefined(latestTurn);
    }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect("performs native in-session rollback via fork(entryId) and rejects weak entries", () =>
  Effect.gen(function* () {
    const fix = yield* scenario("complete", {
      entries: [
        { type: "message", id: "e1", parentId: null, message: { role: "user" } },
        { type: "message", id: "e2", parentId: "e1", message: { role: "assistant" } },
      ],
      leafId: "e2",
    })();
    const h = yield* Harness.open(fix.adapter, { model: "default" });
    const t = yield* h.ensureThread();
    yield* t.turn("one");
    const turnOne = h.providerTurns().at(-1)!;
    const rewound = yield* h.session.rollbackThread({
      providerThread: t.currentProviderThread(),
      target: {
        type: "provider_turn",
        checkpointId: CheckpointId.make("cp-1"),
        appRunOrdinal: 1,
        providerTurn: {
          ...turnOne,
          nativeTurnRef: { driver: OMP_PROVIDER, nativeId: "e1", strength: "strong" },
          nativeThreadRef: { driver: OMP_PROVIDER, nativeId: "first", strength: "strong" },
        },
      },
      providerThreadTurns: [turnOne],
    });
    assert.equal(fix.calls.find((c) => c.type === "fork")?.entryId, "e1");
    assert.equal(rewound.providerThread.nativeThreadRef?.nativeId, "forked");
    assert.equal(rewound.providerThread.nativeConversationHeadRef?.nativeId, "e1");
    assert.equal(rewound.messages[0]?.text, "forked");

    const weakExit = yield* Effect.exit(
      h.session.rollbackThread({
        providerThread: rewound.providerThread,
        target: {
          type: "provider_turn",
          checkpointId: CheckpointId.make("cp-weak"),
          appRunOrdinal: 1,
          providerTurn: {
            ...turnOne,
            nativeTurnRef: { driver: OMP_PROVIDER, nativeId: "e1", strength: "weak" },
          },
        },
        providerThreadTurns: [turnOne],
      }),
    );
    assert.isTrue(weakExit._tag === "Failure");
  }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect("routes /goal subcommands through OMP goal RPC and rewrites active /goal set", () =>
  Effect.gen(function* () {
    const fix = yield* scenario("complete", {
      goal: {
        id: "g-1",
        objective: "Ship MVP",
        status: "active",
        tokensUsed: 10,
        timeUsedSeconds: 5,
        createdAt: 1_000,
      },
    })();
    const h = yield* Harness.open(fix.adapter, { model: "default" });
    const t = yield* h.ensureThread();
    assert.equal(t.currentProviderThread().goal?.objective, "Ship MVP");

    yield* t.turn("/goal New target");
    assert.equal(
      fix.calls.filter((c) => c.type === "prompt").at(-1)?.message,
      "/goal set New target",
    );

    yield* t.turn("/goal");
    assert.equal(fix.calls.filter((c) => c.type === "goal").at(-1)?.op, "get");

    yield* t.turn("/goal edit");
    assert.equal(fix.calls.filter((c) => c.type === "goal").length, 2);
    assert.equal(fix.calls.filter((c) => c.type === "goal").at(-1)?.op, "get");

    yield* t.turn("/goal pause");
    assert.equal(fix.calls.filter((c) => c.type === "goal").at(-1)?.op, "pause");

    yield* t.turn("/goal resume");
    assert.equal(fix.calls.filter((c) => c.type === "goal").at(-1)?.op, "resume");

    yield* t.turn("/goal clear");
    assert.equal(fix.calls.filter((c) => c.type === "goal").at(-1)?.op, "drop");

    yield* Queue.offer(fix.events, {
      type: "goal_updated",
      goal: { id: "g-2", objective: "Synced", status: "active" },
    });
    const synced = yield* h.awaitEventOf(
      "provider_thread.updated",
      (e) => e.providerThread.goal?.objective === "Synced",
    );
    assert.equal(synced.providerThread.goal?.objective, "Synced");
  }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect("publishes todo_list even when tool_execution_end omits toolName", () =>
  Effect.gen(function* () {
    const fix = yield* scenario("wait")();
    const h = yield* Harness.open(fix.adapter, { model: "default" });
    const turn = yield* (yield* h.ensureThread()).startTurn("track todos");
    yield* fix.awaitTurnStarted;
    yield* Queue.offer(fix.events, {
      type: "tool_execution_start",
      toolCallId: "t-todo",
      toolName: "todo_write",
      args: {},
    });
    yield* Queue.offer(fix.events, {
      type: "tool_execution_end",
      toolCallId: "t-todo",
      result: {
        details: {
          phases: [{ name: "Build", tasks: [{ content: "Compile", status: "completed" }] }],
        },
      },
    });
    const todoEvent = yield* h.awaitEventOf("plan.updated");
    assert.equal(todoEvent.plan.kind, "todo_list");
    assert.equal(todoEvent.plan.status, "completed");
    assert.isEmpty(
      h.eventsOf("turn_item.updated").filter((e) => e.turnItem.type === "dynamic_tool"),
    );
    yield* turn.interrupt();
    yield* turn.awaitTerminal();
  }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect(
  "streams subagent_event, backfills transcript without duplicating prompt, steers, and reads snapshot",
  () =>
    Effect.gen(function* () {
      const fix = yield* scenario("background", {
        subagentMessages: [
          { role: "user", content: [{ type: "text", text: "Check logs" }] },
          { role: "assistant", content: [{ type: "text", text: "Backfilled answer" }] },
        ],
      })();
      const h = yield* Harness.open(fix.adapter, { model: "default" });
      const turn = yield* (yield* h.ensureThread()).startTurn("delegate");
      yield* fix.awaitTurnStarted;
      yield* Queue.offer(fix.events, {
        type: "subagent_lifecycle",
        payload: {
          index: 0,
          id: "sub-a",
          agent: "scout",
          agentSource: "bundled",
          description: "Check logs",
          status: "started",
        },
      });
      const created = yield* h.awaitEventOf("app_thread.created");
      const childPtId = created.appThread.activeProviderThreadId!;
      const childPt = (yield* h.awaitEventOf(
        "provider_thread.updated",
        (e) => e.providerThread.id === childPtId,
      )).providerThread;
      const childTurnId = (yield* h.awaitEventOf(
        "provider_turn.updated",
        (e) => e.providerTurn.providerThreadId === childPtId,
      )).providerTurn.id;

      yield* h.session.steerTurn({
        threadId: created.appThread.id,
        runId: RunId.make("run:sub-steer-1"),
        providerThread: childPt,
        providerTurnId: childTurnId,
        message: Harness.turnMessage("focus on errors"),
      });
      assert.equal(fix.calls.find((c) => c.type === "steer_subagent")?.subagentId, "sub-a");

      const snap = yield* h.session.readThreadSnapshot({ providerThread: childPt });
      assert.lengthOf(snap.messages, 2);
      assert.equal(snap.messages[1]?.text, "Backfilled answer");

      yield* Queue.offer(fix.events, {
        type: "subagent_lifecycle",
        payload: {
          index: 0,
          id: "sub-a",
          agent: "scout",
          agentSource: "bundled",
          status: "completed",
        },
      });
      yield* Queue.offer(fix.events, { type: "session_settled" });
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
      const childMsgs = h
        .eventsOf("message.updated")
        .filter((e) => e.message.threadId === created.appThread.id);
      assert.equal(childMsgs.filter((m) => m.message.text === "Check logs").length, 1);
      assert.isEmpty(childMsgs.filter((m) => m.message.text === "focus on errors"));
      assert.isTrue(childMsgs.some((m) => m.message.text === "Backfilled answer"));
    }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect("deletes matching project session transcript and artifacts directory only", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const cwd = path.join(home, "project");
    const dir = path.join(home, ".omp", "agent", "sessions", "-project");
    yield* fs.makeDirectory(cwd);
    yield* fs.makeDirectory(path.join(dir, "2026_del-1"), { recursive: true });
    const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
    const targetFile = path.join(dir, "2026_del-1.jsonl");
    const otherFile = path.join(dir, "2026_keep-1.jsonl");
    yield* fs.writeFileString(
      targetFile,
      (yield* encode({ type: "session", id: "del-1", cwd })) + "\n{}",
    );
    yield* fs.writeFileString(path.join(dir, "2026_del-1", "note.txt"), "artifact");
    yield* fs.writeFileString(
      otherFile,
      (yield* encode({ type: "session", id: "keep-1", cwd })) + "\n{}",
    );
    const sessions = yield* makeOmpSessions({ HOME: home, USERPROFILE: home });
    const listed = yield* sessions.listSessions({ cwd });
    assert.isTrue(listed.canDelete);
    yield* sessions.deleteSession({ cwd, sessionId: "del-1" });
    assert.isFalse(yield* fs.exists(targetFile));
    assert.isFalse(yield* fs.exists(path.join(dir, "2026_del-1")));
    assert.isTrue(yield* fs.exists(otherFile));
    const missing = yield* Effect.exit(sessions.deleteSession({ cwd, sessionId: "missing-id" }));
    assert.isTrue(missing._tag === "Failure");
  }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect("deleteSession refuses dot-stem filenames and symlinked artifact directories", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const cwd = path.join(home, "project");
    const sessionsRoot = path.join(home, ".omp", "agent", "sessions");
    const dir = path.join(sessionsRoot, "-project");
    const siblingProject = path.join(sessionsRoot, "-other");
    const outsideTarget = path.join(home, "keep-me");
    yield* fs.makeDirectory(cwd);
    yield* fs.makeDirectory(dir, { recursive: true });
    yield* fs.makeDirectory(siblingProject, { recursive: true });
    yield* fs.makeDirectory(outsideTarget, { recursive: true });
    const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
    const dotDotDot = path.join(dir, "...jsonl");
    const symlinkSession = path.join(dir, "sym-1.jsonl");
    yield* fs.writeFileString(
      dotDotDot,
      (yield* encode({ type: "session", id: "dot-3", cwd })) + "\n{}",
    );
    yield* fs.writeFileString(
      symlinkSession,
      (yield* encode({ type: "session", id: "sym-1", cwd })) + "\n{}",
    );
    yield* fs.symlink(outsideTarget, path.join(dir, "sym-1"));
    yield* fs.writeFileString(path.join(siblingProject, "keep.jsonl"), "{}");
    yield* fs.writeFileString(path.join(outsideTarget, "keep.txt"), "safe");

    const sessions = yield* makeOmpSessions({ HOME: home, USERPROFILE: home });
    yield* sessions.deleteSession({ cwd, sessionId: "dot-3" });
    yield* sessions.deleteSession({ cwd, sessionId: "sym-1" });
    assert.isTrue(yield* fs.exists(siblingProject));
    assert.isTrue(yield* fs.exists(path.join(siblingProject, "keep.jsonl")));
    assert.isTrue(yield* fs.exists(path.join(outsideTarget, "keep.txt")));
  }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect(
  "emits live running tokenUsage and runs prepareCompaction concurrently with an active turn",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const sessionFile = path.join(dir, "2026-12-27_first.jsonl");
      const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
      const cmpLine = yield* encode({ type: "compaction", id: "cmp-live", parentId: "m2" });
      yield* fs.writeFileString(
        sessionFile,
        [
          yield* encode({ type: "session", id: "first", cwd: dir }),
          yield* encode({ type: "message", id: "m1", parentId: null, message: { role: "user" } }),
          yield* encode({
            type: "message",
            id: "m2",
            parentId: "m1",
            message: { role: "assistant", stopReason: "stop" },
          }),
        ].join("\n") + "\n",
      );
      const fix = yield* scenario("wait", {
        onGetState: () =>
          Effect.succeed({
            sessionId: "first",
            sessionFile,
            autoCompactionEnabled: true,
            contextUsage: { tokens: 120_000, contextWindow: 200_000 },
            model: { provider: "openai", id: "gpt-5" },
          }),
        onBackgroundConnect: (args) =>
          Effect.gen(function* () {
            const workerEvents = yield* Queue.unbounded<Frame, OmpRpcError>();
            return {
              events: workerEvents,
              terminate: Effect.void,
              send: () => Effect.void,
              request: Effect.fnUntraced(function* (frame: Frame) {
                if (frame.type === "compact") {
                  const copyPath = args[args.indexOf("--session") + 1]!;
                  const prev = yield* fs
                    .readFileString(copyPath)
                    .pipe(
                      Effect.mapError((cause) => new OmpRpcError({ operation: "read", cause })),
                    );
                  yield* fs
                    .writeFileString(copyPath, `${prev}${cmpLine}\n`)
                    .pipe(
                      Effect.mapError((cause) => new OmpRpcError({ operation: "write", cause })),
                    );
                  return { tokensBefore: 120_000 };
                }
                return { contextUsage: { tokens: 12_000 } };
              }),
            };
          }),
      })();
      const h = yield* Harness.open(fix.adapter, {
        model: "default",
        cwd: dir,
        backgroundCompaction: Effect.succeed(true),
      });
      const liveThread = yield* h.ensureThread();
      const turn = yield* liveThread.startTurn("work");
      yield* fix.awaitTurnStarted;
      yield* Queue.offer(fix.events, {
        type: "message_end",
        messageId: "live-1",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "progress" }],
          stopReason: "stop",
          usage: { input: 100_000, cacheRead: 20_000, output: 1_000, totalTokens: 121_000 },
        },
      });
      const liveUsage = yield* h.awaitEventOf(
        "provider_turn.updated",
        (e) =>
          e.providerTurn.status === "running" && e.providerTurn.tokenUsage?.usedTokens === 121_000,
      );
      assert.equal(liveUsage.providerTurn.tokenUsage?.autoCompactThreshold, 200_000 - 16_384);
      const prepared = yield* Effect.scoped(
        h.session.prepareCompaction!({
          providerThread: liveThread.currentProviderThread(),
          modelSelection: {
            instanceId: ProviderInstanceId.make("ohMyPi-contract"),
            model: "default",
          },
        }),
      );
      assert.isNotNull(prepared);
      assert.equal(prepared?.afterTokenCount, 12_000);
      yield* turn.interrupt();
      assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
    }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect(
  "handles session_settled race on resumeTurn and skips fallback prompt after interrupt",
  () =>
    Effect.gen(function* () {
      const releaseState = yield* Deferred.make<void>();
      const stateEntered = yield* Deferred.make<void>();
      let inResumeTurn = false;
      let blockedOnce = false;
      const fix1 = yield* scenario("complete", {
        onGetState: () =>
          Effect.gen(function* () {
            if (inResumeTurn && !blockedOnce) {
              blockedOnce = true;
              yield* Deferred.succeed(stateEntered, undefined);
              yield* Deferred.await(releaseState);
              return { sessionId: "first", isSettled: false, autoCompactionEnabled: true };
            }
            return { sessionId: "first", isSettled: true, autoCompactionEnabled: true };
          }),
      })();
      const h1 = yield* Harness.open(fix1.adapter, { model: "default", cwd: "/tmp" });
      const t1 = yield* h1.ensureThread();
      yield* t1.turn("start");
      inResumeTurn = true;
      yield* h1.session.resumeTurn!({
        appThread: Harness.appThread({
          threadId: h1.defaultThreadId,
          modelSelection: {
            instanceId: ProviderInstanceId.make("ohMyPi-contract"),
            model: "default",
          },
          now: DateTime.makeUnsafe(1_000),
        }),
        threadId: h1.defaultThreadId,
        runId: RunId.make("run:resume-race"),
        runOrdinal: 2,
        providerTurnOrdinal: 2,
        attemptId: RunAttemptId.make("attempt:resume-race"),
        rootNodeId: NodeId.make("node:resume-race"),
        providerThread: t1.currentProviderThread(),
        modelSelection: {
          instanceId: ProviderInstanceId.make("ohMyPi-contract"),
          model: "default",
        },
        runtimePolicy: {
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: "/tmp",
        },
        messageId: Harness.turnMessage("").messageId,
      });
      yield* fix1.awaitTurnStarted;
      yield* Queue.offer(fix1.events, { type: "agent_end" });
      yield* Deferred.await(stateEntered);
      yield* Queue.offer(fix1.events, { type: "session_settled" });
      yield* Deferred.succeed(releaseState, undefined);
      const raceTerm = yield* h1.awaitEventOf("turn.terminal", (e) => e.runOrdinal === 2);
      assert.equal(raceTerm.status, "completed");

      const resumeGate = yield* Deferred.make<void>();
      const resumeSent = yield* Deferred.make<void>();
      const fix2 = yield* scenario("complete", {
        onResume: () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(resumeSent, undefined);
            yield* Deferred.await(resumeGate);
            return yield* new OmpRpcError({
              operation: "resume",
              rejected: true,
              detail: "Unknown command",
            });
          }),
      })();
      const h2 = yield* Harness.open(fix2.adapter, { model: "default", cwd: "/tmp" });
      const t2 = yield* h2.ensureThread();
      yield* t2.turn("start");
      const promptsBefore = fix2.calls.filter((c) => c.type === "prompt").length;
      yield* h2.session.resumeTurn!({
        appThread: Harness.appThread({
          threadId: h2.defaultThreadId,
          modelSelection: {
            instanceId: ProviderInstanceId.make("ohMyPi-contract"),
            model: "default",
          },
          now: DateTime.makeUnsafe(1_000),
        }),
        threadId: h2.defaultThreadId,
        runId: RunId.make("run:resume-stop"),
        runOrdinal: 2,
        providerTurnOrdinal: 2,
        attemptId: RunAttemptId.make("attempt:resume-stop"),
        rootNodeId: NodeId.make("node:resume-stop"),
        providerThread: t2.currentProviderThread(),
        modelSelection: {
          instanceId: ProviderInstanceId.make("ohMyPi-contract"),
          model: "default",
        },
        runtimePolicy: {
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: "/tmp",
        },
        messageId: Harness.turnMessage("").messageId,
      });
      yield* Deferred.await(resumeSent);
      const resumeTurnEntity = yield* h2.awaitEventOf(
        "provider_turn.updated",
        (e) => e.providerTurn.ordinal === 2,
      );
      yield* h2.session.interruptTurn({
        providerThread: t2.currentProviderThread(),
        providerTurnId: resumeTurnEntity.providerTurn.id,
      });
      yield* Deferred.succeed(resumeGate, undefined);
      const stopTerm = yield* h2.awaitEventOf("turn.terminal", (e) => e.runOrdinal === 2);
      assert.equal(stopTerm.status, "interrupted");
      assert.equal(fix2.calls.filter((c) => c.type === "prompt").length, promptsBefore);
    }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect(
  "forks rollback across compaction entries and invalidates on cross-session lookup failure",
  () =>
    Effect.gen(function* () {
      const fix1 = yield* scenario("complete", {
        entries: [
          { type: "message", id: "m1", parentId: null, message: { role: "assistant" } },
          { type: "compaction", id: "cmp-1", parentId: "m1" },
        ],
        leafId: "cmp-1",
      })();
      const h1 = yield* Harness.open(fix1.adapter, { model: "default", cwd: "/tmp" });
      const t1 = yield* h1.ensureThread();
      yield* t1.turn("one");
      const turnOne = h1.providerTurns().at(-1)!;
      yield* h1.session.rollbackThread({
        providerThread: t1.currentProviderThread(),
        target: {
          type: "provider_turn",
          checkpointId: CheckpointId.make("cp-cmp"),
          appRunOrdinal: 1,
          providerTurn: {
            ...turnOne,
            nativeTurnRef: { driver: OMP_PROVIDER, nativeId: "m1", strength: "strong" },
            nativeThreadRef: { driver: OMP_PROVIDER, nativeId: "first", strength: "strong" },
          },
        },
        providerThreadTurns: [turnOne],
      });
      assert.equal(fix1.calls.find((c) => c.type === "fork")?.entryId, "m1");

      const fix2 = yield* scenario("complete", {
        onGetEntries: (sid) =>
          Effect.succeed(
            sid === "other-session"
              ? { entries: [], leafId: undefined }
              : { entries: [{ type: "message", id: "curr", parentId: null }], leafId: "curr" },
          ),
      })();
      const h2 = yield* Harness.open(fix2.adapter, { model: "default", cwd: "/tmp" });
      const t2 = yield* h2.ensureThread();
      yield* t2.turn("one");
      const turnTwo = h2.providerTurns().at(-1)!;
      const failExit = yield* Effect.exit(
        h2.session.rollbackThread({
          providerThread: t2.currentProviderThread(),
          target: {
            type: "provider_turn",
            checkpointId: CheckpointId.make("cp-miss"),
            appRunOrdinal: 1,
            providerTurn: {
              ...turnTwo,
              nativeTurnRef: { driver: OMP_PROVIDER, nativeId: "missing", strength: "strong" },
              nativeThreadRef: {
                driver: OMP_PROVIDER,
                nativeId: "other-session",
                strength: "strong",
              },
            },
          },
          providerThreadTurns: [turnTwo],
        }),
      );
      assert.isTrue(failExit._tag === "Failure");
      const afterExit = yield* Effect.exit(
        h2.session.ensureThread({
          threadId: h2.defaultThreadId,
          modelSelection: {
            instanceId: ProviderInstanceId.make("ohMyPi-contract"),
            model: "default",
          },
          runtimePolicy: {
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: "/tmp",
          },
        }),
      );
      assert.isTrue(afterExit._tag === "Failure");
    }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect(
  "pairs background_work.updated pending true/false across multi-cycle resumeTurn agent_end",
  () =>
    Effect.gen(function* () {
      let agentEndChecks = 0;
      let inResume = false;
      const firstUnsettled = yield* Deferred.make<void>();
      const fix = yield* scenario("complete", {
        onGetState: () =>
          Effect.gen(function* () {
            if (inResume) {
              agentEndChecks++;
              if (agentEndChecks === 1) {
                yield* Deferred.succeed(firstUnsettled, undefined);
                return { sessionId: "first", isSettled: false, autoCompactionEnabled: true };
              }
            }
            return { sessionId: "first", isSettled: true, autoCompactionEnabled: true };
          }),
      })();
      const h = yield* Harness.open(fix.adapter, { model: "default", cwd: "/tmp" });
      const t = yield* h.ensureThread();
      yield* t.turn("start");
      inResume = true;
      yield* h.session.resumeTurn!({
        appThread: Harness.appThread({
          threadId: h.defaultThreadId,
          modelSelection: {
            instanceId: ProviderInstanceId.make("ohMyPi-contract"),
            model: "default",
          },
          now: DateTime.makeUnsafe(1_000),
        }),
        threadId: h.defaultThreadId,
        runId: RunId.make("run:resume-multi"),
        runOrdinal: 2,
        providerTurnOrdinal: 2,
        attemptId: RunAttemptId.make("attempt:resume-multi"),
        rootNodeId: NodeId.make("node:resume-multi"),
        providerThread: t.currentProviderThread(),
        modelSelection: {
          instanceId: ProviderInstanceId.make("ohMyPi-contract"),
          model: "default",
        },
        runtimePolicy: {
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: "/tmp",
        },
        messageId: Harness.turnMessage("").messageId,
      });
      yield* fix.awaitTurnStarted;
      yield* Queue.offer(fix.events, { type: "agent_end" });
      yield* Deferred.await(firstUnsettled);
      const pendingTrue = yield* h.awaitEventOf(
        "background_work.updated",
        (e) => e.pending === true,
      );
      assert.isTrue(pendingTrue.pending);
      assert.isTrue(yield* h.session.hasPendingBackgroundWork!);

      yield* Queue.offer(fix.events, { type: "agent_start" });
      yield* Queue.offer(fix.events, { type: "agent_end" });
      const term = yield* h.awaitEventOf("turn.terminal", (e) => e.runOrdinal === 2);
      assert.equal(term.status, "completed");
      const bgEvents = h.eventsOf("background_work.updated").map((e) => e.pending);
      assert.deepEqual(bgEvents, [true, false]);
      assert.isFalse(yield* h.session.hasPendingBackgroundWork!);
    }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect("invalidates cached contextWindow when applyModelSelection switches models", () =>
  Effect.gen(function* () {
    const fix = yield* scenario("wait", {
      windows: new Map([["openai/gpt-5-large", 1_000_000]]),
      onGetState: () =>
        Effect.succeed({
          sessionId: "first",
          autoCompactionEnabled: true,
          contextUsage: { tokens: 50_000, contextWindow: 128_000 },
          model: { provider: "openai", id: "gpt-5-small" },
        }),
    })();
    const h = yield* Harness.open(fix.adapter, {
      model: "default",
      backgroundCompaction: Effect.succeed(true),
    });
    const t = yield* h.ensureThread();
    assert.equal(yield* h.session.compactionThreshold!("first"), 128_000 - 16_384);

    yield* h.session.applyModelSelection!({
      providerThread: t.currentProviderThread(),
      modelSelection: {
        instanceId: ProviderInstanceId.make("ohMyPi-contract"),
        model: "openai/gpt-5-large",
      },
    });
    assert.equal(yield* h.session.compactionThreshold!("first"), 1_000_000 - 16_384);

    const turn = yield* t.startTurn("after switch", {
      modelSelection: {
        instanceId: ProviderInstanceId.make("ohMyPi-contract"),
        model: "openai/gpt-5-large",
      },
    });
    yield* fix.awaitTurnStarted;
    yield* Queue.offer(fix.events, {
      type: "message_end",
      messageId: "switch-1",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
        stopReason: "stop",
        usage: { input: 60_000, output: 1_000, totalTokens: 61_000 },
      },
    });
    const live = yield* h.awaitEventOf(
      "provider_turn.updated",
      (e) =>
        e.providerTurn.status === "running" && e.providerTurn.tokenUsage?.usedTokens === 61_000,
    );
    assert.equal(live.providerTurn.tokenUsage?.maxTokens, 1_000_000);
    assert.equal(live.providerTurn.tokenUsage?.autoCompactThreshold, 1_000_000 - 16_384);
    yield* turn.interrupt();
    assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
  }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect(
  "passes hybrid native-subagent and delegate_task instructions when T3 MCP is configured",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("omp-hybrid-orchestration");
      const { adapter, launches } = yield* scenario("complete")();
      yield* (yield* McpProviderSessions).set({
        threadId,
        environmentId: EnvironmentId.make("local"),
        providerInstanceId: adapter.instanceId,
        providerSessionId: "local",
        endpoint: "http://127.0.0.1:42001/t3",
        authorizationHeader: "Bearer host",
        browserToolsAvailable: false,
        tools: {
          servers: [],
          fingerprint: "empty",
          disabledSkills: [],
        },
      });
      const h = yield* Harness.open(adapter, { threadId, model: "default" });
      yield* h.ensureThread();
      const args = launches[0] ?? [];
      const promptFlagIndex = args.indexOf("--append-system-prompt");
      assert.isAtLeast(promptFlagIndex, 0);
      const systemPrompt = args[promptFlagIndex + 1] ?? "";
      assert.include(systemPrompt, "use your native tool for a child on your provider");
      assert.include(systemPrompt, "Your native subagent tool is `task`.");
      assert.include(systemPrompt, "Use `delegate_task` for background work.");
    }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, mockMcpFetch),
      Effect.provide(Harness.testLayer()),
    ),
);

function makeControlledSteerFixture(options?: {
  readonly failSteer?: (frame: Frame) => boolean;
  readonly predictPrompt?: (frame: Frame) => Effect.Effect<unknown, OmpRpcError>;
}) {
  return Effect.gen(function* () {
    const events = yield* Queue.unbounded<Frame, OmpRpcError>();
    const started = yield* Deferred.make<void>();
    const sentPrompts: Array<Frame> = [];
    const seenContexts: Array<string> = [];
    const rpc: OmpRpc = {
      events,
      terminate: Queue.fail(events, new OmpRpcError({ operation: "exit" })).pipe(Effect.asVoid),
      send: () => Effect.void,
      request: Effect.fn("ControlledSteerFixture.request")(function* (
        frame: Frame,
        _timeout?: number,
        enqueued?: Effect.Effect<void>,
      ) {
        if (frame.type === "prompt") {
          sentPrompts.push(frame);
          if (frame.streamingBehavior === "steer" && options?.failSteer?.(frame)) {
            return yield* new OmpRpcError({ operation: "prompt", rejected: true, detail: "busy" });
          }
          if (typeof frame.message === "string") seenContexts.push(frame.message);
        }
        if (enqueued) yield* enqueued;
        if (frame.type === "get_state") return { sessionId: "steer-controlled" };
        if (frame.type === "predict_prompt") {
          if (options?.predictPrompt) return yield* options.predictPrompt(frame);
          return { suggestions: [] };
        }
        if (frame.type === "prompt" && !frame.streamingBehavior) {
          yield* Deferred.succeed(started, undefined);
        }
        return {};
      }),
    };
    const adapter = yield* makeOmpRpcAdapter({
      instanceId: ProviderInstanceId.make("ohMyPi-contract"),
      settings,
      environment: {},
      windows: new Map(),
      catalogs: new Map(),
      connect: () => Effect.succeed(rpc),
    });
    return {
      adapter,
      events,
      awaitStarted: Deferred.await(started),
      sentPrompts,
      seenContexts,
      mainId: () => sentPrompts.find((frame) => !frame.streamingBehavior)?.id,
      steerIds: () => sentPrompts.filter((frame) => frame.streamingBehavior === "steer"),
    };
  });
}

it.effect("accepts steers carrying modelSelection and exposes steer receipt capabilities", () =>
  Effect.gen(function* () {
    assert.isTrue(capabilities.turns.activeSteeringDuringCompaction);
    const fix = yield* makeControlledSteerFixture();
    const h = yield* Harness.open(fix.adapter, { model: "default" });
    assert.isTrue(h.session.reportsSteerAcceptance);
    const turn = yield* (yield* h.ensureThread()).startTurn("main");
    yield* fix.awaitStarted;

    const firstId = yield* turn.steer("same model", {
      modelSelection: { instanceId: fix.adapter.instanceId, model: "default" },
    });
    const secondId = yield* turn.steer("next model", {
      modelSelection: { instanceId: fix.adapter.instanceId, model: "openai/gpt-5" },
    });
    const steers = fix.steerIds();
    assert.lengthOf(steers, 2);
    assert.equal(steers[0]?.message, "same model");
    assert.equal(steers[1]?.message, "next model");

    yield* Queue.offer(fix.events, {
      type: "prompt_result",
      id: fix.mainId(),
      status: "completed",
      sessionSettled: true,
    });
    for (const frame of steers) {
      yield* Queue.offer(fix.events, {
        type: "prompt_result",
        id: frame.id,
        status: "completed",
        sessionSettled: true,
      });
    }
    assert.equal((yield* turn.awaitTerminal()).status, "completed");
    const updates = h.eventsOf("steer.updated");
    assert.deepEqual(
      updates.filter((e) => e.messageId === firstId).map((e) => e.status),
      ["pending", "completed"],
    );
    assert.deepEqual(
      updates.filter((e) => e.messageId === secondId).map((e) => e.status),
      ["pending", "completed"],
    );
  }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect(
  "emits atPromptStart receipt on steering message_start, flushes streamed text, ignores agent steering, and resolves FIFO",
  () =>
    Effect.gen(function* () {
      const fix = yield* makeControlledSteerFixture();
      const h = yield* Harness.open(fix.adapter, { model: "default" });
      const turn = yield* (yield* h.ensureThread()).startTurn("main");
      yield* fix.awaitStarted;

      const steer1 = yield* turn.steer("first steer");
      const steer2 = yield* turn.steer("second steer");

      yield* Queue.offer(fix.events, {
        type: "message_update",
        messageId: "assistant-1",
        message: { role: "assistant", content: [] },
        assistantMessageEvent: { type: "text_delta", delta: "Working on it" },
      });
      yield* h.awaitEventOf(
        "turn_item.updated",
        (e) => e.turnItem.type === "assistant_message" && e.turnItem.streaming === true,
      );

      // Internal OMP steering with agent attribution and unmatched text must not consume user steers.
      yield* Queue.offer(fix.events, {
        type: "message_start",
        message: {
          role: "user",
          steering: true,
          attribution: "agent",
          content: [{ type: "text", text: "internal notice" }],
        },
      });
      // Expanded/transformed user text falls back to FIFO order.
      yield* Queue.offer(fix.events, {
        type: "message_start",
        message: {
          role: "user",
          steering: true,
          attribution: "user",
          content: [{ type: "text", text: "expanded first steer" }],
        },
      });
      const firstReceipt = yield* h.awaitEventOf(
        "steer.updated",
        (e) => e.messageId === steer1 && e.status === "completed",
      );
      assert.isTrue(firstReceipt.atPromptStart);

      const allEvents = h.events();
      const flushedIndex = allEvents.findIndex(
        (e) =>
          e.type === "turn_item.updated" &&
          e.turnItem.type === "assistant_message" &&
          e.turnItem.streaming === false,
      );
      const receiptIndex = allEvents.findIndex(
        (e) => e.type === "steer.updated" && e.messageId === steer1 && e.status === "completed",
      );
      assert.isAtLeast(flushedIndex, 0);
      assert.isBelow(flushedIndex, receiptIndex);

      // Second steer completes via matching content text, and later prompt_result must not duplicate completed.
      yield* Queue.offer(fix.events, {
        type: "message_start",
        message: {
          role: "user",
          steering: true,
          attribution: "user",
          content: [{ type: "text", text: "second steer" }],
        },
      });
      yield* h.awaitEventOf(
        "steer.updated",
        (e) => e.messageId === steer2 && e.status === "completed",
      );
      yield* Queue.offer(fix.events, {
        type: "prompt_result",
        id: fix.mainId(),
        status: "completed",
        sessionSettled: true,
      });
      for (const frame of fix.steerIds()) {
        yield* Queue.offer(fix.events, {
          type: "prompt_result",
          id: frame.id,
          status: "completed",
          sessionSettled: true,
        });
      }
      assert.equal((yield* turn.awaitTerminal()).status, "completed");

      const s1 = h.eventsOf("steer.updated").filter((e) => e.messageId === steer1);
      const s2 = h.eventsOf("steer.updated").filter((e) => e.messageId === steer2);
      assert.deepEqual(
        s1.map((e) => [e.status, e.atPromptStart]),
        [
          ["pending", undefined],
          ["completed", true],
        ],
      );
      assert.deepEqual(
        s2.map((e) => [e.status, e.atPromptStart]),
        [
          ["pending", undefined],
          ["completed", true],
        ],
      );
    }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect(
  "leaves unread steers pending without updating lastSteer or delivered context, and maps RPC send failures",
  () =>
    Effect.gen(function* () {
      let predictCalls = 0;
      const fix = yield* makeControlledSteerFixture({
        predictPrompt: () => {
          predictCalls++;
          return Effect.succeed({ suggestions: ["After initial"] });
        },
      });
      const h = yield* Harness.open(fix.adapter, {
        model: "default",
        promptSuggestions: Effect.succeed(true),
      });
      const thread = yield* h.ensureThread();
      const turn = yield* thread.startTurn("initial prompt");
      yield* fix.awaitStarted;

      // Use a slash command so prompt suggestions would be suppressed if the unread steer overwrote lastSteer.
      const droppedId = yield* turn.steer("/help", {
        appContext: [{ key: "note", text: "carry me" }],
      });
      const droppedFrame = fix.steerIds()[0]!;
      yield* Queue.offer(fix.events, {
        type: "prompt_result",
        id: droppedFrame.id,
        status: "aborted",
        sessionSettled: true,
      });
      yield* Queue.offer(fix.events, {
        type: "message_end",
        messageId: "m-initial",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Initial reply" }],
          stopReason: "stop",
        },
      });
      yield* Queue.offer(fix.events, {
        type: "prompt_result",
        id: fix.mainId(),
        status: "completed",
        sessionSettled: true,
      });
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
      assert.deepEqual(
        h
          .eventsOf("steer.updated")
          .filter((e) => e.messageId === droppedId)
          .map((e) => e.status),
        ["pending"],
      );
      assert.equal((yield* h.awaitEventOf("prompt_suggestion.updated")).text, "After initial");
      assert.equal(predictCalls, 1);

      // Context attached to the unread steer was not marked delivered, so the next turn receives it.
      const nextTurn = yield* thread.startTurn("next prompt", {
        appContext: [{ key: "note", text: "carry me" }],
      });
      const nextMain = fix.sentPrompts.at(-1)!;
      assert.include(String(nextMain.message), "<external_note>carry me</external_note>");
      yield* Queue.offer(fix.events, {
        type: "prompt_result",
        id: nextMain.id,
        status: "completed",
        sessionSettled: true,
      });
      assert.equal((yield* nextTurn.awaitTerminal()).status, "completed");

      // A turn ending with an unacknowledged steer still leaves it pending (no cancelled event).
      const orphanFix = yield* makeControlledSteerFixture();
      const orphanH = yield* Harness.open(orphanFix.adapter, { model: "default" });
      const orphanTurn = yield* (yield* orphanH.ensureThread()).startTurn("main");
      yield* orphanFix.awaitStarted;
      const orphanId = yield* orphanTurn.steer("never acked");
      yield* orphanTurn.interrupt();
      yield* Queue.offer(orphanFix.events, {
        type: "prompt_result",
        id: orphanFix.mainId(),
        status: "aborted",
        sessionSettled: true,
      });
      yield* Queue.offer(orphanFix.events, {
        type: "prompt_result",
        id: orphanFix.steerIds()[0]!.id,
        status: "aborted",
        sessionSettled: true,
      });
      assert.equal((yield* orphanTurn.awaitTerminal()).status, "interrupted");
      assert.deepEqual(
        orphanH
          .eventsOf("steer.updated")
          .filter((e) => e.messageId === orphanId)
          .map((e) => e.status),
        ["pending"],
      );

      // RPC send failure emits `completed` for normal steers and `cancelled` when requeuedIfUnread is true,
      // and does not block finish(turn) once turn.result arrives.
      const failFix = yield* makeControlledSteerFixture({ failSteer: () => true });
      const failH = yield* Harness.open(failFix.adapter, { model: "default" });
      const failTurn = yield* (yield* failH.ensureThread()).startTurn("main");
      yield* failFix.awaitStarted;

      const normalExit = yield* Effect.exit(
        failTurn.steer("normal fail", { messageId: "m-normal-fail" as never }),
      );
      assert.isTrue(normalExit._tag === "Failure");
      const requeueExit = yield* Effect.exit(
        failTurn.steer("requeue fail", {
          messageId: "m-requeue-fail" as never,
          requeuedIfUnread: true,
        }),
      );
      assert.isTrue(requeueExit._tag === "Failure");

      yield* Queue.offer(failFix.events, {
        type: "prompt_result",
        id: failFix.mainId(),
        status: "completed",
        sessionSettled: true,
      });
      assert.equal((yield* failTurn.awaitTerminal()).status, "completed");
      assert.deepEqual(
        failH
          .eventsOf("steer.updated")
          .filter((e) => String(e.messageId) === "m-normal-fail")
          .map((e) => e.status),
        ["pending", "completed"],
      );
      assert.deepEqual(
        failH
          .eventsOf("steer.updated")
          .filter((e) => String(e.messageId) === "m-requeue-fail")
          .map((e) => e.status),
        ["pending", "cancelled"],
      );
    }).pipe(Effect.provide(Harness.testLayer())),
);

it.effect("does not overwrite lastSteer with delegatedCompletion steers", () =>
  Effect.gen(function* () {
    const predictCalls: Array<Frame> = [];
    const fix = yield* makeControlledSteerFixture({
      predictPrompt: (frame) => {
        predictCalls.push(frame);
        return Effect.succeed({ suggestions: ["After user prompt"] });
      },
    });
    const h = yield* Harness.open(fix.adapter, {
      model: "default",
      promptSuggestions: Effect.succeed(true),
    });
    const thread = yield* h.ensureThread();
    const turn = yield* thread.startTurn("real user prompt");
    yield* fix.awaitStarted;

    const providerTurnId = (yield* h.awaitEventOf("provider_turn.updated")).providerTurn.id;
    yield* h.session.steerTurn({
      threadId: h.defaultThreadId,
      runId: turn.runId,
      providerThread: thread.currentProviderThread(),
      providerTurnId,
      message: {
        ...Harness.turnMessage("/help"),
        createdBy: "agent",
        creationSource: "server",
        delegatedCompletion: { parentRunId: turn.runId, generation: 1, taskIds: [] },
      },
    });
    yield* Queue.offer(fix.events, {
      type: "message_end",
      messageId: "m-delegated",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Done." }],
        stopReason: "stop",
      },
    });
    yield* Queue.offer(fix.events, {
      type: "prompt_result",
      id: fix.mainId(),
      status: "completed",
      sessionSettled: true,
    });
    yield* Queue.offer(fix.events, {
      type: "prompt_result",
      id: fix.steerIds()[0]!.id,
      status: "completed",
      sessionSettled: true,
    });
    assert.equal((yield* turn.awaitTerminal()).status, "completed");
    assert.equal((yield* h.awaitEventOf("prompt_suggestion.updated")).text, "After user prompt");
    assert.lengthOf(predictCalls, 1);
  }).pipe(Effect.provide(Harness.testLayer())),
);
