import type {
  OrchestrationV2ExecutionNode,
  OrchestrationV2PlanArtifact,
  OrchestrationV2PlanStep,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { PlanId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { IdAllocatorV2, IdAllocatorV2Error } from "@t3tools/provider-core/server/IdAllocator";
import type { ProviderAdapterEvent } from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { field, stringField } from "./generation.ts";
import { reference, type OmpTurn } from "./rpcEvents.ts";
import { OMP_PROVIDER as driver } from "./status.ts";

export function parseOmpTodoPhases(
  input: unknown,
): ReadonlyArray<OrchestrationV2PlanStep> | undefined {
  if (!Array.isArray(input)) return undefined;
  const nonEmptyPhases: Array<{
    readonly phaseIdx: number;
    readonly name: string | undefined;
    readonly tasks: ReadonlyArray<unknown>;
  }> = [];
  for (let phaseIdx = 0; phaseIdx < input.length; phaseIdx++) {
    const phase = input[phaseIdx];
    const tasks = field(phase, "tasks");
    if (!Array.isArray(tasks)) continue;
    const validCount = tasks.filter((task) => {
      const status = stringField(task, "status");
      const content = stringField(task, "content")?.trim();
      return Boolean(content) && status !== "abandoned";
    }).length;
    if (validCount === 0) continue;
    nonEmptyPhases.push({
      phaseIdx,
      name: stringField(phase, "name")?.trim() || undefined,
      tasks,
    });
  }
  const showPhasePrefix = nonEmptyPhases.length > 1;
  const steps: OrchestrationV2PlanStep[] = [];
  for (const phase of nonEmptyPhases) {
    for (let taskIdx = 0; taskIdx < phase.tasks.length; taskIdx++) {
      const task = phase.tasks[taskIdx];
      const status = stringField(task, "status");
      const content = stringField(task, "content")?.trim();
      if (!content || status === "abandoned") continue;
      const mappedStatus: OrchestrationV2PlanStep["status"] =
        status === "in_progress" ? "running" : status === "completed" ? "completed" : "pending";
      const text =
        showPhasePrefix && phase.name !== undefined ? `[${phase.name}] ${content}` : content;
      steps.push({
        id: `${phase.phaseIdx}:${taskIdx}`,
        text,
        status: mappedStatus,
      });
    }
  }
  return steps;
}

export interface OmpPlanning {
  readonly publishTodoList: (
    turn: OmpTurn,
    nativeKey: string,
    phases: unknown,
    now: DateTime.Utc,
  ) => Effect.Effect<void, IdAllocatorV2Error>;
  readonly clearTodoList: () => void;
  readonly publishProposedPlan: (
    turn: OmpTurn,
    nativeRequestId: string,
    markdown: string,
    now: DateTime.Utc,
  ) => Effect.Effect<void, IdAllocatorV2Error>;
  readonly completeProposedPlan: (nativeRequestId: string) => void;
  readonly reset: () => void;
}

export function makeOmpPlanning(input: {
  readonly threadId: ThreadId;
  readonly ids: IdAllocatorV2["Service"];
  readonly emit: (event: ProviderAdapterEvent) => void;
}): OmpPlanning {
  const { threadId, ids, emit } = input;
  const latestByKind = new Map<"todo_list" | "proposed_plan", OrchestrationV2PlanArtifact>();
  const planIdsByKey = new Map<string, PlanId>();
  const proposedPlanByRequestId = new Map<string, OrchestrationV2PlanArtifact>();

  const supersedePrevious = (kind: "todo_list" | "proposed_plan", nextId: PlanId | undefined) => {
    const previous = latestByKind.get(kind);
    if (
      previous !== undefined &&
      previous.id !== nextId &&
      previous.status !== "completed" &&
      previous.status !== "superseded"
    ) {
      emit({
        type: "plan.updated",
        driver,
        plan: { ...previous, status: "superseded" },
      });
    }
  };

  const resolvePlanId = Effect.fnUntraced(function* (turn: OmpTurn, key: string) {
    const existing = planIdsByKey.get(key);
    if (existing !== undefined) return existing;
    const allocated = yield* ids.allocate.plan({
      threadId,
      runId: turn.input.runId,
      driver,
    });
    planIdsByKey.set(key, allocated);
    return allocated;
  });

  const publishTodoList = Effect.fn("Omp.publishTodoList")(function* (
    turn: OmpTurn,
    nativeKey: string,
    phases: unknown,
    now: DateTime.Utc,
  ) {
    const steps = parseOmpTodoPhases(phases);
    if (steps === undefined) return;
    if (steps.length === 0) {
      const previous = latestByKind.get("todo_list");
      if (previous !== undefined && previous.status !== "completed") {
        emit({
          type: "plan.updated",
          driver,
          plan: { ...previous, status: "completed" },
        });
      }
      latestByKind.delete("todo_list");
      return;
    }
    const projectionNativeItemId = `${turn.nativeTurnId}:${nativeKey}`;
    const planId = yield* resolvePlanId(turn, projectionNativeItemId);
    const nodeId = ids.derive.nodeFromProviderItem({
      driver,
      nativeItemId: projectionNativeItemId,
    });
    const nativeItemRef = reference(nativeKey);
    const allCompleted = steps.every((step) => step.status === "completed");
    const plan: OrchestrationV2PlanArtifact = {
      id: planId,
      threadId,
      runId: turn.input.runId,
      nodeId,
      kind: "todo_list",
      status: allCompleted ? "completed" : "active",
      steps: [...steps],
      reportedByRunId: turn.input.runId,
    };
    const node: OrchestrationV2ExecutionNode = {
      id: nodeId,
      threadId,
      runId: turn.input.runId,
      parentNodeId: turn.input.rootNodeId,
      rootNodeId: turn.input.rootNodeId,
      kind: "todo_list",
      status: "completed",
      countsForRun: false,
      providerThreadId: turn.input.providerThread.id,
      providerTurnId: turn.turn.id,
      nativeItemRef,
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt: now,
      completedAt: now,
    };
    const turnItem: OrchestrationV2TurnItem = {
      id: ids.derive.turnItemFromProviderItem({
        driver,
        nativeItemId: projectionNativeItemId,
      }),
      threadId,
      runId: turn.input.runId,
      nodeId,
      providerThreadId: turn.input.providerThread.id,
      providerTurnId: turn.turn.id,
      nativeItemRef,
      parentItemId: null,
      ordinal: turn.ordinal(nativeKey),
      status: "completed",
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "todo_list",
      planId,
      steps: [...steps],
    };
    supersedePrevious("todo_list", planId);
    emit({ type: "node.updated", driver, node });
    emit({ type: "plan.updated", driver, plan });
    emit({ type: "turn_item.updated", driver, turnItem });
    latestByKind.set("todo_list", plan);
  });

  const clearTodoList = () => {
    const previous = latestByKind.get("todo_list");
    if (previous !== undefined && previous.status !== "completed") {
      emit({
        type: "plan.updated",
        driver,
        plan: { ...previous, status: "completed" },
      });
    }
    latestByKind.delete("todo_list");
  };

  const publishProposedPlan = Effect.fn("Omp.publishProposedPlan")(function* (
    turn: OmpTurn,
    nativeRequestId: string,
    markdown: string,
    now: DateTime.Utc,
  ) {
    const trimmed = markdown.trim();
    if (!trimmed) return;
    const nativeKey = `plan:${nativeRequestId}`;
    const projectionNativeItemId = `${turn.nativeTurnId}:${nativeKey}`;
    const planId = yield* resolvePlanId(turn, projectionNativeItemId);
    const nodeId = ids.derive.nodeFromProviderItem({
      driver,
      nativeItemId: projectionNativeItemId,
    });
    const nativeItemRef = reference(nativeKey);
    const plan: OrchestrationV2PlanArtifact = {
      id: planId,
      threadId,
      runId: turn.input.runId,
      nodeId,
      kind: "proposed_plan",
      status: "active",
      markdown: trimmed,
    };
    const node: OrchestrationV2ExecutionNode = {
      id: nodeId,
      threadId,
      runId: turn.input.runId,
      parentNodeId: turn.input.rootNodeId,
      rootNodeId: turn.input.rootNodeId,
      kind: "plan",
      status: "completed",
      countsForRun: false,
      providerThreadId: turn.input.providerThread.id,
      providerTurnId: turn.turn.id,
      nativeItemRef,
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt: now,
      completedAt: now,
    };
    const turnItem: OrchestrationV2TurnItem = {
      id: ids.derive.turnItemFromProviderItem({
        driver,
        nativeItemId: projectionNativeItemId,
      }),
      threadId,
      runId: turn.input.runId,
      nodeId,
      providerThreadId: turn.input.providerThread.id,
      providerTurnId: turn.turn.id,
      nativeItemRef,
      parentItemId: null,
      ordinal: turn.ordinal(nativeKey),
      status: "completed",
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "proposed_plan",
      planId,
      markdown: trimmed,
      streaming: false,
    };
    supersedePrevious("proposed_plan", planId);
    emit({ type: "node.updated", driver, node });
    emit({ type: "plan.updated", driver, plan });
    emit({ type: "turn_item.updated", driver, turnItem });
    latestByKind.set("proposed_plan", plan);
    proposedPlanByRequestId.set(nativeRequestId, plan);
  });

  const completeProposedPlan = (nativeRequestId: string) => {
    const plan = proposedPlanByRequestId.get(nativeRequestId);
    if (!plan || plan.status === "completed") return;
    const completed: OrchestrationV2PlanArtifact = { ...plan, status: "completed" };
    proposedPlanByRequestId.delete(nativeRequestId);
    if (latestByKind.get("proposed_plan")?.id === plan.id) {
      latestByKind.set("proposed_plan", completed);
    }
    emit({ type: "plan.updated", driver, plan: completed });
  };

  const reset = () => {
    latestByKind.clear();
    planIdsByKey.clear();
    proposedPlanByRequestId.clear();
  };

  return {
    publishTodoList,
    clearTodoList,
    publishProposedPlan,
    completeProposedPlan,
    reset,
  };
}
