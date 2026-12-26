const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");
const { RELEASE_PACKAGE_FILES } = require("./set-release-version.cjs");

const script = path.join(__dirname, "omp-stable.cjs");
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-stable-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: os.devNull,
    GITHUB_SERVER_URL: pathToFileURL(root).href,
    GITHUB_REPOSITORY: "owner/fork",
    RUNNER_TEMP: root,
    GITHUB_STEP_SUMMARY: path.join(root, "summary"),
    GITHUB_OUTPUT: path.join(root, "outputs"),
    MODE: "sync",
  };
  const run = (cwd, cmd, args, extra) =>
    execFileSync(cmd, args, {
      cwd,
      encoding: "utf8",
      env: { ...env, ...extra },
      stdio: "pipe",
    }).trim();
  const git = (...args) => run(root, "git", args);
  function step(name, args, extra) {
    const cwd = path.join(root, name);
    fs.mkdirSync(cwd, { recursive: true });
    return run(cwd, process.execPath, [script, ...args], extra);
  }
  function prepare(version = "v0.1.19", mode = "sync") {
    fs.writeFileSync(env.GITHUB_OUTPUT, "");
    step(`plan-${mode}-${version}`, ["prepare", "omp-v0.1.18", version], { MODE: mode });
    const lines = fs.readFileSync(env.GITHUB_OUTPUT, "utf8").split("\n").filter(Boolean);
    return Object.fromEntries(lines.map((line) => line.toUpperCase().split("=")));
  }
  const write = (file, contents) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), contents);
  };
  git("init", "-qb", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  for (const file of RELEASE_PACKAGE_FILES) write(file, '{\n  "version": "0.1.17"\n}\n');
  write(".github/workflows/ci.yml", "old\n");
  write("provider", "base\n");
  git("add", ".");
  git("commit", "-qm", "base");
  git("switch", "-qc", "stable");
  for (const file of RELEASE_PACKAGE_FILES) write(file, '{\n  "version": "0.1.18"\n}\n');
  write("provider", "OMP\n");
  git("commit", "-qam", "OMP");
  git("tag", "omp-v0.1.19");
  git("switch", "-q", "main");
  const fork = "owner/fork.git";
  fs.mkdirSync(path.join(root, "owner"), { recursive: true });
  git("clone", "-q", "--bare", ".", fork);
  for (const file of RELEASE_PACKAGE_FILES) write(file, '{\n  "version": "0.1.19"\n}\n');
  write(".github/workflows/ci.yml", "new\n");
  write("feature", "upstream\n");
  git("add", "feature");
  git("commit", "-qam", "upstream");
  git("tag", "v0.1.19");
  write("provider", "other\n");
  git("commit", "-qam", "conflict");
  git("tag", "v0.1.20");
  fs.mkdirSync(path.join(root, "pingdotgg"), { recursive: true });
  git("clone", "-q", "--bare", ".", "pingdotgg/t3code.git");
  const remote = (...args) => git("-C", fork, ...args);
  return { prepare, remote, git, step, env };
}

test("only a newer stable version can start a build, even across a numeric boundary", (t) => {
  const { prepare, step } = fixture(t);
  assert.deepEqual(prepare("v0.1.18"), {});
  assert.deepEqual(prepare("v0.1.9"), {});
  assert.throws(() => prepare("v0.1.19-nightly.1"), /Expected a published stable/);
  assert.match(step("again", ["prepare", "omp-v0.1.19-upstream", "v0.1.19"]), /No update/);
});

test("conflicts identify the affected file and leave stable untouched", (t) => {
  const { prepare, remote, env } = fixture(t);
  const before = remote("rev-parse", "stable");
  assert.throws(() => prepare("v0.1.20"));
  assert.match(fs.readFileSync(env.GITHUB_STEP_SUMMARY, "utf8"), /Merge conflicts[\s\S]*provider/);
  assert.equal(remote("rev-parse", "stable"), before);
  assert.equal(fs.readFileSync(env.GITHUB_OUTPUT, "utf8"), "");
});

test("build and publish restore the tested merge, keeping OMP, fork workflows and old tags", (t) => {
  const { prepare, remote, git, step } = fixture(t);
  const old = remote("rev-parse", "stable");
  assert.deepEqual(prepare("v0.1.19", "check"), {});
  const plan = prepare();
  assert.equal(plan.TAG, "OMP-V0.1.19-UPSTREAM");
  const outputs = Object.fromEntries(Object.entries(plan).map(([k, v]) => [k, v.toLowerCase()]));
  step("build", ["restore"], outputs);
  assert.equal(git("-C", "build/source", "rev-parse", "HEAD"), outputs.SHA);
  assert.equal(remote("rev-parse", "stable"), old);
  step("publish", ["restore"], outputs);
  assert.throws(() => step("publish", ["push", "omp-v0.1.20"], outputs), /Latest release changed/);
  assert.equal(remote("rev-parse", "stable"), old);
  step("publish", ["push", "omp-v0.1.18"], outputs);
  assert.equal(remote("rev-parse", "stable"), outputs.SHA);
  assert.equal(remote("rev-parse", "stable^2"), git("rev-parse", "v0.1.19"));
  assert.equal(remote("rev-parse", "omp-v0.1.19"), old);
  assert.equal(remote("show", "stable:provider"), "OMP");
  assert.equal(remote("show", "stable:feature"), "upstream");
  assert.equal(remote("show", "stable:.github/workflows/ci.yml"), "old");
  for (const file of RELEASE_PACKAGE_FILES) {
    assert.equal(JSON.parse(remote("show", `stable:${file}`)).version, "0.1.19");
  }
  assert.throws(() => step("stale", ["restore"], outputs), /Release source moved/);
  assert.match(
    step("retry", ["prepare", "omp-v0.1.18", "v0.1.19"]),
    new RegExp(`Candidate: ${outputs.SHA}`),
  );
});

test("republish mode allows overwriting an existing tag on main without advancing stable", (t) => {
  const { remote, git, step, env } = fixture(t);
  const stableBefore = remote("rev-parse", "stable");
  const mainSha = remote("rev-parse", "main");
  const mainVersion = JSON.parse(remote("show", "main:apps/desktop/package.json")).version;
  fs.writeFileSync(env.GITHUB_OUTPUT, "");
  step("republish-main", ["prepare", `omp-v${mainVersion}`, ""], {
    MODE: "republish",
    GITHUB_REF_NAME: "main",
    GITHUB_SHA: mainSha,
  });
  const lines = fs.readFileSync(env.GITHUB_OUTPUT, "utf8").split("\n").filter(Boolean);
  const out = Object.fromEntries(lines.map((line) => line.split("=")));
  assert.equal(out.branch, "main");
  assert.equal(out.base, mainSha);
  assert.equal(out.sha, mainSha);
  assert.equal(out.version, mainVersion);
  assert.equal(out.tag, `omp-v${mainVersion}`);
  assert.equal(out.overwrite, "true");
  assert.equal(remote("rev-parse", "stable"), stableBefore);
  assert.throws(
    () =>
      step("republish-other", ["prepare", `omp-v${mainVersion}`, ""], {
        MODE: "republish",
        GITHUB_REF_NAME: "feature",
        GITHUB_SHA: git("rev-parse", "main"),
      }),
    /Republish mode is allowed only on main or stable/,
  );
});
