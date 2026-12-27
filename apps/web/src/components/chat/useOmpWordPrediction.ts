import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { threadEnvironment } from "../../state/threads";
import type { ComposerWordPrediction } from "../ComposerPromptEditorTiptap";

/**
 * OMP native word completion for the composer. Each bridge is bound to one thread/instance target:
 * requests and feedback always go to the target that produced the ghost text, and a target change
 * returns a new key so the editor drops stale replies from the previous target.
 */
export function useOmpWordPrediction(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly instanceId: ProviderInstanceId;
  readonly enabled: boolean;
}): ComposerWordPrediction | undefined {
  const composerCommand = useOrchestrationCommand(threadEnvironment.ompComposer, {
    reportFailure: false,
    reportDefect: false,
  });
  if (!input.enabled || input.threadId === null) return undefined;

  const { environmentId, threadId, instanceId } = input;
  const key = `${environmentId}\u0000${threadId}\u0000${instanceId}`;

  return {
    key,
    predict: async ({ text, cursor }) => {
      try {
        const result = await composerCommand({
          environmentId,
          input: {
            threadId,
            instanceId,
            type: "predict_word",
            text,
            cursor,
          },
        });
        return AsyncResult.isSuccess(result) ? (result.value.suffix ?? null) : null;
      } catch {
        return null;
      }
    },
    feedback: ({ text, cursor, suggestion, accepted }) => {
      void composerCommand({
        environmentId,
        input: {
          threadId,
          instanceId,
          type: "predict_word_feedback",
          text,
          cursor,
          suggestion,
          accepted,
        },
      }).catch(() => {});
    },
  };
}
