import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { makePiTranscriptFormat } from "@t3tools/provider-core/server/piTranscript";
import type { ProviderUsageReader } from "@t3tools/provider-core/server/usage";
import type { OmpSettings } from "../settings.ts";

export const ompUsageFormat = makePiTranscriptFormat("ohMyPi");

export const ompAgentDirectory = Effect.fn("Omp.agentDirectory")(function* (
  environment: NodeJS.ProcessEnv,
) {
  const path = yield* Path.Path;
  const home =
    ((yield* HostProcess.Platform) === "win32" ? environment.USERPROFILE : environment.HOME) ||
    (yield* HostProcess.HomeDirectory);
  const profile = (environment.OMP_PROFILE ?? environment.PI_PROFILE)?.trim();
  const config = environment.PI_CONFIG_DIR?.trim() || ".omp";
  const root = path.resolve(home, expandHomePath(config, home));
  const override = environment.PI_CODING_AGENT_DIR?.trim();
  if (profile) {
    if (
      !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(profile) ||
      profile.endsWith(".") ||
      /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/.test(profile)
    )
      return undefined;
    return path.join(root, "profiles", profile, "agent");
  }
  const agent = override ? expandHomePath(override, home) : path.join(root, "agent");
  return path.isAbsolute(agent) ? agent : undefined;
});

export const ompUsageReader: ProviderUsageReader<OmpSettings, Path.Path> = {
  kind: "transcripts",
  provider: "ohMyPi",
  format: ompUsageFormat,
  rateModel: (model) => model.slice(model.indexOf("/") + 1),
  directories: Effect.fn("ompUsageReader.directories")(function* ({ environment }) {
    const path = yield* Path.Path;
    const agent = yield* ompAgentDirectory(environment);
    return agent ? [{ dir: path.join(agent, "sessions") }] : [];
  }),
};
