import { assert, it } from "@effect/vitest";
import { TurnItemId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { workspaceUsage } from "@t3tools/provider-core/server/usageLimits";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Instances from "../provider/ProviderInstanceRegistry.ts";
import * as Providers from "../provider/ProviderRegistry.ts";
import * as Launches from "./DelegateLaunches.ts";

const instanceId = ProviderInstanceId.make("multi");
const resetAt = "2040-01-01T00:00:00.000Z";
const checkedAt = "2039-12-31T23:00:00.000Z";
const previous = DateTime.makeUnsafe("2039-12-31T22:00:00.000Z");
const budget: ServerProviderUsageWindow = {
  id: "account",
  label: "Plan",
  kind: "weekly",
  usedPercent: 100,
  resetsAt: resetAt,
};
const slugs = ["alpha/main", "alpha/org/other", "beta/main", "opencode/base", "opencode-go/go"];
const setup = Effect.fn("Test.launchPools")(
  function* (kind: string, windows: readonly ServerProviderUsageWindow[]) {
    const driver = ProviderDriverKind.make(kind);
    const snapshot: ServerProvider = {
      instanceId,
      driver,
      status: "ready",
      installed: true,
      enabled: true,
      auth: { status: "authenticated" },
      version: "1",
      checkedAt,
      skills: [],
      slashCommands: [],
      usageLimits: { checkedAt, windows },
      models: slugs.map((slug) => ({
        slug,
        name: slug,
        isCustom: false,
        capabilities: createModelCapabilities({ optionDescriptors: [] }),
      })),
    };
    const instance: ProviderInstance = {
      driverKind: driver,
      instanceId,
      displayName: undefined,
      enabled: true,
      continuationIdentity: { driverKind: driver, continuationKey: instanceId },
      snapshot: {
        getSnapshot: Effect.succeed(snapshot),
        refresh: Effect.succeed(snapshot),
        streamChanges: Stream.empty,
        resolveMaintenance: () => Effect.die("Unexpected maintenance check"),
        applyUsageLimits: () => Effect.die("Unexpected usage update"),
      },
      get orchestrationAdapter(): never {
        throw new Error("Unexpected session");
      },
      get textGeneration(): never {
        throw new Error("Unexpected generation");
      },
    };
    const registry = yield* Instances.ProviderInstanceRegistry;
    const providers = yield* Providers.ProviderRegistry;
    const context = yield* Layer.build(
      Launches.layer.pipe(
        Layer.provide(
          Layer.merge(
            Layer.succeed(Instances.ProviderInstanceRegistry, {
              ...registry,
              getInstance: () => Effect.succeed(instance),
              listInstances: Effect.succeed([instance]),
            }),
            Layer.succeed(Providers.ProviderRegistry, {
              ...providers,
              getProviders: Effect.succeed([snapshot]),
            }),
          ),
        ),
      ),
    );
    const service = yield* Launches.DelegateLaunches.pipe(Effect.provide(context));
    const restore = (model: string) =>
      service.observe(instanceId, { model, updatedAt: previous, resetAt });
    return {
      service,
      restore,
      snapshot,
      blocked: service.quotaBlocks.pipe(Effect.map((rows) => rows.map(([, model]) => model))),
    };
  },
  (effect) => effect.pipe(Effect.provide(Layer.merge(Instances.layerEmpty, Providers.layerEmpty))),
);

it.effect("limits OMP delegate launches only on the upstream which returned 429", () =>
  Effect.gen(function* () {
    const { service, blocked } = yield* setup("ohMyPi", []);
    const now = yield* DateTime.now;
    yield* service.observe(
      instanceId,
      {
        id: TurnItemId.make("429"),
        status: "failed",
        providerThreadId: null,
        updatedAt: now,
        startedAt: now,
        failure: makeProviderFailure({
          message: "rate limit",
          class: "usage_limit",
          retryable: true,
          resetAt,
        }),
      },
      { model: "alpha/org/other", timedRetries: new Map() },
    );
    assert.deepEqual(yield* blocked, ["alpha/main", "alpha/org/other"]);
  }),
);

it.effect("a model-specific OMP deadline leaves its sibling model available", () =>
  Effect.gen(function* () {
    const { service, blocked } = yield* setup("ohMyPi", [
      { ...budget, providerIds: ["alpha"], modelIds: ["alpha/main"] },
    ]);
    const now = yield* DateTime.now;
    yield* service.observe(
      instanceId,
      {
        id: TurnItemId.make("model-limit"),
        status: "failed",
        providerThreadId: null,
        updatedAt: now,
        startedAt: now,
        failure: makeProviderFailure({ class: "usage_limit", message: "rate limit", resetAt }),
      },
      { model: "alpha/main", timedRetries: new Map() },
    );
    assert.deepEqual(yield* blocked, ["alpha/main"]);
  }),
);

it.effect("restoring OMP model and provider windows preserves vendor boundaries", () =>
  Effect.gen(function* () {
    const { restore, blocked } = yield* setup("ohMyPi", [
      { ...budget, providerIds: ["alpha"], modelIds: ["alpha/org/other"] },
      { ...budget, id: "second", providerIds: ["beta"] },
    ]);
    yield* restore("alpha/org/other");
    yield* restore("beta/main");
    assert.deepEqual(yield* blocked, ["alpha/org/other", "beta/main"]);
  }),
);

it.effect("OpenCode workspace probes clear expired base budgets independently from Go", () =>
  Effect.gen(function* () {
    const { restore, snapshot, blocked } = yield* setup("opencode", [
      { ...budget, providerIds: ["opencode"] },
    ]);
    yield* restore("opencode/base");
    assert.deepEqual(yield* blocked, ["opencode/base"]);
    const limits = { checkedAt: "2039-12-31T23:05:00.000Z", windows: [{ ...budget, id: "go" }] };
    workspaceUsage.set(limits, {
      checkedAt: limits.checkedAt,
      windows: [],
      credentialFingerprint: "workspace:test",
      unavailable: { reason: "unsupported" },
    });
    Object.assign(snapshot, { usageLimits: limits });
    yield* restore("opencode/base");
    yield* restore("opencode-go/go");
    assert.deepEqual(yield* blocked, ["opencode-go/go"]);
  }),
);
