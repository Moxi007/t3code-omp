import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { makeAcpContractDriver } from "@t3tools/provider-acp/testing";
import * as AdapterContract from "@t3tools/provider-testing/adapterContract";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { OmpSettings } from "../settings.ts";
import { OMP_PROVIDER } from "./status.ts";
import { makeOmpAdapter } from "./adapter.ts";

const settings = Schema.decodeSync(OmpSettings)({ enabled: true });
AdapterContract.suite("Oh My Pi", {
  ...makeAcpContractDriver({
    driver: OMP_PROVIDER,
    defaultModel: "default",
    makeAdapter: ({ attach }) =>
      makeOmpAdapter({
        instanceId: ProviderInstanceId.make("ohMyPi-contract"),
        settings,
        environment: {},
        windows: new Map(),
        catalogs: new Map(),
        makeRuntime: (input) => Effect.succeed(attach(input)),
      }),
  }),
  layer: Layer.succeed(
    ProviderEventLoggers.ProviderEventLoggers,
    ProviderEventLoggers.NoOpProviderEventLoggers,
  ),
});
