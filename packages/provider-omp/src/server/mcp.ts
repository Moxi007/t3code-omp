// oxlint-disable effecttsgo/global-json-in-effect -- MCP carries opaque JSON-RPC payloads that no shared schema describes.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Stdio MCP servers are child processes and this bridge receives no ChildProcessSpawner environment.
import * as NodeChildProcess from "node:child_process";
import type { McpStdioTransport, ResolvedMcpServer } from "@t3tools/contracts/agentTools";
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
import * as Stream from "effect/Stream";
import type { OmpRpc } from "./rpc.ts";

export class OmpMcpError extends Schema.TaggedError<OmpMcpError>()("OmpMcpError", {
  operation: Schema.String,
  detail: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `OMP MCP ${this.operation} failed${this.detail === undefined ? "" : `: ${this.detail}`}.`;
  }
}

const mcpError = (operation: string, detail?: string, cause?: unknown): OmpMcpError =>
  new OmpMcpError({
    operation,
    ...(detail === undefined ? {} : { detail }),
    ...(cause === undefined ? {} : { cause }),
  });

const isOmpMcpError = Schema.is(OmpMcpError);

const T3_MCP_SERVER_NAME = "t3-code";
const MCP_PROTOCOL_VERSION = "2025-06-18";
const MCP_STARTUP_TIMEOUT = "30 seconds";
const CANCEL_NOTIFICATION_TIMEOUT = "2 seconds";
const MAX_TOOL_PAGES = 100;
const MAX_HOST_TOOL_NAME_LENGTH = 64;
const MAX_HOST_TOOL_REGISTRATION_ATTEMPTS = 8;

type JsonObject = Record<string, unknown>;

interface McpToolInfo {
  readonly name: string;
  readonly description?: string;
  readonly title?: string;
  readonly inputSchema?: unknown;
}

type McpToolCallResult = JsonObject;

interface McpConnection {
  readonly label: string;
  readonly tools: ReadonlyArray<McpToolInfo>;
  readonly callTool: (
    name: string,
    args: Readonly<JsonObject>,
  ) => Effect.Effect<McpToolCallResult, OmpMcpError>;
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
}

interface PendingCall {
  readonly id: string;
  cancelled: boolean;
  fiber: Fiber.Fiber<void, OmpMcpError> | undefined;
}

export interface OmpMcp {
  readonly handle: (event: Record<string, unknown>) => Effect.Effect<void>;
}

export interface OmpMcpHost {
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly reportStartup: McpProviderSessions["Service"]["reportStartup"];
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
}

const openHttpMcp = Effect.fn("OmpMcp.openHttp")(function* (
  options: HttpMcpOptions,
): Effect.fn.Return<McpConnection, OmpMcpError, Scope.Scope> {
  const { fetchImplementation, label, endpoint } = options;
  let sessionId: string | undefined;
  let protocolVersion: string | undefined;
  let nextRequestId = 1;

  const headersFor = (
    activeSessionId = sessionId,
    activeProtocolVersion = protocolVersion,
  ): Headers => {
    const headers = new Headers();
    headers.set("content-type", "application/json");
    headers.set("accept", "application/json, text/event-stream");
    for (const [name, value] of Object.entries(options.headers)) headers.set(name, value);
    if (activeSessionId !== undefined) headers.set("mcp-session-id", activeSessionId);
    if (activeProtocolVersion !== undefined) {
      headers.set("mcp-protocol-version", activeProtocolVersion);
    }
    if (options.exposure !== undefined) {
      headers.set(MCP_TOOL_EXPOSURE_HEADER, options.exposure);
    }
    return headers;
  };

  const rememberSession = (response: Response): void => {
    const nextSessionId = response.headers.get("mcp-session-id");
    if (nextSessionId !== null && nextSessionId.length > 0) sessionId = nextSessionId;
  };

  const post = Effect.fnUntraced(function* (
    payload: JsonObject,
  ): Effect.fn.Return<ReadonlyArray<unknown>, OmpMcpError> {
    const response = yield* Effect.tryPromise({
      try: (signal) =>
        fetchImplementation(endpoint, {
          method: "POST",
          headers: headersFor(),
          redirect: "error",
          body: JSON.stringify(payload),
          signal,
        }),
      catch: () => mcpError("request", `MCP server "${label}" could not be reached.`),
    });
    rememberSession(response);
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
    const response = yield* Effect.tryPromise({
      try: (signal) =>
        fetchImplementation(endpoint, {
          method: "POST",
          headers: headersFor(),
          redirect: "error",
          body: JSON.stringify({
            jsonrpc: "2.0",
            method,
            ...(params === undefined ? {} : { params }),
          }),
          signal,
        }),
      catch: () => mcpError("notify", `MCP server "${label}" could not be reached.`),
    });
    rememberSession(response);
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

  yield* Effect.addFinalizer(() => {
    const activeSessionId = sessionId;
    if (activeSessionId === undefined) return Effect.void;
    const headers = headersFor(activeSessionId, protocolVersion);
    sessionId = undefined;
    protocolVersion = undefined;
    return Effect.tryPromise({
      try: (signal) =>
        fetchImplementation(endpoint, { method: "DELETE", redirect: "error", headers, signal }),
      catch: () => mcpError("close", `MCP server "${label}" could not be reached.`),
    }).pipe(
      Effect.flatMap(discardResponseBody),
      Effect.timeout(CANCEL_NOTIFICATION_TIMEOUT),
      Effect.ignore,
    );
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

  return { label, tools, callTool };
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

  return { label, tools, callTool };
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
  const structured = result["structuredContent"];
  if (structured !== undefined && structured !== null) {
    const rendered = safeJson(structured);
    if (
      rendered !== undefined &&
      !content.some((block) => block.type === "text" && block.text.includes(rendered))
    ) {
      content.push({ type: "text", text: rendered });
    }
  }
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
    return {
      handle: Effect.fnUntraced(function* (
        _event: Record<string, unknown>,
      ): Effect.fn.Return<void> {}),
    };
  }

  const scope = yield* Effect.scope;
  const fetchImplementation = yield* FetchHttpClient.Fetch;
  const platform = yield* HostProcess.Platform;

  const connectUserServer = (
    server: ResolvedMcpServer,
  ): Effect.Effect<McpConnection, OmpMcpError, Scope.Scope> =>
    server.transport.type === "http"
      ? openHttpMcp({
          label: server.name,
          endpoint: server.transport.url,
          headers: mcpServerVariableRecord(server.transport.headers),
          fetchImplementation,
        })
      : openStdioMcp({
          label: server.name,
          transport: server.transport,
          cwd: host.cwd,
          environment: host.environment,
          platform,
          threadId: config.threadId,
        });

  const userServers = config.tools?.servers ?? [];
  const [t3Connection, userConnections] = yield* Effect.all(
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
      Effect.forEach(
        userServers,
        (server) =>
          scopedConnect(
            scope,
            connectUserServer(server).pipe(Effect.timeout(MCP_STARTUP_TIMEOUT)),
          ).pipe(
            Effect.tap(() =>
              host.reportStartup(config.threadId, config.providerInstanceId, server.name, null),
            ),
            Effect.tapError(() =>
              host.reportStartup(config.threadId, config.providerInstanceId, server.name, {
                canDisable: true,
              }),
            ),
            Effect.option,
          ),
        { concurrency: "unbounded" },
      ),
    ],
    { concurrency: "unbounded" },
  );

  const userConnectionsActive = userConnections.flatMap((connection) =>
    Option.isSome(connection) ? [connection.value] : [],
  );

  const scanHostTools = (reservedNames: ReadonlySet<string>) => {
    const usedNames = new Set<string>(reservedNames);
    const plannedRegistrations = new Map<string, RegisteredTool>();
    const definitions: Array<HostToolDefinition> = [];

    for (const tool of t3Connection.tools) {
      const hostName = allocateHostToolName(hostToolBaseName(tool.name), usedNames);
      usedNames.add(hostName);
      const label = resolveT3McpToolDefinition(tool.name)?.displayName ?? tool.name;
      definitions.push({
        name: hostName,
        label,
        description: toolDescription(tool, label),
        parameters: normalizeInputSchema(tool.inputSchema),
        loadMode: "essential",
      });
      plannedRegistrations.set(hostName, { connection: t3Connection, mcpName: tool.name });
    }

    for (const connection of userConnectionsActive) {
      for (const tool of connection.tools) {
        const hostName = allocateHostToolName(
          `mcp_${sanitizeToolNamePart(connection.label, "server")}__${sanitizeToolNamePart(tool.name, "tool")}`,
          usedNames,
        );
        usedNames.add(hostName);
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
        plannedRegistrations.set(hostName, { connection, mcpName: tool.name });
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
  let registrations = new Map<string, RegisteredTool>();
  let registrationFailure: OmpMcpError | undefined;
  let registered = false;
  for (let attempt = 0; attempt < MAX_HOST_TOOL_REGISTRATION_ATTEMPTS; attempt += 1) {
    const planned = scanHostTools(reservedNames);
    const outcome = yield* rpc.request({ type: "set_host_tools", tools: planned.definitions }).pipe(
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
      registered = true;
      break;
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
  if (!registered) {
    return yield* (
      registrationFailure ?? mcpError("set_host_tools", "OMP rejected host tool registration.")
    );
  }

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
    pendingCalls.delete(call.id);
    if (!outcome.ok) {
      yield* sendHostToolResult(call.id, errorHostToolResult(outcome.message), true);
      return;
    }
    const converted = convertMcpResult(outcome.value);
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
    const call: PendingCall = { id, cancelled: false, fiber: undefined };
    pendingCalls.set(id, call);
    const fiber = yield* runToolCall(call, registration, args).pipe(Effect.forkIn(scope));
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

  return { handle: handleTool };
});
