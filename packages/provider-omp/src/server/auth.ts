import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError, type ProviderAuthMethod } from "@t3tools/contracts/providerSetup";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { field, stringField } from "./generation.ts";
import { openOmpRpc, type OmpRpc } from "./rpc.ts";

const SIGN_IN_URL = /^https?:\/\//i;
const MAX_METHODS = 32;

const BASE_AUTH_ARGS = [
  "--mode",
  "rpc",
  "--no-session",
  "--no-tools",
  "--no-extensions",
  "--no-context-files",
  "--no-rules",
  "--no-title",
] as const;

const PREFERRED_LOGIN_PROVIDER_IDS = [
  "anthropic",
  "openai-codex",
  "openai",
  "google-gemini-cli",
  "google-antigravity",
  "github-copilot",
  "cursor",
  "opencode",
  "deepseek",
  "xai",
  "mistral",
  "openrouter",
] as const;

const PREFERRED_LOGIN_RANK = new Map<string, number>(
  PREFERRED_LOGIN_PROVIDER_IDS.map((id, index) => [id, index]),
);

function parseLoginProviders(data: unknown): ReadonlyArray<ProviderAuthMethod> {
  const raw = field(data, "providers");
  if (!Array.isArray(raw)) return [];
  const candidates: Array<{
    readonly method: ProviderAuthMethod;
    readonly authenticated: boolean;
    readonly rank: number;
    readonly order: number;
  }> = [];
  for (let order = 0; order < raw.length; order++) {
    const entry = raw[order];
    if (field(entry, "available") === false) continue;
    const id = stringField(entry, "id")?.trim();
    const name = stringField(entry, "name")?.trim() || id;
    if (!id || !name || id.length > 128) continue;
    const authenticated = field(entry, "authenticated") === true;
    candidates.push({
      authenticated,
      rank: PREFERRED_LOGIN_RANK.get(id) ?? PREFERRED_LOGIN_PROVIDER_IDS.length,
      order,
      method: {
        id,
        name,
        description: authenticated ? "Signed in" : null,
        type: "agent",
        ...(authenticated ? { canRemove: true } : {}),
      },
    });
  }
  candidates.sort((a, b) => {
    if (a.authenticated !== b.authenticated) return a.authenticated ? -1 : 1;
    if (a.rank !== b.rank) return a.rank - b.rank;
    return a.order - b.order;
  });
  return candidates.slice(0, MAX_METHODS).map((entry) => entry.method);
}

function parseAccountIds(data: unknown): ReadonlyArray<number> {
  const raw = field(data, "accounts");
  if (!Array.isArray(raw)) return [];
  const ids: number[] = [];
  for (const entry of raw) {
    const id = field(entry, "credentialId") ?? field(entry, "id");
    if (typeof id === "number" && Number.isInteger(id)) ids.push(id);
  }
  return ids;
}

function safeAuthErrorMessage(raw: string | undefined, fallback: string): string {
  if (!raw) return fallback;
  if (/secret input|interactive prompts/i.test(raw)) {
    return "This provider requires terminal sign-in. Run omp and use /login.";
  }
  if (/unknown oauth provider/i.test(raw)) {
    return "Oh My Pi does not recognize that sign-in provider.";
  }
  if (/cancelled|canceled|aborted/i.test(raw)) {
    return "Sign-in was cancelled.";
  }
  if (/expired|timeout|timed out/i.test(raw)) {
    return "Sign-in expired. Start again.";
  }
  return fallback;
}

export const logoutAllOmpAccounts = Effect.fn("OmpAuth.logoutAll")(function* (
  rpc: OmpRpc,
  providerFilter?: string,
) {
  const providersData = yield* rpc.request({ type: "get_login_providers" }, 15_000);
  const providers = field(providersData, "providers");
  if (!Array.isArray(providers)) return;
  for (const entry of providers) {
    const id = stringField(entry, "id");
    if (!id) continue;
    if (providerFilter !== undefined && id !== providerFilter) continue;
    if (providerFilter === undefined && field(entry, "authenticated") !== true) continue;
    const accountsData = yield* rpc.request(
      { type: "get_logout_accounts", providerId: id },
      15_000,
    );
    for (const credentialId of parseAccountIds(accountsData)) {
      yield* rpc.request({ type: "logout", providerId: id, credentialId }, 15_000);
    }
  }
});

export const makeOmpAuth = Effect.fn("makeOmpAuth")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly enabled: boolean;
  readonly binaryPath: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly agentDir: string | undefined;
  readonly connect?: typeof openOmpRpc | undefined;
  readonly onChanged: Effect.Effect<void>;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const hostEnv = yield* HostProcess.Environment;
  const connect = options.connect ?? openOmpRpc;

  const failure = (operation: string, detail: string, cause?: unknown) =>
    new ProviderSetupError({
      instanceId: options.instanceId,
      operation,
      detail,
      ...(cause === undefined ? {} : { cause }),
    });

  const openRpc = (operation: string) =>
    fs.makeDirectory(options.cwd, { recursive: true }).pipe(
      Effect.ignore,
      Effect.andThen(
        connect({
          command: options.binaryPath,
          cwd: options.cwd,
          env: options.environment,
          args: [...BASE_AUTH_ARGS, "--cwd", options.cwd],
        }),
      ),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(HostProcess.Platform, platform),
      Effect.provideService(HostProcess.Environment, hostEnv),
      Effect.mapError((cause) =>
        failure(operation, "Could not start Oh My Pi to manage sign-in.", cause),
      ),
    );

  const methods = options.enabled
    ? Effect.scoped(
        Effect.gen(function* () {
          const rpc = yield* openRpc("methods");
          const data = yield* rpc
            .request({ type: "get_login_providers" }, 15_000)
            .pipe(
              Effect.mapError((cause) =>
                failure("methods", "Could not read Oh My Pi sign-in providers.", cause),
              ),
            );
          return parseLoginProviders(data);
        }),
      )
    : Effect.succeed([] as ReadonlyArray<ProviderAuthMethod>);

  const authenticate = Effect.fn("OmpAuth.authenticate")(function* (
    methodId: string,
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    const rpc = yield* openRpc("start");
    let lastAuthUrl: string | undefined;
    const stopEvents = yield* Deferred.make<void>();
    const reader = yield* Queue.take(rpc.events).pipe(
      Effect.flatMap((frame) =>
        Effect.gen(function* () {
          if (frame.type !== "extension_ui_request") return;
          const method = stringField(frame, "method");
          const id = stringField(frame, "id");
          if (method === "open_url") {
            const candidate = stringField(frame, "launchUrl") ?? stringField(frame, "url");
            if (!candidate || !SIGN_IN_URL.test(candidate)) return;
            lastAuthUrl = candidate;
            yield* context.setInteraction({
              type: "browser",
              id: "browser",
              url: candidate,
              requiresConsent: false,
              acceptsCallback: false,
            });
            return;
          }
          if (!id) return;
          if (method === "input") {
            if (lastAuthUrl !== undefined) {
              yield* context.setInteraction(
                {
                  type: "browser",
                  id,
                  url: lastAuthUrl,
                  requiresConsent: false,
                  acceptsCallback: true,
                  callbackKind: "code",
                },
                undefined,
                (callbackUrl) =>
                  rpc
                    .send({ type: "extension_ui_response", id, value: callbackUrl })
                    .pipe(
                      Effect.mapError((cause) =>
                        failure("complete", "Could not deliver sign-in code to Oh My Pi.", cause),
                      ),
                    ),
              );
              return;
            }
            const label = stringField(frame, "title")?.trim() || "Response";
            yield* context.setInteraction(
              {
                type: "credentials",
                id,
                fields: [{ name: "value", label, secret: false }],
              },
              (response) => {
                if (response.type !== "credentials") return Effect.void;
                const value = response.values["value"] ?? "";
                return rpc
                  .send({ type: "extension_ui_response", id, value })
                  .pipe(
                    Effect.mapError((cause) =>
                      failure("respond", "Could not deliver input to Oh My Pi.", cause),
                    ),
                  );
              },
            );
            return;
          }
          if (["select", "confirm", "ask", "form", "editor"].includes(method ?? "")) {
            yield* rpc
              .send({ type: "extension_ui_response", id, cancelled: true })
              .pipe(Effect.ignore);
          }
        }),
      ),
      Effect.forever,
      Effect.raceFirst(Deferred.await(stopEvents)),
      Effect.ignore,
      Effect.forkIn(yield* Scope.Scope),
    );
    yield* rpc.request({ type: "login", providerId: methodId }, 600_000).pipe(
      Effect.ensuring(
        Deferred.succeed(stopEvents, undefined).pipe(Effect.andThen(Fiber.interrupt(reader))),
      ),
      Effect.mapError((cause) =>
        failure(
          "start",
          safeAuthErrorMessage(cause.detail, "Oh My Pi could not finish sign-in. Start again."),
        ),
      ),
    );
    yield* context.verifying;
    yield* options.onChanged;
  });

  const removeMethod = (providerId: string) =>
    Effect.scoped(
      Effect.gen(function* () {
        const rpc = yield* openRpc("removeMethod");
        yield* logoutAllOmpAccounts(rpc, providerId).pipe(
          Effect.mapError((cause) =>
            failure("removeMethod", "Oh My Pi could not remove that account.", cause),
          ),
        );
      }),
    ).pipe(Effect.andThen(options.onChanged));

  const logout = Effect.scoped(
    Effect.gen(function* () {
      const rpc = yield* openRpc("logout");
      yield* logoutAllOmpAccounts(rpc).pipe(
        Effect.mapError((cause) =>
          failure("logout", "Oh My Pi could not sign out. Try again.", cause),
        ),
      );
    }),
  ).pipe(
    Effect.timeoutOrElse({
      duration: "30 seconds",
      orElse: () => Effect.fail(failure("logout", "Oh My Pi did not finish signing out in time.")),
    }),
    Effect.andThen(options.onChanged),
    Effect.as("Signed out of Oh My Pi."),
  );

  const controller = yield* ProviderAuthFlow.make({
    instanceId: options.instanceId,
    credentialBinding: {
      owner: "provider",
      key: `omp-login:${options.agentDir ?? options.instanceId}`,
    },
    methods,
    refreshMethodsAfterAuth: true,
    authenticate,
    removeMethod,
    logout,
  });
  return controller;
});
