/**
 * PLUG-539 (CR5) — the server-side path gate of role packs
 * (custom-roles r1.0 §10.3) on temporary git repositories: git modes,
 * merges, the trusted target, object delivery, gitlinks under ignored
 * submodules, pin preconditions, environment isolation and partial
 * clones with promisor remotes from every config source.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import {
  checkRolePackPin,
  createGateGitRunner,
  defaultGateGitRunner,
  ROLE_PACK_GATE_STRIP_ENV,
  resolveRolePackTarget,
  ROLE_PACK_GATE_GIT_TIMEOUT_MS,
  rolePackGateGitEnv,
  verifyRolePackPathsRange,
  type GateGitRunner,
  type RolePackGateResult,
  type RolePackPinRow,
} from "../src/role-pack-gate.js";
import type { RolePackRevisionRow } from "../src/store.js";
import { makeTempDir } from "./helpers/temp.js";

const REAL_GIT = execFileSync("which", ["git"], { encoding: "utf8" }).trim();

/** A fixture env without inherited git overrides. */
function fixtureEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("GIT_")) env[k] = v;
  return { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", ...extra };
}
const ENV = fixtureEnv();

function g(cwd: string, args: string[], env = ENV): string {
  return execFileSync(REAL_GIT, ["-C", cwd, ...args], { encoding: "utf8", env }).trim();
}
function gTry(cwd: string, args: string[], env = ENV) {
  return spawnSync(REAL_GIT, ["-C", cwd, ...args], { encoding: "utf8", env });
}

function write(repo: string, rel: string, content: string) {
  const abs = join(repo, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, content);
}

function commit(repo: string, files: Record<string, string | null>, msg = "c"): string {
  for (const [rel, content] of Object.entries(files)) {
    if (content === null) g(repo, ["rm", "-q", "--", rel]);
    else {
      write(repo, rel, content);
      g(repo, ["add", "--", rel]);
    }
  }
  g(repo, ["commit", "-q", "--allow-empty", "-m", msg]);
  return g(repo, ["rev-parse", "HEAD"]);
}

function initWork(dir: string) {
  g(dir, ["init", "-q", "-b", "main"]);
  g(dir, ["config", "user.email", "agent@bb.local"]);
  g(dir, ["config", "user.name", "BB Agent"]);
}

/** target bare repo + a work clone with a base commit pushed to main. */
function scenario(prefix: string) {
  const tmp = makeTempDir(prefix);
  const bare = join(tmp, "target.git");
  execFileSync(REAL_GIT, ["init", "-q", "--bare", "-b", "main", bare], { env: ENV });
  const work = join(tmp, "work");
  mkdirSync(work);
  initWork(work);
  const anchor = commit(work, { "docs/a.md": "a\n", "src/app.ts": "export {};\n", "README.md": "r\n" }, "base");
  g(work, ["remote", "add", "origin", bare]);
  g(work, ["push", "-q", "origin", "main"]);
  return { tmp, bare, work, anchor };
}

function rev(gitMode: string, allowedPaths: string[] = []): RolePackRevisionRow {
  return {
    id: 7, scope: "*", pack_id: "synthetic", content_sha256: "0".repeat(64), name: "S", description: "S",
    extends: gitMode === "none" ? "auditor" : "executor", default_level: null, git_mode: gitMode,
    allowed_paths_json: JSON.stringify(allowedPaths), tools_json: "[]", body_markdown: "b",
    doc_paths_json: "[]", created_at: 0,
  };
}

function pin(anchor: string, target?: { url: string | null; branch: string | null }): RolePackPinRow {
  return {
    role_pack_rev: 7,
    role_pack_base_sha: anchor,
    role_pack_target_url: target?.url ?? null,
    role_pack_target_branch: target?.branch ?? null,
    remote_base_sha: null,
  };
}

async function gate(
  repoPath: string,
  row: RolePackPinRow,
  r: RolePackRevisionRow | undefined,
  resultSha: string,
  deps: Parameters<typeof verifyRolePackPathsRange>[1] = {},
): Promise<RolePackGateResult> {
  return verifyRolePackPathsRange({ repoPath, row, rev: r, resultSha }, { env: ENV, ...deps });
}

const reasons = (res: RolePackGateResult) => (res.ok ? [] : res.violations.map((v) => `${v.reason}:${v.path}`));
const isUnverifiable = (res: RolePackGateResult) => !res.ok && res.violations.some((v) => v.reason === "unverifiable");

function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out.push(relative(dir, p));
    }
  };
  walk(dir);
  return out.sort();
}

function refsSnapshot(repo: string): string {
  return g(repo, ["for-each-ref", "--format=%(refname) %(objectname)"]);
}

/** The test's own check repository (never the round copy). */
function checkRepo(tmp: string, commonDir: string): string {
  const dir = join(tmp, `check-${Math.random().toString(36).slice(2, 8)}.git`);
  execFileSync(REAL_GIT, ["init", "-q", "--bare", "--template=", dir], { env: ENV });
  mkdirSync(join(dir, "objects", "info"), { recursive: true });
  writeFileSync(join(dir, "objects", "info", "alternates"), `${join(commonDir, "objects")}\n`);
  return dir;
}
const checkEnv = (() => {
  const env = fixtureEnv();
  delete env.GIT_NO_LAZY_FETCH;
  return env;
})();
const hasObject = (repo: string, sha: string) =>
  spawnSync(REAL_GIT, ["-C", repo, "cat-file", "-e", sha], { env: checkEnv }).status;

// ── git: none ─────────────────────────────────────────────────────────

test("PLUG-539 (CR5) git none: any resultSha !== anchor is commit-forbidden, including a clean ff to the target", async () => {
  const { work, bare, anchor, tmp } = scenario("orch-rpg-none-");
  const target = { url: bare, branch: "main" };
  assert.deepEqual(await gate(work, pin(anchor, target), rev("none"), anchor), { ok: true, trustedTargetSha: null });
  const own = commit(work, { "docs/b.md": "b\n" });
  assert.deepEqual(reasons(await gate(work, pin(anchor, target), rev("none"), own)), ["commit-forbidden:"]);
  // merge of the base branch
  const other = join(tmp, "other");
  execFileSync(REAL_GIT, ["clone", "-q", bare, other], { env: ENV });
  g(other, ["config", "user.email", "agent@bb.local"]);
  g(other, ["config", "user.name", "BB Agent"]);
  const t1 = commit(other, { "docs/t.md": "t\n" });
  g(other, ["push", "-q", "origin", "main"]);
  g(work, ["fetch", "-q", "origin"]);
  g(work, ["merge", "-q", "--no-edit", "origin/main"]);
  const merged = g(work, ["rev-parse", "HEAD"]);
  assert.deepEqual(reasons(await gate(work, pin(anchor, target), rev("none"), merged)), ["commit-forbidden:"]);
  // clean fast-forward onto the trusted target
  g(work, ["checkout", "-q", "-b", "ff", anchor]);
  g(work, ["merge", "-q", "--ff-only", "origin/main"]);
  assert.equal(g(work, ["rev-parse", "HEAD"]), t1);
  assert.deepEqual(reasons(await gate(work, pin(anchor, target), rev("none"), t1)), ["commit-forbidden:"]);
});

// ── docs-only / paths ─────────────────────────────────────────────────

test("PLUG-539 (CR5) docs-only and paths: outside path, deletion, type change, symlink, gitlink, protected path", async () => {
  const { work, anchor } = scenario("orch-rpg-modes-");
  const paths = rev("paths", ["docs/**", "src/allowed/**"]);
  const docs = rev("docs-only");
  const row = pin(anchor);
  const start = (name: string) => g(work, ["checkout", "-q", "-b", name, anchor]);

  start("outside");
  let c = commit(work, { "src/app.ts": "export const x = 1;\n" });
  assert.deepEqual(reasons(await gate(work, row, paths, c)), ["outside-allowed:src/app.ts"]);
  assert.deepEqual(reasons(await gate(work, row, docs, c)), ["outside-allowed:src/app.ts"]);

  start("delete");
  c = commit(work, { "src/app.ts": null });
  assert.deepEqual(reasons(await gate(work, row, paths, c)), ["outside-allowed:src/app.ts"]);

  start("typechange");
  rmSync(join(work, "docs", "a.md"));
  symlinkSync("../README.md", join(work, "docs", "a.md"));
  g(work, ["add", "docs/a.md"]);
  g(work, ["commit", "-q", "-m", "T"]);
  c = g(work, ["rev-parse", "HEAD"]);
  assert.deepEqual(reasons(await gate(work, row, paths, c)), ["symlink:docs/a.md"]);
  assert.deepEqual(reasons(await gate(work, row, docs, c)), ["symlink:docs/a.md"]);

  start("gitlink");
  g(work, ["update-index", "--add", "--cacheinfo", `160000,${anchor},docs/sub`]);
  g(work, ["commit", "-q", "-m", "gitlink"]);
  c = g(work, ["rev-parse", "HEAD"]);
  assert.deepEqual(reasons(await gate(work, row, paths, c)), ["gitlink:docs/sub"]);

  start("protected");
  c = commit(work, { ".BB/Orchestrator/Roles/x.md": "x\n" });
  assert.deepEqual(reasons(await gate(work, row, docs, c)), ["protected-role-path:.BB/Orchestrator/Roles/x.md"]);
  assert.deepEqual(
    reasons(await gate(work, row, rev("worktree"), c)),
    ["protected-role-path:.BB/Orchestrator/Roles/x.md"],
  );

  start("allowed");
  c = commit(work, { "docs/new.md": "n\n", "src/allowed/k.ts": "export {};\n" });
  assert.deepEqual(await gate(work, row, paths, c), { ok: true, trustedTargetSha: null });
});

test("PLUG-539 (CR5) merges: own merge with an outside edit, a conflict resolved against the target, the same later fixed", async () => {
  const { work, bare, anchor, tmp } = scenario("orch-rpg-merge-");
  const target = { url: bare, branch: "main" };
  const docs = rev("docs-only");
  const other = join(tmp, "other");
  execFileSync(REAL_GIT, ["clone", "-q", bare, other], { env: ENV });
  g(other, ["config", "user.email", "agent@bb.local"]);
  g(other, ["config", "user.name", "BB Agent"]);
  commit(other, { ".bb/orchestrator/roles/x/ROLE.md": "target\n", "src/app.ts": "export const t = 1;\n" }, "target");
  g(other, ["push", "-q", "origin", "main"]);
  g(work, ["fetch", "-q", "origin"]);

  // (1) the merge itself smuggles an outside edit
  g(work, ["checkout", "-q", "-b", "evil", anchor]);
  commit(work, { "docs/mine.md": "m\n" });
  g(work, ["merge", "-q", "--no-commit", "origin/main"]);
  write(work, "src/evil.ts", "export {};\n");
  g(work, ["add", "src/evil.ts"]);
  g(work, ["commit", "-q", "--no-edit"]);
  let c = g(work, ["rev-parse", "HEAD"]);
  assert.ok(reasons(await gate(work, pin(anchor, target), docs, c)).includes("outside-allowed:src/evil.ts"));

  // (2) a conflict resolved to our side reverts the target's protected change
  g(work, ["checkout", "-q", "-b", "ours", anchor]);
  commit(work, { ".bb/orchestrator/roles/x/ROLE.md": "ours\n" }, "ours (round 0 left over)");
  const ownBase = g(work, ["rev-parse", "HEAD"]);
  const row2 = pin(ownBase, target);
  commit(work, { "docs/mine.md": "m\n" });
  const mres = gTry(work, ["merge", "-q", "--no-edit", "origin/main"]);
  assert.notEqual(mres.status, 0, "conflict expected");
  g(work, ["checkout", "--ours", "--", ".bb/orchestrator/roles/x/ROLE.md"]);
  g(work, ["checkout", "--ours", "--", "src/app.ts"]);
  g(work, ["add", "-A"]);
  g(work, ["commit", "-q", "--no-edit"]);
  c = g(work, ["rev-parse", "HEAD"]);
  const r2 = reasons(await gate(work, row2, docs, c));
  assert.ok(r2.includes("protected-role-path:.bb/orchestrator/roles/x/ROLE.md"), r2.join(","));
  assert.ok(r2.includes("outside-allowed:src/app.ts"), r2.join(","));

  // (3) the same revert fixed by a later own commit — the merge check still catches it
  g(work, ["checkout", "-q", "origin/main", "--", ".bb/orchestrator/roles/x/ROLE.md", "src/app.ts"]);
  g(work, ["commit", "-q", "-m", "restore target"]);
  c = g(work, ["rev-parse", "HEAD"]);
  const r3 = reasons(await gate(work, row2, docs, c));
  assert.ok(r3.includes("protected-role-path:.bb/orchestrator/roles/x/ROLE.md"), r3.join(","));
});

test("PLUG-539 (CR5) passes: docs-only ff onto the target with allowed edits; a target merge with outside target changes", async () => {
  const { work, bare, anchor, tmp } = scenario("orch-rpg-pass-");
  const target = { url: bare, branch: "main" };
  const docs = rev("docs-only");
  const other = join(tmp, "other");
  execFileSync(REAL_GIT, ["clone", "-q", bare, other], { env: ENV });
  g(other, ["config", "user.email", "agent@bb.local"]);
  g(other, ["config", "user.name", "BB Agent"]);
  const t1 = commit(other, { "src/app.ts": "export const t = 1;\n" }, "target code");
  g(other, ["push", "-q", "origin", "main"]);
  g(work, ["fetch", "-q", "origin"]);
  g(work, ["checkout", "-q", "-b", "ff", anchor]);
  g(work, ["merge", "-q", "--ff-only", "origin/main"]);
  let c = commit(work, { "docs/x.md": "x\n" });
  let res = await gate(work, pin(anchor, target), docs, c);
  assert.deepEqual(res, { ok: true, trustedTargetSha: t1 });
  g(work, ["checkout", "-q", "-b", "merge", anchor]);
  commit(work, { "docs/y.md": "y\n" });
  g(work, ["merge", "-q", "--no-edit", "origin/main"]);
  c = g(work, ["rev-parse", "HEAD"]);
  res = await gate(work, pin(anchor, target), docs, c);
  assert.deepEqual(res, { ok: true, trustedTargetSha: t1 });
  // unreachable URL → strict mode: the same ff is a violation, journaled
  const logs: string[] = [];
  g(work, ["checkout", "-q", "ff"]);
  c = g(work, ["rev-parse", "HEAD"]);
  res = await gate(work, pin(anchor, { url: join(tmp, "missing.git"), branch: "main" }), docs, c, {
    log: (m) => logs.push(m),
  });
  // the target commit and the final tree both report it
  assert.deepEqual([...new Set(reasons(res))], ["outside-allowed:src/app.ts"]);
  assert.ok(logs.some((l) => l.includes("role-pack-target-unverified")));
});

test("PLUG-539 (CR5) trusted source: shared remote.origin.url, insteadOf and a moved origin ref are no exemption; target from the BB project record", async () => {
  const { work, bare, anchor, tmp } = scenario("orch-rpg-trust-");
  const fake = join(tmp, "fake.git");
  execFileSync(REAL_GIT, ["clone", "-q", "--bare", bare, fake], { env: ENV });
  // the round's own commit with a forbidden path, also placed on the fake branch
  g(work, ["checkout", "-q", "-b", "round", anchor]);
  const evil = commit(work, { "src/evil.ts": "export {};\n" });
  g(work, ["push", "-q", fake, `${evil}:refs/heads/main`]);
  // rewritten before the target is resolved
  g(work, ["remote", "set-url", "origin", fake]);
  g(work, ["config", `url.${fake}.insteadOf`, bare]);
  g(work, ["update-ref", "refs/remotes/origin/main", evil]);
  const bbCli = {
    run: async (args: string[]) => {
      assert.deepEqual(args, ["project", "show", "proj_syn", "--json"]);
      return { exitCode: 0, stdout: JSON.stringify({ project: { id: "proj_syn", gitRemoteUrl: bare } }), stderr: "" };
    },
  };
  const target = await resolveRolePackTarget({ projectId: "proj_syn", baseBranch: "main" }, { bbCli: bbCli as never });
  assert.deepEqual(target, { url: bare, branch: "main" });
  const res = await gate(work, pin(anchor, target), rev("paths", ["docs/**"]), evil);
  assert.deepEqual(reasons(res), ["outside-allowed:src/evil.ts"]);
  const noUrl = { run: async () => ({ exitCode: 0, stdout: JSON.stringify({ id: "proj_syn" }), stderr: "" }) };
  assert.deepEqual(
    await resolveRolePackTarget({ projectId: "proj_syn", baseBranch: "main" }, { bbCli: noUrl as never }),
    { url: null, branch: null },
  );
});

test("PLUG-539 (CR5) target object delivery: fetched into the read repo only, insteadOf/sshCommand of the shared config unused", async () => {
  const { work, bare, anchor, tmp } = scenario("orch-rpg-deliver-");
  const other = join(tmp, "other");
  execFileSync(REAL_GIT, ["clone", "-q", bare, other], { env: ENV });
  g(other, ["config", "user.email", "agent@bb.local"]);
  g(other, ["config", "user.name", "BB Agent"]);
  const t1 = commit(other, { "docs/t.md": "t\n" }, "target");
  g(other, ["push", "-q", "origin", "main"]);
  const fake = join(tmp, "fake.git");
  execFileSync(REAL_GIT, ["init", "-q", "--bare", fake], { env: ENV });
  const marker = join(tmp, "marker");
  g(work, ["config", `url.${fake}.insteadOf`, bare]);
  g(work, ["config", "core.sshCommand", `touch ${marker}`]);
  g(work, ["checkout", "-q", "-b", "round", anchor]);
  const c = commit(work, { "docs/mine.md": "m\n" });
  const commonDir = g(work, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const objectsBefore = listFiles(join(commonDir, "objects"));
  const refsBefore = refsSnapshot(work);
  const res = await gate(work, pin(anchor, { url: bare, branch: "main" }), rev("docs-only"), c);
  assert.deepEqual(res, { ok: true, trustedTargetSha: t1 });
  assert.equal(hasObject(checkRepo(tmp, commonDir), t1), 1, "target object not in the shared store");
  assert.deepEqual(listFiles(join(commonDir, "objects")), objectsBefore);
  assert.equal(refsSnapshot(work), refsBefore);
  assert.equal(existsSync(join(commonDir, "FETCH_HEAD")), false);
  assert.equal(existsSync(marker), false);
});

test("PLUG-539 (CR5) an existing gitlink pointer change is caught despite diff.ignoreSubmodules=all and .gitmodules ignore=all", async () => {
  const { work, anchor: a0 } = scenario("orch-rpg-sub-");
  g(work, ["update-index", "--add", "--cacheinfo", `160000,${a0},docs/vendor`]);
  write(work, ".gitmodules", '[submodule "vendor"]\n\tpath = docs/vendor\n\turl = ./vendor\n\tignore = all\n');
  g(work, ["add", ".gitmodules"]);
  g(work, ["commit", "-q", "-m", "submodule"]);
  const anchor = g(work, ["rev-parse", "HEAD"]);
  g(work, ["config", "diff.ignoreSubmodules", "all"]);
  g(work, ["update-index", "--cacheinfo", `160000,${"1".repeat(40)},docs/vendor`]);
  g(work, ["commit", "-q", "-m", "move pointer"]);
  const moved = g(work, ["rev-parse", "HEAD"]);
  const c = commit(work, { "docs/a.md": "edited\n" });
  const res = await gate(work, pin(anchor), rev("docs-only"), c);
  assert.ok(!res.ok);
  const got = res.violations.map((v) => `${v.commit}:${v.reason}:${v.path}`);
  assert.ok(got.includes(`${moved}:gitlink:docs/vendor`), got.join(","));
  assert.ok(got.includes(`${c}:gitlink:docs/vendor`), "final tree check too");
});

test("PLUG-539 (CR5) unverifiable pins: no revision, no/short anchor, anchor not an ancestor, remote base mismatch, grafts, shallow", async () => {
  const { work, anchor } = scenario("orch-rpg-unver-");
  const c = commit(work, { "docs/x.md": "x\n" });
  const docs = rev("docs-only");
  assert.ok(isUnverifiable(await gate(work, pin(anchor), undefined, c)));
  assert.ok(isUnverifiable(await gate(work, { ...pin(anchor), role_pack_base_sha: null }, docs, c)));
  assert.ok(isUnverifiable(await gate(work, pin(anchor.slice(0, 12)), docs, c)));
  g(work, ["checkout", "-q", "--orphan", "lonely"]);
  const lonely = commit(work, { "docs/z.md": "z\n" });
  assert.ok(isUnverifiable(await gate(work, pin(anchor), docs, lonely)));
  const remote = await verifyRolePackPathsRange(
    { repoPath: work, row: { ...pin(anchor), remote_base_sha: lonely }, rev: docs, resultSha: c, remote: true },
    { env: ENV },
  );
  assert.ok(isUnverifiable(remote));
  // a local git:none final with verifiedSha === anchor but a missing revision row
  assert.ok(isUnverifiable(await gate(work, pin(anchor), undefined, anchor)));
  const pinRes = await checkRolePackPin({ repoPath: work, row: pin(anchor), rev: undefined, remote: false }, { env: ENV });
  assert.equal(pinRes.ok, false);
  const commonDir = g(work, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  for (const f of [join(commonDir, "info", "grafts"), join(commonDir, "shallow")]) {
    mkdirSync(join(f, ".."), { recursive: true });
    writeFileSync(f, "");
    assert.ok(isUnverifiable(await gate(work, pin(anchor), docs, c)), f);
    rmSync(f);
  }
  assert.deepEqual(await gate(work, pin(anchor), docs, c), { ok: true, trustedTargetSha: null });
});

// ── isolation ─────────────────────────────────────────────────────────

test("PLUG-539 (CR5) rolePackGateGitEnv strips overrides and pins the isolation variables", () => {
  const base: NodeJS.ProcessEnv = { PATH: "/usr/bin", GIT_CONFIG_KEY_0: "x", GIT_CONFIG_VALUE_0: "y" };
  for (const k of ROLE_PACK_GATE_STRIP_ENV) base[k] = "/fake";
  for (const mode of ["read", "transport"] as const) {
    const env = rolePackGateGitEnv(base, { mode });
    for (const k of ROLE_PACK_GATE_STRIP_ENV) {
      if (k === "GIT_CONFIG_GLOBAL" && mode === "read") continue;
      assert.equal(env[k], undefined, `${mode} ${k}`);
    }
    assert.equal(env.GIT_CONFIG_KEY_0, undefined);
    assert.equal(env.GIT_NO_LAZY_FETCH, "1");
    assert.equal(env.GIT_CONFIG_NOSYSTEM, "1");
    assert.equal(env.GIT_NO_REPLACE_OBJECTS, "1");
    assert.equal(env.GIT_ALTERNATE_OBJECT_DIRECTORIES, undefined);
    assert.equal(env.GIT_CONFIG_GLOBAL, mode === "read" ? "/dev/null" : undefined);
  }
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_INDEX_FILE", "GIT_NAMESPACE", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM"]) {
    assert.ok(ROLE_PACK_GATE_STRIP_ENV.includes(k), k);
  }
});

test("PLUG-539 (CR5) command spy: only rev-parse runs in repoPath, reads go to the read repo, config args on every call; poisoned env changes nothing", async () => {
  const { work, bare, anchor, tmp } = scenario("orch-rpg-spy-");
  const other = join(tmp, "other");
  execFileSync(REAL_GIT, ["clone", "-q", bare, other], { env: ENV });
  g(other, ["config", "user.email", "agent@bb.local"]);
  g(other, ["config", "user.name", "BB Agent"]);
  commit(other, { "docs/t.md": "t\n" }, "target");
  g(other, ["push", "-q", "origin", "main"]);
  g(work, ["checkout", "-q", "-b", "round", anchor]);
  const c = commit(work, { "docs/mine.md": "m\n", "src/bad.ts": "x\n" });
  const commonDir = g(work, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const calls: Array<{ args: string[]; cwd?: string }> = [];
  let alternates = "";
  const spy: GateGitRunner = async (args, opts) => {
    calls.push({ args, cwd: opts.cwd });
    const ci = args.indexOf("-C");
    const dir = ci >= 0 ? args[ci + 1]! : "";
    if (dir.endsWith("read.git") && existsSync(join(dir, "objects", "info", "alternates"))) {
      alternates = readFileSync(join(dir, "objects", "info", "alternates"), "utf8");
    }
    return defaultGateGitRunner(args, opts);
  };
  const target = { url: bare, branch: "main" };
  const clean = await gate(work, pin(anchor, target), rev("docs-only"), c, { git: spy });
  assert.deepEqual(reasons(clean), ["outside-allowed:src/bad.ts"]);
  assert.equal(alternates, `${join(commonDir, "objects")}\n`);
  for (const call of calls) {
    const a = call.args;
    assert.ok(a.includes("core.fsmonitor=false") && a.includes("core.commitGraph=false"), a.join(" "));
    const ci = a.indexOf("-C");
    const dir = ci >= 0 ? a[ci + 1] : undefined;
    const sub = a[ci >= 0 ? ci + 2 : a.findIndex((x, i) => i > 0 && !a[i - 1]!.startsWith("-c") && x !== "-c" && !x.includes("="))];
    if (dir === work) {
      assert.deepEqual(a.slice(ci + 2), ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    }
    if (["cat-file", "merge-base", "rev-list", "diff-tree", "diff", "fetch"].includes(sub ?? "")) {
      assert.ok(dir?.endsWith("read.git"), a.join(" "));
    }
    assert.ok(!a.some((x) => /reflog|@\{/.test(x)), "no reflog");
  }
  // poisoned inherited environment → same verdict, the fake repo untouched
  const poison = join(tmp, "poison.git");
  execFileSync(REAL_GIT, ["init", "-q", "--bare", poison], { env: ENV });
  const poisonCfg = join(tmp, "poison.gitconfig");
  writeFileSync(poisonCfg, `[url "${poison}"]\n\tinsteadOf = ${bare}\n`);
  const before = listFiles(poison);
  const poisoned = await gate(work, pin(anchor, target), rev("docs-only"), c, {
    env: {
      ...ENV,
      GIT_DIR: poison,
      GIT_COMMON_DIR: poison,
      GIT_OBJECT_DIRECTORY: join(poison, "objects"),
      GIT_ALTERNATE_OBJECT_DIRECTORIES: join(poison, "objects"),
      GIT_CONFIG_GLOBAL: poisonCfg,
    },
  });
  assert.deepEqual(poisoned, clean);
  assert.deepEqual(listFiles(poison), before);
});


test("PLUG-539 (CR5) ls-remote/fetch timeout leaves the target unverified and journaled; read timeout is unverifiable", async () => {
  const { work, bare, anchor, tmp } = scenario("orch-rpg-timeout-");
  const other = join(tmp, "other");
  execFileSync(REAL_GIT, ["clone", "-q", bare, other], { env: ENV });
  g(other, ["config", "user.email", "agent@bb.local"]);
  g(other, ["config", "user.name", "BB Agent"]);
  commit(other, { "docs/target.md": "t\n" }, "target");
  g(other, ["push", "-q", "origin", "main"]);
  const result = commit(work, { "docs/own.md": "x\n" }, "own docs");
  const timeoutRunner = (...commands: string[]): GateGitRunner =>
    async (args, opts) =>
      commands.some((cmd) => args.includes(cmd))
        ? {
            status: null,
            stdout: Buffer.alloc(0),
            stderr: `killed after ${ROLE_PACK_GATE_GIT_TIMEOUT_MS}ms`,
            error: new Error("timeout"),
            timedOut: true,
          }
        : defaultGateGitRunner(args, opts);

  for (const command of ["ls-remote", "fetch"] as const) {
    const logs: string[] = [];
    const res = await gate(work, pin(anchor, { url: bare, branch: "main" }), rev("docs-only"), result, {
      git: timeoutRunner(command),
      log: (m) => logs.push(m),
    });
    assert.deepEqual(res, { ok: true, trustedTargetSha: null }, command);
    assert.ok(logs.some((m) => m.includes("role-pack-target-unverified")), `${command}: ${logs.join(" | ")}`);
  }

  const read = await gate(work, pin(anchor), rev("docs-only"), result, { git: timeoutRunner("cat-file") });
  assert.ok(isUnverifiable(read), JSON.stringify(read));
});

// ── partial clones ────────────────────────────────────────────────────

type PromisorPlace = "config" | "include" | "worktree" | "promisor-file";

function partialClone(prefix: string, place: PromisorPlace) {
  const tmp = makeTempDir(prefix);
  const src = join(tmp, "src.git");
  const seed = join(tmp, "seed");
  mkdirSync(seed);
  initWork(seed);
  const anchor = commit(seed, { "docs/a.md": "a\n", "src/app.ts": "export {};\n" }, "base");
  execFileSync(REAL_GIT, ["clone", "-q", "--bare", seed, src], { env: ENV });
  g(src, ["config", "uploadpack.allowFilter", "true"]);
  const log = join(tmp, "upload-pack.log");
  const wrapper = join(tmp, "upload-pack-spy");
  writeFileSync(wrapper, `#!/bin/sh\necho "$@" >> ${JSON.stringify(log)}\nexec git-upload-pack "$@"\n`);
  chmodSync(wrapper, 0o755);
  const clone = join(tmp, "clone");
  execFileSync(REAL_GIT, ["clone", "-q", "--filter=blob:none", "--no-local", `file://${src}`, clone], { env: ENV });
  g(clone, ["config", "user.email", "agent@bb.local"]);
  g(clone, ["config", "user.name", "BB Agent"]);
  g(clone, ["config", "remote.origin.uploadpack", wrapper]);
  let repoPath = clone;
  const moveOut = () => {
    for (const key of ["extensions.partialclone", "remote.origin.promisor", "remote.origin.partialclonefilter", "remote.origin.uploadpack"]) {
      gTry(clone, ["config", "--unset", key]);
    }
  };
  const promisorLines = `[extensions]\n\tpartialClone = origin\n[remote "origin"]\n\tpromisor = true\n\tpartialclonefilter = blob:none\n\tuploadpack = ${wrapper}\n`;
  if (place === "include") {
    moveOut();
    const inc = join(tmp, "promisor.inc");
    writeFileSync(inc, promisorLines);
    g(clone, ["config", "include.path", inc]);
  } else if (place === "worktree") {
    moveOut();
    g(clone, ["config", "extensions.worktreeConfig", "true"]);
    const wt = join(tmp, "wt");
    g(clone, ["worktree", "add", "-q", "-b", "round", wt, "HEAD"]);
    writeFileSync(join(clone, ".git", "worktrees", "wt", "config.worktree"), promisorLines);
    repoPath = wt;
  } else if (place === "promisor-file") {
    moveOut();
  }
  const packDir = join(clone, ".git", "objects", "pack");
  assert.ok(readdirSync(packDir).some((f) => f.endsWith(".promisor")), "promisor pack present");
  return { tmp, src, clone, repoPath, anchor, log, commonDir: join(clone, ".git") };
}

const noLazyFetchStrip: GateGitRunner = (args, opts) => {
  const env = { ...opts.env };
  delete env.GIT_NO_LAZY_FETCH;
  return defaultGateGitRunner(args, { ...opts, env });
};

for (const place of ["config", "include", "worktree", "promisor-file"] as const) {
  test(`PLUG-539 (CR5) partial clone, promisor via ${place}: missing object → unverifiable, no lazy fetch, store unchanged (with and without GIT_NO_LAZY_FETCH)`, async () => {
    const pc = partialClone(`orch-rpg-pc-${place}-`, place);
    const docs = rev("docs-only");
    const own = commit(pc.repoPath, { "docs/a.md": "own edit\n" }, "own");
    const bad = commit(pc.repoPath, { "src/bad.ts": "x\n" }, "bad");
    const count = () => (existsSync(pc.log) ? readFileSync(pc.log, "utf8").split("\n").filter(Boolean).length : 0);
    rmSync(pc.log, { force: true });
    // all objects present: the normal verdict, no requests
    for (const git of [undefined, noLazyFetchStrip]) {
      const before = listFiles(join(pc.commonDir, "objects"));
      assert.deepEqual(await gate(pc.repoPath, pin(pc.anchor), docs, own, { git }), { ok: true, trustedTargetSha: null });
      assert.deepEqual(reasons(await gate(pc.repoPath, pin(pc.anchor), docs, bad, { git })), ["outside-allowed:src/bad.ts"]);
      assert.equal(count(), 0);
      assert.deepEqual(listFiles(join(pc.commonDir, "objects")), before);
    }
    // remove the own commit's root tree (a loose object)
    const tree = g(pc.repoPath, ["rev-parse", `${own}^{tree}`]);
    const loose = join(pc.commonDir, "objects", tree.slice(0, 2), tree.slice(2));
    assert.ok(existsSync(loose), "own tree is loose");
    rmSync(loose);
    for (const git of [undefined, noLazyFetchStrip]) {
      const before = listFiles(join(pc.commonDir, "objects"));
      const refsBefore = refsSnapshot(pc.clone);
      const res = await gate(pc.repoPath, pin(pc.anchor), docs, own, { git });
      assert.ok(isUnverifiable(res), JSON.stringify(res));
      // check repo first, then the request counter, then the snapshot
      assert.equal(hasObject(checkRepo(pc.tmp, pc.commonDir), tree), 1);
      assert.equal(count(), 0, "no upload-pack request");
      assert.deepEqual(listFiles(join(pc.commonDir, "objects")), before);
      assert.equal(refsSnapshot(pc.clone), refsBefore);
      assert.equal(existsSync(join(pc.commonDir, "FETCH_HEAD")), false);
    }
  });
}

// ── remote pull with a pinned pack (custom-roles §10.3 п.2, п.8) ──────

test("PLUG-539 (CR5) remote pull: a broken pin never requests the snapshot; git:none head off the anchor or a bundle is commit-forbidden; on the anchor it passes without promotion", async () => {
  const Database = (await import("better-sqlite3")).default;
  const { DelegationStore, MIGRATIONS } = await import("../src/store.js");
  const { pullRemoteDelegationIntoQuarantine } = await import("../src/remote-delegate.js");
  const { WORKER_POOL_PROTOCOL_VERSION } = await import("../src/worker-pool-contract.js");
  const { work, anchor } = scenario("orch-rpg-remote-");
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);
  const row = store.insert({
    taskKey: "TST-7", coordinatorThreadId: "thr_coord", projectId: "proj_syn",
    level: "review", route: "r", preset: "p", provider: "p",
  });
  const epoch = store.allocateRemoteEpoch({ taskKey: "TST-7", delegationId: row.id, hostId: "host_w", nodeId: "node_w", baseSha: anchor });
  db.prepare("UPDATE delegations SET role_pack = 'syn', role_pack_rev = 7, role_pack_base_sha = ?, remote_base_sha = ? WHERE id = ?")
    .run(anchor, anchor, row.id);
  let calls = 0;
  const hostCalls: string[] = [];
  let snapshot: Record<string, unknown> = {};
  const hostClient = {
    call: async (method: string) => {
      hostCalls.push(method);
      if (method === "worker-pool.pullBundleClose") return { closed: true };
      calls++;
      return { protocolVersion: WORKER_POOL_PROTOCOL_VERSION, sandboxBootId: "boot", ...snapshot };
    },
  };
  const pull = (rev: RolePackRevisionRow | undefined) =>
    pullRemoteDelegationIntoQuarantine({
      store, hostClient: hostClient as never, repoPath: work, delegationId: row.id, taskKey: "TST-7",
      threadId: "thr_r", hostId: "host_w", nodeId: "node_w", epoch: epoch.active_epoch, baseSha: anchor,
      continueFromSha: null, bundleMaxBytes: 1 << 20, final: true, isSpecOnly: false,
      rolePack: { revId: 7, rev, anchor, targetUrl: null, targetBranch: null },
      rolePackGateDeps: { env: ENV },
    });
  const reason = (r: Awaited<ReturnType<typeof pull>>) =>
    !r.ok && r.kind === "role-path-violation" ? r.violations?.[0]?.reason : `other:${JSON.stringify(r)}`;
  // (a) the revision row is gone
  assert.equal(reason(await pull(undefined)), "unverifiable");
  assert.equal(calls, 0, "pullSnapshot not called");
  // (b) remote_base_sha differs from the anchor
  db.prepare("UPDATE delegations SET remote_base_sha = ? WHERE id = ?").run("f".repeat(40), row.id);
  assert.equal(reason(await pull(rev("none"))), "unverifiable");
  assert.equal(calls, 0);
  db.prepare("UPDATE delegations SET remote_base_sha = ? WHERE id = ?").run(anchor, row.id);
  // git:none — a moved head or any bundle is forbidden
  const moved = commit(work, { "docs/x.md": "x\n" });
  snapshot = { ok: true, hasBundle: false, headSha: moved };
  assert.equal(reason(await pull(rev("none"))), "commit-forbidden");
  hostCalls.length = 0;
  snapshot = { ok: true, hasBundle: true, headSha: moved };
  assert.equal(reason(await pull(rev("none"))), "commit-forbidden");
  assert.ok(hostCalls.includes("worker-pool.pullBundleClose"), "measured-head refusal closes the opened pull session");
  snapshot = { ok: true, hasBundle: true, headSha: anchor };
  assert.equal(reason(await pull(rev("none"))), "commit-forbidden");
  // a failed bundle with a measured head off the anchor: none → forbidden, docs-only → unverifiable
  for (const errorCode of ["bundle-too-large", "pull-bundle-create-failed"]) {
    snapshot = { ok: false, hasBundle: false, headSha: moved, errorCode };
    assert.equal(reason(await pull(rev("none"))), "commit-forbidden");
    assert.equal(reason(await pull(rev("docs-only"))), "unverifiable");
  }
  // on the anchor without a bundle — pass, nothing promoted
  snapshot = { ok: true, hasBundle: false, headSha: anchor };
  const okRes = await pull(rev("none"));
  assert.ok(okRes.ok);
  assert.equal(okRes.ok && okRes.promotedBranch, null);
  assert.equal(store.getRemoteEpoch("TST-7")?.last_pulled_sha ?? null, null);
  // A checkpoint was recorded before the final pull. Recheck all its
  // commits even though there is no new bundle in the final snapshot.
  const outside = commit(work, { "src/change.ts": "export const example = 1;\n" });
  const promotedBranch = "bb/round/test-checkpoint";
  g(work, ["update-ref", `refs/heads/${promotedBranch}`, outside]);
  db.prepare("UPDATE task_remote_epochs SET last_pulled_sha = ?, promoted_branch = ? WHERE task_key = ?")
    .run(outside, promotedBranch, "TST-7");
  snapshot = { ok: true, hasBundle: false, headSha: outside };
  assert.equal(reason(await pull(rev("docs-only"))), "outside-allowed");
  assert.equal(store.get(row.id)?.result_sha, null);
  assert.equal(store.getRemoteEpoch("TST-7")?.last_pulled_sha, outside);
  db.close();
});


/** PLUG-540 (CR10): process-group timeout behavior — both event orderings. */
async function pulseTimeoutCase(leaderWaits: boolean) {
  const tmp = makeTempDir("role-gate-timeout");
  const pulse = join(tmp, "pulse.txt");
  const script = `( while :; do echo x >> "$1"; sleep 0.1; done ) & echo $! >&2; ${leaderWaits ? "wait" : "exit 0"}`;
  const runner = createGateGitRunner({ timeoutMs: 300, command: "sh" });
  const started = Date.now();
  const result = await runner(["-c", script, "sh", pulse], { env: fixtureEnv() });
  const elapsed = Date.now() - started;
  assert.equal(result.timedOut, true);
  assert.equal(result.status, null);
  assert.ok(elapsed < 3_000, `timeout answer took ${elapsed} ms`);
  const pidText = result.stderr.match(/^\s*(\d+)/m)?.[1];
  assert.ok(pidText, `no child pid in stderr: ${result.stderr}`);
  const pid = Number(pidText);
  await new Promise((r) => setTimeout(r, 500));
  const first = existsSync(pulse) ? statSync(pulse).size : 0;
  await new Promise((r) => setTimeout(r, 1_000));
  const second = existsSync(pulse) ? statSync(pulse).size : 0;
  assert.equal(second, first, "the background transport child kept writing after the timeout");
  if (process.platform !== "linux") return;
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const [state] = stat.slice(stat.lastIndexOf(")") + 2).split(" ", 1);
  assert.equal(state, "Z", `pid ${pid} is still a live non-zombie process`);
}

test("PLUG-540 (CR10) leader exit before close still times out and kills the process group", { skip: process.platform === "win32" }, async () => {
  await pulseTimeoutCase(false);
});

test("PLUG-540 (CR10) live leader times out once and kills the process group", { skip: process.platform === "win32" }, async () => {
  await pulseTimeoutCase(true);
});

test("PLUG-540 (CR10) a normal close keeps the pre-timeout result shape", async () => {
  const runner = createGateGitRunner({ timeoutMs: 5_000, command: "sh" });
  const result = await runner(["-c", "echo out; echo err >&2; exit 3"], { env: fixtureEnv() });
  assert.equal(result.status, 3);
  assert.notEqual(result.timedOut, true);
  assert.equal(result.stdout.toString("utf8"), "out\n");
  assert.equal(result.stderr, "err\n");
});
