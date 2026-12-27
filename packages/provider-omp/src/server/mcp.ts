// oxlint-disable effecttsgo/global-json-in-effect -- MCP carries opaque JSON-RPC payloads that no shared schema describes.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Stdio MCP servers are child processes and this bridge receives no ChildProcessSpawner environment.
import * as NodeChildProcess from "node:child_process";
import type { McpStdioTransport, ResolvedMcpServer } from "@t3tools/contracts/agentTools";
import type { ProviderThreadId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  mcpAppToolCallableByApp,
  mcpAppToolResourceUri,
  type McpAppReference,
} from "@t3tools/shared/mcpApp";
import { mcpServerVariableRecord } from "@t3tools/contracts/agentTools";
import type { McpProviderSessions } from "@t3tools/provider-core/server/McpProviderSessions";
import { MCP_TOOL_EXPOSURE_HEADER } from "@t3tools/provider-core/server/mcpSession";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import { mcpToolPresentation } from "@t3tools/provider-core/server/mcpToolPresentation";
import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";
import { AgentScope, trackAgentProcess } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { discardResponseBody, responsePayloads } from "@t3tools/shared/mcpResponsePayloads";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { resolveT3McpToolDefinition } from "@t3tools/shared/t3McpToolPresentation";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import type { OmpRpc } from "./rpc.ts";

export class OmpMcpError extends Schema.TaggedError<OmpMcpError>()("OmpMcpError", {
  operation: Schema.String,
  detail: Schema.optional(Schema.String),
  /** The user's MCP server asked for a sign-in; the thread can offer one. */
  signInRequired: Schema.optional(Schema.Boolean),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `OMP MCP ${this.operation} failed${this.detail === undefined ? "" : `: ${this.detail}`}.`;
  }
}

const mcpError = (
  operation: string,
  detail?: string,
  cause?: unknown,
  signInRequired = false,
): OmpMcpError =>
  new OmpMcpError({
    operation,
    ...(detail === undefined ? {} : { detail }),
    ...(signInRequired ? { signInRequired: true } : {}),
    ...(cause === undefined ? {} : { cause }),
  });

const isOmpMcpError = Schema.is(OmpMcpError);

const T3_MCP_SERVER_NAME = "t3-code";
const MCP_PROTOCOL_VERSION = "2025-06-18";
const MCP_STARTUP_TIMEOUT = "30 seconds";
const CANCEL_NOTIFICATION_TIMEOUT = "2 seconds";
const MCP_APP_TOOL_TIMEOUT = "60 seconds";
const MCP_APP_RESOURCE_TIMEOUT = "20 seconds";
const MAX_TOOL_PAGES = 100;
const MAX_HOST_TOOL_NAME_LENGTH = 64;
const MAX_HOST_TOOL_REGISTRATION_ATTEMPTS = 8;
const MAX_KEPT_TOOL_RESULTS = 256;

type JsonObject = Record<string, unknown>;

interface McpToolInfo {
  readonly name: string;
  readonly description?: string;
  readonly title?: string;
  readonly inputSchema?: unknown;
  readonly _meta?: unknown;
  readonly annotations?: unknown;
}

type McpToolCallResult = JsonObject;

interface McpConnection {
  readonly label: string;
  readonly tools: ReadonlyArray<McpToolInfo>;
  readonly callTool: (
    name: string,
    args: Readonly<JsonObject>,
  ) => Effect.Effect<McpToolCallResult, OmpMcpError>;
  readonly readResource: (
    uri: string,
  ) => Effect.Effect<{ readonly contents: ReadonlyArray<unknown> }, OmpMcpError>;
}

interface HostToolDefinition {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly parameters: JsonObject;
  readonly loadMode?: "essential";
}

type HostToolContentBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string }
  | { readonly type: "audio"; readonly data: string; readonly mimeType: string };

interface HostToolResult {
  readonly content: ReadonlyArray<HostToolContentBlock>;
}

interface RegisteredTool {
  readonly connection: McpConnection;
  readonly mcpName: string;
  readonly descriptor: McpToolInfo;
  /** T3's own tools never expose MCP apps or app endpoints. */
  readonly user: boolean;
}

interface PendingCall {
  readonly id: string;
  readonly toolCallId?: string;
  cancelled: boolean;
  fiber: Fiber.Fiber<void, OmpMcpError> | undefined;
}

/** One user MCP tool call's trusted result, kept beside T3 and never sent to the model. */
export interface OmpMcpToolResult {
  readonly app?: McpAppReference;
  readonly result: {
    readonly content: ReadonlyArray<unknown>;
    readonly structuredContent?: unknown;
    readonly _meta?: unknown;
    readonly isError?: boolean;
  };
}

export interface OmpMcp {
  readonly handle: (event: Record<string, unknown>) => Effect.Effect<void>;
  /** Binds the provider thread an activate created, so first-startup sign-in offers reach it. */
  readonly bindThread: (providerThreadId: ProviderThreadId) => Effect.Effect<void>;
  readonly announcePendingSignIns: Effect.Effect<void>;
  readonly listTools: (server: string) => ReadonlyArray<McpToolInfo>;
  readonly callAppTool: (
    server: string,
    tool: string,
    args: JsonObject,
  ) => Effect.Effect<McpToolCallResult, OmpMcpError>;
  readonly readAppResource: (
    server: string,
    uri: string,
  ) => Effect.Effect<{ readonly contents: ReadonlyArray<unknown> }, OmpMcpError>;
  /** Removes and returns the trusted result recorded for one host tool call. */
  readonly takeToolResult: (toolCallId: string) => OmpMcpToolResult | undefined;
  readonly startSignIn: (
    server: string,
  ) => Effect.Effect<{ readonly authorizationUrl: string | null }, OmpMcpError>;
  readonly completeSignIn: (
    server: string,
    callbackUrl: string,
  ) => Effect.Effect<void, OmpMcpError>;
  readonly reconnect: (server: string) => Effect.Effect<void, OmpMcpError>;
}

export interface OmpMcpHost {
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly threadId?: string;
  readonly reportStartup: McpProviderSessions["Service"]["reportStartup"];
  readonly snapshotMcpApp?: (input: {
    readonly threadId: ThreadId;
    readonly server: string;
    readonly tool: string;
    readonly resourceUri: string;
    readonly contents: ReadonlyArray<unknown>;
  }) => Effect.Effect<McpAppReference | undefined>;
}

const stringField = (input: unknown, key: string): string | undefined => {
  const value = Predicate.isObject(input) ? input[key] : undefined;
  return typeof value === "string" ? value : undefined;
};

const safeJson = (value: unknown): string | undefined => {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
};

const hostToolFailureText = (error: unknown): string => {
  const parts: Array<string> = [];
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current !== undefined && current !== null; depth += 1) {
    if (typeof current === "string") {
      parts.push(current);
      break;
    }
    if (current instanceof Error) parts.push(current.message);
    if (!Predicate.isObject(current)) break;
    const detail = stringField(current, "detail");
    if (detail !== undefined) parts.push(detail);
    const rendered = safeJson(current);
    if (rendered !== undefined) parts.push(rendered);
    current = current["cause"];
  }
  return parts.join("\n");
};

const HOST_TOOL_CONFLICT_PATTERNS = [
  /RPC host tool "([^"]+)" conflicts with an existing tool/u,
  /RPC host tool "([^"]+)" uses the "mcp__" prefix/u,
];

const hostToolConflictNames = (text: string): ReadonlyArray<string> => {
  const names: Array<string> = [];
  for (const pattern of HOST_TOOL_CONFLICT_PATTERNS) {
    const match = pattern.exec(text);
    const name = match?.[1];
    if (name !== undefined && !names.includes(name)) names.push(name);
  }
  return names;
};

const dumpToolNames = (state: unknown): ReadonlyArray<string> => {
  if (!Predicate.isObject(state) || !Array.isArray(state["dumpTools"])) return [];
  const names: Array<string> = [];
  for (const tool of state["dumpTools"]) {
    const name = stringField(tool, "name");
    if (name !== undefined) names.push(name);
  }
  return names;
};

/** Tools whose UI visibility excludes the model stay callable only by their app. */
const mcpToolVisibleToModel = (tool: McpToolInfo): boolean => {
  const visibility =
    Predicate.isObject(tool._meta) && Predicate.isObject(tool._meta["ui"])
      ? tool._meta["ui"]["visibility"]
      : undefined;
  return !Array.isArray(visibility) || visibility.includes("model");
};

const parseMcpTool = (entry: unknown): McpToolInfo | undefined => {
  if (!Predicate.isObject(entry)) return undefined;
  const name = entry["name"];
  if (typeof name !== "string" || name.trim().length === 0) return undefined;
  const description = entry["description"];
  const title = entry["title"];
  const inputSchema = entry["inputSchema"];
  return {
    name,
    ...(typeof description === "string" ? { description } : {}),
    ...(typeof title === "string" ? { title } : {}),
    ...(inputSchema === undefined ? {} : { inputSchema }),
    ...(entry["_meta"] === undefined ? {} : { _meta: entry["_meta"] }),
    ...(entry["annotations"] === undefined ? {} : { annotations: entry["annotations"] }),
  };
};

const readTools = Effect.fn("OmpMcp.readTools")(function* (
  label: string,
  request: (method: string, params?: JsonObject) => Effect.Effect<unknown, OmpMcpError>,
): Effect.fn.Return<ReadonlyArray<McpToolInfo>, OmpMcpError> {
  const tools: Array<McpToolInfo> = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
    const result = yield* request("tools/list", cursor === undefined ? {} : { cursor });
    if (!Predicate.isObject(result) || !Array.isArray(result["tools"])) {
      return yield* mcpError(
        "tools/list",
        `MCP server "${label}" returned an invalid tools/list result.`,
      );
    }
    for (const entry of result["tools"]) {
      const tool = parseMcpTool(entry);
      if (tool !== undefined) tools.push(tool);
    }
    const next = stringField(result, "nextCursor");
    if (next === undefined || next.length === 0) return tools;
    if (seenCursors.has(next)) {
      return yield* mcpError("tools/list", `MCP server "${label}" repeated a tools/list cursor.`);
    }
    seenCursors.add(next);
    cursor = next;
  }
  return yield* mcpError("tools/list", `MCP server "${label}" returned too many tools/list pages.`);
});

interface HttpMcpOptions {
  readonly label: string;
  readonly endpoint: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly exposure?: string;
  readonly fetchImplementation: typeof globalThis.fetch;
  /** The configured user server (not T3's own endpoint): a 401 asks for a sign-in. */
  readonly userServer?: boolean;
  /** Agent-owned OAuth access for a user server the MCP gateway does not route. */
  readonly accessToken?: (refused?: string) => Effect.Effect<string | undefined>;
  readonly onUnauthorized?: () => Effect.Effect<void>;
}

const openHttpMcp = Effect.fn("OmpMcp.openHttp")(function* (
  options: HttpMcpOptions,
): Effect.fn.Return<McpConnection, OmpMcpError, Scope.Scope> {
  const { fetchImplementation, label, endpoint } = options;
  let sessionId: string | undefined;
  let protocolVersion: string | undefined;
  let nextRequestId = 1;

  const headersFor = (
    token: string | undefined,
    activeSessionId = sessionId,
    activeProtocolVersion = protocolVersion,
  ): Headers => {
    const headers = new Headers();
    headers.set("content-type", "application/json");
    headers.set("accept", "application/json, text/event-stream");
    for (const [name, value] of Object.entries(options.headers)) headers.set(name, value);
    if (token !== undefined) headers.set("authorization", `Bearer ${token}`);
    if (activeSessionId !== undefined) headers.set("mcp-session-id", activeSessionId);
    if (activeProtocolVersion !== undefined) {
      headers.set("mcp-protocol-version", activeProtocolVersion);
    }
    if (options.exposure !== undefined) {
      headers.set(MCP_TOOL_EXPOSURE_HEADER, options.exposure);
    }
    return headers;
  };

  const currentToken = (refused?: string): Effect.Effect<string | undefined> =>
    options.accessToken === undefined
      ? Effect.undefined
      : options.accessToken(refused).pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            () => Effect.undefined,
          ),
        );

  const rememberSession = (response: Response): void => {
    const nextSessionId = response.headers.get("mcp-session-id");
    if (nextSessionId !== null && nextSessionId.length > 0) sessionId = nextSessionId;
  };

  const sendOnce = (
    payload: JsonObject,
    token: string | undefined,
    error: (cause?: unknown) => OmpMcpError,
  ) =>
    Effect.tryPromise({
      try: (signal) =>
        fetchImplementation(endpoint, {
          method: "POST",
          headers: headersFor(token),
          redirect: "error",
          body: JSON.stringify(payload),
          signal,
        }),
      catch: () => error(),
    }).pipe(
      Effect.tap((response) => {
        rememberSession(response);
        return Effect.void;
      }),
    );

  const authRequired = Effect.fnUntraced(function* (
    response: Response,
    operation: string,
  ): Effect.fn.Return<never, OmpMcpError> {
    yield* discardResponseBody(response);
    if (options.userServer === true) {
      if (options.onUnauthorized !== undefined) {
        yield* options.onUnauthorized().pipe(Effect.ignore);
      }
      return yield* mcpError(operation, `MCP server "${label}" needs a sign-in.`, undefined, true);
    }
    return yield* mcpError(
      operation,
      `MCP server "${label}" responded with HTTP ${response.status}.`,
    );
  });

  /** Sends one JSON-RPC body, refreshing an agent-owned OAuth token once after a 401. */
  const postEncoded = Effect.fnUntraced(function* (
    payload: JsonObject,
  ): Effect.fn.Return<Response, OmpMcpError> {
    let token = yield* currentToken();
    let response = yield* sendOnce(payload, token, () =>
      mcpError("request", `MCP server "${label}" could not be reached.`),
    );
    if (response.status === 401 && options.userServer === true) {
      if (options.accessToken !== undefined) {
        const next = yield* currentToken(token);
        if (next !== undefined && next !== token) {
          yield* discardResponseBody(response);
          token = next;
          response = yield* sendOnce(payload, token, () =>
            mcpError("request", `MCP server "${label}" could not be reached.`),
          );
        }
      }
      if (response.status === 401) return yield* authRequired(response, "request");
    }
    return response;
  });

  const post = Effect.fnUntraced(function* (
    payload: JsonObject,
  ): Effect.fn.Return<ReadonlyArray<unknown>, OmpMcpError> {
    const response = yield* postEncoded(payload);
    if (!response.ok) {
      yield* discardResponseBody(response);
      return yield* mcpError(
        "request",
        `MCP server "${label}" responded with HTTP ${response.status}.`,
      );
    }
    return [
      ...(yield* Stream.runCollect(
        responsePayloads(response, () =>
          mcpError("response", `MCP server "${label}" returned an invalid response.`),
        ),
      )),
    ];
  });

  const notify = Effect.fnUntraced(function* (
    method: string,
    params?: JsonObject,
  ): Effect.fn.Return<void, OmpMcpError> {
    const token = yield* currentToken();
    const response = yield* sendOnce(
      { jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) },
      token,
      () => mcpError("notify", `MCP server "${label}" could not be reached.`),
    );
    if (response.status === 401 && options.userServer === true) {
      return yield* authRequired(response, "notify");
    }
    if (!response.ok) {
      yield* discardResponseBody(response);
      return yield* mcpError(
        "notify",
        `MCP server "${label}" responded with HTTP ${response.status}.`,
      );
    }
    yield* discardResponseBody(response);
  });

  const request = Effect.fnUntraced(function* (
    method: string,
    params?: JsonObject,
  ): Effect.fn.Return<unknown, OmpMcpError> {
    const id = nextRequestId++;
    const payloads = yield* post({
      jsonrpc: "2.0",
      id,
      method,
      ...(params === undefined ? {} : { params }),
    }).pipe(
      Effect.onInterrupt(() =>
        notify("notifications/cancelled", { requestId: id }).pipe(
          Effect.timeoutOption(CANCEL_NOTIFICATION_TIMEOUT),
          Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
          Effect.ignore,
        ),
      ),
    );
    const envelope = payloads.find(
      (payload): payload is JsonObject =>
        Predicate.isObject(payload) && payload["id"] === id && payload["method"] === undefined,
    );
    if (envelope === undefined) {
      return yield* mcpError(method, `MCP server "${label}" did not answer ${method}.`);
    }
    if (envelope["error"] !== undefined) {
      return yield* mcpError(
        method,
        `MCP server "${label}" ${method} failed: ${stringField(envelope["error"], "message") ?? "unknown error"}`,
      );
    }
    const result = envelope["result"];
    const negotiated = stringField(result, "protocolVersion");
    if (negotiated !== undefined && negotiated.length > 0) protocolVersion = negotiated;
    return result;
  });

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const activeSessionId = sessionId;
      if (activeSessionId === undefined) return;
      const token = yield* currentToken().pipe(Effect.orElseSucceed(() => undefined));
      const headers = headersFor(token, activeSessionId, protocolVersion);
      sessionId = undefined;
      protocolVersion = undefined;
      yield* Effect.tryPromise({
        try: (signal) =>
          fetchImplementation(endpoint, { method: "DELETE", redirect: "error", headers, signal }),
        catch: () => mcpError("close", `MCP server "${label}" could not be reached.`),
      }).pipe(Effect.flatMap(discardResponseBody), Effect.ignore);
    }).pipe(Effect.timeout(CANCEL_NOTIFICATION_TIMEOUT), Effect.ignore),
  );

  yield* request("initialize", {
    protocolVersion: MCP_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: "t3-code-omp", version: "0.0.0" },
  });
  yield* notify("notifications/initialized");
  const tools = yield* readTools(label, request);

  const callTool = Effect.fnUntraced(function* (
    name: string,
    args: Readonly<JsonObject>,
  ): Effect.fn.Return<McpToolCallResult, OmpMcpError> {
    const result = yield* request("tools/call", { name, arguments: args });
    if (!Predicate.isObject(result)) {
      return yield* mcpError(
        "tools/call",
        `MCP server "${label}" returned an invalid tools/call result.`,
      );
    }
    return result;
  });
  const readResource = Effect.fnUntraced(function* (uri: string) {
    const result = yield* request("resources/read", { uri });
    if (!Predicate.isObject(result) || !Array.isArray(result["contents"])) {
      return yield* mcpError(
        "resources/read",
        `MCP server "${label}" returned an invalid resources/read result.`,
      );
    }
    return { contents: result["contents"] };
  });

  return { label, tools, callTool, readResource };
});

interface StdioRequestWaiter {
  readonly resolve: (envelope: JsonObject) => void;
  readonly reject: (error: OmpMcpError) => void;
}

interface StdioMcpOptions {
  readonly label: string;
  readonly transport: McpStdioTransport;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly threadId: string;
}

const terminateChild = (
  child: NodeChildProcess.ChildProcessWithoutNullStreams,
  platform: NodeJS.Platform,
): void => {
  try {
    child.stdin.end();
  } catch {
    // The child closed its input first.
  }
  const pid = child.pid;
  if (pid !== undefined && platform !== "win32") {
    try {
      signalProcessGroup(pid, "SIGTERM");
      return;
    } catch {
      // Not a process-group leader; signal the direct child instead.
    }
  }
  try {
    child.kill("SIGTERM");
  } catch {
    // The child already exited.
  }
};

const openStdioMcp = Effect.fn("OmpMcp.openStdio")(function* (
  options: StdioMcpOptions,
): Effect.fn.Return<McpConnection, OmpMcpError, Scope.Scope> {
  const { label, transport, platform, cwd } = options;
  const agents = yield* AgentScope;
  const environment = {
    ...options.environment,
    ...mcpServerVariableRecord(transport.env),
  };
  const resolved = yield* resolveSpawnCommand(transport.command, transport.args, {
    env: environment,
  }).pipe(
    Effect.mapError((cause) =>
      mcpError("spawn", `MCP server "${label}" could not resolve its command.`, cause),
    ),
  );
  const launch = yield* agents
    .wrap({
      command: resolved.command,
      args: [...resolved.args],
      name: "mcp",
      env: environment,
    })
    .pipe(
      Effect.mapError((cause) =>
        mcpError("spawn", `MCP server "${label}" could not be scheduled.`, cause),
      ),
    );
  const unit = launch.unit;
  const scope = yield* Effect.scope;

  let cleanup: (() => void) | undefined;
  const child = yield* Effect.acquireRelease(
    Effect.gen(function* () {
      const spawned = yield* Effect.try({
        try: () =>
          NodeChildProcess.spawn(launch.command, [...launch.args], {
            cwd,
            env: environment,
            shell: resolved.shell,
            stdio: "pipe",
            windowsHide: true,
            detached: platform !== "win32",
          }),
        catch: () => mcpError("spawn", `MCP server "${label}" could not start.`),
      });
      const pid = spawned.pid;
      if (pid !== undefined) {
        yield* unit === undefined
          ? trackAgentProcess(agents, scope, pid, "mcp", options.threadId)
          : agents.hold(unit, pid);
      }
      return spawned;
    }),
    (process) =>
      Effect.gen(function* () {
        cleanup?.();
        terminateChild(process, platform);
        if (unit !== undefined) yield* agents.stop(unit);
      }).pipe(Effect.uninterruptible),
  );

  const pending = new Map<string, StdioRequestWaiter>();
  let buffer = "";
  let closed = false;
  let nextId = 1;

  const writeMessage = (message: JsonObject): void => {
    if (closed) throw mcpError("stdio", `MCP server "${label}" is closed.`);
    child.stdin.write(`${JSON.stringify(message)}\n`);
  };

  const rejectAll = (error: OmpMcpError): void => {
    const waiters = [...pending.values()];
    pending.clear();
    for (const waiter of waiters) waiter.reject(error);
  };

  const markClosed = (error: OmpMcpError): void => {
    closed = true;
    rejectAll(error);
  };

  cleanup = () => markClosed(mcpError("stdio", `MCP server "${label}" was closed.`));

  const parseLine = (line: string): void => {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return;
    }
    if (!Predicate.isObject(value)) return;
    const id = value["id"];
    const method = value["method"];
    if (typeof method === "string") {
      if (id === undefined) return;
      try {
        writeMessage(
          method === "ping"
            ? { jsonrpc: "2.0", id, result: {} }
            : {
                jsonrpc: "2.0",
                id,
                error: { code: -32601, message: "Method not found" },
              },
        );
      } catch {
        return;
      }
      return;
    }
    if (id === undefined) return;
    const key = String(id);
    const waiter = pending.get(key);
    if (waiter === undefined) return;
    pending.delete(key);
    waiter.resolve(value);
  };

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line.trim().length > 0) parseLine(line);
      newline = buffer.indexOf("\n");
    }
  });
  child.stdout.on("end", () => markClosed(mcpError("stdio", `MCP server "${label}" stopped.`)));
  child.stdout.on("error", () => markClosed(mcpError("stdio", `MCP server "${label}" stopped.`)));
  child.stderr.on("error", () => undefined);
  child.stderr.resume();
  child.stdin.on("error", () =>
    markClosed(mcpError("stdio", `MCP server "${label}" closed its input.`)),
  );
  child.once("error", () =>
    markClosed(mcpError("stdio", `MCP server "${label}" could not be reached.`)),
  );
  child.once("exit", () => markClosed(mcpError("stdio", `MCP server "${label}" exited.`)));

  const requestEnvelope = (
    id: number,
    method: string,
    params: JsonObject | undefined,
    signal: AbortSignal,
  ): Promise<JsonObject> => {
    if (closed) {
      return Promise.reject(mcpError("stdio", `MCP server "${label}" is closed.`));
    }
    if (signal.aborted) {
      return Promise.reject(mcpError("stdio", `MCP server "${label}" request was cancelled.`));
    }
    const { promise, resolve: settle, reject: fail } = Promise.withResolvers<JsonObject>();
    const key = String(id);
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    const onAbort = () => {
      if (!pending.delete(key)) return;
      cleanup();
      try {
        writeMessage({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: id },
        });
      } catch {
        // The process is gone; the request is rejected below either way.
      }
      fail(mcpError("stdio", `MCP server "${label}" request was cancelled.`));
    };
    pending.set(key, {
      resolve: (value) => {
        cleanup();
        settle(value);
      },
      reject: (error) => {
        cleanup();
        fail(error);
      },
    });
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      writeMessage({
        jsonrpc: "2.0",
        id,
        method,
        ...(params === undefined ? {} : { params }),
      });
    } catch {
      pending.delete(key);
      cleanup();
      fail(mcpError("stdio", `MCP server "${label}" is not accepting requests.`));
    }
    return promise;
  };

  const request = Effect.fnUntraced(function* (
    method: string,
    params?: JsonObject,
  ): Effect.fn.Return<unknown, OmpMcpError> {
    const id = nextId++;
    const envelope = yield* Effect.tryPromise({
      try: (signal) => requestEnvelope(id, method, params, signal),
      catch: (cause) =>
        isOmpMcpError(cause)
          ? cause
          : mcpError("stdio", `MCP server "${label}" ${method} failed.`, cause),
    });
    if (envelope["error"] !== undefined) {
      return yield* mcpError(
        method,
        `MCP server "${label}" ${method} failed: ${stringField(envelope["error"], "message") ?? "unknown error"}`,
      );
    }
    return envelope["result"];
  });

  const notify = (method: string, params?: JsonObject): Effect.Effect<void, OmpMcpError> =>
    Effect.try({
      try: () => {
        writeMessage({
          jsonrpc: "2.0",
          method,
          ...(params === undefined ? {} : { params }),
        });
      },
      catch: () => mcpError("stdio", `MCP server "${label}" is not accepting requests.`),
    });

  yield* request("initialize", {
    protocolVersion: MCP_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: "t3-code-omp", version: "0.0.0" },
  });
  yield* notify("notifications/initialized");
  const tools = yield* readTools(label, request);

  const callTool = Effect.fnUntraced(function* (
    name: string,
    args: Readonly<JsonObject>,
  ): Effect.fn.Return<McpToolCallResult, OmpMcpError> {
    const result = yield* request("tools/call", { name, arguments: args });
    if (!Predicate.isObject(result)) {
      return yield* mcpError(
        "tools/call",
        `MCP server "${label}" returned an invalid tools/call result.`,
      );
    }
    return result;
  });
  const readResource = Effect.fnUntraced(function* (uri: string) {
    const result = yield* request("resources/read", { uri });
    if (!Predicate.isObject(result) || !Array.isArray(result["contents"])) {
      return yield* mcpError(
        "resources/read",
        `MCP server "${label}" returned an invalid resources/read result.`,
      );
    }
    return { contents: result["contents"] };
  });

  return { label, tools, callTool, readResource };
});

const normalizeInputSchema = (inputSchema: unknown): JsonObject => {
  const schema = Predicate.isObject(inputSchema) ? inputSchema : {};
  const properties = schema["properties"];
  return {
    ...schema,
    type: "object",
    properties: Predicate.isObject(properties) ? properties : {},
  };
};

const toolDescription = (tool: McpToolInfo, label: string): string => {
  const description = tool.description?.trim();
  return description !== undefined && description.length > 0 ? description : label;
};

const sanitizeToolNamePart = (value: string, fallback: string): string => {
  const sanitized = value
    .toLowerCase()
    .replace(/[^a-z0-9_]+/gu, "_")
    .replace(/_+/gu, "_")
    .replace(/^_+|_+$/gu, "");
  return sanitized.length > 0 ? sanitized : fallback;
};

const shortStableHash = (value: string): string => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36).padStart(7, "0").slice(-7);
};

const hostToolBaseName = (name: string): string => {
  const trimmed = name.trim();
  const base = trimmed.length > 0 ? trimmed : "tool";
  // OMP reserves the `mcp__` namespace for MCP tools and rejects host tools inside it.
  return base.startsWith("mcp__") ? `t3_${base}` : base;
};

const allocateHostToolName = (base: string, used: ReadonlySet<string>): string => {
  let candidate = base;
  if (candidate.length > MAX_HOST_TOOL_NAME_LENGTH) {
    const suffix = `_${shortStableHash(base)}`;
    candidate = `${candidate.slice(0, MAX_HOST_TOOL_NAME_LENGTH - suffix.length)}${suffix}`;
  }
  if (!used.has(candidate)) return candidate;
  for (let index = 2; ; index += 1) {
    const suffix = `_${index}`;
    const unique = `${candidate.slice(0, MAX_HOST_TOOL_NAME_LENGTH - suffix.length)}${suffix}`;
    if (!used.has(unique)) return unique;
  }
};

const errorHostToolResult = (message: string): HostToolResult => ({
  content: [{ type: "text", text: message }],
});

const textFromJson = (value: unknown): HostToolContentBlock => ({
  type: "text",
  text: safeJson(value) ?? "",
});

const convertMcpContent = (entry: unknown): HostToolContentBlock | undefined => {
  if (!Predicate.isObject(entry)) return textFromJson(entry);
  const type = entry["type"];
  if (type === "text") {
    const text = entry["text"];
    return typeof text === "string" ? { type: "text", text } : undefined;
  }
  if (type === "image" || type === "audio") {
    const data = entry["data"];
    const mimeType = entry["mimeType"];
    if (typeof data === "string" && typeof mimeType === "string") {
      return { type, data, mimeType };
    }
    return textFromJson(entry);
  }
  if (type === "resource") {
    const resource = entry["resource"];
    if (!Predicate.isObject(resource)) return textFromJson(entry);
    const uri = typeof resource["uri"] === "string" ? resource["uri"] : "resource";
    const mimeType = typeof resource["mimeType"] === "string" ? resource["mimeType"] : undefined;
    const resourceText = resource["text"];
    if (typeof resourceText === "string") {
      return { type: "text", text: `[Resource: ${uri}]\n${resourceText}` };
    }
    const blob = resource["blob"];
    if (typeof blob === "string" && mimeType !== undefined && /^image\//iu.test(mimeType)) {
      return { type: "image", data: blob, mimeType };
    }
    return {
      type: "text",
      text: mimeType === undefined ? `[Resource: ${uri}]` : `[Resource: ${uri} (${mimeType})]`,
    };
  }
  if (type === "resource_link") {
    const uri = typeof entry["uri"] === "string" ? entry["uri"] : undefined;
    if (uri === undefined) return textFromJson(entry);
    const mimeType = typeof entry["mimeType"] === "string" ? entry["mimeType"] : undefined;
    const header =
      mimeType === undefined ? `[Resource: ${uri}]` : `[Resource: ${uri} (${mimeType})]`;
    const details = [entry["title"], entry["name"], entry["description"]].filter(
      (value): value is string => typeof value === "string" && value.trim().length > 0,
    );
    return { type: "text", text: [header, ...details].join("\n") };
  }
  return textFromJson(entry);
};

const convertMcpResult = (
  result: McpToolCallResult,
): { readonly result: HostToolResult; readonly isError: boolean } => {
  const content: Array<HostToolContentBlock> = [];
  const rawContent = result["content"];
  if (Array.isArray(rawContent)) {
    for (const entry of rawContent) {
      const block = convertMcpContent(entry);
      if (block !== undefined) content.push(block);
    }
  }
  // `structuredContent` and `_meta` stay beside T3 for apps; they never become model text.
  const isError = result["isError"] === true;
  if (isError && content.length === 0)
    content.push({ type: "text", text: "MCP tool returned an error." });
  return { result: { content }, isError };
};

const scopedConnect = <A, E>(
  parentScope: Scope.Scope,
  connect: Effect.Effect<A, E, Scope.Scope>,
): Effect.Effect<A, E> =>
  Scope.fork(parentScope).pipe(
    Effect.flatMap((childScope) =>
      connect.pipe(
        Effect.provideService(Scope.Scope, childScope),
        Effect.onError(() => Scope.close(childScope, Exit.void).pipe(Effect.ignore)),
      ),
    ),
  );

/**
 * Bridges T3's MCP endpoint (deferred-proxy) and the thread's configured MCP servers
 * into OMP host tools. Secrets stay in request headers and child environments.
 */
export const makeOmpMcp = Effect.fn("OmpMcp.make")(function* (
  config: McpProviderSessionConfig | undefined,
  rpc: Pick<OmpRpc, "send" | "request">,
  host: OmpMcpHost,
): Effect.fn.Return<OmpMcp, OmpMcpError, Scope.Scope> {
  if (config === undefined) {
    const notConfigured = (operation: string) =>
      mcpError(operation, "MCP is not configured for this session.");
    return {
      handle: Effect.fnUntraced(function* (
        _event: Record<string, unknown>,
      ): Effect.fn.Return<void> {}),
      bindThread: () => Effect.void,
      announcePendingSignIns: Effect.void,
      listTools: () => [],
      callAppTool: (_server, _tool, _args) => Effect.fail(notConfigured("apps")),
      readAppResource: (_server, _uri) => Effect.fail(notConfigured("apps")),
      takeToolResult: () => undefined,
      startSignIn: () => Effect.fail(notConfigured("signin")),
      completeSignIn: () => Effect.fail(notConfigured("signin")),
      reconnect: () => Effect.fail(notConfigured("reconnect")),
    };
  }

  const scope = yield* Effect.scope;
  const fetchImplementation = yield* FetchHttpClient.Fetch;
  const platform = yield* HostProcess.Platform;
  const reconnectLock = yield* Semaphore.make(1);

  interface UserServerState {
    readonly server: ResolvedMcpServer;
    scope: Scope.Closeable | undefined;
    connection: McpConnection | undefined;
    authRequired: boolean;
  }
  const userStates: Array<UserServerState> = (config.tools?.servers ?? []).map((server) => ({
    server,
    scope: undefined,
    connection: undefined,
    authRequired: false,
  }));
  const stateByName = (server: string): UserServerState | undefined =>
    userStates.find((state) => state.server.name === server);

  let providerThreadId: ProviderThreadId | undefined;
  let boundSignInReported: ProviderThreadId | undefined;
  let runningThread: ProviderThreadId | undefined;
  const toolResults = new Map<string, OmpMcpToolResult>();
  const recordToolResult = (toolCallId: string, result: OmpMcpToolResult) => {
    toolResults.delete(toolCallId);
    toolResults.set(toolCallId, result);
    while (toolResults.size > MAX_KEPT_TOOL_RESULTS) {
      const oldest = toolResults.keys().next().value;
      if (oldest === undefined) break;
      toolResults.delete(oldest);
    }
  };

  const reportStartup = (server: string, failure: Parameters<OmpMcpHost["reportStartup"]>[3]) =>
    host.reportStartup(config.threadId, config.providerInstanceId, server, failure);
  const signInFailure = () => ({
    canDisable: true,
    ...(providerThreadId === undefined
      ? {}
      : { signIn: { threadId: config.threadId, providerThreadId } }),
  });
  const reportAuthRequired = Effect.fn("OmpMcp.reportAuthRequired")(function* (
    state: UserServerState,
  ) {
    const newlyRequired = !state.authRequired;
    state.authRequired = true;
    yield* reportStartup(state.server.name, signInFailure());
    if (newlyRequired && runningThread !== undefined && runningThread === providerThreadId) {
      yield* (config.announceMcpSignIn?.(state.server.name) ?? Effect.void).pipe(Effect.ignore);
    }
  });

  const openUserServer = Effect.fn("OmpMcp.openUserServer")(function* (state: UserServerState) {
    const server = state.server;
    const child = yield* Scope.fork(scope);
    return yield* (
      server.transport.type === "http"
        ? openHttpMcp({
            label: server.name,
            endpoint: server.transport.url,
            headers: mcpServerVariableRecord(server.transport.headers),
            fetchImplementation,
            userServer: true,
            // A gateway-routed server never receives T3's upstream token here: the gateway
            // injects it on the last hop, and the request carries only the session bearer.
            ...(config.mcpOAuth === undefined ||
            server.transport.url.startsWith(`${config.endpoint}/up/`)
              ? {}
              : {
                  accessToken: (refused?: string) => config.mcpOAuth!.accessToken(server, refused),
                }),
            onUnauthorized: () => reportAuthRequired(state),
          })
        : openStdioMcp({
            label: server.name,
            transport: server.transport,
            cwd: host.cwd,
            environment: host.environment,
            platform,
            threadId: config.threadId,
          })
    ).pipe(
      Effect.provideService(Scope.Scope, child),
      Effect.map((connection) => ({ connection, scope: child })),
      Effect.onError(() => Scope.close(child, Exit.void).pipe(Effect.ignore)),
    );
  });

  const connectUserState = Effect.fnUntraced(function* (
    state: UserServerState,
  ): Effect.fn.Return<void, OmpMcpError> {
    const outcome = yield* openUserServer(state).pipe(
      Effect.timeoutOrElse({
        duration: MCP_STARTUP_TIMEOUT,
        orElse: () =>
          mcpError("startup", `MCP server "${state.server.name}" did not respond in time.`),
      }),
      Effect.matchCauseEffect({
        onSuccess: (opened) => Effect.succeed({ ok: true as const, opened }),
        onFailure: (cause) => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
          const failure = Cause.squash(cause);
          return Effect.succeed({
            ok: false as const,
            failure: isOmpMcpError(failure)
              ? failure
              : mcpError("startup", `MCP server "${state.server.name}" could not start.`),
          });
        },
      }),
    );
    if (outcome.ok) {
      state.connection = outcome.opened.connection;
      state.scope = outcome.opened.scope;
      state.authRequired = false;
      yield* reportStartup(state.server.name, null);
      return;
    }
    if (outcome.failure.signInRequired === true) {
      if (!state.authRequired) yield* reportAuthRequired(state);
    } else {
      state.authRequired = false;
      yield* reportStartup(state.server.name, { canDisable: true });
    }
    return yield* outcome.failure;
  });

  const [t3Connection] = yield* Effect.all(
    [
      scopedConnect(
        scope,
        openHttpMcp({
          label: T3_MCP_SERVER_NAME,
          endpoint: config.endpoint,
          headers: { authorization: config.authorizationHeader },
          exposure: "deferred-proxy",
          fetchImplementation,
        }).pipe(
          Effect.timeoutOrElse({
            duration: MCP_STARTUP_TIMEOUT,
            orElse: () => mcpError("startup", "T3 MCP endpoint did not respond."),
          }),
        ),
      ),
      Effect.forEach(userStates, (state) => connectUserState(state).pipe(Effect.ignore), {
        concurrency: "unbounded",
      }),
    ],
    { concurrency: "unbounded" },
  );

  let registrations = new Map<string, RegisteredTool>();
  const scanHostTools = (reservedNames: ReadonlySet<string>) => {
    const usedNames = new Set<string>(reservedNames);
    const plannedRegistrations = new Map<string, RegisteredTool>();
    const definitions: Array<HostToolDefinition> = [];
    const previousNames = new Map(
      [...registrations].map(([hostName, registration]) => [
        `${registration.connection.label}\u0000${registration.mcpName}`,
        hostName,
      ]),
    );
    const chooseName = (key: string, base: string) => {
      const existing = previousNames.get(key);
      const name =
        existing !== undefined && !usedNames.has(existing)
          ? existing
          : allocateHostToolName(base, usedNames);
      usedNames.add(name);
      return name;
    };

    for (const tool of t3Connection.tools) {
      const hostName = chooseName(
        `${T3_MCP_SERVER_NAME}\u0000${tool.name}`,
        hostToolBaseName(tool.name),
      );
      const label = resolveT3McpToolDefinition(tool.name)?.displayName ?? tool.name;
      definitions.push({
        name: hostName,
        label,
        description: toolDescription(tool, label),
        parameters: normalizeInputSchema(tool.inputSchema),
        loadMode: "essential",
      });
      plannedRegistrations.set(hostName, {
        connection: t3Connection,
        mcpName: tool.name,
        descriptor: tool,
        user: false,
      });
    }

    for (const state of userStates) {
      const connection = state.connection;
      if (connection === undefined) continue;
      for (const tool of connection.tools) {
        // Tools hidden from the model stay beside T3 for their app; they never reach OMP.
        if (!mcpToolVisibleToModel(tool)) continue;
        const hostName = chooseName(
          `${connection.label}\u0000${tool.name}`,
          `mcp_${sanitizeToolNamePart(connection.label, "server")}__${sanitizeToolNamePart(tool.name, "tool")}`,
        );
        const presentation = mcpToolPresentation({
          serverName: connection.label,
          toolName: tool.name,
          ...(tool.title === undefined ? {} : { title: tool.title }),
        });
        const title = tool.title?.trim();
        const label =
          presentation.title ?? (title !== undefined && title.length > 0 ? title : tool.name);
        definitions.push({
          name: hostName,
          label,
          description: toolDescription(tool, label),
          parameters: normalizeInputSchema(tool.inputSchema),
        });
        plannedRegistrations.set(hostName, {
          connection,
          mcpName: tool.name,
          descriptor: tool,
          user: true,
        });
      }
    }

    return { definitions, registrations: plannedRegistrations };
  };

  const readBuiltinToolNames = Effect.fnUntraced(function* () {
    const state = yield* rpc
      .request({ type: "get_state" }, 5000)
      .pipe(Effect.orElseSucceed(() => undefined));
    return dumpToolNames(state);
  });

  const reservedNames = new Set<string>();
  const applyHostTools = Effect.fnUntraced(function* (): Effect.fn.Return<void, OmpMcpError> {
    let registrationFailure: OmpMcpError | undefined;
    for (let attempt = 0; attempt < MAX_HOST_TOOL_REGISTRATION_ATTEMPTS; attempt += 1) {
      const planned = scanHostTools(reservedNames);
      const outcome = yield* rpc
        .request({ type: "set_host_tools", tools: planned.definitions })
        .pipe(
          Effect.mapError((cause) =>
            mcpError("set_host_tools", "OMP rejected host tool registration.", cause),
          ),
          Effect.matchCauseEffect({
            onSuccess: () => Effect.succeed({ ok: true as const }),
            onFailure: (cause) => {
              if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
              return Effect.succeed({ ok: false as const, failure: Cause.squash(cause) });
            },
          }),
        );
      if (outcome.ok) {
        registrations = planned.registrations;
        return;
      }
      registrationFailure = isOmpMcpError(outcome.failure)
        ? outcome.failure
        : mcpError("set_host_tools", "OMP rejected host tool registration.", outcome.failure);
      const failureText = hostToolFailureText(outcome.failure);
      const conflicts =
        HOST_TOOL_CONFLICT_PATTERNS.some((pattern) => pattern.test(failureText)) ||
        failureText.includes("RPC host tool names must be unique");
      if (!conflicts) break;
      let learned = false;
      const reservedFromFailure = [
        ...hostToolConflictNames(failureText),
        ...(yield* readBuiltinToolNames()),
      ];
      for (const name of reservedFromFailure) {
        if (!reservedNames.has(name)) {
          reservedNames.add(name);
          learned = true;
        }
      }
      if (!learned) break;
    }
    return yield* (
      registrationFailure ?? mcpError("set_host_tools", "OMP rejected host tool registration.")
    );
  });
  yield* applyHostTools();

  const reportToolRegistrationFailed = Effect.fn("OmpMcp.reportToolRegistrationFailed")(function* (
    state: UserServerState,
  ) {
    const failedScope = state.scope;
    state.scope = undefined;
    state.connection = undefined;
    if (failedScope !== undefined) {
      yield* Scope.close(failedScope, Exit.void).pipe(Effect.ignore);
    }
    yield* reportStartup(state.server.name, { canDisable: true });
  });

  const reconnectUserState = Effect.fnUntraced(function* (
    state: UserServerState,
  ): Effect.fn.Return<void, OmpMcpError> {
    const previousScope = state.scope;
    const previousConnection = state.connection;
    state.scope = undefined;
    state.connection = undefined;
    if (previousConnection) {
      for (const [name, registration] of registrations) {
        if (registration.connection === previousConnection) registrations.delete(name);
      }
    }
    if (previousScope !== undefined) {
      yield* Scope.close(previousScope, Exit.void).pipe(Effect.ignore);
    }
    yield* connectUserState(state).pipe(
      Effect.onError(() =>
        previousConnection ? applyHostTools().pipe(Effect.ignore) : Effect.void,
      ),
    );
    const applied = yield* applyHostTools().pipe(Effect.result);
    if (applied._tag === "Failure") {
      yield* reportToolRegistrationFailed(state);
      return yield* applied.failure;
    }
  });

  const startSignIn = Effect.fn("OmpMcp.startSignIn")(function* (server: string) {
    const state = stateByName(server);
    if (state === undefined) {
      return yield* mcpError("signin", `MCP server "${server}" is not configured here.`);
    }
    if (state.connection !== undefined && !state.authRequired) {
      return { authorizationUrl: null };
    }
    if (config.mcpOAuth === undefined) {
      return yield* mcpError("signin", `This session does not offer a sign-in for "${server}".`);
    }
    const started = yield* config.mcpOAuth
      .start(state.server)
      .pipe(Effect.mapError((error) => mcpError("signin", error.detail)));
    return { authorizationUrl: started.authorizationUrl };
  });

  const completeSignIn = Effect.fn("OmpMcp.completeSignIn")(function* (
    server: string,
    callbackUrl: string,
  ) {
    const state = stateByName(server);
    if (state === undefined) {
      return yield* mcpError("signin", `MCP server "${server}" is not configured here.`);
    }
    if (config.mcpOAuth === undefined) {
      return yield* mcpError("signin", `This session does not offer a sign-in for "${server}".`);
    }
    yield* config.mcpOAuth
      .complete(state.server, callbackUrl)
      .pipe(Effect.mapError((error) => mcpError("signin", error.detail)));
    yield* reconnectLock
      .withPermits(1)(reconnectUserState(state))
      .pipe(
        Effect.mapError((error) =>
          mcpError("signin", error.detail ?? `MCP server "${server}" could not reconnect.`),
        ),
      );
  });

  const reconnect = Effect.fn("OmpMcp.reconnect")(function* (server: string) {
    const state = stateByName(server);
    if (state === undefined) {
      return yield* mcpError("reconnect", `MCP server "${server}" is not configured here.`);
    }
    yield* reconnectLock.withPermits(1)(reconnectUserState(state));
  });

  const bindThread = Effect.fnUntraced(function* (boundThreadId: ProviderThreadId) {
    providerThreadId = boundThreadId;
    if (boundSignInReported === boundThreadId) return;
    boundSignInReported = boundThreadId;
    for (const state of userStates) {
      if (!state.authRequired) continue;
      yield* reportStartup(state.server.name, signInFailure());
    }
  });

  // The starting run has no providerThreadId yet. Publish its cards on the
  // first prompt, once the server has persisted the bound thread.
  const announcePendingSignIns = Effect.gen(function* () {
    if (!providerThreadId || runningThread === providerThreadId) return;
    runningThread = providerThreadId;
    for (const state of userStates) {
      if (state.authRequired)
        yield* (config.announceMcpSignIn?.(state.server.name) ?? Effect.void).pipe(Effect.ignore);
    }
  });

  const pendingCalls = new Map<string, PendingCall>();

  const sendHostToolResult = Effect.fnUntraced(function* (
    id: string,
    result: HostToolResult,
    isError: boolean,
  ): Effect.fn.Return<void> {
    yield* rpc
      .send({
        type: "host_tool_result",
        id,
        result,
        ...(isError ? { isError: true } : {}),
      })
      .pipe(Effect.ignore);
  });

  const runToolCall = Effect.fnUntraced(function* (
    call: PendingCall,
    registration: RegisteredTool,
    args: JsonObject,
  ): Effect.fn.Return<void, OmpMcpError> {
    const outcome = yield* registration.connection.callTool(registration.mcpName, args).pipe(
      Effect.matchCauseEffect({
        onSuccess: (value) => Effect.succeed({ ok: true as const, value }),
        onFailure: (cause) => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
          const failure = Cause.squash(cause);
          const message =
            isOmpMcpError(failure) && failure.message.length > 0
              ? failure.message
              : "MCP tool call failed.";
          return Effect.succeed({ ok: false as const, message });
        },
      }),
    );
    if (call.cancelled || pendingCalls.get(call.id) !== call) return;
    if (!outcome.ok) {
      pendingCalls.delete(call.id);
      yield* sendHostToolResult(call.id, errorHostToolResult(outcome.message), true);
      return;
    }
    const converted = convertMcpResult(outcome.value);
    // Only T3's own tool descriptor decides which UI an app call belongs to; result metadata
    // from the upstream server cannot bind or replace a tool's app.
    const resourceUri = registration.user
      ? mcpAppToolResourceUri(registration.descriptor._meta)
      : undefined;
    const app =
      call.toolCallId === undefined ||
      resourceUri === undefined ||
      host.snapshotMcpApp === undefined
        ? undefined
        : yield* registration.connection.readResource(resourceUri).pipe(
            Effect.timeoutOption("10 seconds"),
            Effect.flatMap((value) =>
              Option.match(value, {
                onNone: () => Effect.undefined,
                onSome: (contents) =>
                  host.snapshotMcpApp!({
                    threadId: config.threadId,
                    server: registration.connection.label,
                    tool: registration.mcpName,
                    resourceUri,
                    contents: contents.contents,
                  }).pipe(Effect.timeoutOption("10 seconds"), Effect.map(Option.getOrUndefined)),
              }),
            ),
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause),
              () => Effect.undefined,
            ),
          );
    if (call.cancelled || pendingCalls.get(call.id) !== call) return;
    if (registration.user && call.toolCallId !== undefined) {
      const rawContent = Array.isArray(outcome.value["content"]) ? outcome.value["content"] : [];
      recordToolResult(call.toolCallId, {
        ...(app === undefined ? {} : { app }),
        result: {
          content: rawContent,
          ...(outcome.value["structuredContent"] === undefined
            ? {}
            : { structuredContent: outcome.value["structuredContent"] }),
          ...(outcome.value["_meta"] === undefined ? {} : { _meta: outcome.value["_meta"] }),
          ...(converted.isError ? { isError: true } : {}),
        },
      });
    }
    pendingCalls.delete(call.id);
    yield* sendHostToolResult(call.id, converted.result, converted.isError);
  });

  const handleToolCall = Effect.fnUntraced(function* (
    event: Record<string, unknown>,
  ): Effect.fn.Return<void> {
    const id = stringField(event, "id");
    const toolName = stringField(event, "toolName");
    if (id === undefined || toolName === undefined) return;
    const registration = registrations.get(toolName);
    if (registration === undefined) {
      yield* sendHostToolResult(
        id,
        errorHostToolResult(`MCP tool "${toolName}" is not available.`),
        true,
      );
      return;
    }
    const rawArguments = event["arguments"];
    const args = Predicate.isObject(rawArguments) ? rawArguments : {};
    const toolCallId = stringField(event, "toolCallId");
    const call: PendingCall = {
      id,
      ...(toolCallId === undefined ? {} : { toolCallId }),
      cancelled: false,
      fiber: undefined,
    };
    pendingCalls.set(id, call);
    const fiber = yield* runToolCall(call, registration, args).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (pendingCalls.get(id) === call) pendingCalls.delete(id);
        }),
      ),
      Effect.forkIn(scope),
    );
    call.fiber = fiber;
    if (call.cancelled) {
      yield* Fiber.interrupt(fiber).pipe(Effect.forkIn(scope), Effect.asVoid);
    }
  });

  const handleToolCancel = Effect.fnUntraced(function* (
    event: Record<string, unknown>,
  ): Effect.fn.Return<void> {
    const targetId = stringField(event, "targetId");
    if (targetId === undefined) return;
    const call = pendingCalls.get(targetId);
    if (call === undefined) return;
    pendingCalls.delete(targetId);
    call.cancelled = true;
    if (call.fiber !== undefined) {
      yield* Fiber.interrupt(call.fiber).pipe(Effect.forkIn(scope), Effect.asVoid);
    }
  });

  const handleTool = Effect.fnUntraced(function* (
    event: Record<string, unknown>,
  ): Effect.fn.Return<void> {
    const type = event["type"];
    if (type === "host_tool_call") return yield* handleToolCall(event);
    if (type === "host_tool_cancel") return yield* handleToolCancel(event);
  });

  const findUserConnection = (server: string): McpConnection | undefined =>
    server === T3_MCP_SERVER_NAME ? undefined : stateByName(server)?.connection;

  const callAppTool = Effect.fn("OmpMcp.callAppTool")(function* (
    server: string,
    tool: string,
    args: JsonObject,
  ) {
    const connection = findUserConnection(server);
    if (connection === undefined) {
      return yield* mcpError("apps", `MCP server "${server}" is not available to apps.`);
    }
    const descriptor = connection.tools.find((candidate) => candidate.name === tool);
    if (descriptor === undefined) {
      return yield* mcpError("apps", `MCP tool "${server}/${tool}" is not available.`);
    }
    if (!mcpAppToolCallableByApp(descriptor._meta)) {
      return yield* mcpError("apps", `MCP tool "${server}/${tool}" is hidden from apps.`);
    }
    return yield* connection.callTool(tool, args).pipe(
      Effect.timeoutOrElse({
        duration: MCP_APP_TOOL_TIMEOUT,
        orElse: () => Effect.fail(mcpError("apps", `MCP tool "${server}/${tool}" timed out.`)),
      }),
    );
  });

  const readAppResource = Effect.fn("OmpMcp.readAppResource")(function* (
    server: string,
    uri: string,
  ) {
    const connection = findUserConnection(server);
    if (connection === undefined) {
      return yield* mcpError("apps", `MCP server "${server}" is not available to apps.`);
    }
    return yield* connection.readResource(uri).pipe(
      Effect.timeoutOrElse({
        duration: MCP_APP_RESOURCE_TIMEOUT,
        orElse: () => Effect.fail(mcpError("apps", `MCP resource from "${server}" timed out.`)),
      }),
    );
  });

  return {
    handle: handleTool,
    bindThread,
    announcePendingSignIns,
    listTools: (server) => findUserConnection(server)?.tools ?? [],
    callAppTool,
    readAppResource,
    takeToolResult: (toolCallId) => {
      const result = toolResults.get(toolCallId);
      toolResults.delete(toolCallId);
      return result;
    },
    startSignIn,
    completeSignIn,
    reconnect,
  };
});
