import { AcpRegistryOperationError, type AcpRegistrySession } from "@t3tools/contracts/acpRegistry";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { makeOmpProviders } from "./providers.ts";
import { ompAgentDirectory } from "./usage.ts";

const decodeHeader = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal("session"),
      id: Schema.NonEmptyString,
      cwd: Schema.NonEmptyString,
      title: Schema.optional(Schema.String),
      additionalDirectories: Schema.optional(Schema.Array(Schema.String)),
      continuationOf: Schema.optional(Schema.String),
      origin: Schema.optional(Schema.Unknown),
    }),
  ),
);
const decodeTitle = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ type: Schema.Literal("title"), title: Schema.String })),
);
const pageSize = 128;

// T3 exposes its native session picker through this common instance hook. OMP's
// RPC has no list command. Only inspect headers of top-level project transcripts.
export const makeOmpSessions = Effect.fn("Omp.sessions")(function* (
  environment: NodeJS.ProcessEnv,
  options?: {
    readonly logout?: (() => Effect.Effect<void, AcpRegistryOperationError>) | undefined;
    readonly onChanged?: Effect.Effect<void> | undefined;
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const agent = yield* ompAgentDirectory(environment);
  const providers = yield* makeOmpProviders(environment);
  const home = environment.HOME || environment.USERPROFILE || (yield* HostProcess.HomeDirectory);
  const temp = environment.TMPDIR || environment.TEMP || environment.TMP || "/tmp";
  const canonical = (dir: string) =>
    fs.realPath(dir).pipe(Effect.orElseSucceed(() => path.resolve(dir)));
  const unsupported = (reason: "logout_unsupported") =>
    Effect.fail(
      new AcpRegistryOperationError({
        reason,
        message: "Manage Oh My Pi provider definitions in omp.",
      }),
    );

  const scanProjectSessions = Effect.fnUntraced(function* (cwd: string) {
    const records: Array<{
      readonly session: AcpRegistrySession;
      readonly continuationOf: string | undefined;
      readonly location: string;
    }> = [];
    if (!agent) return records;
    const [project, homeRoot, tmpRoot] = yield* Effect.all([
      canonical(cwd),
      canonical(home),
      canonical(temp),
    ]);
    // OMP encodes the cwd relative to home or temp, and keeps the older absolute form.
    const directories = new Set<string>();
    for (const dir of [project, path.resolve(cwd)]) {
      directories.add(`--${dir.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
      for (const [prefix, root] of [
        ["-", homeRoot],
        ["-tmp", tmpRoot],
      ] as const) {
        const rel = path.relative(root, dir);
        if (path.isAbsolute(rel) || rel === ".." || rel.startsWith(`..${path.sep}`)) continue;
        directories.add(
          prefix + (rel && prefix === "-tmp" ? "-" : "") + rel.replace(/[/\\:]/g, "-"),
        );
      }
    }
    for (const name of directories) {
      const dir = path.join(agent, "sessions", name);
      const files = yield* fs.readDirectoryEntries(dir).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeed([]),
        ),
      );
      yield* Effect.forEach(
        files.filter((file) => file.type === "File" && file.name.endsWith(".jsonl")),
        (file) =>
          Effect.gen(function* () {
            const location = path.join(dir, file.name);
            // OMP can reserve the first line as a fixed-size, rewritable title slot.
            const [first, second] = yield* fs
              .stream(location, { bytesToRead: 65536, chunkSize: 4096 })
              .pipe(Stream.decodeText(), Stream.splitLines, Stream.take(2), Stream.runCollect);
            const slot = Option.getOrUndefined(decodeTitle(first));
            const header = Option.getOrUndefined(
              decodeHeader(slot || !first?.trim() ? second : first),
            );
            if (
              !header ||
              header.origin != null ||
              !path.isAbsolute(header.cwd) ||
              header.id.length > 1024
            )
              return;
            // A dash in a path component and a separator can encode to the same directory.
            if (
              header.cwd !== project &&
              header.cwd !== cwd &&
              (yield* canonical(header.cwd)) !== project
            )
              return;
            const info = yield* fs.stat(location);
            records.push({
              continuationOf: header.continuationOf,
              location,
              session: {
                sessionId: header.id,
                cwd,
                additionalDirectories: (header.additionalDirectories ?? [])
                  .filter((entry) => path.isAbsolute(entry) && entry.length <= 4096)
                  .slice(0, 32),
                title: (slot?.title.trim() || header.title)?.slice(0, 1024) ?? null,
                updatedAt: Option.getOrNull(Option.map(info.mtime, (time) => time.toISOString())),
                importedThreadId: null,
              },
            });
          }).pipe(Effect.ignore),
        { concurrency: 8, discard: true },
      );
    }
    return records;
  });

  return {
    listSessions: Effect.fn("Omp.listSessions")(
      function* ({ cwd, cursor }: { cwd: string; cursor?: string }) {
        const entries = new Map<string, AcpRegistrySession>();
        const parents = new Set<string>();
        const records = yield* scanProjectSessions(cwd);
        for (const record of records) {
          if (record.continuationOf) parents.add(record.continuationOf);
          entries.set(record.session.sessionId, record.session);
        }
        const sorted = [...entries.values()]
          .filter((row) => !parents.has(row.sessionId))
          .sort(
            (a, b) =>
              (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "") ||
              a.sessionId.localeCompare(b.sessionId),
          );
        const offset = cursor === undefined ? 0 : Number(cursor);
        if (!Number.isSafeInteger(offset) || offset < 0)
          return yield* new AcpRegistryOperationError({
            reason: "session_import_failed",
            message: "Invalid Oh My Pi history cursor.",
          });
        return {
          sessions: sorted.slice(offset, offset + pageSize),
          nextCursor: offset + pageSize < sorted.length ? String(offset + pageSize) : null,
          canLoad: true,
          canResume: true,
          canDelete: true,
        };
      },
      (effect) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new AcpRegistryOperationError({
                reason: "session_import_failed",
                cause,
                message: "Unable to read Oh My Pi session history.",
              }),
          ),
        ),
    ),
    deleteSession: Effect.fn("Omp.deleteSession")(function* ({
      cwd,
      sessionId,
    }: {
      cwd: string;
      sessionId: string;
    }) {
      const records = yield* scanProjectSessions(cwd).pipe(
        Effect.mapError(
          (cause) =>
            new AcpRegistryOperationError({
              reason: "session_delete_failed",
              cause,
              message: "Unable to inspect Oh My Pi session history.",
            }),
        ),
      );
      const matches = records.filter((record) => record.session.sessionId === sessionId);
      if (matches.length === 0) {
        return yield* new AcpRegistryOperationError({
          reason: "session_delete_failed",
          message: "Oh My Pi session was not found.",
        });
      }
      for (const match of matches) {
        yield* fs.remove(match.location, { force: true }).pipe(
          Effect.mapError(
            (cause) =>
              new AcpRegistryOperationError({
                reason: "session_delete_failed",
                cause,
                message: "Could not delete Oh My Pi session transcript.",
              }),
          ),
        );
        const parentDir = path.dirname(match.location);
        const stem = path.basename(match.location, ".jsonl");
        if (stem && stem !== "." && stem !== ".." && !stem.includes("/") && !stem.includes("\\")) {
          const artifactsDir = path.join(parentDir, stem);
          if (path.dirname(artifactsDir) === parentDir && artifactsDir !== parentDir) {
            const info = yield* fs.lstat(artifactsDir).pipe(Effect.option);
            if (Option.isSome(info) && info.value.type === "Directory") {
              yield* fs.remove(artifactsDir, { recursive: true, force: true }).pipe(Effect.ignore);
            }
          }
        }
      }
    }),
    logout: () => (options?.logout ? options.logout() : unsupported("logout_unsupported")),
    listProviders: (cwd) => providers.listProviders(cwd),
    setProvider: (input) =>
      providers.setProvider(input).pipe(Effect.tap(() => options?.onChanged ?? Effect.void)),
    disableProvider: (input) =>
      providers.disableProvider(input).pipe(Effect.tap(() => options?.onChanged ?? Effect.void)),
  } satisfies NonNullable<ProviderInstance["acpSessionManagement"]>;
});
