import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  createProviderVersionAdvisory,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "@t3tools/provider-core/server/maintenanceResolver";
import { recordVendorInstall } from "@t3tools/provider-core/server/vendorInstallReceipt";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { OMP_NPM_PACKAGE, OmpMaintenanceResolver } from "./maintenance.ts";
import { OMP_PROVIDER } from "./status.ts";

const noSpawn = ChildProcessSpawner.make(() =>
  Effect.die("maintenance resolution must not spawn a process for these fixtures"),
);

const resolveFor = Effect.fn(function* (binaryPath: string, env: NodeJS.ProcessEnv) {
  return yield* resolveProviderMaintenanceCapabilitiesEffect(OmpMaintenanceResolver, {
    binaryPath,
    env,
  }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn));
});

const writeExecutable = Effect.fn(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(yield* Path.Path.pipe(Effect.map((path) => path.dirname(filePath))), {
    recursive: true,
  });
  yield* fs.writeFileString(filePath, "#!/bin/sh\n");
  yield* fs.chmod(filePath, 0o755);
  return filePath;
});

it.layer(NodeServices.layer)("OmpMaintenanceResolver", (it) => {
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "updates a standalone install only in the installer-managed location",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs
          .makeTempDirectoryScoped({ prefix: "t3-omp-maintenance-" })
          .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
        const binary = yield* writeExecutable(path.join(home, ".local", "bin", "omp"));
        assert.isNull((yield* resolveFor(binary, { HOME: home, PATH: "" })).update);
        yield* recordVendorInstall(fs, binary);
        const capabilities = yield* resolveFor(binary, { HOME: home, PATH: "" });
        assert.deepEqual(capabilities.update, {
          command: `${binary} update`,
          executable: binary,
          args: ["update"],
          lockKey: "ohMyPi-native",
        });
        assert.strictEqual(capabilities.packageName, OMP_NPM_PACKAGE);
        const advisory = createProviderVersionAdvisory({
          driver: OMP_PROVIDER,
          currentVersion: "19.7.0",
          latestVersion: "19.8.14",
          maintenanceCapabilities: capabilities,
        });
        assert.isTrue(advisory.canUpdate);
        assert.isTrue(advisory.updateCommand?.endsWith(" update"));
        yield* fs.writeFileString(binary, "#!/bin/sh\n# locally compiled replacement\n");
        assert.isNull((yield* resolveFor(binary, { HOME: home, PATH: "" })).update);
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "keeps non-managed and package-managed paths out of the standalone updater",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs
          .makeTempDirectoryScoped({ prefix: "t3-omp-maintenance-custom-" })
          .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
        const home = path.join(root, "home");
        yield* fs.makeDirectory(home, { recursive: true });
        const custom = yield* writeExecutable(path.join(root, "tools", "omp"));
        const customCapabilities = yield* resolveFor(custom, { HOME: home, PATH: "" });
        assert.isNull(customCapabilities.update);
        assert.strictEqual(customCapabilities.installPath, custom);
        assert.strictEqual(customCapabilities.packageName, OMP_NPM_PACKAGE);

        const mise = yield* writeExecutable(
          path.join(root, ".local", "share", "mise", "installs", "omp", "latest", "bin", "omp"),
        );
        const miseCapabilities = yield* resolveFor(mise, { HOME: home, PATH: "" });
        assert.isNull(miseCapabilities.update);
        assert.strictEqual(miseCapabilities.packageName, OMP_NPM_PACKAGE);

        const nodeModules = yield* writeExecutable(
          path.join(root, "node_modules", "@oh-my-pi", "pi-coding-agent", "bin", "omp"),
        );
        const nodeModulesCapabilities = yield* resolveFor(nodeModules, { HOME: home, PATH: "" });
        assert.isNull(nodeModulesCapabilities.update);
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "follows PI_INSTALL_DIR when the installer target was customized",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs
          .makeTempDirectoryScoped({ prefix: "t3-omp-maintenance-dir-" })
          .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
        const home = path.join(root, "home");
        yield* fs.makeDirectory(home, { recursive: true });
        const installDir = path.join(root, "custom-bin");
        const binary = yield* writeExecutable(path.join(installDir, "omp"));
        yield* recordVendorInstall(fs, binary);
        const capabilities = yield* resolveFor(binary, {
          HOME: home,
          PATH: "",
          PI_INSTALL_DIR: installDir,
        });
        assert.deepEqual(capabilities.update?.args, ["update"]);
        assert.strictEqual(capabilities.update?.executable, binary);
      }).pipe(Effect.scoped),
  );
});
