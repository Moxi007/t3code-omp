import { TextGenerationError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import * as Operations from "@t3tools/provider-core/server/textGenerationOperations";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type { OmpSettings } from "../settings.ts";
import { openOmpRpc, OmpRpcError, type OmpRpc } from "./rpc.ts";

export const field = (input: unknown, key: string): unknown =>
  Predicate.isObject(input) ? input[key] : undefined;
export function stringField(input: unknown, key: string) {
  const value = field(input, key);
  return typeof value === "string" ? value : undefined;
}

function modelPair(value: unknown) {
  const provider = stringField(value, "provider");
  const modelId = stringField(value, "id");
  return provider && modelId ? { provider, modelId } : undefined;
}

export const resolveModel = Effect.fn("Omp.resolveModel")(function* (rpc: OmpRpc, slug: string) {
  // Both parts can contain slashes. Prefer the exact pair from OMP's catalog.
  const models = field(yield* rpc.request({ type: "get_available_models" }), "models");
  if (Array.isArray(models)) {
    for (const entry of models) {
      const pair = modelPair(entry);
      if (pair && `${pair.provider}/${pair.modelId}` === slug) return pair;
    }
  }
  const slash = slug.indexOf("/");
  if (slash < 1 || slash === slug.length - 1)
    return yield* new OmpRpcError({
      operation: "resolveModel",
      detail: "Expected an OMP provider/model id",
    });
  return { provider: slug.slice(0, slash), modelId: slug.slice(slash + 1) };
});

export function modelSelector(rpc: OmpRpc, initialState: unknown) {
  const initial = modelPair(field(initialState, "model"));
  const initialThinking = stringField(initialState, "configuredThinkingLevel");
  let current = initial;
  let thinking = initialThinking;
  return Effect.fn("Omp.selectModel")(function* (selection: ModelSelection) {
    const slug = selection.model;
    const level = getModelSelectionStringOptionValue(selection, "thinking") ?? initialThinking;
    const selected =
      slug === "default"
        ? initial
        : current && `${current.provider}/${current.modelId}` === slug
          ? current
          : yield* resolveModel(rpc, slug);
    if (
      selected &&
      (selected.provider !== current?.provider || selected.modelId !== current.modelId)
    ) {
      yield* rpc.request({
        type: "set_model",
        ...selected,
        ...(level ? { thinkingLevel: level } : {}),
      });
      current = selected;
    } else if (level && level !== thinking) {
      yield* rpc.request({ type: "set_thinking_level", level });
    }
    thinking = level;
  });
}

// No transcript, extension UI, workspace rules or tools for background generations.
// Checkout investigation allows only OMP's built-in read-only tools.
export const OMP_INVESTIGATION_TOOLS = "read,grep,glob";

export const generateOmpText = Effect.fn("Omp.generateText")(
  function* (
    settings: OmpSettings,
    env: NodeJS.ProcessEnv,
    cwd: string,
    selection: ModelSelection,
    prompt: string,
    options?: {
      readonly investigate?:
        | {
            readonly timeoutMs: number;
            readonly projectCwd: string;
          }
        | undefined;
      readonly connect?: typeof openOmpRpc | undefined;
    },
  ) {
    const investigate = options?.investigate;
    const args = [
      "--mode",
      "rpc",
      "--cwd",
      cwd,
      "--no-session",
      "--no-extensions",
      "--no-tools",
      ...(investigate ? ["--tools", OMP_INVESTIGATION_TOOLS, "--approval-mode=yolo"] : []),
      "--no-rules",
      "--no-context-files",
      "--no-skills",
      "--no-title",
      "--no-ui",
    ];
    const rpc = yield* (options?.connect ?? openOmpRpc)({
      command: settings.binaryPath,
      cwd,
      env,
      args,
    });
    yield* modelSelector(rpc, yield* rpc.request({ type: "get_state" }))(selection);
    const admission = yield* rpc.request({ type: "prompt", id: "generate", message: prompt });
    if (field(admission, "agentInvoked") === false)
      return yield* new OmpRpcError({
        operation: "generate",
        detail: "OMP did not invoke a model",
      });
    while (true) {
      const event = yield* Queue.take(rpc.events);
      if (event.type === "extension_ui_request" && typeof event.id === "string") {
        yield* rpc.send({ type: "extension_ui_response", id: event.id, cancelled: true });
        continue;
      }
      if (event.type !== "prompt_result" || event.id !== "generate") continue;
      if (event.status !== "completed")
        return yield* new OmpRpcError({
          operation: "generate",
          detail: stringField(event.error, "message") ?? "OMP generation failed",
        });
      const text = stringField(
        yield* rpc.request({ type: "get_last_assistant_text" }),
        "text",
      )?.trim();
      if (!text)
        return yield* new OmpRpcError({
          operation: "generate",
          detail: "OMP returned an empty answer",
        });
      return text;
    }
  },
  (effect, _settings, _env, _cwd, _selection, _prompt, options) =>
    effect.pipe(
      Effect.timeout(
        options?.investigate ? `${options.investigate.timeoutMs} millis` : "3 minutes",
      ),
      Effect.scoped,
    ),
);

export const makeOmpTextGeneration = Effect.fn("Omp.textGeneration")(function* (
  settings: OmpSettings,
  env: NodeJS.ProcessEnv,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const runner: Operations.Runner = (request) =>
    generateOmpText(settings, env, request.cwd, request.modelSelection, request.prompt, {
      investigate: request.investigate,
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.mapError(
        (cause) =>
          new TextGenerationError({
            operation: request.operation,
            detail: "Oh My Pi text generation failed.",
            cause,
          }),
      ),
      Effect.flatMap((text) => Operations.decodeJsonReply(request, "Oh My Pi", text)),
    );
  return Operations.fromRunner("OmpTextGeneration", runner);
});
