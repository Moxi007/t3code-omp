import type { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import * as Adapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { field, modelSelector, stringField } from "./generation.ts";
import { openOmpRpc, type OmpRpc } from "./rpc.ts";
import { OMP_PROVIDER as driver } from "./status.ts";

const isProtocolError = Schema.is(Adapter.ProviderAdapterProtocolError);

const DEFAULT_RESERVE_TOKENS = 16_384;
const SMALL_WINDOW_BOUNDARY = 32_768;
const BG_COMPACTION_TIMEOUT_MS = 5 * 60_000;
const BG_COMPACTION_DIR = ".t3-bg-compaction";

const decodeJsonObject = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const INVALIDATING_TAIL_TYPES = new Set(["compaction", "branch_summary", "clear_context"]);

export interface PreparedOmpCopy {
  readonly copyPath: string;
  readonly compactionEntryId: string;
  readonly sourceSessionFile: string;
}

export function ompCompactionThreshold(
  contextWindow: number | undefined,
  autoCompactionEnabled: boolean | undefined,
): number | undefined {
  if (autoCompactionEnabled === false) return undefined;
  if (contextWindow === undefined || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return undefined;
  }
  return contextWindow > SMALL_WINDOW_BOUNDARY
    ? contextWindow - DEFAULT_RESERVE_TOKENS
    : Math.floor(contextWindow * 0.85);
}

export function selectOmpCompactionCutPoint(jsonlText: string):
  | {
      readonly cutPoint: string;
      readonly prefixLines: ReadonlyArray<string>;
      readonly headerIndex: number;
      readonly header: Record<string, unknown>;
    }
  | undefined {
  const rawLines = jsonlText.split(/\r?\n/);
  const lines = rawLines.filter((line) => line.trim().length > 0);
  if (lines.length < 2) return undefined;

  let headerIndex = -1;
  let header: Record<string, unknown> | undefined;
  for (let i = 0; i < Math.min(2, lines.length); i++) {
    const parsed = decodeJsonObject(lines[i]!);
    if (parsed._tag === "None" || !Predicate.isObject(parsed.value)) continue;
    const type = parsed.value["type"];
    if (type === "title") continue;
    if (type === "session" && stringField(parsed.value, "id")) {
      headerIndex = i;
      header = parsed.value;
      break;
    }
  }
  if (headerIndex < 0 || header === undefined) return undefined;

  for (let i = lines.length - 1; i > headerIndex; i--) {
    const parsed = decodeJsonObject(lines[i]!);
    if (parsed._tag === "None" || !Predicate.isObject(parsed.value)) continue;
    const entry = parsed.value;
    if (entry["type"] !== "message") continue;
    const id = stringField(entry, "id");
    const message = field(entry, "message");
    if (!id || field(message, "role") !== "assistant") continue;
    const stopReason = stringField(message, "stopReason");
    if (stopReason === "toolUse" || stopReason === "error" || stopReason === "aborted") continue;
    return {
      cutPoint: id,
      prefixLines: lines.slice(0, i + 1),
      headerIndex,
      header,
    };
  }
  return undefined;
}

export function lastCompactionEntryId(jsonlText: string): string | undefined {
  const lines = jsonlText.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length === 0) return undefined;
  const parsed = decodeJsonObject(lines.at(-1)!);
  if (parsed._tag === "None" || !Predicate.isObject(parsed.value)) return undefined;
  if (parsed.value["type"] !== "compaction") return undefined;
  return stringField(parsed.value, "id");
}

export function buildOmpCompactionTailLines(
  tailEntries: ReadonlyArray<unknown>,
  cutPoint: string,
  copyCompactionEntryId: string,
): ReadonlyArray<string> | undefined {
  if (tailEntries.length === 0) return [];
  const first = tailEntries[0];
  if (!Predicate.isObject(first) || first["parentId"] !== cutPoint) return undefined;
  const lines: string[] = [];
  for (let i = 0; i < tailEntries.length; i++) {
    const entry = tailEntries[i];
    if (!Predicate.isObject(entry)) return undefined;
    const type = stringField(entry, "type");
    if (type !== undefined && INVALIDATING_TAIL_TYPES.has(type)) return undefined;
    lines.push(encodeJson(i === 0 ? { ...entry, parentId: copyCompactionEntryId } : entry));
  }
  return lines;
}

const protocol = (detail: string, cause?: unknown) =>
  new Adapter.ProviderAdapterProtocolError({ driver, detail, cause });

export function fileSafeIsoTimestamp(now: DateTime.Utc): string {
  return DateTime.formatIso(now).replaceAll(":", "-").replaceAll(".", "-");
}

export function makeOmpBackgroundCompaction(input: {
  readonly binaryPath: string;
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly random: SecureRandom.SecureRandom["Service"];
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly connect?: typeof openOmpRpc | undefined;
  readonly preparedCopies: Map<string, PreparedOmpCopy>;
}) {
  const { binaryPath, fs, path, random, spawner, preparedCopies } = input;
  const connect = input.connect ?? openOmpRpc;

  const discard = Effect.fn("Omp.discardPreparedCompaction")(function* (
    prepared: Adapter.ProviderAdapterPreparedCompaction,
  ) {
    const copy = preparedCopies.get(prepared.nativeThreadId);
    preparedCopies.delete(prepared.nativeThreadId);
    if (copy !== undefined) {
      yield* fs.remove(copy.copyPath, { force: true }).pipe(Effect.ignore);
    }
  });

  const prepare = Effect.fn("Omp.prepareCompaction")(
    function* (params: {
      readonly providerThread: OrchestrationV2ProviderThread;
      readonly modelSelection: ModelSelection;
      readonly liveRpc: OmpRpc;
      readonly expectedSessionId: string;
      readonly cwd: string;
      readonly env: NodeJS.ProcessEnv;
      readonly backgroundCompactionEnabled: Effect.Effect<boolean>;
      readonly isCurrent: () => boolean;
    }) {
      if (!(yield* params.backgroundCompactionEnabled)) {
        return yield* protocol("Background compaction is off.");
      }
      const sourceNativeThreadId = params.providerThread.nativeThreadRef?.nativeId;
      if (!sourceNativeThreadId || sourceNativeThreadId !== params.expectedSessionId) {
        return yield* protocol("OMP is not running this session for background compaction.");
      }
      const liveState = yield* params.liveRpc
        .request({ type: "get_state" }, 5_000)
        .pipe(Effect.mapError((cause) => protocol("Failed to read OMP state.", cause)));
      const liveSessionId = stringField(liveState, "sessionId");
      const sessionFile = stringField(liveState, "sessionFile");
      if (liveSessionId !== sourceNativeThreadId || !sessionFile) return null;
      const liveModel = field(liveState, "model");
      const liveProvider = stringField(liveModel, "provider");
      const liveModelId = stringField(liveModel, "id");
      const liveModelKey =
        liveProvider && liveModelId ? `${liveProvider}/${liveModelId}` : undefined;
      const jsonl = yield* fs
        .readFileString(sessionFile)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (jsonl === undefined) return null;
      const cut = selectOmpCompactionCutPoint(jsonl);
      if (cut === undefined) return null;
      const copySessionId = yield* random.uuidV4();
      const bgDir = path.join(path.dirname(sessionFile), BG_COMPACTION_DIR);
      yield* fs.makeDirectory(bgDir, { recursive: true, mode: 0o700 });
      const copyPath = path.join(bgDir, `${copySessionId}.jsonl`);
      const nextHeader = {
        ...cut.header,
        id: copySessionId,
        parentSession: sourceNativeThreadId,
      };
      const nextLines = [...cut.prefixLines];
      nextLines[cut.headerIndex] = encodeJson(nextHeader);
      yield* fs.writeFileString(copyPath, `${nextLines.join("\n")}\n`);
      const scope = yield* Effect.scope;
      yield* Scope.addFinalizerExit(scope, (exit) =>
        Exit.isFailure(exit)
          ? fs.remove(copyPath, { force: true }).pipe(Effect.ignore)
          : Effect.void,
      );
      const compactResult = yield* Effect.scoped(
        Effect.gen(function* () {
          const worker = yield* connect({
            command: binaryPath,
            cwd: params.cwd,
            env: params.env,
            args: [
              "--mode",
              "rpc",
              "--cwd",
              params.cwd,
              "--session",
              copyPath,
              "--no-extensions",
              "--no-tools",
              "--no-rules",
              "--no-context-files",
              "--no-skills",
              "--no-title",
              "--no-ui",
            ],
          });
          const workerState = yield* worker.request({ type: "get_state" }, 15_000);
          const liveThinking = stringField(liveState, "configuredThinkingLevel");
          if (liveProvider && liveModelId) {
            yield* worker.request({
              type: "set_model",
              provider: liveProvider,
              modelId: liveModelId,
              ...(liveThinking ? { thinkingLevel: liveThinking } : {}),
            });
          } else {
            yield* modelSelector(worker, workerState)(params.modelSelection);
          }
          const compacted = yield* worker.request(
            {
              type: "compact",
              customInstructions:
                "Use terse bullets. State each fact once. Preserve user corrections, exact observed values, and key function names with their conditions.",
            },
            BG_COMPACTION_TIMEOUT_MS,
          );
          const afterState = yield* worker
            .request({ type: "get_state" }, 10_000)
            .pipe(Effect.orElseSucceed(() => undefined));
          const tokensBefore = field(compacted, "tokensBefore");
          const afterTokens = field(field(afterState, "contextUsage"), "tokens");
          return {
            tokensAtCut:
              typeof tokensBefore === "number" && Number.isFinite(tokensBefore) && tokensBefore >= 0
                ? Math.trunc(tokensBefore)
                : undefined,
            afterTokenCount:
              typeof afterTokens === "number" && Number.isFinite(afterTokens) && afterTokens >= 0
                ? Math.trunc(afterTokens)
                : undefined,
          };
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)),
      );
      const compactedJsonl = yield* fs
        .readFileString(copyPath)
        .pipe(Effect.orElseSucceed(() => undefined));
      const compactionEntryId =
        compactedJsonl === undefined ? undefined : lastCompactionEntryId(compactedJsonl);
      if (compactionEntryId === undefined) {
        return yield* protocol("OMP background compaction did not produce a compaction entry.");
      }
      if (!(yield* params.backgroundCompactionEnabled)) {
        return yield* protocol("Background compaction turned off.");
      }
      if (!params.isCurrent()) {
        return yield* protocol("OMP session changed while background compaction ran.");
      }
      const afterLive = yield* params.liveRpc
        .request({ type: "get_state" }, 5_000)
        .pipe(Effect.mapError((cause) => protocol("Failed to verify OMP state.", cause)));
      const afterLiveSessionId = stringField(afterLive, "sessionId");
      const afterLiveModel = field(afterLive, "model");
      const afterLiveProvider = stringField(afterLiveModel, "provider");
      const afterLiveModelId = stringField(afterLiveModel, "id");
      const afterLiveModelKey =
        afterLiveProvider && afterLiveModelId
          ? `${afterLiveProvider}/${afterLiveModelId}`
          : undefined;
      if (
        afterLiveSessionId !== sourceNativeThreadId ||
        (liveModelKey !== undefined && afterLiveModelKey !== liveModelKey)
      ) {
        return yield* protocol("OMP changed session or model while the copy compacted.");
      }
      preparedCopies.set(copySessionId, {
        copyPath,
        compactionEntryId,
        sourceSessionFile: sessionFile,
      });
      return {
        nativeThreadId: copySessionId,
        sourceNativeThreadId,
        cutPoint: cut.cutPoint,
        ...(compactResult.afterTokenCount === undefined
          ? {}
          : { afterTokenCount: compactResult.afterTokenCount }),
        ...(compactResult.tokensAtCut === undefined
          ? {}
          : { tokensAtCut: compactResult.tokensAtCut }),
      } satisfies Adapter.ProviderAdapterPreparedCompaction;
    },
    (effect) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isProtocolError(cause)
            ? cause
            : protocol("OMP could not compact a copy of the session.", cause),
        ),
      ),
  );

  const apply = Effect.fn("Omp.applyPreparedCompaction")(
    function* (params: {
      readonly prepared: Adapter.ProviderAdapterPreparedCompaction;
      readonly liveRpc: OmpRpc;
      readonly sessionId: string;
      readonly onLiveSessionDirty?: Effect.Effect<void>;
    }) {
      const copy = preparedCopies.get(params.prepared.nativeThreadId);
      if (copy === undefined || params.sessionId !== params.prepared.sourceNativeThreadId) {
        return null;
      }
      const page = yield* params.liveRpc
        .request({ type: "get_entries", since: params.prepared.cutPoint }, 10_000)
        .pipe(Effect.orElseSucceed(() => undefined));
      const entries = field(page, "entries");
      if (!Array.isArray(entries)) return null;
      const tailLines = buildOmpCompactionTailLines(
        entries,
        params.prepared.cutPoint,
        copy.compactionEntryId,
      );
      if (tailLines === undefined) return null;
      if (tailLines.length > 0) {
        const existing = yield* fs.readFileString(copy.copyPath);
        const separator = existing.endsWith("\n") ? "" : "\n";
        yield* fs.writeFileString(
          copy.copyPath,
          `${existing}${separator}${tailLines.join("\n")}\n`,
        );
      }
      const now = yield* DateTime.now;
      const finalPath = path.join(
        path.dirname(copy.sourceSessionFile),
        `${fileSafeIsoTimestamp(now)}_${params.prepared.nativeThreadId}.jsonl`,
      );
      yield* fs.rename(copy.copyPath, finalPath);
      preparedCopies.delete(params.prepared.nativeThreadId);
      const cleanupAndDirty = (detail: string, cause?: unknown) =>
        fs
          .remove(finalPath, { force: true })
          .pipe(
            Effect.ignore,
            Effect.andThen(params.onLiveSessionDirty ?? Effect.void),
            Effect.andThen(Effect.fail(protocol(detail, cause))),
          );
      const switched = yield* params.liveRpc
        .request({ type: "switch_session", sessionPath: finalPath }, 30_000)
        .pipe(
          Effect.catch((cause) =>
            cleanupAndDirty("Failed to switch to compacted OMP session.", cause),
          ),
        );
      if (field(switched, "cancelled") === true) {
        yield* fs.remove(finalPath, { force: true }).pipe(Effect.ignore);
        return null;
      }
      const state = yield* params.liveRpc
        .request({ type: "get_state" }, 10_000)
        .pipe(
          Effect.catch((cause) =>
            cleanupAndDirty("Failed to verify compacted OMP session.", cause),
          ),
        );
      if (stringField(state, "sessionId") !== params.prepared.nativeThreadId) {
        return yield* cleanupAndDirty("OMP did not activate the compacted session copy.");
      }
      return { state, sessionId: params.prepared.nativeThreadId };
    },
    (effect) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isProtocolError(cause)
            ? cause
            : protocol("Failed to apply compacted OMP session.", cause),
        ),
      ),
  );

  return { prepare, apply, discard };
}
