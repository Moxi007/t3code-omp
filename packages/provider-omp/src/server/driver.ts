import { AcpRegistryOperationError } from "@t3tools/contracts/acpRegistry";
import { type ServerProvider } from "@t3tools/contracts/server";
import { withUsageAccess } from "@t3tools/provider-core/server/usageLimits";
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
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as DateTime from "effect/DateTime";
import {
  checkOmpStatus,
  OMP_PROVIDER as DRIVER_KIND,
  ompSnapshot,
  probeOmpState,
  type OmpCommands,
} from "./status.ts";
import { makeOmpAuth } from "./auth.ts";
import { makeOmpSessions } from "./sessions.ts";
import { makeOmpTextGeneration } from "./generation.ts";
import { makeOmpRpcAdapter } from "./rpcAdapter.ts";
import { ompAgentDirectory, ompUsageReader } from "./usage.ts";
import { readOmpUsageLimits } from "./usageLimits.ts";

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
  | McpProviderSessions.McpProviderSessions;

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
    usageAccess = Effect.succeed(false),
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
    yield* fs.makeDirectory(probeDir, { recursive: true }).pipe(Effect.ignore);
    const catalogs = new Map<string, OmpCommands>();
    const windows = new Map<string, number>();
    const source = yield* makeProviderSnapshotSettingsSource(settings);
    const checkUsageLimits = withUsageAccess(
      usageAccess,
      readOmpUsageLimits({
        binaryPath: settings.binaryPath,
        enabled,
        environment: processEnv,
        cwd: probeDir,
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fs),
      ),
    );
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
      checkProvider: fs.makeDirectory(probeDir, { recursive: true }).pipe(
        Effect.ignore,
        Effect.andThen(checkOmpStatus(settings, processEnv, probeDir, windows)),
        Effect.filterOrElse(
          (provider) =>
            !(provider.enabled && provider.installed && provider.auth.status !== "unauthenticated"),
          (provider) =>
            checkUsageLimits.pipe(Effect.map((usageLimits) => ({ ...provider, usageLimits }))),
        ),
        Effect.map(stamp),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ),
      checkUsageLimits,
      refreshUsageOnInterval: checkUsageLimits,
      recoverUsageOnInterval: true,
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
    const agentDir = yield* ompAgentDirectory(processEnv);
    const auth = yield* makeOmpAuth({
      instanceId,
      enabled,
      binaryPath: settings.binaryPath,
      environment: processEnv,
      cwd: probeDir,
      agentDir,
      onChanged: snapshot.refresh.pipe(Effect.asVoid, Effect.ignore),
    });
    const orchestrationAdapter = yield* makeOmpRpcAdapter({
      instanceId,
      settings,
      environment: processEnv,
      windows,
      catalogs,
    });
    const textGeneration = yield* makeOmpTextGeneration(settings, processEnv);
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
      investigatesCheckout: true,
      auth,
      acpSessionManagement: yield* makeOmpSessions(processEnv, {
        logout: () =>
          auth.logout(Effect.void).pipe(
            Effect.asVoid,
            Effect.mapError(
              (cause) =>
                new AcpRegistryOperationError({
                  reason: "logout_failed",
                  message: cause.detail,
                  cause,
                }),
            ),
          ),
      }),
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
