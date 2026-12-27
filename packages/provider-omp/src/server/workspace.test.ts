import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import { makeOmpWorkspaceWatch } from "./workspace.ts";

const firstValue = <A, E, R>(stream: Stream.Stream<A, E, R>) =>
  Stream.runHead(stream).pipe(
    Effect.flatMap((value) =>
      Option.isSome(value)
        ? Effect.succeed(value.value)
        : Effect.die("stream ended without a value"),
    ),
  );

it.live(
  "follows the nearest existing ancestor when the configured agent directory does not exist yet",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = yield* fs.makeTempDirectoryScoped();
        const project = home + "/project";
        const agentDirectory = home + "/profile/one/config/agent";
        yield* fs.makeDirectory(project);
        const watcher = yield* makeOmpWorkspaceWatch({
          environment: { HOME: home },
          agentDirectory,
          debounce: "20 millis",
        });
        yield* watcher.follow(project);
        const observed = yield* firstValue(watcher.rescans).pipe(Effect.forkScoped);
        yield* fs.makeDirectory(agentDirectory, { recursive: true });
        assert.equal(yield* Fiber.join(observed).pipe(Effect.timeout("3 seconds")), project);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("rescans a followed workspace when an OMP discovery directory changes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-omp-watch-" });
      const home = path.join(root, "home");
      const cwd = path.join(home, "project");
      yield* fs.makeDirectory(cwd, { recursive: true });
      const watch = yield* makeOmpWorkspaceWatch({
        environment: { HOME: home },
        debounce: "20 millis",
      });
      yield* watch.follow(cwd);
      const next = yield* firstValue(watch.rescans).pipe(Effect.forkScoped);
      yield* fs.makeDirectory(path.join(cwd, ".omp", "skills", "release"), { recursive: true });
      yield* fs.writeFileString(
        path.join(cwd, ".omp", "skills", "release", "SKILL.md"),
        "---\nname: release\n---\n",
      );
      const rescanned = yield* Fiber.join(next).pipe(Effect.timeout("3 seconds"));
      assert.deepStrictEqual(rescanned, cwd);
      const models = yield* firstValue(watch.rescans).pipe(Effect.forkScoped);
      yield* fs.writeFileString(path.join(cwd, ".omp", "models.yaml"), "providers: {}\n");
      assert.equal(yield* Fiber.join(models).pipe(Effect.timeout("3 seconds")), cwd);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "rescans every followed workspace and refreshes the machine snapshot on global changes",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-omp-watch-global-" });
        const home = path.join(root, "home");
        const agent = path.join(home, ".omp", "agent");
        const first = path.join(home, "first");
        const second = path.join(home, "second");
        yield* fs.makeDirectory(agent, { recursive: true });
        yield* fs.makeDirectory(first, { recursive: true });
        yield* fs.makeDirectory(second, { recursive: true });
        let refreshed = 0;
        const watch = yield* makeOmpWorkspaceWatch({
          environment: { HOME: home },
          agentDirectory: agent,
          debounce: "20 millis",
          onGlobalChange: () =>
            Effect.sync(() => {
              refreshed++;
            }),
        });
        yield* watch.follow(first);
        yield* watch.follow(second);
        const next = yield* Stream.runCollect(watch.rescans.pipe(Stream.take(2))).pipe(
          Effect.forkScoped,
        );
        yield* fs.writeFileString(path.join(agent, "models.yml"), "providers: {}\n");
        const rescanned = yield* Fiber.join(next).pipe(Effect.timeout("3 seconds"));
        assert.deepStrictEqual(new Set(rescanned), new Set([first, second]));
        assert.strictEqual(refreshed, 1);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);
