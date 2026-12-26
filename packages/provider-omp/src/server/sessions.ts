import { AcpRegistryOperationError } from "@t3tools/contracts/acpRegistry";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { AcpRegistrySettings } from "@t3tools/provider-acp-registry/settings";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import {
  deleteAcpRegistrySession,
  listAcpRegistrySessions,
  makeAcpRegistrySessionPages,
} from "@t3tools/provider-acp-registry/server/local";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type { OmpSettings } from "../settings.ts";

const decodeLocal = Schema.decodeSync(AcpRegistrySettings);
export function ompLocalInput(
  instanceId: ProviderInstanceId,
  settings: OmpSettings,
  environment: NodeJS.ProcessEnv,
  toolLess = false,
) {
  return {
    instanceId,
    environment,
    settings: decodeLocal({
      source: "local",
      enabled: settings.enabled,
      commandPath: settings.binaryPath,
      commandArgs: [
        "acp",
        "--approval-mode=always-ask",
        ...(toolLess ? ["--no-tools", "--no-title"] : []),
      ],
      customModels: settings.customModels,
      authMethodId: "agent",
    }),
  };
}

export const makeOmpSessions = Effect.fn("Omp.sessions")(function* (
  input: ReturnType<typeof ompLocalInput>,
) {
  const pages = yield* makeAcpRegistrySessionPages;
  const catalog = yield* AcpRegistrySupport.AcpRegistryCatalog;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const random = yield* SecureRandom.SecureRandom;
  type SessionManagementEnv =
    | AcpRegistrySupport.AcpRegistryCatalog
    | ChildProcessSpawner.ChildProcessSpawner
    | SecureRandom.SecureRandom;
  const unsupported = (reason: "logout_unsupported" | "providers_unsupported") =>
    Effect.fail(
      new AcpRegistryOperationError({
        reason,
        message: "Manage Oh My Pi accounts and provider configuration in omp.",
      }),
    );
  const provide = <A, E>(effect: Effect.Effect<A, E, SessionManagementEnv>): Effect.Effect<A, E> =>
    effect.pipe(
      Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(SecureRandom.SecureRandom, random),
    );
  return {
    listSessions: (
      query: Parameters<NonNullable<ProviderInstance["acpSessionManagement"]>["listSessions"]>[0],
    ) =>
      provide(
        pages.list(query, (cursor) =>
          listAcpRegistrySessions({
            ...input,
            cwd: query.cwd,
            ...(cursor === undefined ? {} : { cursor }),
          }),
        ),
      ),
    deleteSession: (
      query: Parameters<NonNullable<ProviderInstance["acpSessionManagement"]>["deleteSession"]>[0],
    ) =>
      provide(deleteAcpRegistrySession({ ...input, cwd: query.cwd, sessionId: query.sessionId })),
    logout: () => unsupported("logout_unsupported"),
    listProviders: () => unsupported("providers_unsupported"),
    setProvider: () => unsupported("providers_unsupported"),
    disableProvider: () => unsupported("providers_unsupported"),
  } satisfies NonNullable<ProviderInstance["acpSessionManagement"]>;
});
