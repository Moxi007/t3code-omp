import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Adapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { McpProviderSessions } from "@t3tools/provider-core/server/McpProviderSessions";
import {
  withAgentDeviceEnvironment,
  withCommandsOnFirstUse,
  type McpProviderSessionConfig,
} from "@t3tools/provider-core/server/mcpSession";
import {
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  t3CodeOrchestrationSections,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import { AgentScope, trackAgentProcess } from "@t3tools/shared/AgentScope";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import type { OmpSettings } from "../settings.ts";
import { isUnsupportedOmpCommand, ompLaunchApprovalMode } from "./common.ts";
import { openOmpRpc } from "./rpc.ts";
import { makeOmpMcp, type OmpMcpHost } from "./mcp.ts";
import { OMP_PROVIDER, type OmpCommands } from "./status.ts";
import { modelSelector, stringField } from "./generation.ts";

export interface OmpAdapterOptions {
  readonly instanceId: ProviderInstanceId;
  readonly settings: OmpSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly windows: ReadonlyMap<string, number>;
  readonly catalogs: Map<string, OmpCommands>;
  readonly connect?: typeof openOmpRpc;
}

const encodeSettings = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export const launchOmp = Effect.fn("Omp.launch")(function* (
  options: OmpAdapterOptions,
  open: Adapter.ProviderAdapterOpenSessionInput,
  cwd: string,
  policy: Adapter.ProviderAdapterRuntimePolicy,
  session: McpProviderSessionConfig | undefined,
  mcpSessions: McpProviderSessions["Service"],
  snapshotApp?: OmpMcpHost["snapshotMcpApp"],
) {
  const { threadId } = open;
  const scope = yield* Effect.scope;
  const launchPolicy = { ...policy, environment: Adapter.runtimePolicyEnvironmentKey(policy) };
  const fs = yield* FileSystem.FileSystem;
  const agents = yield* AgentScope;
  const environment = {
    ...options.environment,
    ...Adapter.runtimePolicyEnvironment(policy),
    T3CODE_THREAD_ID: threadId,
  };
  const config = yield* withCommandsOnFirstUse(session, { agent: "omp", cwd, environment });
  const env = withAgentDeviceEnvironment(environment, config);
  const disabled = new Set(session?.tools?.disabledSkills);
  // Without --cwd, OMP silently moves a home-directory workspace to /tmp.
  // Unrestricted full-access uses --approval-mode=yolo (covering preludes, runTool, and background
  // callbacks while keeping user rules, restrictions, plans, and safety checks); restricted modes
  // stay on always-ask.
  const launchApprovalMode = ompLaunchApprovalMode(policy);
  const args = ["--mode", "rpc-ui", "--cwd", cwd, `--approval-mode=${launchApprovalMode}`];
  // OMP has an allow-list but no per-process server deny-list. When T3 manages exclusions,
  // mount only the host's enabled servers. A random scope cannot match a workspace entry.
  if (session?.tools?.disabledAgentMcpServers?.length)
    args.push("--only-mcp", `t3-host-${yield* (yield* SecureRandom.SecureRandom).uuidV4()}`);
  const overlayConfig: Record<string, unknown> = {
    goal: { continuationModes: ["interactive", "rpc"] },
    ...(disabled.size
      ? { disabledExtensions: [...disabled].map((skill) => `skill:${skill}`) }
      : {}),
  };
  const overlay = yield* fs.makeTempFileScoped({ prefix: "t3-omp-", suffix: ".yml" });
  yield* fs.writeFileString(overlay, yield* encodeSettings(overlayConfig));
  args.push("--config", overlay);
  const instructions = [
    buildRuntimeInstructions({ harness: "Oh My Pi", runtimePolicy: policy }),
    policy.interactionMode === "plan"
      ? "Investigate using read-only actions. Return an implementation plan without making changes."
      : "",
    ...(config ? t3CodeOrchestrationSections() : []),
    config
      ? "Your native subagent tool is `task`. Give each child a descriptive name. Use `delegate_task` for background work. Use tool_search to discover deferred T3 tools and tool_call to invoke them."
      : "",
    config?.browserToolsAvailable ? T3_CODE_BROWSER_TOOL_INSTRUCTIONS : "",
    config?.agentDeviceEnvironment ? T3_CODE_DEVICE_TOOL_INSTRUCTIONS : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  args.push(
    "--append-system-prompt",
    instructions,
    ...(policy.workspace?.extraRoots ?? []).flatMap((root) => ["--add-dir", root]),
  );
  const launch = yield* agents.wrap({
    command: options.settings.binaryPath,
    name: "omp",
    threadId,
    env,
    args,
  });
  const unit = launch.unit;
  if (unit !== undefined) yield* Effect.addFinalizer(() => agents.stop(unit));
  const rpc = yield* (options.connect ?? openOmpRpc)({
    command: launch.command,
    args: launch.args,
    cwd,
    env,
    hold: (pid) =>
      unit ? agents.hold(unit, pid) : trackAgentProcess(agents, scope, pid, "omp", threadId),
  });
  // Only explicit unsupported-command replies are optional. A timeout or broken pipe is fatal.
  for (const frame of [
    { type: "set_ask_dialog", enabled: true },
    { type: "set_event_filter", events: null, messageUpdates: "delta" },
  ]) {
    yield* rpc
      .request(frame)
      .pipe(
        Effect.catchIf(isUnsupportedOmpCommand, () =>
          Effect.logDebug("OMP optional command unavailable", { command: frame.type }),
        ),
      );
  }
  yield* rpc.request({ type: "set_subagent_subscription", level: "events" }).pipe(
    Effect.catchIf(
      (error) => error.rejected === true,
      () =>
        rpc.request({ type: "set_subagent_subscription", level: "progress" }).pipe(
          Effect.catchIf(isUnsupportedOmpCommand, () =>
            Effect.logDebug("OMP optional command unavailable", {
              command: "set_subagent_subscription",
            }),
          ),
        ),
    ),
  );
  const mcp = yield* makeOmpMcp(config, rpc, {
    cwd,
    environment: env,
    threadId,
    reportStartup: mcpSessions.reportStartup,
    ...(snapshotApp === undefined ? {} : { snapshotMcpApp: snapshotApp }),
  });
  const state = yield* rpc.request({ type: "get_state" });
  const sessionId = stringField(state, "sessionId");
  if (!sessionId)
    return yield* new Adapter.ProviderAdapterProtocolError({
      driver: OMP_PROVIDER,
      detail: "Missing OMP session ID. Update the omp executable.",
    });
  function matches(
    next: Adapter.ProviderAdapterRuntimePolicy,
    tools: McpProviderSessionConfig | undefined,
  ) {
    return (
      ompLaunchApprovalMode(next) === launchApprovalMode &&
      Equal.equals(launchPolicy, {
        ...next,
        runtimeMode: launchPolicy.runtimeMode,
        environment: Adapter.runtimePolicyEnvironmentKey(next),
      }) &&
      tools?.providerSessionId === session?.providerSessionId &&
      tools?.endpoint === session?.endpoint &&
      tools?.authorizationHeader === session?.authorizationHeader &&
      tools?.browserToolsAvailable === session?.browserToolsAvailable &&
      Equal.equals(tools?.agentDeviceEnvironment, session?.agentDeviceEnvironment) &&
      tools?.tools?.fingerprint === session?.tools?.fingerprint &&
      Equal.equals(tools?.tools?.disabledSkills, session?.tools?.disabledSkills) &&
      Equal.equals(tools?.tools?.disabledAgentMcpServers, session?.tools?.disabledAgentMcpServers)
    );
  }
  return {
    rpc,
    mcp,
    environment,
    policy,
    sessionId,
    apply: modelSelector(rpc, state),
    disabled,
    matches,
  };
});
