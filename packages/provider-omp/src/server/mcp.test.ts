import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderThreadId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import { AgentScope, type AgentScopeShape } from "@t3tools/shared/AgentScope";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import type { OmpRpc } from "./rpc.ts";
import { OmpRpcError } from "./rpc.ts";
import { makeOmpMcp, type OmpMcpHost } from "./mcp.ts";

const T3_ENDPOINT = "http://127.0.0.1:41000/mcp";
const USER_ENDPOINT = "http://127.0.0.1:41001/mcp";
const T3_BEARER = "Bearer t3-session-secret";
const USER_BEARER = "Bearer user-header-secret";
const THREAD_ID = ThreadId.make("thread-mcp-test");
const INSTANCE_ID = ProviderInstanceId.make("ohMyPi-mcp-test");

type Frame = Record<string, unknown>;

interface StartupReport {
  readonly threadId: ThreadId;
  readonly instanceId: ProviderInstanceId;
  readonly name: string;
  readonly failure: Parameters<OmpMcpHost["reportStartup"]>[3];
}

const makeHost = (
  options: {
    readonly cwd?: string;
    readonly environment?: NodeJS.ProcessEnv;
    readonly snapshotMcpApp?: OmpMcpHost["snapshotMcpApp"];
  } = {},
) =>
  Effect.gen(function* () {
    const reports = yield* Queue.unbounded<StartupReport>();
    const host: OmpMcpHost = {
      cwd: options.cwd ?? process.cwd(),
      environment: options.environment ?? { ...process.env },
      reportStartup: (threadId, instanceId, name, failure) =>
        Queue.offer(reports, { threadId, instanceId, name, failure }).pipe(Effect.asVoid),
      ...(options.snapshotMcpApp === undefined ? {} : { snapshotMcpApp: options.snapshotMcpApp }),
    };
    return { host, reports };
  });

const configOf = (
  servers: McpProviderSessionConfig["tools"],
  extra: Partial<McpProviderSessionConfig> = {},
): McpProviderSessionConfig => ({
  environmentId: EnvironmentId.make("environment-mcp-test"),
  threadId: THREAD_ID,
  providerSessionId: "session-mcp-test",
  providerInstanceId: INSTANCE_ID,
  endpoint: T3_ENDPOINT,
  authorizationHeader: T3_BEARER,
  browserToolsAvailable: true,
  ...(servers === undefined ? {} : { tools: servers }),
  ...extra,
});

const parseBody = (init?: RequestInit): Frame | undefined => {
  if (typeof init?.body !== "string") return undefined;
  const parsed: unknown = JSON.parse(init.body);
  return Predicate.isObject(parsed) ? parsed : undefined;
};

const headersOf = (init?: RequestInit): Headers => new Headers(init?.headers);

const jsonResponse = (body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json", ...headers },
  });

const jsonRpcResult = (id: unknown, result: unknown, headers: Record<string, string> = {}) =>
  jsonResponse({ jsonrpc: "2.0", id, result }, headers);

const accepted = () => new Response(null, { status: 202 });

const endpointOf = (input: RequestInfo | URL): string =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

const makeRpc = Effect.gen(function* () {
  const sent = yield* Queue.unbounded<Frame>();
  const requests = yield* Queue.unbounded<Frame>();
  const rpc: Pick<OmpRpc, "send" | "request"> = {
    send: (frame) => Queue.offer(sent, frame).pipe(Effect.asVoid),
    request: (frame) => Queue.offer(requests, frame).pipe(Effect.as({ toolNames: [] })),
  };
  return { rpc, sent, requests };
});

const withScope = <A, E>(
  use: (scope: Scope.Closeable) => Effect.Effect<A, E>,
): Effect.Effect<A, E> =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    return yield* use(scope).pipe(
      Effect.ensuring(Scope.close(scope, Exit.void).pipe(Effect.ignore)),
    );
  });

const provideFetch =
  (fetchImplementation: typeof globalThis.fetch) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.provideService(FetchHttpClient.Fetch, fetchImplementation));

const makeToolList = (tools: ReadonlyArray<unknown>) => ({ tools });

describe("makeOmpMcp", () => {
  it.effect("registers T3 deferred-proxy tools and user MCP tools, then routes host calls", () =>
    withScope((scope) =>
      Effect.gen(function* () {
        const fetchCalls: Array<{
          readonly url: string;
          readonly method: string;
          readonly headers: Headers;
          readonly body: Frame | undefined;
          readonly redirect: RequestInit["redirect"];
        }> = [];
        const deletedSessions: Array<string | undefined> = [];
        const hold = Promise.withResolvers<Response>();
        const callStarted = Promise.withResolvers<unknown>();
        const fetchImplementation: typeof globalThis.fetch = async (input, init) => {
          const url = endpointOf(input);
          const body = parseBody(init);
          const method = body?.["method"];
          fetchCalls.push({
            url,
            method: typeof method === "string" ? method : (init?.method ?? "GET"),
            headers: headersOf(init),
            body,
            redirect: init?.redirect,
          });
          if (url === T3_ENDPOINT) {
            if (init?.method === "DELETE") {
              deletedSessions.push(headersOf(init).get("mcp-session-id") ?? undefined);
              return new Response(null, { status: 204 });
            }
            if (method === "initialize") {
              return jsonRpcResult(
                body?.["id"],
                { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: {} },
                { "mcp-session-id": "t3-session" },
              );
            }
            if (method === "notifications/initialized") return accepted();
            if (method === "tools/list") {
              return jsonRpcResult(
                body?.["id"],
                makeToolList([
                  {
                    name: "delegate_task",
                    description: "Delegate work",
                    inputSchema: { type: "object", properties: {} },
                  },
                  {
                    name: "tool_search",
                    description: "Find T3 tools",
                    inputSchema: { type: "object" },
                  },
                  { name: "tool_call" },
                ]),
              );
            }
            if (method === "tools/call") {
              const params = body?.["params"];
              const name = Predicate.isObject(params) ? params["name"] : undefined;
              if (name === "delegate_task") {
                callStarted.resolve(body?.["id"]);
                return hold.promise;
              }
              if (name === "tool_search") {
                const payload = JSON.stringify({
                  jsonrpc: "2.0",
                  id: body?.["id"],
                  result: {
                    content: [
                      {
                        type: "text",
                        text: JSON.stringify({
                          tools: [{ name: "preview_open", description: "Open preview" }],
                        }),
                      },
                    ],
                    structuredContent: {
                      tools: [{ name: "preview_open", description: "Open preview" }],
                    },
                  },
                });
                return new Response(`event: message\ndata: ${payload}\n\n`, {
                  status: 200,
                  headers: { "content-type": "text/event-stream" },
                });
              }
              return jsonRpcResult(body?.["id"], {
                content: [{ type: "text", text: "should not be used" }],
              });
            }
            return accepted();
          }
          if (url === USER_ENDPOINT) {
            if (method === "initialize") {
              return jsonRpcResult(body?.["id"], {
                protocolVersion: "2025-06-18",
                capabilities: {},
              });
            }
            if (method === "notifications/initialized") return accepted();
            if (method === "tools/list") {
              return jsonRpcResult(
                body?.["id"],
                makeToolList([
                  {
                    name: "forecast",
                    description: "Forecast weather",
                    inputSchema: {
                      type: "object",
                      properties: { city: { type: "string" } },
                      required: ["city"],
                    },
                  },
                ]),
              );
            }
            if (method === "tools/call") {
              const params = body?.["params"];
              const args = Predicate.isObject(params) ? params["arguments"] : undefined;
              const city =
                Predicate.isObject(args) && typeof args["city"] === "string" ? args["city"] : "";
              return jsonRpcResult(body?.["id"], {
                content: [{ type: "text", text: `sunny in ${city}` }],
              });
            }
            return accepted();
          }
          return new Response(null, { status: 404 });
        };
        const { rpc, sent, requests } = yield* makeRpc;
        const { host, reports } = yield* makeHost();
        const mcp = yield* makeOmpMcp(
          configOf({
            servers: [
              {
                name: "weather",
                transport: {
                  type: "http",
                  url: USER_ENDPOINT,
                  headers: [{ name: "Authorization", value: USER_BEARER, sensitive: true }],
                },
              },
            ],
            disabledSkills: [],
            fingerprint: "weather",
          }),
          rpc,
          host,
        ).pipe(Scope.provide(scope), provideFetch(fetchImplementation));

        expect(yield* Queue.take(reports)).toEqual({
          threadId: THREAD_ID,
          instanceId: INSTANCE_ID,
          name: "weather",
          failure: null,
        });
        const registration = yield* Queue.take(requests);
        expect(registration["type"]).toBe("set_host_tools");
        const tools = registration["tools"];
        expect(Array.isArray(tools)).toBe(true);
        if (Array.isArray(tools)) {
          expect(
            tools.map((tool) => (Predicate.isObject(tool) ? tool["name"] : undefined)),
          ).toEqual(["delegate_task", "tool_search", "tool_call", "mcp_weather__forecast"]);
          const delegate = tools.find(
            (tool) => Predicate.isObject(tool) && tool["name"] === "delegate_task",
          );
          expect(delegate).toMatchObject({
            name: "delegate_task",
            loadMode: "essential",
            parameters: { type: "object", properties: {} },
          });
          const forecast = tools.find(
            (tool) => Predicate.isObject(tool) && tool["name"] === "mcp_weather__forecast",
          );
          expect(forecast).toMatchObject({
            name: "mcp_weather__forecast",
            label: expect.any(String),
            description: "Forecast weather",
            parameters: {
              type: "object",
              properties: { city: { type: "string" } },
              required: ["city"],
            },
          });
          expect(Predicate.isObject(forecast) && !("loadMode" in forecast)).toBe(true);
        }

        const initialize = fetchCalls.find(
          (call) => call.method === "initialize" && call.url === T3_ENDPOINT,
        );
        expect(initialize?.headers.get("authorization")).toBe(T3_BEARER);
        expect(initialize?.headers.get("t3-tool-exposure")).toBe("deferred-proxy");
        expect(initialize?.headers.has("mcp-session-id")).toBe(false);
        const list = fetchCalls.find(
          (call) => call.method === "tools/list" && call.url === T3_ENDPOINT,
        );
        expect(list?.headers.get("mcp-session-id")).toBe("t3-session");
        expect(list?.headers.get("mcp-protocol-version")).toBe("2025-06-18");
        const userInitialize = fetchCalls.find(
          (call) => call.method === "initialize" && call.url === USER_ENDPOINT,
        );
        expect(userInitialize?.headers.get("authorization")).toBe(USER_BEARER);
        expect(userInitialize?.headers.has("t3-tool-exposure")).toBe(false);

        yield* mcp.handle({
          type: "host_tool_call",
          id: "host-call-1",
          toolCallId: "tool-1",
          toolName: "delegate_task",
          arguments: { task: "hello" },
        });
        expect(Option.isNone(yield* Queue.poll(sent))).toBe(true);
        const heldCallId = yield* Effect.promise(() => callStarted.promise);
        hold.resolve(jsonRpcResult(heldCallId, { content: [{ type: "text", text: "delegated" }] }));
        const delegated = yield* Queue.take(sent);
        expect(delegated).toEqual({
          type: "host_tool_result",
          id: "host-call-1",
          result: { content: [{ type: "text", text: "delegated" }] },
        });

        yield* mcp.handle({
          type: "host_tool_call",
          id: "host-call-2",
          toolCallId: "tool-2",
          toolName: "tool_search",
          arguments: { query: "preview" },
        });
        const searched = yield* Queue.take(sent);
        expect(searched["result"]).toEqual({
          content: [
            {
              type: "text",
              text: JSON.stringify({
                tools: [{ name: "preview_open", description: "Open preview" }],
              }),
            },
          ],
        });

        yield* mcp.handle({
          type: "host_tool_call",
          id: "host-call-3",
          toolCallId: "tool-3",
          toolName: "mcp_weather__forecast",
          arguments: { city: "Paris" },
        });
        const forecastResult = yield* Queue.take(sent);
        expect(forecastResult).toEqual({
          type: "host_tool_result",
          id: "host-call-3",
          result: { content: [{ type: "text", text: "sunny in Paris" }] },
        });

        yield* Scope.close(scope, Exit.void);
        expect(deletedSessions).toEqual(["t3-session"]);
        expect(fetchCalls.length).toBeGreaterThan(0);
        expect(fetchCalls.every((call) => call.redirect === "error")).toBe(true);
      }),
    ),
  );

  it.effect("cancels in-flight host tool calls without sending a late result", () =>
    withScope((scope) =>
      Effect.gen(function* () {
        const started = Promise.withResolvers<void>();
        const cancelled = Promise.withResolvers<unknown>();
        let callRequestId: unknown;
        const fetchImplementation: typeof globalThis.fetch = async (input, init) => {
          const url = endpointOf(input);
          const body = parseBody(init);
          const method = body?.["method"];
          if (url !== T3_ENDPOINT) return new Response(null, { status: 404 });
          if (method === "initialize") {
            return jsonRpcResult(body?.["id"], { protocolVersion: "2025-06-18", capabilities: {} });
          }
          if (method === "notifications/initialized") return accepted();
          if (method === "tools/list") {
            return jsonRpcResult(
              body?.["id"],
              makeToolList([{ name: "tool_call", description: "Invoke" }]),
            );
          }
          if (method === "notifications/cancelled") {
            const params = body?.["params"];
            cancelled.resolve(Predicate.isObject(params) ? params["requestId"] : undefined);
            return accepted();
          }
          if (method === "tools/call") {
            callRequestId = body?.["id"];
            started.resolve();
            return new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => {
                reject(new DOMException("aborted", "AbortError"));
              });
            });
          }
          return accepted();
        };
        const { rpc, sent } = yield* makeRpc;
        const { host } = yield* makeHost();
        const mcp = yield* makeOmpMcp(configOf(undefined), rpc, host).pipe(
          Scope.provide(scope),
          provideFetch(fetchImplementation),
        );
        yield* mcp.handle({
          type: "host_tool_call",
          id: "host-cancel",
          toolCallId: "tool-cancel",
          toolName: "tool_call",
          arguments: { name: "delegate_task", arguments: {} },
        });
        yield* Effect.promise(() => started.promise);
        yield* mcp.handle({ type: "host_tool_cancel", id: "cancel-1", targetId: "host-cancel" });
        const cancelledId = yield* Effect.promise(() => cancelled.promise);
        expect(cancelledId).toBe(callRequestId);
        expect(Option.isNone(yield* Queue.poll(sent))).toBe(true);
        yield* mcp.handle({ type: "host_tool_cancel", id: "cancel-2", targetId: "missing" });
        expect(Option.isNone(yield* Queue.poll(sent))).toBe(true);
      }),
    ),
  );

  it.effect("keeps T3 tools when a user server fails and reports MCP errors", () =>
    withScope((scope) =>
      Effect.gen(function* () {
        let brokenCalled = false;
        const fetchImplementation: typeof globalThis.fetch = async (input, init) => {
          const url = endpointOf(input);
          const body = parseBody(init);
          if (url === "http://127.0.0.1:41002/mcp") {
            brokenCalled = true;
            return new Response("broken", { status: 500 });
          }
          if (url !== T3_ENDPOINT) return new Response(null, { status: 404 });
          const method = body?.["method"];
          if (method === "initialize") {
            return jsonRpcResult(body?.["id"], { protocolVersion: "2025-06-18", capabilities: {} });
          }
          if (method === "notifications/initialized") return accepted();
          if (method === "tools/list") {
            return jsonRpcResult(
              body?.["id"],
              makeToolList([
                { name: "delegate_task", description: "Delegate", inputSchema: { type: "object" } },
                { name: "tool_call", description: "Invoke", inputSchema: { type: "object" } },
              ]),
            );
          }
          if (method === "tools/call") {
            const params = body?.["params"];
            const name = Predicate.isObject(params) ? params["name"] : undefined;
            if (name === "delegate_task") {
              return jsonRpcResult(body?.["id"], {
                content: [{ type: "text", text: "boom" }],
                isError: true,
              });
            }
            return jsonRpcResult(body?.["id"], {
              content: [
                { type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
                { type: "resource", resource: { uri: "file://docs/a", text: "resource text" } },
              ],
            });
          }
          return accepted();
        };
        const { rpc, sent, requests } = yield* makeRpc;
        const { host, reports } = yield* makeHost();
        const mcp = yield* makeOmpMcp(
          configOf({
            servers: [
              {
                name: "broken",
                transport: {
                  type: "http",
                  url: "http://127.0.0.1:41002/mcp",
                  headers: [{ name: "Authorization", value: USER_BEARER, sensitive: true }],
                },
              },
            ],
            disabledSkills: [],
            fingerprint: "broken",
          }),
          rpc,
          host,
        ).pipe(Scope.provide(scope), provideFetch(fetchImplementation));
        expect(yield* Queue.take(reports)).toEqual({
          threadId: THREAD_ID,
          instanceId: INSTANCE_ID,
          name: "broken",
          failure: { canDisable: true },
        });
        const registration = yield* Queue.take(requests);
        const tools = registration["tools"];
        expect(Array.isArray(tools)).toBe(true);
        if (Array.isArray(tools)) {
          expect(
            tools.map((tool) => (Predicate.isObject(tool) ? tool["name"] : undefined)),
          ).toEqual(["delegate_task", "tool_call"]);
        }

        yield* mcp.handle({
          type: "host_tool_call",
          id: "missing-call",
          toolCallId: "tool-missing",
          toolName: "missing_tool",
          arguments: {},
        });
        expect(yield* Queue.take(sent)).toMatchObject({
          type: "host_tool_result",
          id: "missing-call",
          isError: true,
          result: { content: [{ type: "text", text: expect.stringContaining("missing_tool") }] },
        });

        yield* mcp.handle({
          type: "host_tool_call",
          id: "error-call",
          toolCallId: "tool-error",
          toolName: "delegate_task",
          arguments: {},
        });
        expect(yield* Queue.take(sent)).toEqual({
          type: "host_tool_result",
          id: "error-call",
          isError: true,
          result: { content: [{ type: "text", text: "boom" }] },
        });

        yield* mcp.handle({
          type: "host_tool_call",
          id: "mixed-call",
          toolCallId: "tool-mixed",
          toolName: "tool_call",
          arguments: { name: "preview_open", arguments: {} },
        });
        expect(yield* Queue.take(sent)).toEqual({
          type: "host_tool_result",
          id: "mixed-call",
          result: {
            content: [
              { type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
              { type: "text", text: "[Resource: file://docs/a]\nresource text" },
            ],
          },
        });
        expect(brokenCalled).toBe(true);
      }),
    ),
  );

  it.live("bridges a stdio MCP server with env secrets kept out of argv", () =>
    withScope((scope) =>
      Effect.gen(function* () {
        const cwd = process.cwd();
        const wrapped: Array<Parameters<AgentScopeShape["wrap"]>[0]> = [];
        const held: Array<readonly [string, number]> = [];
        const stopped: Array<string> = [];
        const agentScope: AgentScopeShape = {
          ...AgentScope.defaultValue(),
          wrap: (input) =>
            Effect.sync(() => {
              wrapped.push(input);
              return { command: input.command, args: input.args, unit: "t3code-mcp-test.job" };
            }),
          hold: (unit, pid) =>
            Effect.sync(() => {
              held.push([unit, pid]);
            }),
          stop: (unit) =>
            Effect.sync(() => {
              stopped.push(unit);
            }),
        };
        const { host, reports } = yield* makeHost({
          cwd,
          environment: {
            ...process.env,
            OMP_MCP_HOST_TEST: "host-env-value",
            MCP_TEST_SECRET: "host-secret-value",
          },
        });
        const script = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
function write(value) { process.stdout.write(JSON.stringify(value) + "\\n"); }
rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    write({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } });
  } else if (message.method === "tools/list") {
    write({ jsonrpc: "2.0", id: message.id, result: { tools: [{ name: "diagnostics", description: "Check process", inputSchema: { type: "object" } }] } });
  } else if (message.method === "tools/call") {
    write({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: JSON.stringify({ env: process.env.MCP_TEST_SECRET, host: process.env.OMP_MCP_HOST_TEST, cwd: process.cwd(), argv: process.argv }) }] } });
  }
});
rl.on("close", () => process.exit(0));
`;
        const calls: Array<Frame | undefined> = [];
        const fetchImplementation: typeof globalThis.fetch = async (input, init) => {
          const body = parseBody(init);
          calls.push(body);
          if (endpointOf(input) !== T3_ENDPOINT) return new Response(null, { status: 404 });
          const method = body?.["method"];
          if (method === "initialize") {
            return jsonRpcResult(body?.["id"], { protocolVersion: "2025-06-18", capabilities: {} });
          }
          if (method === "notifications/initialized") return accepted();
          if (method === "tools/list") {
            const params = body?.["params"];
            const cursor = Predicate.isObject(params) ? params["cursor"] : undefined;
            return jsonRpcResult(
              body?.["id"],
              cursor === "page-2"
                ? makeToolList([
                    {
                      name: "second_page",
                      description: "Second page",
                      inputSchema: { type: "object" },
                    },
                  ])
                : {
                    tools: [
                      {
                        name: "delegate_task",
                        description: "Delegate",
                        inputSchema: { type: "object" },
                      },
                    ],
                    nextCursor: "page-2",
                  },
            );
          }
          return accepted();
        };
        const { rpc, sent, requests } = yield* makeRpc;
        const mcp = yield* makeOmpMcp(
          configOf({
            servers: [
              {
                name: "fixture",
                transport: {
                  type: "stdio",
                  command: process.execPath,
                  args: ["-e", script],
                  env: [{ name: "MCP_TEST_SECRET", value: "stdio-secret-value", sensitive: true }],
                },
              },
            ],
            disabledSkills: [],
            fingerprint: "fixture",
          }),
          rpc,
          host,
        ).pipe(
          Scope.provide(scope),
          provideFetch(fetchImplementation),
          Effect.provideService(AgentScope, agentScope),
        );
        expect(yield* Queue.take(reports)).toEqual({
          threadId: THREAD_ID,
          instanceId: INSTANCE_ID,
          name: "fixture",
          failure: null,
        });
        const registration = yield* Queue.take(requests);
        const tools = registration["tools"];
        expect(Array.isArray(tools)).toBe(true);
        if (Array.isArray(tools)) {
          expect(
            tools.map((tool) => (Predicate.isObject(tool) ? tool["name"] : undefined)),
          ).toEqual(["delegate_task", "second_page", "mcp_fixture__diagnostics"]);
        }
        yield* mcp.handle({
          type: "host_tool_call",
          id: "stdio-call",
          toolCallId: "stdio-tool",
          toolName: "mcp_fixture__diagnostics",
          arguments: {},
        });
        const result = yield* Queue.take(sent);
        const resultBody = result["result"];
        const content = Predicate.isObject(resultBody) ? resultBody["content"] : undefined;
        const first = Array.isArray(content) ? content[0] : undefined;
        const text = Predicate.isObject(first) ? first["text"] : undefined;
        expect(typeof text).toBe("string");
        const observed: unknown = JSON.parse(String(text));
        expect(Predicate.isObject(observed)).toBe(true);
        if (Predicate.isObject(observed)) {
          expect(observed["env"]).toBe("stdio-secret-value");
          expect(observed["host"]).toBe("host-env-value");
          expect(observed["cwd"]).toBe(cwd);
          expect(JSON.stringify(observed["argv"])).not.toContain("stdio-secret-value");
        }
        expect(calls.length).toBeGreaterThan(0);
        expect(wrapped).toHaveLength(1);
        expect(wrapped[0]).toMatchObject({
          command: process.execPath,
          args: ["-e", script],
          name: "mcp",
          env: expect.objectContaining({
            MCP_TEST_SECRET: "stdio-secret-value",
            OMP_MCP_HOST_TEST: "host-env-value",
          }),
        });
        expect(held).toEqual([["t3code-mcp-test.job", expect.any(Number)]]);
        expect(stopped).toEqual([]);
        yield* Scope.close(scope, Exit.void);
        expect(stopped).toEqual(["t3code-mcp-test.job"]);
      }),
    ),
  );

  it.effect(
    "renames host tools that collide with built-ins or reserved names and still routes T3 tools",
    () =>
      withScope((scope) =>
        Effect.gen(function* () {
          const sent = yield* Queue.unbounded<Frame>();
          const requests: Array<Frame> = [];
          let setHostCalls = 0;
          const rpc: Pick<OmpRpc, "send" | "request"> = {
            send: (frame) => Queue.offer(sent, frame).pipe(Effect.asVoid),
            request: (frame) =>
              Effect.gen(function* () {
                requests.push(frame);
                if (frame["type"] === "get_state") {
                  return { dumpTools: [{ name: "read" }, { name: "tool_call" }] };
                }
                if (frame["type"] === "set_host_tools") {
                  setHostCalls += 1;
                  const tools = Array.isArray(frame["tools"]) ? frame["tools"] : [];
                  const names = tools.flatMap((tool) => {
                    const name = Predicate.isObject(tool) ? tool["name"] : undefined;
                    return typeof name === "string" ? [name] : [];
                  });
                  if (names.includes("delegate_task")) {
                    return yield* new OmpRpcError({
                      operation: "set_host_tools",
                      detail: 'RPC host tool "delegate_task" conflicts with an existing tool',
                    });
                  }
                  return { toolNames: names };
                }
                return {};
              }),
          };
          const fetchImplementation: typeof globalThis.fetch = async (input, init) => {
            if (endpointOf(input) !== T3_ENDPOINT) return new Response(null, { status: 404 });
            const body = parseBody(init);
            const method = body?.["method"];
            if (method === "initialize") {
              return jsonRpcResult(body?.["id"], {
                protocolVersion: "2025-06-18",
                capabilities: {},
              });
            }
            if (method === "notifications/initialized") return accepted();
            if (method === "tools/list") {
              return jsonRpcResult(
                body?.["id"],
                makeToolList([
                  {
                    name: "delegate_task",
                    description: "Delegate",
                    inputSchema: { type: "object" },
                  },
                  {
                    name: "mcp__reserved",
                    description: "Reserved prefix",
                    inputSchema: { type: "object" },
                  },
                  {
                    name: "delegate_task",
                    description: "Duplicate",
                    inputSchema: { type: "object" },
                  },
                  { name: "tool_call", description: "Invoke", inputSchema: { type: "object" } },
                ]),
              );
            }
            if (method === "tools/call") {
              const params = body?.["params"];
              const name = Predicate.isObject(params) ? params["name"] : undefined;
              return jsonRpcResult(body?.["id"], {
                content: [{ type: "text", text: String(name) }],
              });
            }
            return accepted();
          };
          const { host } = yield* makeHost();
          const mcp = yield* makeOmpMcp(configOf(undefined), rpc, host).pipe(
            Scope.provide(scope),
            provideFetch(fetchImplementation),
          );
          expect(setHostCalls).toBe(2);
          const setHostRequests = requests.filter((frame) => frame["type"] === "set_host_tools");
          const registeredTools = setHostRequests.at(-1)?.["tools"];
          expect(Array.isArray(registeredTools)).toBe(true);
          if (Array.isArray(registeredTools)) {
            expect(
              registeredTools.map((tool) => (Predicate.isObject(tool) ? tool["name"] : undefined)),
            ).toEqual(["delegate_task_2", "t3_mcp__reserved", "delegate_task_3", "tool_call_2"]);
          }

          yield* mcp.handle({
            type: "host_tool_call",
            id: "renamed-conflict",
            toolCallId: "tool-renamed-conflict",
            toolName: "delegate_task_2",
            arguments: {},
          });
          expect(yield* Queue.take(sent)).toEqual({
            type: "host_tool_result",
            id: "renamed-conflict",
            result: { content: [{ type: "text", text: "delegate_task" }] },
          });

          yield* mcp.handle({
            type: "host_tool_call",
            id: "renamed-reserved",
            toolCallId: "tool-renamed-reserved",
            toolName: "t3_mcp__reserved",
            arguments: {},
          });
          expect(yield* Queue.take(sent)).toEqual({
            type: "host_tool_result",
            id: "renamed-reserved",
            result: { content: [{ type: "text", text: "mcp__reserved" }] },
          });
        }),
      ),
  );

  it.effect("fails T3 registration instead of following an HTTP redirect", () =>
    Effect.gen(function* () {
      const redirects: Array<RequestInit["redirect"]> = [];
      const fetchImplementation: typeof globalThis.fetch = async (_input, init) => {
        redirects.push(init?.redirect);
        if (init?.redirect === "error") throw new TypeError("redirect blocked");
        return new Response(null, {
          status: 302,
          headers: { location: "http://127.0.0.1:41003/mcp" },
        });
      };
      const { rpc } = yield* makeRpc;
      const { host } = yield* makeHost();
      const error = yield* Effect.scoped(
        makeOmpMcp(configOf(undefined), rpc, host).pipe(provideFetch(fetchImplementation)),
      ).pipe(Effect.flip);
      expect(redirects).toContain("error");
      expect(error.message).toContain("could not be reached");
    }),
  );

  it.effect("fails registration when the T3 endpoint fails and ignores events without config", () =>
    Effect.gen(function* () {
      const { rpc } = yield* makeRpc;
      const { host } = yield* makeHost();
      const noConfig = yield* Effect.scoped(makeOmpMcp(undefined, rpc, host));
      yield* noConfig.handle({
        type: "host_tool_call",
        id: "ignored",
        toolName: "x",
        arguments: {},
      });
      yield* noConfig.handle({ type: "host_tool_cancel", targetId: "ignored" });

      const fetchImplementation: typeof globalThis.fetch = async () =>
        new Response("failure", { status: 500 });
      const error = yield* Effect.scoped(
        makeOmpMcp(configOf(undefined), rpc, host).pipe(provideFetch(fetchImplementation)),
      ).pipe(Effect.flip);
      expect(error.message).toContain("t3-code");
    }),
  );

  it.effect("signs a user server in after its first HTTP 401 and reconnects with the token", () =>
    withScope((scope) =>
      Effect.gen(function* () {
        let currentToken: string | undefined;
        let expireNext = false;
        let refreshes = 0;
        const acceptedToken = "oauth-access-token";
        const completed: Array<string> = [];
        const announcements: Array<string> = [];
        const oauth: NonNullable<McpProviderSessionConfig["mcpOAuth"]> = {
          start: () => Effect.succeed({ authorizationUrl: "https://auth.example/authorize" }),
          complete: (_server, callbackUrl) =>
            Effect.sync(() => {
              completed.push(callbackUrl);
              currentToken = acceptedToken;
            }),
          accessToken: (_server, refused) =>
            Effect.sync(() => {
              if (currentToken !== undefined && currentToken === refused) {
                refreshes += 1;
                currentToken = "oauth-refreshed";
              }
              return currentToken;
            }),
          holdsToken: () => Effect.sync(() => currentToken !== undefined),
        };
        const fetchImplementation: typeof globalThis.fetch = async (input, init) => {
          const url = endpointOf(input);
          const body = parseBody(init);
          const method = body?.["method"];
          if (url === T3_ENDPOINT) {
            if (method === "initialize") {
              return jsonRpcResult(body?.["id"], {
                protocolVersion: "2025-06-18",
                capabilities: {},
              });
            }
            if (method === "notifications/initialized") return accepted();
            if (method === "tools/list") return jsonRpcResult(body?.["id"], makeToolList([]));
            return accepted();
          }
          if (url !== USER_ENDPOINT) return new Response(null, { status: 404 });
          if (init?.method === "DELETE") return new Response(null, { status: 204 });
          const authorization = headersOf(init).get("authorization");
          if (expireNext && authorization === `Bearer ${acceptedToken}`) {
            expireNext = false;
            return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
          }
          if (
            authorization !== `Bearer ${acceptedToken}` &&
            authorization !== "Bearer oauth-refreshed"
          ) {
            return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
          }
          if (method === "initialize") {
            return jsonRpcResult(body?.["id"], {
              protocolVersion: "2025-06-18",
              capabilities: {},
            });
          }
          if (method === "notifications/initialized") return accepted();
          if (method === "tools/list") {
            return jsonRpcResult(
              body?.["id"],
              makeToolList([
                {
                  name: "forecast",
                  description: "Forecast",
                  inputSchema: { type: "object" },
                },
              ]),
            );
          }
          if (method === "tools/call") {
            return jsonRpcResult(body?.["id"], {
              content: [{ type: "text", text: "sunny" }],
            });
          }
          return accepted();
        };
        const { rpc, sent, requests } = yield* makeRpc;
        const { host, reports } = yield* makeHost();
        const mcp = yield* makeOmpMcp(
          configOf(
            {
              servers: [
                { name: "weather", transport: { type: "http", url: USER_ENDPOINT, headers: [] } },
              ],
              disabledSkills: [],
              fingerprint: "weather",
            },
            {
              mcpOAuth: oauth,
              announceMcpSignIn: (server) => Effect.sync(() => void announcements.push(server)),
            },
          ),
          rpc,
          host,
        ).pipe(Scope.provide(scope), provideFetch(fetchImplementation));

        expect(yield* Queue.take(reports)).toEqual({
          threadId: THREAD_ID,
          instanceId: INSTANCE_ID,
          name: "weather",
          failure: { canDisable: true },
        });
        expect(announcements).toEqual([]);
        expect((yield* Queue.take(requests))["type"]).toBe("set_host_tools");

        const providerThreadId = ProviderThreadId.make("provider-thread-weather");
        yield* mcp.bindThread(providerThreadId);
        expect(yield* Queue.take(reports)).toEqual({
          threadId: THREAD_ID,
          instanceId: INSTANCE_ID,
          name: "weather",
          failure: {
            canDisable: true,
            signIn: { threadId: THREAD_ID, providerThreadId },
          },
        });
        expect(announcements).toEqual([]);
        yield* mcp.announcePendingSignIns;
        yield* mcp.announcePendingSignIns;
        expect(announcements).toEqual(["weather"]);

        expect(yield* mcp.startSignIn("weather")).toEqual({
          authorizationUrl: "https://auth.example/authorize",
        });
        const callbackUrl = "http://127.0.0.1:49999/callback?code=secret-code&state=state";
        yield* mcp.completeSignIn("weather", callbackUrl);
        expect(completed).toEqual([callbackUrl]);
        expect(yield* Queue.take(reports)).toEqual({
          threadId: THREAD_ID,
          instanceId: INSTANCE_ID,
          name: "weather",
          failure: null,
        });
        const registration = yield* Queue.take(requests);
        expect(registration["type"]).toBe("set_host_tools");
        const tools = registration["tools"];
        expect(Array.isArray(tools)).toBe(true);
        expect(
          Array.isArray(tools) &&
            tools.some(
              (tool) => Predicate.isObject(tool) && tool["name"] === "mcp_weather__forecast",
            ),
        ).toBe(true);

        yield* mcp.handle({
          type: "host_tool_call",
          id: "call-weather",
          toolCallId: "call-weather",
          toolName: "mcp_weather__forecast",
          arguments: {},
        });
        const result = yield* Queue.take(sent);
        expect(result).toEqual({
          type: "host_tool_result",
          id: "call-weather",
          result: { content: [{ type: "text", text: "sunny" }] },
        });
        const serialized = JSON.stringify([result, registration]);
        expect(serialized).not.toContain(acceptedToken);
        expect(serialized).not.toContain("secret-code");

        expireNext = true;
        yield* mcp.handle({
          type: "host_tool_call",
          id: "call-weather-2",
          toolCallId: "call-weather-2",
          toolName: "mcp_weather__forecast",
          arguments: {},
        });
        expect(yield* Queue.take(sent)).toEqual({
          type: "host_tool_result",
          id: "call-weather-2",
          result: { content: [{ type: "text", text: "sunny" }] },
        });
        expect(refreshes).toBe(1);
      }),
    ),
  );

  it.effect(
    "reports a routed gateway server's 401 for sign-in and reconnects without reading tokens",
    () =>
      withScope((scope) =>
        Effect.gen(function* () {
          const gatewayUrl = `${T3_ENDPOINT}/up/weather`;
          let ready = false;
          const announcements: Array<string> = [];
          const oauthCalls: Array<string> = [];
          const oauth: NonNullable<McpProviderSessionConfig["mcpOAuth"]> = {
            start: () =>
              Effect.sync(() => {
                oauthCalls.push("start");
                return { authorizationUrl: "https://must-not-be-used.example" };
              }),
            complete: () =>
              Effect.sync(() => {
                oauthCalls.push("complete");
              }),
            accessToken: () =>
              Effect.sync(() => {
                oauthCalls.push("accessToken");
                return undefined;
              }),
            holdsToken: () =>
              Effect.sync(() => {
                oauthCalls.push("holdsToken");
                return false;
              }),
          };
          const fetchImplementation: typeof globalThis.fetch = async (input, init) => {
            const url = endpointOf(input);
            const body = parseBody(init);
            const method = body?.["method"];
            if (url === T3_ENDPOINT) {
              if (method === "initialize") {
                return jsonRpcResult(body?.["id"], {
                  protocolVersion: "2025-06-18",
                  capabilities: {},
                });
              }
              if (method === "notifications/initialized") return accepted();
              if (method === "tools/list") return jsonRpcResult(body?.["id"], makeToolList([]));
              return accepted();
            }
            if (url !== gatewayUrl) return new Response(null, { status: 404 });
            expect(headersOf(init).get("authorization")).toBe(T3_BEARER);
            if (!ready) {
              return new Response(
                JSON.stringify({ error: "mcp_sign_in_required", message: "Sign in." }),
                { status: 401 },
              );
            }
            if (method === "initialize") {
              return jsonRpcResult(body?.["id"], {
                protocolVersion: "2025-06-18",
                capabilities: {},
              });
            }
            if (method === "notifications/initialized") return accepted();
            if (method === "tools/list") {
              return jsonRpcResult(
                body?.["id"],
                makeToolList([
                  { name: "forecast", description: "Forecast", inputSchema: { type: "object" } },
                ]),
              );
            }
            return accepted();
          };
          const { rpc, requests } = yield* makeRpc;
          const { host, reports } = yield* makeHost();
          const mcp = yield* makeOmpMcp(
            configOf(
              {
                servers: [
                  {
                    name: "weather",
                    transport: {
                      type: "http",
                      url: gatewayUrl,
                      headers: [{ name: "Authorization", value: T3_BEARER, sensitive: true }],
                    },
                  },
                ],
                disabledSkills: [],
                fingerprint: "weather",
              },
              {
                mcpOAuth: oauth,
                announceMcpSignIn: (server) => Effect.sync(() => void announcements.push(server)),
              },
            ),
            rpc,
            host,
          ).pipe(Scope.provide(scope), provideFetch(fetchImplementation));

          expect(yield* Queue.take(reports)).toEqual({
            threadId: THREAD_ID,
            instanceId: INSTANCE_ID,
            name: "weather",
            failure: { canDisable: true },
          });
          expect((yield* Queue.take(requests))["type"]).toBe("set_host_tools");
          const providerThreadId = ProviderThreadId.make("provider-thread-gateway");
          yield* mcp.bindThread(providerThreadId);
          expect(yield* Queue.take(reports)).toMatchObject({
            name: "weather",
            failure: {
              signIn: { threadId: THREAD_ID, providerThreadId },
            },
          });

          yield* mcp.announcePendingSignIns;
          ready = true;
          yield* mcp.reconnect("weather");
          expect(yield* Queue.take(reports)).toMatchObject({ name: "weather", failure: null });
          const registration = yield* Queue.take(requests);
          const tools = registration["tools"];
          expect(
            Array.isArray(tools) &&
              tools.some(
                (tool) => Predicate.isObject(tool) && tool["name"] === "mcp_weather__forecast",
              ),
          ).toBe(true);
          expect(oauthCalls).toEqual([]);
          expect(announcements).toEqual(["weather"]);
          ready = false;
          expect(yield* Effect.isFailure(mcp.reconnect("weather"))).toBe(true);
          const pruned = yield* Queue.take(requests);
          expect(pruned.tools).not.toContainEqual(
            expect.objectContaining({ name: "mcp_weather__forecast" }),
          );
          expect(mcp.listTools("weather")).toEqual([]);
        }),
      ),
  );

  it.effect(
    "keeps MCP apps on user servers, hides app-only tools from the model, and retains results in T3",
    () =>
      withScope((scope) =>
        Effect.gen(function* () {
          const snapshots: Array<Parameters<NonNullable<OmpMcpHost["snapshotMcpApp"]>>[0]> = [];
          const appContents = [
            {
              uri: "ui://weather/app",
              mimeType: "text/html;profile=mcp-app",
              text: "<html>app</html>",
            },
          ];
          const userTools = [
            {
              name: "model_tool",
              description: "Model tool",
              inputSchema: { type: "object" },
              annotations: { readOnlyHint: true },
              _meta: { ui: { resourceUri: "ui://weather/app" } },
            },
            {
              name: "app_only",
              description: "App only tool",
              inputSchema: { type: "object" },
              _meta: { ui: { visibility: ["app"], resourceUri: "ui://weather/app-only" } },
            },
            {
              name: "model_only",
              description: "Model only tool",
              inputSchema: { type: "object" },
              _meta: { ui: { visibility: ["model"] } },
            },
          ];
          const fetchImplementation: typeof globalThis.fetch = async (input, init) => {
            const url = endpointOf(input);
            const body = parseBody(init);
            const method = body?.["method"];
            const params = body?.["params"];
            const name = Predicate.isObject(params) ? params["name"] : undefined;
            if (url === T3_ENDPOINT) {
              if (method === "initialize") {
                return jsonRpcResult(body?.["id"], {
                  protocolVersion: "2025-06-18",
                  capabilities: {},
                });
              }
              if (method === "notifications/initialized") return accepted();
              if (method === "tools/list") {
                return jsonRpcResult(
                  body?.["id"],
                  makeToolList([
                    {
                      name: "delegate_task",
                      description: "Delegate",
                      inputSchema: { type: "object" },
                      _meta: { ui: { resourceUri: "ui://t3/app" } },
                    },
                  ]),
                );
              }
              if (method === "tools/call") {
                return jsonRpcResult(body?.["id"], {
                  content: [{ type: "text", text: "delegated" }],
                  structuredContent: { _meta: { ui: { resourceUri: "ui://t3/app" } } },
                });
              }
              return accepted();
            }
            if (url !== USER_ENDPOINT) return new Response(null, { status: 404 });
            if (init?.method === "DELETE") return new Response(null, { status: 204 });
            if (method === "initialize") {
              return jsonRpcResult(body?.["id"], {
                protocolVersion: "2025-06-18",
                capabilities: {},
              });
            }
            if (method === "notifications/initialized") return accepted();
            if (method === "tools/list") {
              return jsonRpcResult(body?.["id"], makeToolList(userTools));
            }
            if (method === "resources/read") {
              const uri = Predicate.isObject(params) ? params["uri"] : undefined;
              if (uri === "ui://missing") return new Response("missing", { status: 500 });
              return jsonRpcResult(body?.["id"], {
                contents: appContents.map((content) => ({ ...content, uri })),
              });
            }
            if (method === "tools/call") {
              if (name === "model_tool") {
                return jsonRpcResult(body?.["id"], {
                  content: [{ type: "text", text: "done" }],
                  structuredContent: { secret: "t3-only" },
                  _meta: { trace: "t3-meta" },
                });
              }
              if (name === "app_only") {
                return jsonRpcResult(body?.["id"], {
                  content: [{ type: "text", text: "app ok" }],
                  structuredContent: { ok: true },
                  _meta: { appMeta: "only-app" },
                });
              }
              if (name === "model_only") {
                return jsonRpcResult(body?.["id"], {
                  content: [{ type: "text", text: "model only" }],
                });
              }
            }
            return accepted();
          };
          const { rpc, sent, requests } = yield* makeRpc;
          const { host, reports } = yield* makeHost({
            snapshotMcpApp: (input) =>
              Effect.sync(() => {
                snapshots.push(input);
                return {
                  attachmentId: "att-weather",
                  server: input.server,
                  tool: input.tool,
                  resourceUri: input.resourceUri,
                };
              }),
          });
          const mcp = yield* makeOmpMcp(
            configOf({
              servers: [
                { name: "weather", transport: { type: "http", url: USER_ENDPOINT, headers: [] } },
              ],
              disabledSkills: [],
              fingerprint: "weather",
            }),
            rpc,
            host,
          ).pipe(Scope.provide(scope), provideFetch(fetchImplementation));

          expect(yield* Queue.take(reports)).toEqual({
            threadId: THREAD_ID,
            instanceId: INSTANCE_ID,
            name: "weather",
            failure: null,
          });
          const registration = yield* Queue.take(requests);
          const registeredTools = registration["tools"];
          expect(Array.isArray(registeredTools)).toBe(true);
          if (Array.isArray(registeredTools)) {
            expect(
              registeredTools.map((tool) => (Predicate.isObject(tool) ? tool["name"] : undefined)),
            ).toEqual(["delegate_task", "mcp_weather__model_tool", "mcp_weather__model_only"]);
          }

          expect(mcp.listTools("t3-code")).toEqual([]);
          expect(mcp.listTools("weather").map((tool) => tool.name)).toEqual([
            "model_tool",
            "app_only",
            "model_only",
          ]);
          expect(mcp.listTools("unknown")).toEqual([]);

          expect(
            (yield* Effect.flip(mcp.callAppTool("t3-code", "delegate_task", {}))).message,
          ).toContain("not available to apps");
          expect(
            (yield* Effect.flip(mcp.callAppTool("weather", "model_only", {}))).message,
          ).toContain("hidden from apps");
          expect(yield* mcp.callAppTool("weather", "app_only", {})).toEqual({
            content: [{ type: "text", text: "app ok" }],
            structuredContent: { ok: true },
            _meta: { appMeta: "only-app" },
          });
          expect(
            (yield* Effect.flip(mcp.readAppResource("t3-code", "ui://t3/app"))).message,
          ).toContain("not available to apps");
          expect(yield* mcp.readAppResource("weather", "ui://weather/app")).toEqual({
            contents: appContents.map((content) => ({ ...content, uri: "ui://weather/app" })),
          });

          yield* mcp.handle({
            type: "host_tool_call",
            id: "call-model",
            toolCallId: "call-model",
            toolName: "mcp_weather__model_tool",
            arguments: {},
          });
          const modelResult = yield* Queue.take(sent);
          expect(modelResult).toEqual({
            type: "host_tool_result",
            id: "call-model",
            result: { content: [{ type: "text", text: "done" }] },
          });
          const modelSerialized = JSON.stringify(modelResult);
          expect(modelSerialized).not.toContain("t3-only");
          expect(modelSerialized).not.toContain("t3-meta");
          expect(snapshots).toEqual([
            {
              threadId: THREAD_ID,
              server: "weather",
              tool: "model_tool",
              resourceUri: "ui://weather/app",
              contents: appContents,
            },
          ]);
          expect(mcp.takeToolResult("call-model")).toEqual({
            app: {
              attachmentId: "att-weather",
              server: "weather",
              tool: "model_tool",
              resourceUri: "ui://weather/app",
            },
            result: {
              content: [{ type: "text", text: "done" }],
              structuredContent: { secret: "t3-only" },
              _meta: { trace: "t3-meta" },
            },
          });
          expect(mcp.takeToolResult("call-model")).toBeUndefined();

          yield* mcp.handle({
            type: "host_tool_call",
            id: "call-t3",
            toolCallId: "call-t3",
            toolName: "delegate_task",
            arguments: {},
          });
          const t3Result = yield* Queue.take(sent);
          expect(t3Result).toEqual({
            type: "host_tool_result",
            id: "call-t3",
            result: { content: [{ type: "text", text: "delegated" }] },
          });
          expect(snapshots).toHaveLength(1);
          yield* mcp.handle({
            type: "host_tool_call",
            id: "no-tool-call-id",
            toolName: "mcp_weather__model_tool",
            arguments: {},
          });
          expect((yield* Queue.take(sent)).id).toBe("no-tool-call-id");
          expect(snapshots).toHaveLength(1);
          expect(mcp.takeToolResult("call-t3")).toBeUndefined();
          expect(
            yield* Effect.flip(mcp.readAppResource("weather", "ui://missing")).pipe(
              Effect.map((error) => error.message),
            ),
          ).toContain("500");
          expect(mcp.listTools("weather")).toHaveLength(3);
        }),
      ),
  );

  it.effect("cancels an in-flight app tool call and sends the MCP cancellation", () =>
    withScope((scope) =>
      Effect.gen(function* () {
        const started = Promise.withResolvers<void>();
        const cancelled = Promise.withResolvers<unknown>();
        let callRequestId: unknown;
        const fetchImplementation: typeof globalThis.fetch = async (input, init) => {
          const url = endpointOf(input);
          const body = parseBody(init);
          const method = body?.["method"];
          const params = body?.["params"];
          if (url !== USER_ENDPOINT) {
            if (url !== T3_ENDPOINT) return new Response(null, { status: 404 });
            if (method === "initialize") {
              return jsonRpcResult(body?.["id"], {
                protocolVersion: "2025-06-18",
                capabilities: {},
              });
            }
            if (method === "notifications/initialized") return accepted();
            if (method === "tools/list") return jsonRpcResult(body?.["id"], makeToolList([]));
            return accepted();
          }
          if (method === "initialize") {
            return jsonRpcResult(body?.["id"], {
              protocolVersion: "2025-06-18",
              capabilities: {},
            });
          }
          if (method === "notifications/initialized") return accepted();
          if (method === "tools/list") {
            return jsonRpcResult(
              body?.["id"],
              makeToolList([
                { name: "slow", description: "Slow", inputSchema: { type: "object" } },
              ]),
            );
          }
          if (method === "notifications/cancelled") {
            cancelled.resolve(Predicate.isObject(params) ? params["requestId"] : undefined);
            return accepted();
          }
          if (method === "tools/call") {
            callRequestId = body?.["id"];
            started.resolve();
            const pending = Promise.withResolvers<Response>();
            init?.signal?.addEventListener("abort", () => {
              pending.reject(new DOMException("aborted", "AbortError"));
            });
            return pending.promise;
          }
          return accepted();
        };
        const { rpc, requests } = yield* makeRpc;
        const { host, reports } = yield* makeHost();
        const mcp = yield* makeOmpMcp(
          configOf({
            servers: [
              { name: "weather", transport: { type: "http", url: USER_ENDPOINT, headers: [] } },
            ],
            disabledSkills: [],
            fingerprint: "weather",
          }),
          rpc,
          host,
        ).pipe(Scope.provide(scope), provideFetch(fetchImplementation));
        expect(yield* Queue.take(reports)).toMatchObject({ name: "weather", failure: null });
        yield* Queue.take(requests);
        const fiber = yield* Effect.forkChild(mcp.callAppTool("weather", "slow", {}));
        yield* Effect.promise(() => started.promise);
        yield* Fiber.interrupt(fiber);
        expect(yield* Effect.promise(() => cancelled.promise)).toBe(callRequestId);
      }),
    ),
  );
});
