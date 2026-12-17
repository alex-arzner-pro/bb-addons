/** PLUG-540 (CR8) — the full `bb orchestrator role` command surface. */
import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import { runRoleCli, type RoleCliDeps } from "../src/role-cli.js";
import { OrchestratorError } from "../src/errors.js";
import { makeTempDir } from "./helpers/temp.js";

function makeStore() {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  return { db, store: new DelegationStore(db) };
}

function depsFor(store: DelegationStore, over: Partial<RoleCliDeps> = {}): RoleCliDeps {
  return {
    store,
    runRoleSet: async (input) => ({ threadId: input.threadId, role: input.role, previous: null }),
    loadPolicy: () => null,
    policyForProject: () => null,
    knownProjectIds: () => [],
    defaultRoles: () => ({ global: null, projects: {} }),
    ...over,
  };
}

async function cli(args: string[], deps: RoleCliDeps, cwd: string) {
  return runRoleCli(args, { cwd }, deps);
}

test("PLUG-540 (CR8) presets, install idempotence, list, show and doc", async () => {
  const { store } = makeStore();
  const deps = depsFor(store);
  const cwd = makeTempDir("role-cli-main");
  const presets = (await cli(["presets"], deps, cwd)).data as { presets: Array<{ id: string; contentSha256: string; installed: boolean }> };
  assert.equal(presets.presets.length, 8);
  assert.ok(presets.presets.every((p) => p.contentSha256 && p.installed === false));

  const first = (await cli(["install", "--preset", "security-auditor"], deps, cwd)).data as { installed: Array<{ revId: number; reused: boolean }> };
  assert.deepEqual(first.installed.map((x) => x.reused), [false]);
  const second = (await cli(["install", "--preset", "security-auditor"], deps, cwd)).data as { installed: Array<{ revId: number; reused: boolean }> };
  assert.deepEqual(second.installed.map((x) => x.reused), [true]);
  assert.equal(second.installed[0]!.revId, first.installed[0]!.revId);

  const list = (await cli(["list"], deps, cwd)).data as { packs: Array<{ id: string; active: boolean; effective: boolean }> };
  assert.deepEqual(list.packs.map((p) => [p.id, p.active, p.effective]), [["security-auditor", true, true]]);
  const show = (await cli(["show", "security-auditor"], deps, cwd)).data as { packId: string; extends: string; body: string; docPaths: string[] };
  assert.equal(show.packId, "security-auditor");
  assert.equal(show.extends, "auditor");
  assert.ok(show.body.includes("security auditor"));
  assert.deepEqual(show.docPaths, ["references/security-checklist.md"]);
  const doc = (await cli(["doc", "references/security-checklist.md", "--rev", String(first.installed[0]!.revId)], deps, cwd)).data as { path: string; content: string };
  assert.equal(doc.path, "references/security-checklist.md");
  assert.ok(doc.content.includes("Secrets"));
  const docs = (await cli(["doc", "--rev", String(first.installed[0]!.revId)], deps, cwd)).data as { files: string[] };
  assert.deepEqual(docs.files, ["references/security-checklist.md"]);
});

test("PLUG-540 (CR8) validate, new, export and deterministic export validation", async () => {
  const { store } = makeStore();
  const deps = depsFor(store);
  const cwd = makeTempDir("role-cli-files");
  await cli(["install", "--preset", "qa-tester"], deps, cwd);
  const valid = (await cli(["validate", join(process.cwd(), "role-presets", "qa-tester")], deps, cwd)).data as { packId: string; contentSha256: string };
  assert.equal(valid.packId, "qa-tester");
  assert.match(valid.contentSha256, /^[0-9a-f]{64}$/);

  const created = (await cli(["new", "pack-one", "--from", "executor"], deps, cwd)).data as { dir: string; packId: string };
  assert.equal(created.packId, "pack-one");
  const newValid = (await cli(["validate", created.dir], deps, cwd)).data as { packId: string };
  assert.equal(newValid.packId, "pack-one");
  await assert.rejects(
    cli(["new", "pack-one", "--from", "executor"], deps, cwd),
    (e) => e instanceof OrchestratorError && e.code === "invalid-arguments",
  );
  await assert.rejects(
    cli(["new", "executor", "--from", "executor"], deps, cwd),
    (e) => e instanceof OrchestratorError && e.code === "reserved-role-id",
  );

  const outDir = makeTempDir("role-cli-export");
  const exported = (await cli(["export", "qa-tester", "--dir", outDir], deps, cwd)).data as { dir: string; files: string[] };
  assert.deepEqual(exported.files, ["references/qa-edge-cases.md", "templates/bug-report.md"]);
  const revalid = (await cli(["validate", exported.dir], deps, cwd)).data as { packId: string; allowedPaths?: string[] };
  assert.equal(revalid.packId, "qa-tester");
  const roleText = readFileSync(join(exported.dir, "ROLE.md"), "utf8");
  assert.ok(roleText.startsWith("---\n"));
  assert.ok(readFileSync(join(exported.dir, "references/qa-edge-cases.md"), "utf8").includes("edge-case"));
  await assert.rejects(
    cli(["export", "qa-tester", "--dir", outDir], deps, cwd),
    (e) => e instanceof OrchestratorError && e.code === "invalid-arguments",
  );
  const linkDir = makeTempDir("role-cli-export-link");
  symlinkSync(outDir, join(linkDir, "link"));
  await assert.rejects(
    cli(["export", "qa-tester", "--dir", join(linkDir, "link")], deps, cwd),
    (e) => e instanceof OrchestratorError && e.code === "invalid-arguments",
  );
});

test("PLUG-540 (CR8) owner and mutation permissions", async () => {
  const { store } = makeStore();
  const deps = depsFor(store);
  const cwd = makeTempDir("role-cli-owner");
  await assert.rejects(
    runRoleCli(["install", "--preset", "security-auditor"], { cwd, threadId: "thr_agent" }, deps),
    (e) => e instanceof OrchestratorError && e.code === "permission-denied",
  );
  await assert.rejects(
    runRoleCli(["new", "pack-two", "--from", "executor", "--install"], { cwd, threadId: "thr_agent" }, deps),
    (e) => e instanceof OrchestratorError && e.code === "permission-denied",
  );
  await assert.rejects(
    runRoleCli(["remove", "security-auditor"], { cwd, threadId: "thr_agent" }, deps),
    (e) => e instanceof OrchestratorError && e.code === "permission-denied",
  );
});

test("PLUG-540 (CR8) owner set binds an active pack and none keeps the legacy path", async () => {
  const { store } = makeStore();
  let legacyCalls = 0;
  const deps = depsFor(store, {
    runRoleSet: async (input) => {
      legacyCalls++;
      return { threadId: input.threadId, role: input.role, previous: "executor" };
    },
    getThread: async () => ({ projectId: null, parentThreadId: null }),
  });
  const cwd = makeTempDir("role-cli-set");
  await cli(["install", "--preset", "security-auditor"], deps, cwd);
  const set = (await cli(["set", "thr_target", "pack:security-auditor"], deps, cwd)).data as { threadId: string; role: string };
  assert.equal(set.role, "auditor");
  const row = store.threadRole("thr_target");
  assert.equal(row?.source, "owner");
  assert.equal(row?.role_pack, "security-auditor");
  assert.equal(typeof row?.role_pack_rev, "number");
  const none = (await cli(["set", "thr_target", "none"], deps, cwd)).data as { role: string; previous: string };
  assert.equal(none.role, "none");
  assert.equal(none.previous, "executor");
  assert.equal(legacyCalls, 1);
});

test("PLUG-540 (CR8) invalid validate writes nothing and remove reports force outcome", async () => {
  const { store, db } = makeStore();
  const deps = depsFor(store);
  const cwd = makeTempDir("role-cli-invalid");
  const bad = join(cwd, "badpack");
  mkdirSync(bad, { recursive: true });
  writeFileSync(join(bad, "ROLE.md"), "---\n{id: badpack, extends: executor, git: paths, allowedPaths: ['*.ts']}\n---\nbody\n");
  const revsBefore = db.prepare("SELECT COUNT(*) AS n FROM role_pack_revisions").get() as { n: number };
  await assert.rejects(
    cli(["validate", bad], deps, cwd),
    (e) => e instanceof OrchestratorError && e.code === "role-pack-invalid" && Array.isArray(e.details?.issues),
  );
  const revsAfter = db.prepare("SELECT COUNT(*) AS n FROM role_pack_revisions").get() as { n: number };
  assert.equal(revsAfter.n, revsBefore.n);

  await cli(["install", "--preset", "security-auditor"], deps, cwd);
  const removed = (await cli(["remove", "security-auditor", "--force"], deps, cwd)).data as { active: boolean; refs: unknown[] };
  assert.equal(removed.active, false);
  assert.deepEqual(removed.refs, []);
  const list = (await cli(["list"], deps, cwd)).data as { packs: Array<{ active: boolean }> };
  assert.equal(list.packs[0]!.active, false);
});
