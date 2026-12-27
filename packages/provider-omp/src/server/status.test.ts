import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { OmpSettings } from "../settings.ts";
import {
  decodeOmpState,
  discoverOmpWorkspace,
  ompModels,
  ompSnapshot,
  ompSnapshotModels,
  ompWorkspaceModelsFor,
} from "./status.ts";

const decodeSettings = Schema.decodeSync(OmpSettings);

it("declares configurable providers and only offers installation for the default command", () => {
  const probe = {
    installed: true,
    version: "19.8.14",
    status: "ready" as const,
    auth: { status: "authenticated" as const, type: "agent" as const },
  };
  const standard = ompSnapshot(decodeSettings({ enabled: true, binaryPath: "omp" }), "now", probe);
  assert.isTrue(standard.configurableProviders);
  assert.deepStrictEqual(standard.setup, { canAuthenticate: true, canInstall: true });
  const custom = ompSnapshot(
    decodeSettings({ enabled: true, binaryPath: "/opt/omp/bin/omp" }),
    "now",
    probe,
  );
  assert.isFalse(custom.setup?.canInstall);
});

it("maps OMP model catalogs and keeps workspace model differences explicit", () => {
  const settings = decodeSettings({ enabled: true, binaryPath: "omp" });
  const state = decodeOmpState(
    [
      JSON.stringify({
        type: "available_commands_update",
        commands: [{ name: "skill:review", description: "Review changes" }],
      }),
      JSON.stringify({
        type: "response",
        command: "get_state",
        success: true,
        data: {
          model: { provider: "magpie", id: "gpt-6.3-astra" },
          thinkingLevels: ["low", "high"],
          configuredThinkingLevel: "high",
        },
      }),
    ].join("\n"),
  );
  const catalog = ompModels(
    JSON.stringify({
      models: [
        {
          provider: "magpie",
          id: "gpt-6.3-astra",
          name: "Astra",
          contextWindow: 128000,
          reasoning: true,
          thinking: ["low", "high"],
        },
      ],
    }),
    state,
  );
  assert.isTrue(catalog.listed);
  const machine = ompSnapshotModels(settings, catalog);
  assert.strictEqual(machine[0]?.slug, "magpie/gpt-6.3-astra");
  assert.isTrue(machine[0]?.isDefault);
  assert.deepStrictEqual(ompWorkspaceModelsFor(machine, machine), {});
  assert.deepStrictEqual(ompWorkspaceModelsFor(machine, undefined), {
    workspaceModelsPending: true,
  });
  const workspace = [{ ...machine[0]!, name: "Workspace Astra" }];
  assert.deepStrictEqual(ompWorkspaceModelsFor(machine, workspace), {
    models: workspace,
    workspaceModels: workspace,
  });
});

it.effect("reads workspace skills and models from the CLI without using a real session", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-omp-workspace-probe-" });
    const cwd = path.join(root, "project");
    yield* fs.makeDirectory(cwd, { recursive: true });
    const binary = path.join(root, "omp");
    yield* fs.writeFileString(
      binary,
      `#!/bin/sh
if [ "$1" = "models" ]; then
  printf '%s\\n' '{"models":[{"provider":"magpie","id":"gpt-6.3-astra","name":"Astra","contextWindow":128000,"reasoning":true,"thinking":["low","high"]}]}'
  exit 0
fi
printf '%s\\n' '{"type":"available_commands_update","commands":[{"name":"skill:review","description":"Review changes"}]}'
printf '%s\\n' '{"type":"response","command":"get_state","success":true,"data":{"model":{"provider":"magpie","id":"gpt-6.3-astra"},"thinkingLevels":["low","high"],"configuredThinkingLevel":"high"}}'
`,
    );
    yield* fs.chmod(binary, 0o755);
    const settings = decodeSettings({ enabled: true, binaryPath: binary });
    const workspace = yield* discoverOmpWorkspace(settings, { PATH: "" }, cwd);
    assert.strictEqual(workspace.state?.commands.skills[0]?.name, "review");
    assert.strictEqual(workspace.models?.[0]?.slug, "magpie/gpt-6.3-astra");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
