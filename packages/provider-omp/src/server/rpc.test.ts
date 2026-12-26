import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { openOmpRpc, OmpRpcError } from "./rpc.ts";

/** Deliberately outside the valid pid range so a group-kill can never land. */
const FAKE_PID = 999_999_999;
const MAX_FRAME_BYTES = 1024 * 1024;
const MAX_REASSEMBLED_BYTES = 64 * 1024 * 1024;
const CHUNK_PAYLOAD_BYTES = 256 * 1024;

const READY_V1 = {
  type: "ready",
  protocolVersion: 1,
  supportedProtocolVersions: [1],
  maxFrameBytes: MAX_FRAME_BYTES,
  maxReassembledFrameBytes: MAX_REASSEMBLED_BYTES,
};
const READY_V2 = {
  ...READY_V1,
  supportedProtocolVersions: [1, 2],
};
const NEGOTIATE_OK = {
  id: "protocol-1",
  type: "response",
  command: "negotiate_protocol",
  success: true,
  data: { protocolVersion: 2 },
};

type TestFrame = Record<string, unknown>;

const makeFakeChildHandle = (
  overrides: Partial<Parameters<typeof ChildProcessSpawner.makeHandle>[0]> = {},
) =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(FAKE_PID),
    exitCode: Effect.never,
    exitStatus: Effect.never,
    isRunning: Effect.succeed(true),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    ...overrides,
  });

const processAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const processGroupAlive = (pid: number) => {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
};

// Real detached process group: deterministic clock control cannot exercise OS signals.
const processGroupChildScript = (options: { readonly exitOnInput?: boolean } = {}) => `
const { spawn } = require("node:child_process");
const grandchild = spawn(process.execPath, [
  "-e",
  ${JSON.stringify('process.stdout.write("ready\\n");\nsetInterval(() => {}, 1000);')},
], { stdio: ["ignore", "pipe", "ignore"] });
grandchild.stdout.once("data", () => {
  process.stdout.write(JSON.stringify(${JSON.stringify({
    type: "ready",
    protocolVersion: 1,
    supportedProtocolVersions: [1],
    maxFrameBytes: MAX_FRAME_BYTES,
    maxReassembledFrameBytes: MAX_REASSEMBLED_BYTES,
  })}) + "\\n");
  process.stdout.write(JSON.stringify({ type: "grandchild", pid: grandchild.pid }) + "\\n");
});
${
  options.exitOnInput === true
    ? 'process.stdin.on("data", () => process.exit(0));\nprocess.stdin.resume();'
    : ""
}
setInterval(() => {}, 1000);
`;

const chunkLinesFromBytes = (chunkId: string, bytes: Buffer) => {
  const count = Math.ceil(bytes.byteLength / CHUNK_PAYLOAD_BYTES);
  const lines: Array<string> = [];
  for (let index = 0; index < count; index++) {
    const chunk: TestFrame = {
      type: "rpc_chunk",
      chunkId,
      index,
      count,
      byteLength: bytes.byteLength,
      data: bytes
        .subarray(index * CHUNK_PAYLOAD_BYTES, (index + 1) * CHUNK_PAYLOAD_BYTES)
        .toString("base64"),
    };
    lines.push(`${JSON.stringify(chunk)}\n`);
  }
  return lines;
};

const makeHarness = (
  options: {
    readonly ready?: TestFrame;
    readonly startupDialog?: boolean;
    readonly hold?: (pid: number) => Effect.Effect<void>;
  } = {},
) =>
  Effect.gen(function* () {
    const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
    const written = yield* Queue.unbounded<TestFrame>();
    const exitCode = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    let stdinBuffer = "";
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(
        makeFakeChildHandle({
          exitCode: Deferred.await(exitCode),
          stdin: Sink.forEach((bytes: Uint8Array) =>
            Effect.sync(() => {
              stdinBuffer += decoder.decode(bytes, { stream: true });
              const parts = stdinBuffer.split("\n");
              stdinBuffer = parts.pop() ?? "";
              return parts
                .filter((line) => line.length > 0)
                .map((line) => JSON.parse(line) as TestFrame);
            }).pipe(
              Effect.flatMap((frames) =>
                Effect.forEach(frames, (frame) => Queue.offer(written, frame), {
                  discard: true,
                }),
              ),
            ),
          ),
          stdout: Stream.fromQueue(stdout),
        }),
      ),
    );
    const push = (text: string) => Queue.offer(stdout, encoder.encode(text)).pipe(Effect.asVoid);
    const pushFrame = (frame: unknown) => push(`${JSON.stringify(frame)}\n`);
    const ready = options.ready ?? READY_V2;
    yield* pushFrame(ready);
    const rpc = openOmpRpc({
      command: "omp",
      args: ["--mode", "rpc"],
      cwd: "/tmp",
      env: {},
      ...(options.hold === undefined ? {} : { hold: options.hold }),
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
    const opening = yield* Effect.forkScoped(rpc);
    const versions = ready["supportedProtocolVersions"];
    if (Array.isArray(versions) && versions.includes(2)) {
      assert.deepEqual(yield* Queue.take(written), {
        id: "protocol-1",
        type: "negotiate_protocol",
        protocolVersion: 2,
      });
      if (options.startupDialog) {
        yield* pushFrame({
          type: "extension_ui_request",
          id: "startup",
          method: "confirm",
          title: "Run at startup?",
        });
        assert.deepEqual(yield* Queue.take(written), {
          type: "extension_ui_response",
          id: "startup",
          cancelled: true,
        });
      }
      yield* pushFrame(NEGOTIATE_OK);
    }
    const connection = yield* Fiber.join(opening);
    return {
      rpc: connection,
      written,
      exitCode,
      push,
      pushFrame,
      endStdout: () => Queue.end(stdout).pipe(Effect.asVoid),
    };
  });

describe("OmpRpc", () => {
  it.effect("negotiates v2, preserves explicit ids, and routes events", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const held = yield* Ref.make<number | undefined>(undefined);
        const harness = yield* makeHarness({
          hold: (pid) => Ref.set(held, pid),
          startupDialog: true,
        });
        assert.equal(yield* Ref.get(held), FAKE_PID);

        const explicit = yield* harness.rpc
          .request({ id: "state-1", type: "get_state" })
          .pipe(Effect.forkScoped);
        assert.deepEqual(yield* Queue.take(harness.written), {
          id: "state-1",
          type: "get_state",
        });
        yield* harness.pushFrame({
          id: "state-1",
          type: "response",
          command: "get_state",
          success: true,
          data: { model: "x" },
        });
        assert.deepEqual(yield* Fiber.join(explicit), { model: "x" });

        const auto = yield* harness.rpc.request({ type: "get_messages" }).pipe(Effect.forkScoped);
        const autoRequest = yield* Queue.take(harness.written);
        const autoId = autoRequest["id"];
        assert.isString(autoId);
        assert.equal(autoRequest["type"], "get_messages");
        yield* harness.pushFrame({
          id: autoId,
          type: "response",
          command: "get_messages",
          success: true,
          data: [],
        });
        assert.deepEqual(yield* Fiber.join(auto), []);

        yield* harness.pushFrame({ type: "agent_start" });
        yield* harness.pushFrame({
          id: "orphan",
          type: "response",
          command: "unknown",
          success: true,
        });
        yield* harness.pushFrame({
          id: "resume-late-err",
          type: "response",
          command: "resume",
          success: false,
          error: "Nothing to resume",
        });
        assert.equal((yield* Queue.take(harness.rpc.events))["type"], "agent_start");
        assert.equal((yield* Queue.take(harness.rpc.events))["id"], "orphan");
        const lateErr = yield* Queue.take(harness.rpc.events);
        assert.equal(lateErr["id"], "resume-late-err");
        assert.equal(lateErr["success"], false);
        assert.equal(lateErr["error"], "Nothing to resume");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reassembles rpc_chunk events and responses across stdout writes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const payload = "x".repeat(MAX_FRAME_BYTES + 100);

        const event = { type: "message_end", payload };
        const eventLines = chunkLinesFromBytes("rpc-1", Buffer.from(JSON.stringify(event), "utf8"));
        assert.isAbove(eventLines.length, 1);
        for (const line of eventLines) {
          const cut = Math.floor(line.length / 2);
          yield* harness.push(line.slice(0, cut));
          yield* harness.push(line.slice(cut));
        }
        const received = yield* Queue.take(harness.rpc.events);
        assert.equal(received["type"], "message_end");
        assert.equal(received["payload"], payload);

        const pending = yield* harness.rpc
          .request({ id: "big-1", type: "get_messages" })
          .pipe(Effect.forkScoped);
        yield* Queue.take(harness.written);
        const response = {
          id: "big-1",
          type: "response",
          command: "get_messages",
          success: true,
          data: { payload },
        };
        for (const line of chunkLinesFromBytes(
          "rpc-2",
          Buffer.from(JSON.stringify(response), "utf8"),
        )) {
          yield* harness.push(line);
        }
        assert.deepEqual(yield* Fiber.join(pending), { payload });
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("falls back to v1 without negotiating and rejects rpc_chunk", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness({ ready: READY_V1 });
        assert.isTrue(Option.isNone(yield* Queue.poll(harness.written)));

        const pending = yield* harness.rpc
          .request({ id: "v1-1", type: "get_state" })
          .pipe(Effect.forkScoped);
        yield* Queue.take(harness.written);
        yield* harness.pushFrame({
          type: "rpc_chunk",
          chunkId: "x",
          index: 0,
          count: 2,
          byteLength: MAX_FRAME_BYTES,
          data: "AA==",
        });
        const requestError = yield* Fiber.join(pending).pipe(Effect.asVoid, Effect.flip);
        assert.instanceOf(requestError, OmpRpcError);
        assert.include(requestError.message, "rpc_chunk received before protocol v2 negotiation");
        const eventError = yield* Queue.take(harness.rpc.events).pipe(Effect.asVoid, Effect.flip);
        assert.instanceOf(eventError, OmpRpcError);
        assert.include(eventError.message, "rpc_chunk received before protocol v2 negotiation");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects malformed rpc_chunk metadata, ordering, and payloads", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const firstChunk: TestFrame = {
          type: "rpc_chunk",
          chunkId: "c1",
          index: 0,
          count: 2,
          byteLength: MAX_FRAME_BYTES,
          data: Buffer.alloc(16).toString("base64"),
        };
        const tinyPayload: TestFrame = {
          ...firstChunk,
          index: 1,
          data: Buffer.alloc(16).toString("base64"),
        };
        const invalidUtf8 = Buffer.alloc(MAX_FRAME_BYTES, 0x61);
        invalidUtf8.writeUInt8(0xff, MAX_FRAME_BYTES - 1);
        const nonObjectJson = Buffer.from(JSON.stringify("x".repeat(MAX_FRAME_BYTES)), "utf8");
        const cases: ReadonlyArray<{
          readonly name: string;
          readonly frames: ReadonlyArray<TestFrame>;
          readonly detail: string;
        }> = [
          {
            name: "first chunk not index 0",
            frames: [{ ...firstChunk, index: 1 }],
            detail: "rpc chunk sequence must start at index 0",
          },
          {
            name: "declared length below the physical frame limit",
            frames: [{ ...firstChunk, byteLength: MAX_FRAME_BYTES - 1 }],
            detail: "invalid rpc chunk metadata",
          },
          {
            name: "invalid base64",
            frames: [{ ...firstChunk, data: "!!!" }],
            detail: "invalid rpc chunk data",
          },
          {
            name: "chunk payload above the transport limit",
            frames: [
              {
                ...firstChunk,
                data: Buffer.alloc(CHUNK_PAYLOAD_BYTES + 1).toString("base64"),
              },
            ],
            detail: "rpc chunk payload exceeds the transport limit",
          },
          {
            name: "interrupted sequence",
            frames: [firstChunk, { type: "agent_start" }],
            detail: "rpc chunk sequence interrupted",
          },
          {
            name: "mismatched sequence metadata",
            frames: [firstChunk, { ...firstChunk, chunkId: "other", index: 1 }],
            detail: "rpc chunk sequence mismatch",
          },
          {
            name: "declared length mismatch",
            frames: [firstChunk, tinyPayload],
            detail: "rpc chunk sequence length mismatch",
          },
          {
            name: "reassembled payload not UTF-8",
            frames: chunkLinesFromBytes("utf8", invalidUtf8).map((line) => JSON.parse(line)),
            detail: "not valid UTF-8",
          },
          {
            name: "reassembled payload not an object",
            frames: chunkLinesFromBytes("json", nonObjectJson).map((line) => JSON.parse(line)),
            detail: "not a JSON object",
          },
        ];

        for (const testCase of cases) {
          const harness = yield* makeHarness();
          for (const frame of testCase.frames) yield* harness.pushFrame(frame);
          const error = yield* Queue.take(harness.rpc.events).pipe(Effect.asVoid, Effect.flip);
          assert.instanceOf(error, OmpRpcError, testCase.name);
          assert.include(error.message, testCase.detail, testCase.name);
        }
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("times out requests, rejects duplicate pending ids, and clears pending state", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const slow = yield* harness.rpc
          .request({ id: "slow-1", type: "bash" }, 1_000)
          .pipe(Effect.forkScoped);
        yield* Queue.take(harness.written);
        yield* TestClock.adjust(Duration.millis(1_000));
        const timeout = yield* Fiber.join(slow).pipe(Effect.asVoid, Effect.flip);
        assert.instanceOf(timeout, OmpRpcError);
        assert.equal(timeout.operation, "bash");
        assert.include(timeout.message, "timed out after 1000ms");
        assert.isTrue(timeout.timedOut);
        assert.isUndefined(timeout.rejected);

        yield* harness.pushFrame({
          id: "slow-1",
          type: "response",
          command: "bash",
          success: true,
          data: "late",
        });
        assert.equal((yield* Queue.take(harness.rpc.events))["id"], "slow-1");

        const first = yield* harness.rpc
          .request({ id: "dup-1", type: "get_state" })
          .pipe(Effect.forkScoped);
        yield* Queue.take(harness.written);
        const duplicate = yield* harness.rpc
          .request({ id: "dup-1", type: "get_state" })
          .pipe(Effect.asVoid, Effect.flip);
        assert.include(duplicate.message, 'request id "dup-1" is already pending');
        yield* harness.pushFrame({
          id: "dup-1",
          type: "response",
          command: "get_state",
          success: true,
          data: 1,
        });
        assert.equal(yield* Fiber.join(first), 1);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("fails pending requests on error responses and process exit", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const failing = yield* harness.rpc
          .request({ id: "bad-1", type: "set_model" })
          .pipe(Effect.forkScoped);
        yield* Queue.take(harness.written);
        yield* harness.pushFrame({
          id: "bad-1",
          type: "response",
          command: "set_model",
          success: false,
          error: "Model not found: foo/bar",
        });
        const failure = yield* Fiber.join(failing).pipe(Effect.asVoid, Effect.flip);
        assert.instanceOf(failure, OmpRpcError);
        assert.equal(failure.operation, "set_model");
        assert.include(failure.message, "Model not found: foo/bar");
        assert.isTrue(failure.rejected);
        assert.isUndefined(failure.timedOut);

        const pending = yield* harness.rpc
          .request({ id: "exit-1", type: "get_state" })
          .pipe(Effect.forkScoped);
        yield* Queue.take(harness.written);
        yield* Deferred.succeed(harness.exitCode, ChildProcessSpawner.ExitCode(1));
        yield* harness.endStdout();
        const exitError = yield* Fiber.join(pending).pipe(Effect.asVoid, Effect.flip);
        assert.instanceOf(exitError, OmpRpcError);
        assert.include(exitError.message, "omp process exited with code 1");
        assert.isUndefined(exitError.timedOut);
        assert.isUndefined(exitError.rejected);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("runs onEnqueued after enqueue and after pending registration, before the reply", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const enqueued = yield* Deferred.make<TestFrame>();
        const pending = yield* harness.rpc
          .request(
            { id: "enq-1", type: "get_state" },
            30_000,
            Effect.gen(function* () {
              const frame = yield* Queue.take(harness.written);
              yield* Deferred.succeed(enqueued, frame);
              const duplicate = yield* harness.rpc
                .request({ id: "enq-1", type: "get_state" })
                .pipe(Effect.flip, Effect.orDie);
              assert.include(duplicate.message, 'request id "enq-1" is already pending');
            }),
          )
          .pipe(Effect.forkScoped);
        assert.deepEqual(yield* Deferred.await(enqueued), {
          id: "enq-1",
          type: "get_state",
        });
        yield* harness.pushFrame({
          id: "enq-1",
          type: "response",
          command: "get_state",
          success: true,
          data: { state: "ready" },
        });
        assert.deepEqual(yield* Fiber.join(pending), { state: "ready" });
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("clears pending state when interrupted during onEnqueued or while waiting", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();

        const gate = yield* Deferred.make<void>();
        const early = yield* harness.rpc
          .request({ id: "early-1", type: "get_state" }, 30_000, Deferred.await(gate))
          .pipe(Effect.forkScoped);
        assert.deepEqual(yield* Queue.take(harness.written), {
          id: "early-1",
          type: "get_state",
        });
        yield* Fiber.interrupt(early);
        yield* harness.pushFrame({
          id: "early-1",
          type: "response",
          command: "get_state",
          success: true,
          data: "late",
        });
        assert.equal((yield* Queue.take(harness.rpc.events))["id"], "early-1");

        const enqueued = yield* Deferred.make<void>();
        const waiting = yield* harness.rpc
          .request(
            { id: "cancel-1", type: "get_state" },
            30_000,
            Deferred.succeed(enqueued, undefined).pipe(Effect.asVoid),
          )
          .pipe(Effect.forkScoped);
        yield* Queue.take(harness.written);
        yield* Deferred.await(enqueued);
        yield* Fiber.interrupt(waiting);
        yield* harness.pushFrame({
          id: "cancel-1",
          type: "response",
          command: "get_state",
          success: true,
          data: "late",
        });
        assert.equal((yield* Queue.take(harness.rpc.events))["id"], "cancel-1");

        const retry = yield* harness.rpc
          .request({ id: "cancel-1", type: "get_state" })
          .pipe(Effect.forkScoped);
        yield* Queue.take(harness.written);
        yield* harness.pushFrame({
          id: "cancel-1",
          type: "response",
          command: "get_state",
          success: true,
          data: "fresh",
        });
        assert.equal(yield* Fiber.join(retry), "fresh");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("fails open when the process exits before ready", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
        const exitCode = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
        const spawner = ChildProcessSpawner.make(() =>
          Effect.succeed(
            makeFakeChildHandle({
              exitCode: Deferred.await(exitCode),
              stdout: Stream.fromQueue(stdout),
            }),
          ),
        );
        const opening = yield* openOmpRpc({
          command: "omp",
          args: ["--mode", "rpc"],
          cwd: "/tmp",
          env: {},
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.forkScoped,
        );
        yield* Deferred.succeed(exitCode, ChildProcessSpawner.ExitCode(2));
        yield* Queue.end(stdout);
        const error = yield* Fiber.join(opening).pipe(Effect.asVoid, Effect.flip);
        assert.instanceOf(error, OmpRpcError);
        assert.include(error.message, "omp process exited with code 2");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("fails open when protocol v2 negotiation fails", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
        const written = yield* Queue.unbounded<TestFrame>();
        const encoder = new TextEncoder();
        let stdinBuffer = "";
        const spawner = ChildProcessSpawner.make(() =>
          Effect.succeed(
            makeFakeChildHandle({
              stdin: Sink.forEach((bytes: Uint8Array) =>
                Effect.sync(() => {
                  stdinBuffer += new TextDecoder().decode(bytes, { stream: true });
                  const parts = stdinBuffer.split("\n");
                  stdinBuffer = parts.pop() ?? "";
                  return parts
                    .filter((line) => line.length > 0)
                    .map((line) => JSON.parse(line) as TestFrame);
                }).pipe(
                  Effect.flatMap((frames) =>
                    Effect.forEach(frames, (frame) => Queue.offer(written, frame), {
                      discard: true,
                    }),
                  ),
                ),
              ),
              stdout: Stream.fromQueue(stdout),
            }),
          ),
        );
        const pushFrame = (frame: unknown) =>
          Queue.offer(stdout, encoder.encode(`${JSON.stringify(frame)}\n`)).pipe(Effect.asVoid);
        yield* pushFrame(READY_V2);
        const opening = yield* openOmpRpc({
          command: "omp",
          args: ["--mode", "rpc"],
          cwd: "/tmp",
          env: {},
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.forkScoped,
        );
        yield* Queue.take(written);
        yield* pushFrame({
          id: "protocol-1",
          type: "response",
          command: "negotiate_protocol",
          success: false,
          error: "Unsupported RPC protocol version: 2",
        });
        const error = yield* Fiber.join(opening).pipe(Effect.asVoid, Effect.flip);
        assert.instanceOf(error, OmpRpcError);
        assert.equal(error.operation, "negotiate_protocol");
        assert.include(error.message, "Unsupported RPC protocol version: 2");
        assert.isTrue(error.rejected);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("terminate fails pending requests and closes the event stream", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const pending = yield* harness.rpc
          .request({ id: "stop-1", type: "get_state" })
          .pipe(Effect.forkScoped);
        yield* Queue.take(harness.written);
        yield* harness.rpc.terminate;
        const error = yield* Fiber.join(pending).pipe(Effect.asVoid, Effect.flip);
        assert.instanceOf(error, OmpRpcError);
        assert.include(error.message, "omp process was stopped");
        assert.isUndefined(error.timedOut);
        assert.isUndefined(error.rejected);
        const eventError = yield* Queue.take(harness.rpc.events).pipe(Effect.asVoid, Effect.flip);
        assert.instanceOf(eventError, OmpRpcError);

        const ranAfterStop = yield* Ref.make(false);
        const afterStop = yield* harness.rpc
          .request({ id: "stop-2", type: "get_state" }, undefined, Ref.set(ranAfterStop, true))
          .pipe(Effect.asVoid, Effect.flip);
        assert.instanceOf(afterStop, OmpRpcError);
        assert.isUndefined(afterStop.timedOut);
        assert.isUndefined(afterStop.rejected);
        assert.isFalse(yield* Ref.get(ranAfterStop));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("OmpRpc process group", () => {
  it.live("kills the child process group when the scope closes", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      yield* Effect.gen(function* () {
        const held = yield* Ref.make<number | undefined>(undefined);
        const rpc = yield* openOmpRpc({
          command: process.execPath,
          args: ["-e", processGroupChildScript()],
          cwd: process.cwd(),
          env: {},
          hold: (pid) => Ref.set(held, pid),
        }).pipe(Scope.provide(scope));
        const heldPid = yield* Ref.get(held);
        assert.isNumber(heldPid);
        const pid = heldPid as number;
        const frame = yield* Queue.take(rpc.events);
        const grandchildPid = Number(frame["pid"]);
        assert.isAbove(grandchildPid, 1);
        assert.isAbove(pid, 1);
        assert.isTrue(processGroupAlive(pid));
        assert.isTrue(processAlive(grandchildPid));
        yield* Scope.close(scope, Exit.void);
        assert.isFalse(processGroupAlive(pid));
        assert.isFalse(processAlive(grandchildPid));
      }).pipe(Effect.ensuring(Scope.close(scope, Exit.void).pipe(Effect.ignore)));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("kills surviving process group members after the OMP process exits", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const held = yield* Ref.make<number | undefined>(undefined);
        const rpc = yield* openOmpRpc({
          command: process.execPath,
          args: ["-e", processGroupChildScript({ exitOnInput: true })],
          cwd: process.cwd(),
          env: {},
          hold: (pid) => Ref.set(held, pid),
        });
        const heldPid = yield* Ref.get(held);
        assert.isNumber(heldPid);
        const pid = heldPid as number;
        const frame = yield* Queue.take(rpc.events);
        const grandchildPid = Number(frame["pid"]);
        assert.isAbove(grandchildPid, 1);
        assert.isAbove(pid, 1);
        assert.isTrue(processGroupAlive(pid));
        assert.isTrue(processAlive(grandchildPid));
        yield* Effect.gen(function* () {
          yield* rpc.send({ type: "exit" });
          const error = yield* Queue.take(rpc.events).pipe(Effect.asVoid, Effect.flip);
          assert.instanceOf(error, OmpRpcError);
          yield* rpc.terminate;
          assert.isFalse(processGroupAlive(pid));
          assert.isFalse(processAlive(grandchildPid));
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (processAlive(grandchildPid)) process.kill(grandchildPid, "SIGKILL");
            }),
          ),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});
