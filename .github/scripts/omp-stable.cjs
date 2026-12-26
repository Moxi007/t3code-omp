const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { RELEASE_PACKAGE_FILES, setReleaseVersion } = require("./set-release-version.cjs");

const official = "pingdotgg/t3code";
const { GITHUB_REPOSITORY: repo, GITHUB_SERVER_URL: server, RUNNER_TEMP: temp } = process.env;
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trimEnd();
const summary = (message) => {
  console.log(message);
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${message}\n`);
};

function stableVersion(tag, fork) {
  const pattern = fork ? /^omp-v(\d+\.\d+\.\d+)(?:-upstream)?$/ : /^v(\d+\.\d+\.\d+)$/;
  const version = pattern.exec(tag)?.[1];
  if (!version) throw new Error(`Expected a published stable release, got ${tag}`);
  return version;
}

function checkout(branch, tag) {
  git("init", "-q", "source");
  process.chdir("source");
  git("remote", "add", "origin", `${server}/${repo}.git`);
  git("fetch", "-q", "--no-tags", "--filter=blob:none", "origin", `refs/heads/${branch}`);
  const base = git("rev-parse", "FETCH_HEAD");
  git("sparse-checkout", "set", "--no-cone", "/*", "!/.repos/");
  git("checkout", "-q", "--detach", base);
  if (!tag) return { base };
  git("remote", "add", "upstream", `${server}/${official}.git`);
  git("fetch", "-q", "--no-tags", "--filter=blob:none", "upstream", `refs/tags/${tag}`);
  return { base, upstream: git("rev-parse", "FETCH_HEAD^{commit}") };
}

// The official tag can precede its manifest bump. Ignore only the top-level version
// in a three-way merge, so overlapping dependency edits remain real conflicts.
function mergeManifests(files) {
  const [base, ours, theirs] = files;
  const baseSource = fs.readFileSync(base, "utf8");
  const baseVersion = /^ {2}"version": "([^"]+)"/m.exec(baseSource)?.[1];
  if (!baseVersion) throw new Error(`Could not read version from ${base}`);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-merge-"));
  const normalized = (file) => {
    const destination = path.join(temp, path.basename(file));
    fs.writeFileSync(destination, setReleaseVersion(fs.readFileSync(file, "utf8"), baseVersion));
    return destination;
  };
  try {
    const merged = execFileSync(
      "git",
      ["merge-file", "-p", normalized(ours), normalized(base), normalized(theirs)],
      {
        encoding: "utf8",
      },
    );
    fs.writeFileSync(ours, setReleaseVersion(merged, process.env.OMP_VERSION));
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

function mergeStable(upstream, version) {
  git("config", "user.name", "github-actions[bot]");
  git("config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com");
  fs.writeFileSync(
    ".git/info/attributes",
    RELEASE_PACKAGE_FILES.map((p) => `${p} merge=omp-version\n`).join(""),
  );
  git("config", "merge.omp-version.driver", `node "${__filename}" manifests %O %A %B`);
  process.env.OMP_VERSION = version;
  try {
    git("merge", "--no-ff", "--no-commit", upstream);
  } catch (error) {
    const paths = git("diff", "--name-only", "--diff-filter=U");
    if (paths)
      summary(
        `### Merge conflicts for v${version}\n\n\`\`\`\n${paths}\n\`\`\`\n\nResolve on stable and rerun. Nothing was pushed.`,
      );
    throw error;
  }
  // Only a maintainer can change the fork's workflows. GITHUB_TOKEN cannot push them.
  git("restore", "--source=HEAD", "--staged", "--worktree", "--", ".github/workflows");
  for (const file of RELEASE_PACKAGE_FILES) {
    fs.writeFileSync(file, setReleaseVersion(fs.readFileSync(file, "utf8"), version));
  }
  git("add", "--", ...RELEASE_PACKAGE_FILES);
  if (fs.existsSync(".git/MERGE_HEAD") || git("diff", "--cached", "--name-only")) {
    git("commit", "-qm", `chore(sync): 同步 T3 Code 稳定版 v${version}`);
  }
}

function prepare([publishedTag, upstreamTag]) {
  const mode = process.env.MODE || "sync";
  const republish = mode === "republish";
  const manual = mode === "current" || republish;
  const branch = manual ? process.env.GITHUB_REF_NAME : "stable";
  if (mode === "current" && branch !== "stable") {
    throw new Error("Current mode is allowed only on stable");
  }
  if (republish && branch !== "main" && branch !== "stable") {
    throw new Error("Republish mode is allowed only on main or stable");
  }
  const published = stableVersion(publishedTag, true);
  if (republish) {
    const { base } = checkout(branch, "");
    if (base !== process.env.GITHUB_SHA) throw new Error("Dispatch branch moved");
    const version = JSON.parse(fs.readFileSync("apps/desktop/package.json", "utf8")).version;
    if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Invalid desktop version");
    const tag = `omp-v${version}`;
    summary(`### ${tag} (republish)\n\n${branch} base: ${base}\n\nCandidate: ${base}`);
    fs.appendFileSync(
      process.env.GITHUB_OUTPUT,
      `branch=${branch}\nbase=${base}\nupstream=\nsha=${base}\nversion=${version}\ntag=${tag}\npublished=${published}\noverwrite=true\n`,
    );
    return;
  }
  const version = manual
    ? JSON.parse(git("show", "HEAD:apps/desktop/package.json")).version
    : stableVersion(upstreamTag, false);
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Invalid desktop version");
  if (version.localeCompare(published, "en", { numeric: true }) <= 0) {
    summary(`No update. Requested ${version}, published ${published}.`);
    return;
  }
  const { base, upstream } = checkout(branch, manual ? "" : `v${version}`);
  if (manual && base !== process.env.GITHUB_SHA) throw new Error("Dispatch branch moved");
  const current = JSON.parse(fs.readFileSync("apps/desktop/package.json", "utf8")).version;
  if (current.localeCompare(version, "en", { numeric: true }) > 0) {
    throw new Error(`Refusing to downgrade ${branch} from ${current} to ${version}`);
  }
  const occupied = (tag) => git("ls-remote", "--refs", "origin", `refs/tags/${tag}`);
  let tag = `omp-v${version}`;
  // The fork shipped a build ahead of upstream before their version numbers were aligned.
  if (occupied(tag)) {
    if (manual) throw new Error(`${tag} already exists`);
    tag += "-upstream";
    if (occupied(tag)) throw new Error(`${tag} already exists. Check the release before retrying.`);
  }
  if (upstream) mergeStable(upstream, version);
  const sha = git("rev-parse", "HEAD");
  summary(
    `### ${tag}\n\n${branch} base: ${base}\n\nUpstream: ${upstream ?? "manual"}\n\nCandidate: ${sha}`,
  );
  if (mode === "check") return;
  if (sha !== base) {
    git(
      "bundle",
      "create",
      path.join(temp, "candidate.bundle"),
      "HEAD",
      `^${base}`,
      `^${upstream}`,
    );
  }
  fs.appendFileSync(
    process.env.GITHUB_OUTPUT,
    `branch=${branch}\nbase=${base}\nupstream=${upstream ?? ""}\nsha=${sha}\nversion=${version}\ntag=${tag}\npublished=${published}\noverwrite=false\n`,
  );
}

function restore() {
  const { BRANCH, BASE, UPSTREAM, SHA, VERSION } = process.env;
  const { base, upstream } = checkout(BRANCH, UPSTREAM ? `v${VERSION}` : "");
  if (base !== BASE || (upstream ?? "") !== UPSTREAM)
    throw new Error("Release source moved. Rerun sync.");
  if (SHA !== base) {
    git("fetch", "-q", "--no-tags", path.join(temp, "candidate.bundle"), "HEAD");
    if (git("rev-parse", "FETCH_HEAD") !== SHA) throw new Error("Candidate mismatch");
    git("checkout", "-q", "--detach", SHA);
  }
}

function push([latestTag]) {
  const { SHA, BASE, PUBLISHED, BRANCH } = process.env;
  if (stableVersion(latestTag, true) !== PUBLISHED) throw new Error("Latest release changed");
  process.chdir("source");
  if (git("rev-parse", "HEAD") !== SHA) throw new Error("Unexpected release commit");
  if (SHA !== BASE) {
    if (BRANCH !== "stable") throw new Error("Only stable may be advanced");
    git("merge-base", "--is-ancestor", BASE, SHA);
    git("push", "origin", "HEAD:refs/heads/stable");
  }
}

if (require.main === module) {
  const [command, ...args] = process.argv.slice(2);
  ({ prepare, restore, push, manifests: mergeManifests })[command](args);
}
