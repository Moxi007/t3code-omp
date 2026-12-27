import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

const MAX_TRACKED_WORKSPACES = 16;
const DEFAULT_DEBOUNCE = "200 millis";
const WATCH_READY_TIMEOUT = "1 second";
const GLOBAL_SCOPE = "\0global";

const PROJECT_CONFIG_DIRS = [
  ".omp",
  ".claude",
  ".agent",
  ".agents",
  ".codex",
  ".opencode",
] as const;
type ProjectConfigDir = (typeof PROJECT_CONFIG_DIRS)[number];

// The directories and files discovery reads from each config root.
const PROJECT_CONFIG_RULES: Readonly<
  Record<
    ProjectConfigDir,
    { readonly files: ReadonlyArray<string>; readonly dirs: ReadonlyArray<string> }
  >
> = {
  ".omp": {
    files: ["config.yml", "config.yaml", "models.yml", "models.yaml"],
    dirs: ["skills", "prompts", "commands"],
  },
  ".claude": { files: [], dirs: ["skills", "commands"] },
  ".agent": { files: [], dirs: ["skills", "commands"] },
  ".agents": { files: [], dirs: ["skills", "commands"] },
  ".codex": { files: [], dirs: ["skills"] },
  ".opencode": { files: [], dirs: ["skills", "commands"] },
};

const AGENT_DIR_ENTRIES = [
  "config.yml",
  "config.yaml",
  "models.yml",
  "models.yaml",
  "models.db",
  "skills",
  "managed-skills",
  "prompts",
  "commands",
] as const;
const AGENT_DIR_SUBDIRS = ["skills", "managed-skills", "prompts", "commands"] as const;
const SHARED_USER_DIRS = [".agents", ".agent"] as const;
const SHARED_USER_ENTRIES = ["skills", "commands"] as const;
const PROJECT_CONFIG_DIR_SET = new Set<string>(PROJECT_CONFIG_DIRS);

interface WatchTarget {
  readonly scope: string;
  readonly path: string;
  readonly recursive: boolean;
  readonly filter: ReadonlySet<string> | undefined;
}

interface ActiveWatcher {
  readonly id: symbol;
  fiber: Fiber.Fiber<void, never> | null;
}

const addTarget = (targets: Map<string, WatchTarget>, target: WatchTarget): void => {
  const key = `${target.scope}\0${target.path}\0${target.recursive ? "1" : "0"}`;
  const existing = targets.get(key);
  if (existing === undefined) {
    targets.set(key, target);
    return;
  }
  if (existing.filter === undefined || target.filter === undefined) {
    targets.set(key, { ...existing, filter: undefined });
    return;
  }
  targets.set(key, { ...existing, filter: new Set([...existing.filter, ...target.filter]) });
};

/**
 * Watches the OMP discovery inputs for introduced cwds and the user's agent directory. Emits cwd
 * rescans only after watchers are refreshed for newly created directories, so a rescan sees the
 * directories that triggered it.
 */
export const makeOmpWorkspaceWatch = Effect.fn("Omp.workspaceWatch")(function* (
  options: {
    readonly environment?: NodeJS.ProcessEnv;
    readonly agentDirectory?: string | undefined;
    readonly onGlobalChange?: (() => Effect.Effect<void>) | undefined;
    readonly debounce?: Duration.Input | undefined;
    readonly maxWorkspaces?: number | undefined;
  } = {},
) {
  const env = options.environment ?? process.env;
  const debounce = options.debounce ?? DEFAULT_DEBOUNCE;
  const maxWorkspaces = options.maxWorkspaces ?? MAX_TRACKED_WORKSPACES;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scope = yield* Effect.scope;
  const semaphore = yield* Semaphore.make(1);
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || (yield* HostProcess.HomeDirectory);
  const agentDirectory = options.agentDirectory;
  const tracked = new Map<string, true>();
  const watchers = new Map<string, ActiveWatcher>();
  const signals = yield* Queue.unbounded<string>();
  const rescans = yield* Queue.unbounded<string, Cause.Done>();
  yield* Effect.addFinalizer(() => Queue.end(rescans));

  const isDirectory = (target: string) =>
    fs.stat(target).pipe(
      Effect.map((info) => info.type === "Directory"),
      Effect.orElseSucceed(() => false),
    );

  const addExistingDirectory = Effect.fnUntraced(function* (
    targets: Map<string, WatchTarget>,
    watchScope: string,
    target: string,
    recursive: boolean,
  ) {
    if (!(yield* isDirectory(target))) return false;
    addTarget(targets, { scope: watchScope, path: target, recursive, filter: undefined });
    return true;
  });

  const addMissingPathParent = Effect.fnUntraced(function* (
    targets: Map<string, WatchTarget>,
    watchScope: string,
    target: string,
  ) {
    let missing = target;
    for (;;) {
      const parent = path.dirname(missing);
      if (parent === missing) return;
      if (!(yield* isDirectory(parent))) {
        missing = parent;
        continue;
      }
      addTarget(targets, {
        scope: watchScope,
        path: parent,
        recursive: false,
        filter: new Set([path.basename(missing)]),
      });
      return;
    }
  });

  const addAgentDirectoryTargets = Effect.fnUntraced(function* (targets: Map<string, WatchTarget>) {
    // Creating any of these roots or their `agent` entry must arm the directory watchers below.
    addTarget(targets, {
      scope: GLOBAL_SCOPE,
      path: home,
      recursive: false,
      filter: new Set<ProjectConfigDir>([".omp", ...SHARED_USER_DIRS]),
    });
    if (agentDirectory !== undefined) {
      if (yield* isDirectory(agentDirectory)) {
        addTarget(targets, {
          scope: GLOBAL_SCOPE,
          path: agentDirectory,
          recursive: false,
          filter: new Set(AGENT_DIR_ENTRIES),
        });
        for (const subdir of AGENT_DIR_SUBDIRS) {
          yield* addExistingDirectory(
            targets,
            GLOBAL_SCOPE,
            path.join(agentDirectory, subdir),
            true,
          );
        }
      } else {
        yield* addMissingPathParent(targets, GLOBAL_SCOPE, agentDirectory);
      }
    }
    for (const sharedDir of SHARED_USER_DIRS) {
      const dir = path.join(home, sharedDir);
      if (!(yield* isDirectory(dir))) continue;
      addTarget(targets, {
        scope: GLOBAL_SCOPE,
        path: dir,
        recursive: false,
        filter: new Set(SHARED_USER_ENTRIES),
      });
      for (const subdir of SHARED_USER_ENTRIES) {
        yield* addExistingDirectory(targets, GLOBAL_SCOPE, path.join(dir, subdir), true);
      }
    }
  });

  const projectAncestors = Effect.fnUntraced(function* (cwd: string) {
    const ancestors: string[] = [];
    let current = path.resolve(cwd);
    for (;;) {
      if (current === home) break;
      const parent = path.dirname(current);
      if (parent === current) break;
      ancestors.push(current);
      // OMP walks up to the repository root; a `.git` file also marks a worktree root.
      if (
        yield* fs.stat(path.join(current, ".git")).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        )
      ) {
        break;
      }
      if (parent === home) break;
      current = parent;
    }
    return ancestors;
  });

  const addWorkspaceTargets = Effect.fnUntraced(function* (
    targets: Map<string, WatchTarget>,
    cwd: string,
  ) {
    const resolvedCwd = path.resolve(cwd);
    for (const ancestor of yield* projectAncestors(cwd)) {
      // A missing `.omp` and similar roots are created inside an already watched ancestor.
      addTarget(targets, {
        scope: cwd,
        path: ancestor,
        recursive: false,
        filter: PROJECT_CONFIG_DIR_SET,
      });
      for (const configDir of PROJECT_CONFIG_DIRS) {
        if (ancestor !== resolvedCwd && (configDir === ".codex" || configDir === ".opencode")) {
          continue;
        }
        const root = path.join(ancestor, configDir);
        if (!(yield* isDirectory(root))) continue;
        const rule = PROJECT_CONFIG_RULES[configDir];
        addTarget(targets, {
          scope: cwd,
          path: root,
          recursive: false,
          filter: new Set([...rule.files, ...rule.dirs]),
        });
        for (const subdir of rule.dirs) {
          yield* addExistingDirectory(targets, cwd, path.join(root, subdir), true);
        }
      }
    }
  });

  const buildTargets = Effect.fnUntraced(function* () {
    const targets = new Map<string, WatchTarget>();
    yield* addAgentDirectoryTargets(targets);
    for (const cwd of tracked.keys()) {
      yield* addWorkspaceTargets(targets, cwd);
    }
    return targets;
  });

  const startWatcher = Effect.fnUntraced(function* (key: string, target: WatchTarget) {
    const entry: ActiveWatcher = { id: Symbol(), fiber: null };
    watchers.set(key, entry);
    const ready = yield* Deferred.make<void>();
    const markReady = () => Deferred.doneUnsafe(ready, Exit.void);
    const fiber = yield* fs
      .watch(target.path, { recursive: target.recursive, onReady: markReady })
      .pipe(
        Stream.runForEach((event) => {
          if (target.filter !== undefined) {
            const segment = event.path.split(/[\\/]/).find((part) => part.length > 0);
            if (segment === undefined || !target.filter.has(segment)) return Effect.void;
          }
          return Queue.offer(signals, target.scope);
        }),
        Effect.ignoreCause,
        Effect.ensuring(
          Effect.sync(() => {
            markReady();
            if (watchers.get(key) === entry) watchers.delete(key);
          }),
        ),
        Effect.forkIn(scope),
      );
    if (watchers.get(key) === entry) entry.fiber = fiber;
    yield* Deferred.await(ready).pipe(Effect.timeout(WATCH_READY_TIMEOUT), Effect.ignore);
  });

  const syncWatchers = Effect.fn("Omp.workspaceWatch.sync")(function* () {
    yield* semaphore.withPermit(
      Effect.gen(function* () {
        const targets = yield* buildTargets();
        for (const [key, watcher] of watchers) {
          if (targets.has(key)) continue;
          watchers.delete(key);
          if (watcher.fiber !== null) yield* Fiber.interrupt(watcher.fiber).pipe(Effect.ignore);
        }
        for (const [key, target] of targets) {
          if (!watchers.has(key)) yield* startWatcher(key, target);
        }
      }),
    );
  });

  const emitRescans = Effect.fnUntraced(function* (first: string) {
    yield* Effect.sleep(debounce);
    const rest: Array<string> = [];
    for (;;) {
      const next = yield* Queue.poll(signals);
      if (Option.isNone(next)) break;
      rest.push(next.value);
    }
    const scopes = new Set([first, ...rest]);
    yield* syncWatchers();
    const cwds = new Set<string>();
    if (scopes.has(GLOBAL_SCOPE)) {
      const onGlobalChange = options.onGlobalChange;
      if (onGlobalChange !== undefined) yield* onGlobalChange().pipe(Effect.ignore);
      for (const cwd of tracked.keys()) cwds.add(cwd);
    }
    for (const changedScope of scopes) {
      if (changedScope !== GLOBAL_SCOPE && tracked.has(changedScope)) cwds.add(changedScope);
    }
    if (cwds.size > 0) yield* Queue.offerAll(rescans, [...cwds]);
  });

  yield* Effect.forkIn(
    Effect.gen(function* () {
      for (;;) {
        const first = yield* Queue.take(signals);
        yield* emitRescans(first);
      }
    }),
    scope,
  );

  const follow = Effect.fn("Omp.workspaceWatch.follow")(function* (cwd: string) {
    yield* semaphore.withPermit(
      Effect.sync(() => {
        tracked.delete(cwd);
        tracked.set(cwd, true);
        for (const oldest of tracked.keys()) {
          if (tracked.size <= maxWorkspaces) break;
          tracked.delete(oldest);
        }
      }),
    );
    yield* syncWatchers();
  });

  return {
    rescans: Stream.fromQueue(rescans),
    follow,
  };
});
