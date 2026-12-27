import {
  AcpRegistryOperationError,
  type AcpRegistryConfigurableProvider,
  type AcpRegistryListProvidersResult,
} from "@t3tools/contracts/acpRegistry";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  isMap,
  isScalar,
  isSeq,
  parseDocument,
  type YamlDocument,
} from "@t3tools/shared/schemaYaml";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Semaphore from "effect/Semaphore";
import { ompAgentDirectory } from "./usage.ts";

// Chat transports OMP accepts in models.yml provider `api` / model `api`. The RPC contract
// carries at most 16 protocols; an existing provider's api is prepended when it falls outside.
export const OMP_PROVIDER_APIS = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
  "openai-codex-responses",
  "azure-openai-responses",
  "bedrock-converse-stream",
  "google-vertex",
] as const;

const MAX_PROVIDERS = 64;
const MAX_SUPPORTED = 16;
const MAX_PROVIDER_ID = 256;
const MAX_PROTOCOL = 64;
const MAX_BASE_URL = 2_048;
const MAX_HEADERS = 32;
const MAX_HEADER_NAME = 128;
const MAX_HEADER_VALUE = 8_192;
const MAX_API_KEY = 8_192;
const RESERVED_PROVIDER_IDS = new Set(["__proto__", "constructor", "prototype"]);
// One shared lock: multiple OMP instances edit the same models.yml and config.yml.
const configWriteLock = Semaphore.makeUnsafe(1);

type FailureReason = "providers_list_failed" | "provider_configuration_failed";

export interface OmpProviderManager {
  readonly listProviders: (
    cwd: string,
  ) => Effect.Effect<AcpRegistryListProvidersResult, AcpRegistryOperationError>;
  readonly setProvider: (input: {
    readonly cwd: string;
    readonly providerId: string;
    readonly apiType: string;
    readonly baseUrl: string;
    readonly headers?: Readonly<Record<string, string>> | undefined;
    readonly apiKey?: string | undefined;
  }) => Effect.Effect<void, AcpRegistryOperationError>;
  readonly disableProvider: (input: {
    readonly cwd: string;
    readonly providerId: string;
  }) => Effect.Effect<void, AcpRegistryOperationError>;
}

const failure = (reason: FailureReason, message: string) =>
  new AcpRegistryOperationError({ reason, message });

interface ParsedOmpYaml {
  readonly doc: YamlDocument;
  readonly data: unknown;
}

const nonEmptyString = (value: unknown) =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;

const hasControlCharacter = (value: string) => {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
};

const hasEntries = (value: unknown) => Predicate.isObject(value) && Object.values(value).length > 0;

const parse = (source: string): ParsedOmpYaml | undefined => {
  try {
    const doc: YamlDocument = parseDocument(source);
    if (doc.errors.length > 0) return undefined;
    const data: unknown = doc.toJS();
    if (data === null) doc.contents = doc.createNode({});
    else if (!isMap(doc.contents)) return undefined;
    return { doc, data };
  } catch {
    return undefined;
  }
};

const parseYaml = (source: string, reason: FailureReason, label: string) => {
  const parsed = parse(source);
  if (parsed === undefined)
    return Effect.fail(failure(reason, `Oh My Pi ${label} is not valid YAML.`));
  return Effect.succeed(parsed);
};

const invalid = (reason: FailureReason, message: string) => Effect.fail(failure(reason, message));

const providerApi = (config: Record<string, unknown>): string | undefined => {
  const explicit = nonEmptyString(config.api);
  if (explicit !== undefined) return explicit;
  if (config.type !== undefined) return "openai-completions";
  const models = Array.isArray(config.models) ? config.models : [];
  for (const model of models) {
    if (!Predicate.isObject(model)) continue;
    const api = nonEmptyString(model.api);
    if (api !== undefined) return api;
  }
  return "openai-completions";
};

const supportedProtocols = (api: string | undefined): ReadonlyArray<string> => {
  const supported: Array<string> = [...OMP_PROVIDER_APIS];
  if (api !== undefined && !supported.includes(api)) supported.unshift(api);
  return [...new Set(supported)].slice(0, MAX_SUPPORTED);
};

const normalizeProviderId = (providerId: string): string | undefined => {
  const trimmed = providerId.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_PROVIDER_ID ||
    RESERVED_PROVIDER_IDS.has(trimmed) ||
    hasControlCharacter(trimmed)
  )
    return undefined;
  return trimmed;
};

const normalizeBaseUrl = (baseUrl: string): string | undefined => {
  const trimmed = baseUrl.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_BASE_URL) return undefined;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  if (url.username !== "" || url.password !== "" || url.search || url.hash) return undefined;
  return trimmed;
};

const normalizeHeaders = (
  headers: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined | "invalid" => {
  if (headers === undefined) return undefined;
  const entries = Object.entries(headers);
  if (entries.length > MAX_HEADERS) return "invalid";
  const normalized: Record<string, string> = {};
  for (const [name, value] of entries) {
    if (
      name.length === 0 ||
      name.length > MAX_HEADER_NAME ||
      name.trim() !== name ||
      hasControlCharacter(name) ||
      typeof value !== "string" ||
      value.trimStart().startsWith("!") ||
      value.length > MAX_HEADER_VALUE ||
      hasControlCharacter(value)
    )
      return "invalid";
    normalized[name] = value;
  }
  return normalized;
};

const normalizeApiKey = (
  apiKey: string | undefined,
):
  | { readonly kind: "keep" }
  | { readonly kind: "clear" }
  | { readonly kind: "set"; readonly value: string }
  | { readonly kind: "invalid" } => {
  if (apiKey === undefined) return { kind: "keep" };
  const trimmed = apiKey.trim();
  if (trimmed.length === 0) return { kind: "clear" };
  // OMP evaluates !command values locally. The settings RPC only writes data.
  if (trimmed.startsWith("!") || trimmed.length > MAX_API_KEY || hasControlCharacter(trimmed))
    return { kind: "invalid" };
  return { kind: "set", value: trimmed };
};

export const makeOmpProviders = Effect.fn("Omp.providers")(function* (
  environment: NodeJS.ProcessEnv,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const agentDir = yield* ompAgentDirectory(environment);

  const exists = (filePath: string) =>
    fs.stat(filePath).pipe(
      Effect.as(true),
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(false),
      ),
      Effect.orElseSucceed(() => false),
    );

  // OMP reads <agent>/models.yml, falls back to models.yaml, and migrates legacy JSON when neither exists.
  const resolveModelsFile = Effect.fn("Omp.resolveModelsFile")(function* () {
    const base = path.join(agentDir!, "models");
    const yml = `${base}.yml`;
    const yaml = `${base}.yaml`;
    if (yield* exists(yml)) return { path: yml, legacy: false };
    if (yield* exists(yaml)) return { path: yaml, legacy: false };
    return { path: yml, legacy: yield* exists(`${base}.json`) };
  });

  const resolveConfigFile = Effect.fn("Omp.resolveConfigFile")(function* () {
    const base = path.join(agentDir!, "config");
    const yml = `${base}.yml`;
    const yaml = `${base}.yaml`;
    if (yield* exists(yml)) return { path: yml, legacy: false };
    if (yield* exists(yaml)) return { path: yaml, legacy: false };
    return { path: yml, legacy: yield* exists(path.join(agentDir!, "settings.json")) };
  });

  const readText = (filePath: string, reason: FailureReason) =>
    fs.readFileString(filePath).pipe(
      Effect.map((text) => text as string | undefined),
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
      Effect.mapError(() => failure(reason, "Could not read the Oh My Pi provider configuration.")),
    );

  const writeAtomic = Effect.fn("Omp.writeConfig")(function* (
    filePath: string,
    contents: string,
    ownerOnly = false,
  ) {
    const file = yield* fs.lstat(filePath).pipe(
      Effect.catchIf(
        (e) => e.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
      Effect.mapError(() =>
        failure("provider_configuration_failed", "Could not inspect the OMP configuration file."),
      ),
    );
    if (file && file.type !== "File")
      return yield* invalid(
        "provider_configuration_failed",
        "Edit linked OMP files directly to keep credentials out of shared configurations.",
      );
    yield* writeFileStringAtomically({ filePath, contents, ownerOnly }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HostProcess.Platform, platform),
      Effect.mapError(() =>
        failure(
          "provider_configuration_failed",
          "Could not write the Oh My Pi provider configuration.",
        ),
      ),
    );
  });

  const requireAgentDir = (reason: FailureReason) =>
    agentDir === undefined
      ? invalid(reason, "Oh My Pi's agent directory could not be resolved.")
      : Effect.succeed(agentDir);

  const readDisabledProviderIds = Effect.fn("Omp.readDisabledProviderIds")(function* (
    reason: FailureReason,
  ) {
    yield* requireAgentDir(reason);
    const configFile = yield* resolveConfigFile();
    if (configFile.legacy)
      return yield* invalid(
        reason,
        "Oh My Pi still uses legacy settings.json. Run omp once to migrate it to config.yml.",
      );
    const source = yield* readText(configFile.path, reason);
    if (source === undefined || source.trim().length === 0) return new Set<string>();
    const { data } = yield* parseYaml(source, reason, "config.yml");
    const list = Predicate.isObject(data) ? data.disabledProviders : undefined;
    if (!Array.isArray(list)) return new Set<string>();
    return new Set(list.filter((entry): entry is string => typeof entry === "string"));
  });

  const listProviders = Effect.fn("Omp.listProviders")(function* (_cwd: string) {
    const reason: FailureReason = "providers_list_failed";
    yield* requireAgentDir(reason);
    const modelsFile = yield* resolveModelsFile();
    if (modelsFile.legacy)
      return yield* invalid(
        reason,
        "Oh My Pi still uses legacy models.json. Run omp once to migrate it to models.yml.",
      );
    const source = yield* readText(modelsFile.path, reason);
    if (source === undefined || source.trim().length === 0)
      return { providers: [] } satisfies AcpRegistryListProvidersResult;
    const { data } = yield* parseYaml(source, reason, "models.yml");
    const disabled = yield* readDisabledProviderIds(reason);
    const rawProviders = Predicate.isObject(data) ? data.providers : undefined;
    if (rawProviders !== undefined && rawProviders !== null && !Predicate.isObject(rawProviders))
      return yield* invalid(reason, "Oh My Pi models.yml providers must be a mapping.");
    const providers: Array<AcpRegistryConfigurableProvider> = [];
    for (const [providerId, raw] of Object.entries(
      Predicate.isObject(rawProviders) ? rawProviders : {},
    )) {
      if (providers.length >= MAX_PROVIDERS) break;
      if (
        providerId.length === 0 ||
        providerId.length > MAX_PROVIDER_ID ||
        providerId.trim() !== providerId ||
        RESERVED_PROVIDER_IDS.has(providerId) ||
        !Predicate.isObject(raw)
      )
        continue;
      const baseUrl = typeof raw.baseUrl === "string" ? raw.baseUrl.trim() : "";
      if (baseUrl && !normalizeBaseUrl(baseUrl)) continue;
      const apiType = providerApi(raw);
      if (apiType === undefined || apiType.length === 0 || apiType.length > MAX_PROTOCOL) continue;
      providers.push({
        providerId,
        supported: supportedProtocols(apiType),
        required: false,
        current: { apiType, baseUrl },
        disabled: disabled.has(providerId),
        hasApiKey: nonEmptyString(raw.apiKey) !== undefined,
        hasHeaders: hasEntries(raw.headers),
      });
    }
    return { providers } satisfies AcpRegistryListProvidersResult;
  });

  const setProvider = (input: {
    readonly cwd: string;
    readonly providerId: string;
    readonly apiType: string;
    readonly baseUrl: string;
    readonly headers?: Readonly<Record<string, string>> | undefined;
    readonly apiKey?: string | undefined;
  }) =>
    configWriteLock
      .withPermits(1)(
        Effect.gen(function* () {
          const reason: FailureReason = "provider_configuration_failed";
          yield* requireAgentDir(reason);
          const providerId = normalizeProviderId(input.providerId);
          if (providerId === undefined)
            return yield* invalid(reason, "Provider ID must be a short, non-empty identifier.");
          const apiType = input.apiType.trim();
          if (apiType.length === 0 || apiType.length > MAX_PROTOCOL)
            return yield* invalid(reason, "Provider protocol must be a short, non-empty name.");
          const baseUrl = normalizeBaseUrl(input.baseUrl);
          if (baseUrl === undefined && input.baseUrl !== "")
            return yield* invalid(
              reason,
              "Base URL must be an http(s) URL without embedded credentials.",
            );
          const headers = normalizeHeaders(input.headers);
          if (headers === "invalid")
            return yield* invalid(
              reason,
              "Provider headers must be at most 32 single-line string entries.",
            );
          const apiKey = normalizeApiKey(input.apiKey);
          if (apiKey.kind === "invalid")
            return yield* invalid(reason, "Provider API key must be a single-line string.");

          const modelsFile = yield* resolveModelsFile();
          if (modelsFile.legacy)
            return yield* invalid(
              reason,
              "Oh My Pi still uses legacy models.json. Run omp once to migrate it to models.yml.",
            );
          const configFile = yield* resolveConfigFile();
          if (configFile.legacy)
            return yield* invalid(
              reason,
              "Oh My Pi still uses legacy settings.json. Run omp once to migrate it to config.yml.",
            );

          const modelsSource = yield* readText(modelsFile.path, reason);
          const modelsDoc =
            modelsSource === undefined || modelsSource.trim().length === 0
              ? yield* parseYaml("", reason, "models.yml")
              : yield* parseYaml(modelsSource, reason, "models.yml");
          const modelsData = modelsDoc.data;
          const providersValue = Predicate.isObject(modelsData) ? modelsData.providers : undefined;
          if (
            providersValue !== undefined &&
            providersValue !== null &&
            !Predicate.isObject(providersValue)
          )
            return yield* invalid(reason, "Oh My Pi models.yml providers must be a mapping.");
          const existingProviders = Predicate.isObject(providersValue) ? providersValue : {};
          const existing = Object.hasOwn(existingProviders, providerId)
            ? existingProviders[providerId]
            : undefined;
          if (existing !== undefined && !Predicate.isObject(existing))
            return yield* invalid(reason, `Provider ${providerId} in models.yml is not a mapping.`);
          const existingApi = Predicate.isObject(existing) ? providerApi(existing) : undefined;
          if (
            !(OMP_PROVIDER_APIS as ReadonlyArray<string>).includes(apiType) &&
            apiType !== existingApi
          )
            return yield* invalid(reason, `Oh My Pi does not support the ${apiType} protocol.`);
          const existingBaseUrl = Predicate.isObject(existing)
            ? nonEmptyString(existing.baseUrl)
            : undefined;
          // A key or headers configured for another endpoint must never follow a base URL change.
          const endpointChanged = existingBaseUrl !== baseUrl;
          if (
            !baseUrl &&
            (!existing ||
              endpointChanged ||
              apiType !== existingApi ||
              apiKey.kind !== "keep" ||
              headers !== undefined)
          ) {
            return yield* invalid(
              reason,
              "Only an existing provider with an inherited URL can be enabled without a base URL.",
            );
          }

          // Parse the config layer before touching either file so a failing config never leaves a partial save.
          const configSource = yield* readText(configFile.path, reason);
          let configDoc: ParsedOmpYaml | undefined;
          if (configSource !== undefined && configSource.trim().length > 0) {
            configDoc = yield* parseYaml(configSource, reason, "config.yml");
            const disabledValue = Predicate.isObject(configDoc.data)
              ? configDoc.data.disabledProviders
              : undefined;
            if (
              disabledValue !== undefined &&
              disabledValue !== null &&
              !Array.isArray(disabledValue)
            )
              return yield* invalid(reason, "Oh My Pi disabledProviders must be a list.");
          }
          const configNode = configDoc?.doc.get("disabledProviders", true);
          let configChanged = false;
          if (configDoc !== undefined && isSeq(configNode)) {
            const before = configNode.items.length;
            configNode.items = configNode.items.filter(
              (entry) => !(isScalar(entry) && entry.value === providerId),
            );
            configChanged = configNode.items.length !== before;
          }

          // Enabling an inherited provider only changes disabledProviders. Writing even
          // a default protocol or URL here would shadow its native configuration.
          if (!baseUrl) {
            if (configDoc && configChanged)
              yield* writeAtomic(configFile.path, configDoc.doc.toString());
            return;
          }
          const doc = modelsDoc.doc;
          const providersNode = doc.get("providers", true);
          if (!isMap(providersNode)) {
            if (
              providersNode !== undefined &&
              !(isScalar(providersNode) && providersNode.value === null)
            )
              return yield* invalid(reason, "Oh My Pi models.yml providers must be a mapping.");
            doc.set("providers", doc.createNode({}));
          }
          const providerNode = doc.getIn(["providers", providerId], true);
          if (!isMap(providerNode)) {
            if (providerNode !== undefined)
              return yield* invalid(
                reason,
                `Provider ${providerId} in models.yml is not a mapping.`,
              );
            doc.setIn(["providers", providerId], doc.createNode({}));
          }
          doc.setIn(["providers", providerId, "baseUrl"], baseUrl);
          doc.setIn(["providers", providerId, "api"], apiType);

          if (apiKey.kind === "set") doc.setIn(["providers", providerId, "apiKey"], apiKey.value);
          else if (apiKey.kind === "clear" || endpointChanged)
            doc.deleteIn(["providers", providerId, "apiKey"]);

          if (headers !== undefined) {
            if (Object.keys(headers).length === 0)
              doc.deleteIn(["providers", providerId, "headers"]);
            else doc.setIn(["providers", providerId, "headers"], doc.createNode(headers));
          } else if (endpointChanged) {
            doc.deleteIn(["providers", providerId, "headers"]);
          }

          yield* writeAtomic(modelsFile.path, doc.toString(), true);
          if (configDoc !== undefined && configChanged)
            yield* writeAtomic(configFile.path, configDoc.doc.toString());
        }),
      )
      .pipe(Effect.asVoid);

  const disableProvider = (input: { readonly cwd: string; readonly providerId: string }) =>
    configWriteLock
      .withPermits(1)(
        Effect.gen(function* () {
          const reason: FailureReason = "provider_configuration_failed";
          yield* requireAgentDir(reason);
          const providerId = normalizeProviderId(input.providerId);
          if (providerId === undefined)
            return yield* invalid(reason, "Provider ID must be a short, non-empty identifier.");

          const modelsFile = yield* resolveModelsFile();
          if (modelsFile.legacy)
            return yield* invalid(
              reason,
              "Oh My Pi still uses legacy models.json. Run omp once to migrate it to models.yml.",
            );
          const modelsSource = yield* readText(modelsFile.path, reason);
          if (modelsSource === undefined || modelsSource.trim().length === 0)
            return yield* invalid(
              reason,
              `Provider ${providerId} is not configured in models.yml.`,
            );
          const modelsDoc = yield* parseYaml(modelsSource, reason, "models.yml");
          const providersValue = Predicate.isObject(modelsDoc.data)
            ? modelsDoc.data.providers
            : undefined;
          const providerValue =
            Predicate.isObject(providersValue) && Object.hasOwn(providersValue, providerId)
              ? providersValue[providerId]
              : undefined;
          if (!Predicate.isObject(providerValue))
            return yield* invalid(
              reason,
              `Provider ${providerId} is not configured in models.yml.`,
            );

          const configFile = yield* resolveConfigFile();
          if (configFile.legacy)
            return yield* invalid(
              reason,
              "Oh My Pi still uses legacy settings.json. Run omp once to migrate it to config.yml.",
            );
          const configSource = yield* readText(configFile.path, reason);
          const configParsed =
            configSource === undefined || configSource.trim().length === 0
              ? yield* parseYaml("", reason, "config.yml")
              : yield* parseYaml(configSource, reason, "config.yml");
          const doc = configParsed.doc;
          const root = doc.get("disabledProviders", true);
          if (isSeq(root)) {
            if (root.items.some((entry) => isScalar(entry) && entry.value === providerId)) return;
            root.items.push(doc.createNode(providerId));
          } else if (root === undefined || (isScalar(root) && root.value === null)) {
            doc.set("disabledProviders", doc.createNode([providerId]));
          } else {
            return yield* invalid(reason, "Oh My Pi disabledProviders must be a list.");
          }
          yield* writeAtomic(configFile.path, doc.toString());
        }),
      )
      .pipe(Effect.asVoid);

  return {
    listProviders,
    setProvider,
    disableProvider,
  } satisfies OmpProviderManager;
});
