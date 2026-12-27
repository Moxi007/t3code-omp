import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { hasVendorReceipt } from "@t3tools/provider-core/server/vendorInstallReceipt";
import {
  makeManualOnlyProviderMaintenanceCapabilities,
  normalizeCommandPath,
  resolvePackageManagedProviderMaintenance,
  type ProviderMaintenanceCapabilitiesResolver,
} from "@t3tools/provider-core/server/maintenanceResolver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

export const OMP_NPM_PACKAGE = "@oh-my-pi/pi-coding-agent";
const DRIVER_KIND = ProviderDriverKind.make("ohMyPi");

/** Where OMP's install script or package managers put the standalone executable. */
const standaloneExecutablePaths = Effect.fn("OmpMaintenance.standaloneExecutablePaths")(
  function* (context: { readonly platform: NodeJS.Platform; readonly env: NodeJS.ProcessEnv }) {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const home =
      context.env.HOME?.trim() ||
      context.env.USERPROFILE?.trim() ||
      (yield* HostProcess.HomeDirectory);
    const candidates: Array<string> = [];
    if (context.platform === "win32") {
      const profile = context.env.USERPROFILE?.trim() || home;
      const localAppData =
        context.env.LOCALAPPDATA?.trim() || path.join(profile, "AppData", "Local");
      candidates.push(path.join(localAppData, "omp", "omp.exe"));
    } else {
      const configured = context.env.PI_INSTALL_DIR?.trim();
      const installDir = configured
        ? path.isAbsolute(configured)
          ? configured
          : path.resolve(home, configured)
        : path.join(home, ".local", "bin");
      candidates.push(path.join(installDir, "omp"));
    }
    const resolved = new Set<string>();
    for (const candidate of candidates) {
      if (!(yield* hasVendorReceipt(fs, candidate))) continue;
      resolved.add(normalizeCommandPath(candidate));
      const real = yield* fs.realPath(candidate).pipe(Effect.orElseSucceed(() => candidate));
      resolved.add(normalizeCommandPath(real));
    }
    return resolved;
  },
);

const resolveOmpMaintenance = Effect.fn("OmpMaintenance.resolve")(function* (
  context: Parameters<ProviderMaintenanceCapabilitiesResolver["resolve"]>[0],
) {
  if (context === null) {
    return makeManualOnlyProviderMaintenanceCapabilities({
      provider: DRIVER_KIND,
      packageName: OMP_NPM_PACKAGE,
    });
  }
  const standalonePaths = yield* standaloneExecutablePaths(context);
  return yield* resolvePackageManagedProviderMaintenance(
    {
      provider: DRIVER_KIND,
      npmPackageName: OMP_NPM_PACKAGE,
      // OMP's installer supports macOS, Linux, and Windows, but the standalone path differs by
      // platform; anything else (source checkouts, mise, Nix, system packages) stays manual-only.
      nativeUpdate: {
        args: ["update"],
        isCommandPath: (commandPath) => standalonePaths.has(normalizeCommandPath(commandPath)),
        requiresCommandPath: true,
      },
    },
    context,
  );
});

export const OmpMaintenanceResolver: ProviderMaintenanceCapabilitiesResolver = {
  resolve: resolveOmpMaintenance,
};
