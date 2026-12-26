import { type ServerProvider } from "@t3tools/contracts/server";
import { OmpSettings } from "../settings.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import {
  makeLazyProviderAdapter,
  makeLazyProviderTextGeneration,
} from "@t3tools/provider-core/server/lazyAdapter";
import { acpSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import type * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as DateTime from "effect/DateTime";
import {
  checkOmpStatus,
  OMP_PROVIDER as DRIVER_KIND,
  ompSnapshot,
  probeOmpState,
  type commandsFromOmp,
} from "./status.ts";
import { makeOmpSessions, ompLocalInput } from "./sessions.ts";
import { ompUsageReader } from "./usage.ts";

const decodeSettings = Schema.decodeSync(OmpSettings);
const maintenance = makeManualOnlyProviderMaintenanceCapabilities({
  provider: DRIVER_KIND,
  packageName: null,
});
export type OmpDriverEnv =
  | ProviderHost.ProviderHost
  | FileSystem.FileSystem
  | Path.Path
  | SecureRandom.SecureRandom
  | ChildProcessSpawner.ChildProcessSpawner
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | ProviderEventLoggers.ProviderEventLoggers
  | AcpRegistrySupport.AcpRegistryCatalog;

export const OmpDriver: ProviderDriver<OmpSettings, OmpDriverEnv, Path.Path> = {
  driverKind: DRIVER_KIND,
  metadata: { displayName: "Oh My Pi", supportsMultipleInstances: true },
  usage: ompUsageReader,
  configSchema: OmpSettings,
  defaultConfig: () => decodeSettings({}),
  create: Effect.fn("OmpDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const processEnv = yield* mergeProviderInstanceEnvironment(environment);
    const settings = {
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath || "omp", yield* HostProcess.HomeDirectory),
    };
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER_KIND,
      instanceId,
    });
    const stamp = withInstanceIdentity({
      instanceId,
      driverKind: DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const host = yield* ProviderHost.ProviderHost;
    const probeDir = path.join(host.paths.providerStatusCacheDir, "omp-status-probe");
    const catalogs = new Map<string, ReturnType<typeof commandsFromOmp>>();
    const windows = new Map<string, number>();
    const source = yield* makeProviderSnapshotSettingsSource(settings);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<OmpSettings>>({
      resolveMaintenance: () => Effect.succeed(maintenance),
      getSettings: source.getSettings,
      streamSettings: source.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: () =>
        DateTime.now.pipe(
          Effect.map((now) =>
            stamp(
              ompSnapshot(settings, DateTime.formatIso(now), {
                installed: false,
                version: null,
                status: "warning",
                auth: { status: "unknown" },
              }),
            ),
          ),
        ),
      checkProvider: fs
        .makeDirectory(probeDir, { recursive: true })
        .pipe(
          Effect.ignore,
          Effect.andThen(checkOmpStatus(settings, processEnv, probeDir, windows)),
          Effect.map(stamp),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build Oh My Pi snapshot.",
            cause,
          }),
      ),
    );
    const orchestrationAdapter = yield* makeLazyProviderAdapter({
      instanceId,
      driver: DRIVER_KIND,
      planSelectionTransition: (transition) => Effect.succeed(acpSelectionTransition(transition)),
      loadModule: () => import("./adapter.ts"),
      create: ({ makeOmpAdapter }) =>
        makeOmpAdapter({ instanceId, settings, environment: processEnv, windows, catalogs }),
    });
    const textGeneration = yield* makeLazyProviderTextGeneration({
      driver: DRIVER_KIND,
      load: Effect.promise(() => import("@t3tools/provider-acp-registry/server/local")).pipe(
        Effect.flatMap(({ makeAcpRegistryTextGeneration }) =>
          makeAcpRegistryTextGeneration(ompLocalInput(instanceId, settings, processEnv, true)),
        ),
      ),
    });
    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      orchestrationAdapter,
      textGeneration,
      acpSessionManagement: yield* makeOmpSessions(ompLocalInput(instanceId, settings, processEnv)),
      invalidateCaches: Effect.sync(() => catalogs.clear()),
      snapshotForCwd: Effect.fn("Omp.workspace")(function* (cwd: string) {
        const machine: ServerProvider = yield* snapshot.getSnapshot;
        if (!enabled || !machine.installed) return machine;
        const before = catalogs.get(cwd);
        const state = yield* probeOmpState(settings, processEnv, cwd).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        if (state && catalogs.get(cwd) === before) catalogs.set(cwd, state.commands);
        const commands = catalogs.get(cwd);
        return { ...machine, ...commands, slashCommandsPending: commands === undefined };
      }),
    } satisfies ProviderInstance;
  }),
};
