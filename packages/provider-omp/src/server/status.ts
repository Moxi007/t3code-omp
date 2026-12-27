import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  type ServerProviderModel,
  type ServerProviderSkill,
  type ServerProviderSlashCommand,
} from "@t3tools/contracts/server";
import {
  buildServerProvider,
  isCommandMissingCause,
  parseCliVersionResult,
  providerModelsFromSettings,
  providerProbeEnvironment,
  spawnAndCollect,
  type ProviderProbeResult,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";
import { createModelCapabilities } from "@t3tools/shared/model";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import type { OmpSettings } from "../settings.ts";

export const OMP_PROVIDER = ProviderDriverKind.make("ohMyPi");

const Command = Schema.Struct({
  name: Schema.String,
  description: Schema.optional(Schema.NullOr(Schema.String)),
  input: Schema.optional(Schema.NullOr(Schema.Struct({ hint: Schema.String }))),
});
const decodeCommands = Schema.decodeUnknownOption(Schema.Array(Command));
export function readOmpCommands(input: unknown) {
  return Option.getOrUndefined(Option.map(decodeCommands(input), commandsFromOmp));
}
const Models = Schema.Struct({ models: Schema.Array(Schema.Unknown) });
const decodeModels = Schema.decodeUnknownOption(Schema.fromJsonString(Models));
const decodeModel = Schema.decodeUnknownOption(
  Schema.Struct({
    provider: Schema.String,
    id: Schema.String,
    name: Schema.optional(Schema.String),
    contextWindow: Schema.optional(Schema.Number),
    reasoning: Schema.optional(Schema.Boolean),
    thinking: Schema.optional(
      Schema.NullOr(
        Schema.Union([
          Schema.Array(Schema.String),
          Schema.Struct({ efforts: Schema.optional(Schema.Array(Schema.String)) }),
        ]),
      ),
    ),
  }),
);
const decodeFrame = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({
        type: Schema.Literal("available_commands_update"),
        commands: Schema.Array(Command),
      }),
      Schema.Struct({
        type: Schema.Literal("response"),
        command: Schema.Literal("get_state"),
        success: Schema.Literal(true),
        data: Schema.Struct({
          model: Schema.Struct({ provider: Schema.String, id: Schema.String }),
          thinkingLevels: Schema.optional(Schema.Array(Schema.String)),
          configuredThinkingLevel: Schema.optional(Schema.String),
        }),
      }),
    ]),
  ),
);
export interface OmpCommands {
  readonly slashCommands: ServerProviderSlashCommand[];
  readonly skills: ServerProviderSkill[];
}
export function commandsFromOmp(entries: readonly (typeof Command.Type)[]): OmpCommands {
  const slashCommands: ServerProviderSlashCommand[] = [];
  const skills: ServerProviderSkill[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const name = entry.name.trim();
    if (!name || name.length > 128 || seen.has(name)) continue;
    seen.add(name);
    const description = entry.description?.trim().slice(0, 1024);
    const details = description ? { description } : {};
    if (name.startsWith("skill:")) {
      const skill = name.slice(6).trim();
      if (skill)
        skills.push({
          name: skill,
          ...details,
          enabled: true,
          scope: "agent",
          path: "omp://skill/" + encodeURIComponent(skill),
        });
    } else {
      const hint = entry.input?.hint.trim().slice(0, 1024);
      slashCommands.push({ name, ...details, ...(hint ? { input: { hint } } : {}) });
    }
  }
  return { slashCommands, skills };
}

export interface OmpState {
  readonly commands: OmpCommands;
  readonly active: string | undefined;
  readonly levels: readonly string[] | undefined;
  readonly thinking: string | undefined;
}

export interface OmpModelCatalog {
  readonly models: ServerProviderModel[];
  readonly windows: Map<string, number>;
  readonly listed: boolean;
}

export function decodeOmpState(stdout: string): OmpState {
  let commands = commandsFromOmp([]);
  let active: string | undefined;
  let levels: readonly string[] | undefined;
  let thinking: string | undefined;
  for (const line of stdout.split("\n")) {
    const frame = Option.getOrUndefined(decodeFrame(line));
    if (frame?.type === "available_commands_update") commands = commandsFromOmp(frame.commands);
    if (frame?.type === "response") {
      const { model, thinkingLevels, configuredThinkingLevel } = frame.data;
      active = model.provider + "/" + model.id;
      levels = thinkingLevels;
      thinking = configuredThinkingLevel;
    }
  }
  return { commands, active, levels, thinking };
}

function modelsFromOmpEntries(
  entries: ReadonlyArray<unknown>,
  state: Pick<OmpState, "active" | "levels" | "thinking">,
) {
  const models: ServerProviderModel[] = [];
  const windows = new Map<string, number>();
  const seen = new Set<string>();
  for (const entry of entries) {
    const model = Option.getOrUndefined(decodeModel(entry));
    if (!model?.provider.trim() || !model.id.trim()) continue;
    const slug = model.provider + "/" + model.id;
    if (seen.has(slug)) continue;
    seen.add(slug);
    if (model.contextWindow && model.contextWindow > 0) windows.set(slug, model.contextWindow);
    const active = slug === state.active;
    const levels =
      active && state.levels
        ? state.levels
        : model.reasoning && model.thinking
          ? [
              "off",
              "auto",
              ...(Array.isArray(model.thinking)
                ? model.thinking
                : "efforts" in model.thinking
                  ? (model.thinking.efforts ?? [])
                  : []),
            ]
          : [];
    const choices = [...new Set(levels.filter((level) => level.trim().length > 0))];
    const current =
      active && state.thinking && choices.includes(state.thinking) ? state.thinking : undefined;
    models.push({
      slug,
      name: model.name?.trim() || model.id,
      subProvider: model.provider,
      isCustom: false,
      ...(active ? { isDefault: true } : {}),
      capabilities: createModelCapabilities({
        optionDescriptors: choices.length
          ? [
              {
                id: "thinking",
                type: "select",
                role: "reasoning",
                label: "Thinking",
                ...(current ? { currentValue: current } : {}),
                options: choices.map((id) => ({
                  id,
                  label: id === "xhigh" ? "Extra High" : id.charAt(0).toUpperCase() + id.slice(1),
                  ...(id === current ? { isDefault: true } : {}),
                })),
              },
            ]
          : [],
      }),
    });
  }
  return { models, windows };
}

export function ompModels(stdout: string, state: OmpState): OmpModelCatalog {
  const listing = Option.getOrUndefined(decodeModels(stdout));
  return {
    ...modelsFromOmpEntries(listing?.models ?? [], state),
    listed: listing !== undefined,
  };
}

const run = Effect.fn("Omp.probe")(function* (
  binary: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
  args: string[],
  stdin?: string,
) {
  const command = yield* resolveSpawnCommand(binary, args, { env });
  return yield* spawnAndCollect(
    binary,
    ChildProcess.make(command.command, command.args, {
      cwd,
      env,
      extendEnv: false,
      shell: command.shell,
      stdin: stdin === undefined ? "ignore" : Stream.make(new TextEncoder().encode(stdin)),
    }),
  );
});

// No model request, hooks, MCP servers or persistent session during discovery.
export const probeOmpState = Effect.fn("Omp.state")(function* (
  settings: OmpSettings,
  environment: NodeJS.ProcessEnv,
  cwd: string,
) {
  const output = yield* run(
    settings.binaryPath,
    providerProbeEnvironment(environment),
    cwd,
    [
      "--mode",
      "rpc",
      "--cwd",
      cwd,
      "--no-session",
      "--no-tools",
      "--no-extensions",
      "--no-context-files",
      "--no-rules",
      "--no-title",
    ],
    '{"type":"get_state","id":"state"}\n',
  ).pipe(Effect.timeout("15 seconds"), Effect.option);
  return Option.isSome(output) && output.value.code === 0
    ? decodeOmpState(output.value.stdout)
    : undefined;
});

export function ompSnapshotModels(
  settings: OmpSettings,
  catalog?: OmpModelCatalog,
): ReadonlyArray<ServerProviderModel> {
  const models = catalog?.models.length
    ? catalog.models
    : [
        {
          slug: "default",
          name: "Oh My Pi default",
          isDefault: true,
          isCustom: false,
          capabilities: null,
        },
      ];
  return providerModelsFromSettings(models, settings.customModels, null);
}

export function ompWorkspaceModelsFor(
  machineModels: ReadonlyArray<ServerProviderModel>,
  workspaceModels: ReadonlyArray<ServerProviderModel> | undefined,
) {
  if (workspaceModels === undefined) return { workspaceModelsPending: true };
  return Equal.equals(workspaceModels, machineModels)
    ? {}
    : { models: workspaceModels, workspaceModels };
}

export function ompSnapshot(
  settings: OmpSettings,
  checkedAt: string,
  probe: ProviderProbeResult,
  catalog?: OmpModelCatalog,
  commands?: ReturnType<typeof commandsFromOmp>,
): ServerProviderDraft {
  const models = ompSnapshotModels(settings, catalog);
  return {
    ...buildServerProvider({
      driver: OMP_PROVIDER,
      presentation: {
        displayName: "Oh My Pi",
        showInteractionModeToggle: false,
        reportsContextWindow: true,
        supportsConversationRollback: true,
        supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
      },
      enabled: settings.enabled,
      checkedAt,
      probe: {
        ...probe,
        auth:
          probe.auth.status === "authenticated" ? { ...probe.auth, canLogout: true } : probe.auth,
      },
      models,
      ...commands,
    }),
    setup: {
      canAuthenticate: probe.installed && settings.enabled,
      canInstall: settings.binaryPath === "omp",
    },
    configurableProviders: true,
    ...(probe.installed && settings.enabled
      ? { nativeSessions: { canList: true, canLoad: true, canResume: true, canDelete: true } }
      : {}),
  };
}

export const checkOmpStatus = Effect.fn("Omp.checkStatus")(function* (
  settings: OmpSettings,
  environment: NodeJS.ProcessEnv,
  cwd: string,
  windows: Map<string, number>,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const unknown = { status: "unknown" } as const;
  const env = providerProbeEnvironment(environment);
  if (!settings.enabled)
    return ompSnapshot(settings, checkedAt, {
      installed: false,
      version: null,
      status: "warning",
      auth: unknown,
    });
  const result = yield* run(settings.binaryPath, env, cwd, ["--version"]).pipe(
    Effect.timeout("6 seconds"),
    Effect.result,
  );
  const version = Result.isSuccess(result) ? parseCliVersionResult(result.success) : null;
  if (!version)
    return ompSnapshot(settings, checkedAt, {
      installed: !(Result.isFailure(result) && isCommandMissingCause(result.failure)),
      version: null,
      status: "error",
      auth: unknown,
      message: "Cannot run omp --version. Install Oh My Pi or check its binary path.",
    });
  const [listing, state] = yield* Effect.all(
    [
      run(settings.binaryPath, env, cwd, ["models", "--json", "--no-extensions"]).pipe(
        Effect.timeout("15 seconds"),
        Effect.option,
      ),
      probeOmpState(settings, env, cwd),
    ],
    { concurrency: 2 },
  );
  const catalog = ompModels(
    Option.isSome(listing) && listing.value.code === 0 ? listing.value.stdout : "",
    state ?? decodeOmpState(""),
  );
  if (catalog.listed) {
    windows.clear();
    for (const [slug, size] of catalog.windows) windows.set(slug, size);
    if (state?.active && windows.has(state.active))
      windows.set("default", windows.get(state.active)!);
  }
  const ready = catalog.models.length > 0;
  return ompSnapshot(
    settings,
    checkedAt,
    {
      installed: true,
      version,
      status: ready ? "ready" : "warning",
      auth: ready
        ? { status: "authenticated", type: "agent" }
        : catalog.listed
          ? { status: "unauthenticated" }
          : unknown,
      ...(ready
        ? {}
        : {
            message: catalog.listed
              ? "Run omp and use /login to configure a model."
              : "Model discovery failed. Check omp models --json or use Oh My Pi default.",
          }),
    },
    catalog,
    state?.commands,
  );
});

// Lists the workspace's models and commands without touching a session. Models come from the same
// CLI catalog as the machine snapshot so equal catalogs compare equal.
export const discoverOmpWorkspace = Effect.fn("Omp.workspace")(function* (
  settings: OmpSettings,
  environment: NodeJS.ProcessEnv,
  cwd: string,
) {
  const env = providerProbeEnvironment(environment);
  const [listing, state] = yield* Effect.all(
    [
      run(settings.binaryPath, env, cwd, ["models", "--json", "--no-extensions"]).pipe(
        Effect.timeout("15 seconds"),
        Effect.option,
      ),
      probeOmpState(settings, env, cwd),
    ],
    { concurrency: 2 },
  );
  const catalog = ompModels(
    Option.isSome(listing) && listing.value.code === 0 ? listing.value.stdout : "",
    state ?? decodeOmpState(""),
  );
  const models =
    state !== undefined && catalog.listed ? ompSnapshotModels(settings, catalog) : undefined;
  return { state, models };
});
