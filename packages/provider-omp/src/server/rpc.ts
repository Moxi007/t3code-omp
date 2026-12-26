import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import { resolveSpawnCommand } from "@t3tools/shared/shell";

import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";

export class OmpRpcError extends Schema.TaggedError<OmpRpcError>()("OmpRpcError", {
  operation: Schema.String,
  detail: Schema.optional(Schema.String),
  timedOut: Schema.optional(Schema.Boolean),
  rejected: Schema.optional(Schema.Boolean),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `OMP RPC ${this.operation} failed${this.detail === undefined ? "" : `: ${this.detail}`}.`;
  }
}

export type Frame = Record<string, unknown>;

export interface OmpRpc {
  send: (frame: Frame) => Effect.Effect<void, OmpRpcError>;
  request: (
    frame: Frame,
    timeoutMs?: number,
    onEnqueued?: Effect.Effect<void>,
  ) => Effect.Effect<unknown, OmpRpcError>;
  events: Queue.Queue<Frame, OmpRpcError>;
  terminate: Effect.Effect<void>;
}

export interface OmpRpcOptions {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly hold?: ((pid: number) => Effect.Effect<void>) | undefined;
}

const isRpcError = Schema.is(OmpRpcError);
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const READY_TIMEOUT_MS = 30_000;
const TERMINATION_GRACE = Duration.seconds(1);
const TERMINATION_POLL_INTERVAL = Duration.millis(20);
const STDOUT_CLOSE_DIAGNOSIS_TIMEOUT = Duration.millis(250);

// Must match the transport limits advertised by OMP's protocol v2 ready frame.
const MAX_FRAME_BYTES = 1024 * 1024;
const MAX_REASSEMBLED_BYTES = 64 * 1024 * 1024;
const CHUNK_PAYLOAD_BYTES = 256 * 1024;
const MAX_CHUNK_COUNT = Math.ceil(MAX_REASSEMBLED_BYTES / CHUNK_PAYLOAD_BYTES);
const MAX_CHUNK_ID_CHARS = 128;

const ERROR_DETAIL_MAX_CHARS = 200;

interface PendingRequest {
  readonly operation: string;
  readonly deferred: Deferred.Deferred<unknown, OmpRpcError>;
}

const UnknownFromJsonString = Schema.fromJsonString(Schema.Unknown);
const parseJson = Schema.decodeUnknownOption(UnknownFromJsonString);
const serializeJson = Schema.encodeSync(UnknownFromJsonString);

function summarizeError(error: unknown): string {
  const text = typeof error === "string" ? error : JSON.stringify(error);
  if (text === undefined) return "unknown error";
  return text.length > ERROR_DETAIL_MAX_CHARS ? `${text.slice(0, ERROR_DETAIL_MAX_CHARS)}…` : text;
}

function describeStdoutClosure(exitCode: number | undefined): string {
  if (exitCode === undefined || !Number.isFinite(exitCode)) {
    return "omp process closed stdout";
  }
  return `omp process exited with code ${exitCode}`;
}

// OMP frames are LF-delimited with trailing CR stripped; readline also splits U+2028/U+2029.
function makeJsonlFramer() {
  let buffer = "";
  return (chunk: string) => {
    const lines: string[] = [];
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf("\n", start);
      const end = newline < 0 ? chunk.length : newline;
      buffer += chunk.slice(start, end);
      if (newline < 0) break;
      const line = buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer;
      if (line.length > 0) lines.push(line);
      buffer = "";
      start = newline + 1;
    }
    return lines;
  };
}

const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true });

function decodeChunkData(value: unknown): Buffer | undefined {
  if (typeof value !== "string" || value.length === 0 || !BASE64_PATTERN.test(value)) {
    return undefined;
  }
  const bytes = Buffer.from(value, "base64");
  return bytes.toString("base64") === value ? bytes : undefined;
}

function decodeUtf8Strict(bytes: Buffer): string | undefined {
  try {
    return strictUtf8Decoder.decode(bytes);
  } catch {
    return undefined;
  }
}

interface PendingChunkSequence {
  readonly chunkId: string;
  readonly count: number;
  readonly byteLength: number;
  nextIndex: number;
  readonly chunks: Array<Buffer>;
  receivedBytes: number;
}

type FrameDecodeResult =
  | { readonly ok: true; readonly frame: Frame | undefined }
  | { readonly ok: false; readonly detail: string };

function makeFrameDecoder() {
  let pending: PendingChunkSequence | undefined;
  return {
    push(value: Frame): FrameDecodeResult {
      if (value["type"] !== "rpc_chunk") {
        if (pending !== undefined) return { ok: false, detail: "rpc chunk sequence interrupted" };
        return { ok: true, frame: value };
      }
      const chunkId = value["chunkId"];
      const index = value["index"];
      const count = value["count"];
      const byteLength = value["byteLength"];
      if (
        typeof chunkId !== "string" ||
        chunkId.length === 0 ||
        chunkId.length > MAX_CHUNK_ID_CHARS ||
        typeof index !== "number" ||
        !Number.isSafeInteger(index) ||
        typeof count !== "number" ||
        !Number.isSafeInteger(count) ||
        typeof byteLength !== "number" ||
        !Number.isSafeInteger(byteLength) ||
        index < 0 ||
        count < 2 ||
        count > MAX_CHUNK_COUNT ||
        index >= count ||
        byteLength < MAX_FRAME_BYTES ||
        byteLength > MAX_REASSEMBLED_BYTES
      ) {
        return { ok: false, detail: "invalid rpc chunk metadata" };
      }
      const bytes = decodeChunkData(value["data"]);
      if (bytes === undefined) return { ok: false, detail: "invalid rpc chunk data" };
      if (bytes.byteLength > CHUNK_PAYLOAD_BYTES) {
        return { ok: false, detail: "rpc chunk payload exceeds the transport limit" };
      }
      if (pending === undefined) {
        if (index !== 0) return { ok: false, detail: "rpc chunk sequence must start at index 0" };
        pending = { chunkId, count, byteLength, nextIndex: 0, chunks: [], receivedBytes: 0 };
      }
      const current = pending;
      if (
        current.chunkId !== chunkId ||
        current.count !== count ||
        current.byteLength !== byteLength ||
        current.nextIndex !== index
      ) {
        return { ok: false, detail: "rpc chunk sequence mismatch" };
      }
      current.chunks.push(bytes);
      current.receivedBytes += bytes.byteLength;
      current.nextIndex++;
      if (current.receivedBytes > current.byteLength) {
        return { ok: false, detail: "rpc chunk sequence exceeds declared length" };
      }
      if (current.nextIndex < current.count) return { ok: true, frame: undefined };
      if (current.receivedBytes !== current.byteLength) {
        return { ok: false, detail: "rpc chunk sequence length mismatch" };
      }
      pending = undefined;
      const decoded = decodeUtf8Strict(Buffer.concat(current.chunks));
      if (decoded === undefined) {
        return { ok: false, detail: "rpc chunk payload is not valid UTF-8" };
      }
      const parsed = parseJson(decoded);
      if (Option.isNone(parsed)) {
        return { ok: false, detail: "rpc chunk frame is not valid JSON" };
      }
      if (!Predicate.isObject(parsed.value)) {
        return { ok: false, detail: "rpc chunk frame is not a JSON object" };
      }
      return { ok: true, frame: parsed.value };
    },
  };
}

function supportsProtocolV2(ready: Frame): boolean {
  const versions = ready["supportedProtocolVersions"];
  return (
    Array.isArray(versions) &&
    versions.includes(2) &&
    ready["maxFrameBytes"] === MAX_FRAME_BYTES &&
    ready["maxReassembledFrameBytes"] === MAX_REASSEMBLED_BYTES
  );
}

/**
 * `groupGone` is consulted before each signal: the leader's exit does not end its
 * process group, while a group that is already gone must never be signaled because
 * its pid/pgid can be recycled by the OS.
 */
const terminateChildProcess = Effect.fn("OmpRpc.terminateChildProcess")(function* (
  kill: (signal: NodeJS.Signals) => boolean,
  groupGone: () => boolean,
) {
  if (groupGone()) return;
  if (!kill("SIGTERM")) return;
  yield* Effect.sleep(TERMINATION_POLL_INTERVAL).pipe(
    Effect.repeat({ until: groupGone }),
    Effect.timeoutOption(TERMINATION_GRACE),
  );
  if (groupGone()) return;
  kill("SIGKILL");
});

export const openOmpRpc = Effect.fn("OmpRpc.open")(function* (
  options: OmpRpcOptions,
): Effect.fn.Return<OmpRpc, OmpRpcError, Scope.Scope | ChildProcessSpawner.ChildProcessSpawner> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const scope = yield* Effect.scope;

  const spawnCommand = yield* resolveSpawnCommand(options.command, [...options.args], {
    env: options.env,
  }).pipe(Effect.mapError((cause) => new OmpRpcError({ operation: "spawn", cause })));
  const child = yield* spawner
    .spawn(
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        cwd: options.cwd,
        env: options.env,
        extendEnv: false,
        shell: spawnCommand.shell,
        detached: platform !== "win32",
        // On stdin EOF OMP shuts down cleanly; keep the pipe owned by the writer stream.
        stdin: { stream: "pipe", endOnDone: false },
      }),
    )
    .pipe(Effect.mapError((cause) => new OmpRpcError({ operation: "spawn", cause })));

  let childExited = false;

  const killProcessGroup = (signal: NodeJS.Signals): boolean => {
    try {
      if (platform === "win32") {
        process.kill(Number(child.pid), signal);
      } else {
        signalProcessGroup(Number(child.pid), signal);
      }
      return true;
    } catch {
      return false;
    }
  };

  const hasExited = (): boolean => {
    if (childExited) return true;
    try {
      if (platform === "win32") process.kill(Number(child.pid), 0);
      else signalProcessGroup(Number(child.pid), 0);
      return false;
    } catch {
      return true;
    }
  };

  // EPERM means a group member is still alive, so only ESRCH ends the SIGTERM grace early.
  const processGroupGone = (): boolean => {
    try {
      signalProcessGroup(Number(child.pid), 0);
      return false;
    } catch (cause) {
      return (cause as NodeJS.ErrnoException | undefined)?.code === "ESRCH";
    }
  };

  // Windows process.kill leaves extension children and pipes alive; taskkill /T reaps the tree.
  const terminateWindowsTree = Effect.gen(function* () {
    if (hasExited()) return;
    const taskkill = yield* spawner.spawn(
      ChildProcess.make(windowsSystem32Path(yield* HostProcess.Environment, "taskkill.exe"), [
        "/PID",
        String(child.pid),
        "/T",
        "/F",
      ]),
    );
    yield* taskkill.exitCode;
  }).pipe(Effect.scoped, Effect.ignore);

  const terminateProcess =
    platform === "win32"
      ? terminateWindowsTree
      : terminateChildProcess(killProcessGroup, processGroupGone);

  // Register teardown immediately after spawn so interrupted setup cannot leak a detached process.
  yield* Scope.addFinalizer(scope, terminateProcess.pipe(Effect.ignore, Effect.uninterruptible));
  if (options.hold !== undefined) yield* options.hold(Number(child.pid));

  const pendingRequests = new Map<string, PendingRequest>();
  const events = yield* Queue.unbounded<Frame, OmpRpcError>();
  const outgoing = yield* Queue.unbounded<Uint8Array, OmpRpcError>();
  const transportDown = yield* Deferred.make<never, OmpRpcError>();
  const exitDeferred = yield* Deferred.make<number, OmpRpcError>();
  const stdoutClosed = yield* Deferred.make<void, never>();
  const readyDeferred = yield* Deferred.make<Frame, OmpRpcError>();
  let nextRequestId = 0;
  let opening = true;
  let readyHandled = false;
  let negotiating = false;
  let protocolV2Enabled = false;
  let diagnosingStdoutClose = false;

  const failTransport = Effect.fn("OmpRpc.failTransport")(function* (error: OmpRpcError) {
    const claimed = yield* Deferred.fail(transportDown, error);
    if (!claimed) return;
    for (const [key, pending] of pendingRequests) {
      pendingRequests.delete(key);
      yield* Deferred.fail(pending.deferred, error);
    }
    yield* Deferred.fail(readyDeferred, error);
    yield* Queue.fail(outgoing, error);
    yield* Queue.fail(events, error);
  });

  // Failing the transport always reaps the child; a protocol or pipe error would otherwise leave it running.
  const shutdownTransport = Effect.fnUntraced(function* (error: OmpRpcError) {
    yield* failTransport(error);
    yield* terminateProcess;
  });

  // Watch exit before reading stdout so immediate crashes populate exitDeferred for diagnosis.
  yield* child.exitCode.pipe(
    Effect.matchEffect({
      onFailure: (cause) =>
        Effect.suspend(() => {
          childExited = true;
          const error = new OmpRpcError({ operation: "exit", cause });
          return Deferred.fail(exitDeferred, error).pipe(Effect.andThen(shutdownTransport(error)));
        }),
      onSuccess: (code) =>
        Effect.suspend(() => {
          childExited = true;
          const exitCode = Number(code);
          return Deferred.succeed(exitDeferred, exitCode).pipe(
            Effect.andThen(
              // Once stdout closes the reader reports the exit itself; bound the wait for a pipe a child still holds.
              Deferred.await(stdoutClosed).pipe(
                Effect.timeoutOption(STDOUT_CLOSE_DIAGNOSIS_TIMEOUT),
                Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
                Effect.andThen(
                  shutdownTransport(
                    new OmpRpcError({
                      operation: "read",
                      detail: describeStdoutClosure(exitCode),
                    }),
                  ),
                ),
              ),
            ),
          );
        }),
    }),
    Effect.forkIn(scope),
  );

  const send = /* Stream writes run once per message. */ Effect.fnUntraced(function* (
    frame: Frame,
  ): Effect.fn.Return<void, OmpRpcError> {
    const line = `${serializeJson(frame)}\n`;
    if (Buffer.byteLength(line) > MAX_REASSEMBLED_BYTES) {
      return yield* new OmpRpcError({ operation: "write", detail: "OMP input exceeds 64 MiB" });
    }
    if (!(yield* Queue.offer(outgoing, Buffer.from(line))))
      return yield* Deferred.await(transportDown);
  });

  const routeFrame =
    /* Protocol records include streaming deltas; avoid a span per frame. */ Effect.fnUntraced(
      function* (frame: Frame) {
        // session_start may await a dialog while OMP queues negotiate_protocol.
        // There is no T3 request consumer until openSession returns. Never grant it implicitly.
        if (
          opening &&
          frame.type === "extension_ui_request" &&
          typeof frame.id === "string" &&
          ["select", "confirm", "ask", "form", "input", "editor"].includes(String(frame.method))
        ) {
          yield* send({ type: "extension_ui_response", id: frame.id, cancelled: true });
          return;
        }
        if (frame["type"] === "ready" && !readyHandled) {
          readyHandled = true;
          yield* Deferred.succeed(readyDeferred, frame);
          return;
        }
        if (
          negotiating &&
          frame["type"] === "response" &&
          frame["command"] === "negotiate_protocol" &&
          frame["success"] === true
        ) {
          negotiating = false;
          protocolV2Enabled = true;
        }
        const id = frame["id"];
        if (frame["type"] === "response" && typeof id === "string") {
          const pending = pendingRequests.get(id);
          if (pending !== undefined) {
            pendingRequests.delete(id);
            if (frame["success"] === true) {
              yield* Deferred.succeed(pending.deferred, frame["data"]);
            } else {
              const command = frame["command"];
              yield* Deferred.fail(
                pending.deferred,
                new OmpRpcError({
                  operation: typeof command === "string" ? command : pending.operation,
                  detail: summarizeError(frame["error"]),
                  ...(frame["success"] === false ? { rejected: true } : {}),
                  ...(frame["error"] === undefined ? {} : { cause: frame["error"] }),
                }),
              );
            }
            return;
          }
        }
        yield* Queue.offer(events, frame);
      },
    );

  const decoder = makeFrameDecoder();

  const processLine = /* One JSONL line per iteration; avoid a span per line. */ Effect.fnUntraced(
    function* (line: string) {
      const parsed = parseJson(line);
      if (Option.isNone(parsed)) {
        yield* Effect.logDebug("Dropping non-JSON omp stdout line.", { lineLength: line.length });
        return;
      }
      const value = parsed.value;
      if (!Predicate.isObject(value)) {
        yield* Effect.logDebug("Dropping non-object omp stdout frame.", {
          lineLength: line.length,
        });
        return;
      }
      if (value["type"] === "rpc_chunk" && !protocolV2Enabled) {
        return yield* new OmpRpcError({
          operation: "protocol",
          detail: "rpc_chunk received before protocol v2 negotiation",
        });
      }
      const decoded = decoder.push(value);
      if (!decoded.ok) {
        return yield* new OmpRpcError({ operation: "protocol", detail: decoded.detail });
      }
      if (decoded.frame !== undefined) yield* routeFrame(decoded.frame);
    },
  );

  yield* Effect.gen(function* () {
    const frameLines = makeJsonlFramer();
    yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.runForEach((chunk) =>
        Effect.gen(function* () {
          for (const line of frameLines(chunk)) {
            yield* processLine(line);
          }
        }),
      ),
    );
    for (const line of frameLines("\n")) {
      yield* processLine(line);
    }
  }).pipe(
    Effect.matchCauseEffect({
      onFailure: (cause) => {
        const failure = Cause.squash(cause);
        return shutdownTransport(
          isRpcError(failure) ? failure : new OmpRpcError({ operation: "read", cause }),
        );
      },
      // The enclosing operation owns the span for this inline handler.
      onSuccess: Effect.fnUntraced(function* () {
        yield* Deferred.succeed(stdoutClosed, undefined);
        // Claim stdout-close diagnosis before waiting so broken stdin cannot replace the exit error.
        diagnosingStdoutClose = true;
        const polled = yield* Deferred.poll(exitDeferred);
        const maybeExitCode = Option.isSome(polled)
          ? yield* polled.value.pipe(
              Effect.asSome,
              Effect.orElseSucceed(() => Option.none<number>()),
            )
          : yield* Deferred.await(exitDeferred).pipe(
              Effect.timeoutOption(STDOUT_CLOSE_DIAGNOSIS_TIMEOUT),
              // Stdout-close waits need wall time; TestClock would strand shutdown without an exit.
              Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
              Effect.orElseSucceed(() => Option.none<number>()),
            );
        return yield* shutdownTransport(
          new OmpRpcError({
            operation: "read",
            detail: describeStdoutClosure(
              Option.isSome(maybeExitCode) ? maybeExitCode.value : undefined,
            ),
          }),
        );
      }),
    }),
    Effect.forkIn(scope),
  );

  yield* child.stderr.pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) =>
      chunk.trim().length === 0
        ? Effect.void
        : // Log stderr length only; unbounded text may contain credentials or prompts.
          Effect.logDebug("omp stderr", { stderrLength: chunk.length }),
    ),
    Effect.ignore,
    Effect.forkIn(scope),
  );

  // Start the reader first so stdout-close diagnosis can win over broken-pipe stdin.
  yield* Stream.fromQueue(outgoing).pipe(
    Stream.run(child.stdin),
    Effect.catchCause((cause) =>
      diagnosingStdoutClose
        ? Effect.void
        : shutdownTransport(new OmpRpcError({ operation: "write", cause })),
    ),
    Effect.forkIn(scope),
  );

  const request = Effect.fn("OmpRpc.request")(function* (
    frame: Frame,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    onEnqueued?: Effect.Effect<void>,
  ): Effect.fn.Return<unknown, OmpRpcError> {
    const type = frame["type"];
    const operation = typeof type === "string" ? type : "request";
    const explicitId = frame["id"];
    const id = typeof explicitId === "string" ? explicitId : `t3-${nextRequestId++}`;
    if (pendingRequests.has(id)) {
      return yield* new OmpRpcError({ operation, detail: `request id "${id}" is already pending` });
    }
    const deferred = yield* Deferred.make<unknown, OmpRpcError>();
    pendingRequests.set(id, { operation, deferred });
    const clearPending = Effect.sync(() => {
      if (pendingRequests.get(id)?.deferred === deferred) pendingRequests.delete(id);
    });
    return yield* Effect.gen(function* () {
      yield* send({ ...frame, id });
      if (onEnqueued !== undefined) yield* onEnqueued;
      return yield* Effect.raceFirst(Deferred.await(deferred), Deferred.await(transportDown)).pipe(
        Effect.timeoutOrElse({
          duration: Duration.millis(timeoutMs),
          orElse: () =>
            Effect.fail(
              new OmpRpcError({
                operation,
                detail: `timed out after ${timeoutMs}ms`,
                timedOut: true,
              }),
            ),
        }),
      );
    }).pipe(Effect.ensuring(clearPending));
  });

  // Handshake before returning: frames read while negotiating still route to events or the pending request.
  yield* Effect.gen(function* () {
    const ready = yield* Deferred.await(readyDeferred).pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(READY_TIMEOUT_MS),
        orElse: () =>
          Effect.fail(
            new OmpRpcError({
              operation: "ready",
              detail: `timed out after ${READY_TIMEOUT_MS}ms`,
            }),
          ),
      }),
    );
    if (!supportsProtocolV2(ready)) return;
    negotiating = true;
    const data = yield* request({
      id: "protocol-1",
      type: "negotiate_protocol",
      protocolVersion: 2,
    });
    if (!Predicate.isObject(data) || data["protocolVersion"] !== 2) {
      return yield* new OmpRpcError({
        operation: "negotiate_protocol",
        detail: "protocol v2 negotiation failed",
      });
    }
  }).pipe(
    Effect.catchCause((cause) =>
      shutdownTransport(
        new OmpRpcError({ operation: "handshake", cause: Cause.squash(cause) }),
      ).pipe(Effect.andThen(Effect.failCause(cause))),
    ),
  );

  opening = false;
  return {
    send,
    request,
    events,
    terminate: shutdownTransport(
      new OmpRpcError({ operation: "terminate", detail: "omp process was stopped" }),
    ).pipe(Effect.ignore, Effect.uninterruptible),
  } satisfies OmpRpc;
});
