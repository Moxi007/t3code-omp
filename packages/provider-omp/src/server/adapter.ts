import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  AcpProviderCapabilities,
  makeAcpAdapter,
  type AcpAdapterFlavor,
} from "@t3tools/provider-acp/server/adapter";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { makeAcpNativeLoggerFactory } from "@t3tools/provider-acp/server/nativeLogging";
import {
  extractAcpSubagentSessionEvent,
  extractOmpElicitationForm,
} from "@t3tools/provider-acp-registry/server/local";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import type { ProviderAdapterRuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import { readCustomModelEntries } from "@t3tools/shared/model";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { OmpSettings } from "../settings.ts";
import { OMP_PROVIDER, commandsFromOmp } from "./status.ts";

export const ompArgs = (
  policy: Pick<
    ProviderAdapterRuntimePolicy,
    "runtimeMode" | "approvalPolicy" | "sandboxPolicy" | "maxRuntimeMode"
  >,
) => {
  const unrestricted =
    policy.runtimeMode === "full-access" &&
    policy.approvalPolicy === undefined &&
    policy.sandboxPolicy === undefined &&
    (policy.maxRuntimeMode === undefined || policy.maxRuntimeMode === "full-access");
  return ["acp", unrestricted ? "--approval-mode=yolo" : "--approval-mode=always-ask"];
};

export function rewriteOmpSkills(text: string, skills: ReadonlySet<string>) {
  return text.replace(SKILL_MENTION_PATTERN, (match, prefix: string, name: string) =>
    skills.has(name) && match[prefix.length] === "$" ? prefix + "/skill:" + name : match,
  );
}

const task = Schema.Struct({
  task: Schema.NonEmptyString,
  name: Schema.optional(Schema.String),
  agent: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
});
const isTask = Schema.is(task);
const isBatch = Schema.is(Schema.Struct({ tasks: Schema.Array(task) }));
const taskKeys = new Set([
  "name",
  "agent",
  "task",
  "tasks",
  "context",
  "effort",
  "isolated",
  "outputSchema",
  "schemaMode",
  "label",
  "apply",
  "merge",
  "handle",
  "model",
]);
export const ompTask: NonNullable<AcpAdapterFlavor["extractSubagentUpdate"]> = (tool) => {
  const input = tool.data.rawInput;
  if (!isBatch(input) && !isTask(input)) return;
  if (!Object.keys(input).every((key) => taskKeys.has(key))) return;
  const items = isBatch(input) ? input.tasks : [input];
  const first = items[0];
  if (!first) return;
  return {
    nativeTaskId: tool.toolCallId,
    childSessionId: null,
    prompt: items
      .map((item) => item.task)
      .join("\n")
      .slice(0, 4096),
    title:
      items.length > 1
        ? `OMP · ${items.length} tasks`
        : (first.name ?? first.agent ?? first.task.slice(0, 100)),
    model: items.length === 1 ? (first.model ?? null) : null,
    status:
      tool.status === "completed" ? "completed" : tool.status === "failed" ? "failed" : "running",
    result: typeof tool.data.rawOutput === "string" ? tool.data.rawOutput.slice(0, 4096) : null,
    suppressNormalTool: false,
  };
};

export interface OmpAdapterOptions {
  readonly instanceId: ProviderInstanceId;
  readonly settings: OmpSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly windows: ReadonlyMap<string, number>;
  readonly catalogs: Map<string, ReturnType<typeof commandsFromOmp>>;
  readonly makeRuntime?: AcpAdapterFlavor["makeRuntime"];
}

export const makeOmpAdapter = Effect.fn("makeOmpAdapter")(function* (options: OmpAdapterOptions) {
  const logger = yield* ProviderEventLoggers.ProviderEventLoggers;
  const makeLogger = yield* makeAcpNativeLoggerFactory();
  const customModels = readCustomModelEntries(options.settings.customModels).map(
    (entry) => entry.slug,
  );
  return yield* makeAcpAdapter({
    instanceId: options.instanceId,
    selfInvocation: yield* resolveSelfInvocation(),
    continuationRequests: yield* ProviderContinuationRequests.ProviderContinuationRequests,
    nativeLogging: (threadId) =>
      makeLogger({ nativeEventLogger: logger.native, provider: OMP_PROVIDER, threadId }),
    flavor: {
      driver: OMP_PROVIDER,
      runtimeHarness: "Oh My Pi",
      nativeSubagents: false,
      capabilities: {
        ...AcpProviderCapabilities,
        tools: { ...AcpProviderCapabilities.tools, supportsMcpTools: true },
        subagents: {
          ...AcpProviderCapabilities.subagents,
          supportsSubagents: true,
          emitsSubagentLifecycle: true,
        },
      },
      customModels,
      compactViaAdvertisedCommand: true,
      deferMcpTools: "proxy",
      followAgentWorkState: true,
      extractSubagentSessionEvent: extractAcpSubagentSessionEvent,
      extractSubagentUpdate: ompTask,
      extractElicitationForm: extractOmpElicitationForm,
      getModelContextWindow: (selection) => options.windows.get(selection.model),
      rewriteUserText: (text, turn) =>
        Effect.sync(() => {
          const commands = options.catalogs.get(turn.runtimePolicy.cwd ?? "");
          return commands
            ? rewriteOmpSkills(text, new Set(commands.skills.map((skill) => skill.name)))
            : text;
        }),
      makeRuntime:
        options.makeRuntime ??
        (({ runtimePolicy, processEnvironment, ...input }) =>
          Effect.gen(function* () {
            const runtime = yield* AcpSessionRuntime.make({
              ...input,
              authMethodId: "agent",
              customModels,
              spawn: {
                command: options.settings.binaryPath,
                args: ompArgs(runtimePolicy),
                cwd: input.cwd,
                env: { ...options.environment, ...processEnvironment },
              },
            });
            yield* runtime.handleSessionUpdate(({ update }) =>
              Effect.sync(() => {
                if (update.sessionUpdate === "available_commands_update") {
                  options.catalogs.set(input.cwd, commandsFromOmp(update.availableCommands));
                }
              }),
            );
            return runtime;
          })),
    },
  });
});
