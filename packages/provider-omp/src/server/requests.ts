import type {
  OrchestrationV2ExecutionNode,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { IdAllocatorV2 } from "@t3tools/provider-core/server/IdAllocator";
import * as Adapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { approvalToolName, parseOmpDialog, type OmpDialog } from "./dialogs.ts";
import { permitsToolOnce } from "./common.ts";
import type { OmpPlanning } from "./planning.ts";
import type { Frame, OmpRpc } from "./rpc.ts";
import { reference, type OmpTurn } from "./rpcEvents.ts";
import { OMP_PROVIDER as driver } from "./status.ts";

const MAX_PLAN_FILE_BYTES = 512 * 1024;

function readSafePlanFile(
  rawPath: string,
  options: {
    readonly fs?: FileSystem.FileSystem | undefined;
    readonly path?: Path.Path | undefined;
    readonly cwd?: string | undefined;
    readonly allowedRoots?: ReadonlyArray<string> | undefined;
  },
): Effect.Effect<string | undefined> {
  const { fs, path, cwd, allowedRoots } = options;
  if (!fs || !path || !cwd || !allowedRoots || allowedRoots.length === 0) {
    return Effect.undefined;
  }
  return Effect.gen(function* () {
    const candidate = path.isAbsolute(rawPath) ? rawPath : path.resolve(cwd, rawPath);
    const realCandidate = yield* fs.realPath(candidate);
    let allowed = false;
    for (const root of allowedRoots) {
      const realRoot = yield* fs.realPath(root).pipe(Effect.orElseSucceed(() => undefined));
      if (realRoot === undefined) continue;
      const rel = path.relative(realRoot, realCandidate);
      if (rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)) {
        allowed = true;
        break;
      }
    }
    if (!allowed) return undefined;
    const info = yield* fs.stat(realCandidate);
    if (info.type !== "File") return undefined;
    return yield* fs
      .stream(realCandidate, { bytesToRead: MAX_PLAN_FILE_BYTES, chunkSize: 16_384 })
      .pipe(Stream.decodeText(), Stream.mkString);
  }).pipe(Effect.orElseSucceed(() => undefined));
}

interface Pending {
  id: string;
  dialog: OmpDialog;
  request: OrchestrationV2RuntimeRequest;
  node: OrchestrationV2ExecutionNode;
  item: OrchestrationV2TurnItem;
  timer?: Fiber.Fiber<void>;
}

export function makeOmpRequests(
  open: Adapter.ProviderAdapterOpenSessionInput,
  rpc: OmpRpc,
  scope: Scope.Scope,
  ids: IdAllocatorV2["Service"],
  emit: (event: Adapter.ProviderAdapterEvent) => void,
  options?: {
    readonly fs?: FileSystem.FileSystem | undefined;
    readonly path?: Path.Path | undefined;
    readonly cwd?: string | undefined;
    readonly allowedRoots?: ReadonlyArray<string> | undefined;
    readonly planning?: OmpPlanning | undefined;
  },
) {
  const pending = new Map<string, Pending>();
  const { threadId, providerSessionId } = open;
  function publish(p: Pending) {
    emit({ type: "runtime_request.updated", driver, threadId, runtimeRequest: p.request });
    emit({ type: "node.updated", driver, node: p.node });
    emit({ type: "turn_item.updated", driver, turnItem: p.item });
  }
  function close(p: Pending, now: DateTime.Utc, cancelled: boolean) {
    if (p.request.status !== "pending") return;
    pending.delete(p.request.id);
    const status = cancelled ? "cancelled" : "completed";
    p.request = { ...p.request, status: cancelled ? "cancelled" : "resolved", resolvedAt: now };
    p.node = { ...p.node, status, completedAt: now };
    p.item = { ...p.item, status, completedAt: now, updatedAt: now };
    publish(p);
  }
  const receive = Effect.fn("Omp.dialog")(function* (
    frame: Frame,
    turn: OmpTurn | undefined,
    now: DateTime.Utc,
  ) {
    if (frame.method === "cancel") {
      for (const p of pending.values())
        if (p.id === frame.targetId) {
          close(p, now, true);
          if (p.timer) yield* Fiber.interrupt(p.timer);
        }
      return;
    }
    const id = frame.id;
    if (typeof id !== "string") return;
    const dialog = parseOmpDialog(frame);
    if (!dialog) {
      if (["ask", "form", "select", "confirm", "input", "editor"].includes(String(frame.method)))
        yield* rpc.send({ type: "extension_ui_response", id, cancelled: true });
      return;
    }
    if (
      dialog.kind === "approval" &&
      dialog.isPlanApproval === true &&
      turn !== undefined &&
      options?.planning !== undefined
    ) {
      const fromFile =
        dialog.planFilePath && options.fs
          ? yield* readSafePlanFile(dialog.planFilePath, options)
          : undefined;
      const markdown = fromFile?.trim() ? fromFile : (dialog.planPreview ?? dialog.title);
      yield* options.planning.publishProposedPlan(turn, id, markdown, now);
    }
    const requestId = yield* ids.allocate.runtimeRequest({
      driver,
      nativeRequestId: id,
      ...(turn ? { providerTurnId: turn.turn.id } : {}),
    });
    // OMP offers a session scope only for mode prompts. Explicit user/tool rules,
    // restricted folders, plan review and safety checks do not carry this option.
    if (
      turn &&
      !turn.interrupted &&
      dialog.kind === "approval" &&
      !dialog.isPlanApproval &&
      frame.method === "select" &&
      frame.approval === true &&
      typeof frame.toolCallId === "string" &&
      Array.isArray(frame.options) &&
      permitsToolOnce(turn.input.runtimePolicy, dialog.requestKind === "file-change")
    ) {
      const toolName = turn.toolName(frame.toolCallId) ?? approvalToolName(dialog.title);
      if (
        toolName &&
        frame.options.includes(`Approve ${toolName} for this session`) &&
        (turn.input.runtimePolicy.runtimeMode === "full-access" ||
          toolName === "edit" ||
          toolName === "write" ||
          toolName === "ast_edit")
      ) {
        yield* rpc.send(dialog.respond({ requestId, decision: "accept" }));
        return;
      }
    }
    const nodeId = ids.derive.approvalNode({ requestId });
    const providerTurnId = turn?.turn.id ?? null;
    const ref = reference(id);
    const request: OrchestrationV2RuntimeRequest = {
      id: requestId,
      nodeId,
      providerTurnId,
      nativeRequestRef: ref,
      kind: dialog.kind === "approval" ? dialog.requestKind : "user_input",
      status: "pending",
      responseCapability: { type: "live", providerSessionId },
      createdAt: now,
      resolvedAt: null,
    };
    const common = {
      threadId,
      runId: turn?.input.runId ?? null,
      providerThreadId: turn?.turn.providerThreadId ?? null,
      providerTurnId,
      nativeItemRef: ref,
      status: "waiting" as const,
      startedAt: now,
      completedAt: null,
    };
    const node: OrchestrationV2ExecutionNode = {
      ...common,
      id: nodeId,
      parentNodeId: turn?.input.rootNodeId ?? null,
      rootNodeId: turn?.input.rootNodeId ?? nodeId,
      kind: dialog.kind === "approval" ? "approval_request" : "user_input_request",
      countsForRun: false,
      runtimeRequestId: requestId,
      checkpointScopeId: null,
    };
    const base = {
      ...common,
      id: ids.derive.approvalTurnItem({ requestId }),
      nodeId,
      parentItemId: null,
      ordinal: turn?.ordinal(`request:${id}`) ?? 0,
      updatedAt: now,
      requestId,
    };
    const item: OrchestrationV2TurnItem =
      dialog.kind === "approval"
        ? {
            ...base,
            type: "approval_request",
            title: dialog.title,
            requestKind: dialog.requestKind,
            prompt: dialog.title,
            ...(dialog.options === undefined ? {} : { options: dialog.options }),
          }
        : {
            ...base,
            type: "user_input_request",
            title: typeof frame.title === "string" ? frame.title : null,
            questions: dialog.questions,
          };
    const p: Pending = { id, request, dialog, node, item };
    pending.set(requestId, p);
    publish(p);
    if (typeof frame.timeout === "number" && frame.timeout > 0) {
      p.timer = yield* Effect.sleep(frame.timeout).pipe(
        Effect.andThen(DateTime.now),
        Effect.tap((at) => Effect.sync(() => close(p, at, true))),
        Effect.asVoid,
        Effect.forkIn(scope),
      );
    }
  });
  return {
    receive,
    pending,
    cancelAll: (now: DateTime.Utc) => {
      for (const p of pending.values()) close(p, now, true);
    },
    respond: Effect.fn("Omp.respond")(function* (
      answer: Adapter.ProviderAdapterRuntimeRequestResponseInput,
    ) {
      const p = pending.get(answer.requestId);
      if (!p)
        return yield* new Adapter.ProviderAdapterRuntimeRequestResponseError({
          driver,
          requestId: answer.requestId,
        });
      const frame = p.dialog.respond(answer);
      const now = yield* DateTime.now;
      if (!pending.delete(answer.requestId))
        return yield* new Adapter.ProviderAdapterRuntimeRequestResponseError({
          driver,
          requestId: answer.requestId,
        });
      if (p.timer) yield* Fiber.interrupt(p.timer);
      yield* rpc.send(frame).pipe(
        Effect.tapError(() => Effect.sync(() => close(p, now, true))),
        Effect.mapError(
          (cause) =>
            new Adapter.ProviderAdapterRuntimeRequestResponseError({
              driver,
              requestId: answer.requestId,
              cause,
            }),
        ),
      );
      if (
        p.dialog.kind === "approval" &&
        p.dialog.isPlanApproval === true &&
        (answer.decision === "accept" ||
          answer.decision === "acceptForSession" ||
          answer.decision === "acceptAlways")
      ) {
        options?.planning?.completeProposedPlan(p.id);
      }
      close(p, now, frame.cancelled === true);
    }),
  };
}
