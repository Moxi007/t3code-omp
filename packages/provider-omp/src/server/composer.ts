import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2OmpLoop,
  type OrchestrationV2OmpComposerRequest,
  type OrchestrationV2OmpComposerResult,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderAdapterProtocolError } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { stringField } from "./generation.ts";
import { OMP_PROVIDER } from "./status.ts";
import type { OmpRpc } from "./rpc.ts";

const readLoop = Schema.decodeUnknownOption(OrchestrationV2OmpLoop);

export function makeComposerControls(options: {
  readonly threadId: ThreadId;
  readonly instanceId: ProviderInstanceId;
  readonly suggestions: Effect.Effect<boolean>;
  readonly live: () => OmpRpc | undefined;
}) {
  let loop: OrchestrationV2OmpLoop | null = null;
  let revision = 0;
  let prediction = 0;
  const updateLoop = (value: unknown) => {
    revision++;
    loop = Option.getOrNull(readLoop(value));
  };
  // Untraced: the typing path must keep draft content out of spans and history.
  const request = Effect.fnUntraced(function* (
    input: OrchestrationV2OmpComposerRequest,
  ): Effect.fn.Return<OrchestrationV2OmpComposerResult, ProviderAdapterProtocolError> {
    const rpc = options.live();
    if (!rpc || input.threadId !== options.threadId || input.instanceId !== options.instanceId) {
      return yield* new ProviderAdapterProtocolError({
        driver: OMP_PROVIDER,
        detail: "This Oh My Pi session is no longer active.",
      });
    }
    if (input.type === "loop_status") return { loop };
    if (input.type === "loop_stop") {
      if (loop !== null) {
        const before = revision;
        // /loop off is an idempotent OMP built-in. Never toggle a loop with a bare /loop.
        const answer = yield* rpc.request({ type: "prompt", message: "/loop off" }, 10000).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapterProtocolError({
                driver: OMP_PROVIDER,
                cause,
                detail: "Oh My Pi could not stop the loop.",
              }),
          ),
        );
        if (
          before === revision &&
          options.live() === rpc &&
          typeof answer === "object" &&
          answer !== null &&
          "agentInvoked" in answer &&
          answer.agentInvoked === false
        )
          updateLoop(null);
      }
      return { loop };
    }
    if (
      input.text.length > 32768 ||
      (input.type === "predict_word_feedback" && input.suggestion.length > 512) ||
      input.cursor < 0 ||
      input.cursor > input.text.length ||
      !Number.isInteger(input.cursor) ||
      !(yield* options.suggestions) ||
      rpc !== options.live()
    )
      return { suffix: null };
    const { type, text, cursor } = input;
    if (input.type === "predict_word_feedback") {
      yield* rpc
        .request(
          { type, text, cursor, suggestion: input.suggestion, accepted: input.accepted },
          3000,
        )
        .pipe(Effect.ignore);
      return {};
    }
    const seq = ++prediction;
    const result = yield* rpc
      .request({ type, text, cursor }, 120000)
      .pipe(Effect.orElseSucceed(() => undefined));
    const suffix = stringField(result, "suffix");
    if (
      !suffix ||
      suffix.length > 512 ||
      /[\r\n\0]/u.test(suffix) ||
      !(yield* options.suggestions) ||
      seq !== prediction ||
      rpc !== options.live()
    )
      return { suffix: null };
    return { suffix };
  });
  return {
    request,
    updateLoop,
    get hasLoop() {
      return loop !== null;
    },
  };
}
