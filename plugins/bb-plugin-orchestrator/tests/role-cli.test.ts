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

import { access } from "node:fs/promises";
import { makeThreadResponse, createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createPlugin } from "../server.js";
import { parsePolicy } from "../src/policy.js";
import { ROLE_PRESETS_DIR } from "../src/role-packs.js";

test("PLUG-540 (CR8) owner role set rejects helper and release-auditor before touching the thread", async (t) => {
  const { store, db } = makeStore();
  const cwd = makeTempDir("role-cli-window-");
  const threadId = "role-target";
  const getThread = t.mock.fn(async () => makeThreadResponse({ id: threadId }));
  const deps = depsFor(store, { getThread });
  for (const role of ["helper", "release-auditor"]) {
    await assert.rejects(cli(["set", threadId, role], deps, cwd), { code: "role-not-allowed" });
  }
  assert.equal(getThread.mock.callCount(), 0);
  assert.equal(store.threadRole(threadId), undefined);
  const changed = await cli(["set", threadId, "executor"], deps, cwd);
  assert.match(changed.text!, /executor/);
  assert.equal(store.threadRole(threadId)?.role, "executor");
  db.close();
});

test("PLUG-540 (CR8) SDK archivedAt and deletedAt release a role pack while live and unreadable threads block it", async () => {
  const { store, db } = makeStore();
  const cwd = makeTempDir("role-cli-tombstones-");
  let thread = makeThreadResponse({ id: "pack-user", archivedAt: null, deletedAt: null });
  let failRead = false;
  const deps = depsFor(store, {
    getThread: async () => {
      if (failRead) throw new Error("SDK read failed");
      return thread;
    },
  });
  const pack = "security-auditor";
  for (const field of ["archivedAt", "deletedAt"] as const) {
    await cli(["install", "--preset", pack], deps, cwd);
    thread = makeThreadResponse({ id: "pack-user", archivedAt: null, deletedAt: null });
    await cli(["set", thread.id, `pack:${pack}`], deps, cwd);
    const remove = () => cli(["remove", pack], deps, cwd);
    await assert.rejects(remove, { code: "role-pack-in-use" });
    thread = { ...thread, [field]: 1 };
    failRead = true;
    await assert.rejects(remove, { code: "role-pack-in-use" });
    failRead = false;
    assert.equal((await remove()).data && store.rolePackRow("*", pack)?.active, 0);
  }
  db.close();
});

test("PLUG-540 (CR8) --install checks owner rights before creating directories", async () => {
  const { store, db } = makeStore();
  const cwd = makeTempDir("role-cli-owner-dir-");
  const args = ["new", "--install", "fixture-pack", "--from", "executor"];
  for (const [ctx, deps] of [
    [{ cwd, threadId: "agent-caller" }, depsFor(store)],
    [{ cwd }, depsFor(store, { envThreadId: "agent-caller" })],
  ] as const) {
    await assert.rejects(runRoleCli(args, ctx, deps), { code: "permission-denied" });
    await assert.rejects(access(join(cwd, "fixture-pack")), { code: "ENOENT" });
  }
  assert.deepEqual(store.rolePacksAll(), []);
  db.close();
});

test("PLUG-540 (CR8) Boolean flags keep the next positional argument", async () => {
  const { store, db } = makeStore();
  const cwd = makeTempDir("role-cli-booleans-");
  const deps = depsFor(store);
  const dir = join(ROLE_PRESETS_DIR, "qa-tester");
  const installed = await cli(["install", "--global", "--json", dir], deps, cwd);
  assert.deepEqual((installed.data as any).installed.map(({ id, scope }: any) => [id, scope]), [["qa-tester", "*"]]);
  assert.match(installed.text!, /qa-tester/);
  const removed = await cli(["remove", "--global", "--force", "qa-tester"], deps, cwd);
  assert.equal((removed.data as any).active, false);
  const scaffold = await cli(["new", "--install", "fixture-pack", "--from", "architect"], deps, cwd);
  assert.equal((scaffold.data as any).installed.id, "fixture-pack");
  db.close();
});

test("PLUG-540 (CR8) project shadowing, list visibility and refusal details for active references", async () => {
  const { store, db } = makeStore();
  const cwd = makeTempDir("role-cli-scopes-");
  const pack = "security-auditor";
  const project = "fixture-project";
  const policy = parsePolicy(JSON.stringify({
    version: 1,
    levels: { review: { chain: ["r"], role: "auditor", rolePack: pack } },
    routes: { r: { preset: "p", provider: "acp-opencode" } },
  })).policy;
  assert.ok(policy);
  const deps = depsFor(store, {
    loadPolicy: () => policy,
    defaultRoles: () => ({ global: `pack:${pack}` }),
    getThread: async () => makeThreadResponse({ id: "pack-user" }),
  });
  await cli(["install", "--preset", pack], deps, cwd);
  await cli(["set", "pack-user", `pack:${pack}`], deps, cwd);
  await cli(["install", "--preset", pack, "--project", project], deps, cwd);
  const list = async () => (await cli(["list", "--project", project], deps, cwd)).data as {
    packs: Array<{ scope: string; effective: boolean; active: boolean }>;
  };
  assert.deepEqual((await list()).packs.map(({ scope, effective, active }) => [scope, effective, active]).sort(),
    [["*", false, true], [project, true, true]]);
  const shown = (await cli(["show", pack, "--project", project], deps, cwd)).data as { scope: string };
  assert.equal(shown.scope, project);
  await assert.rejects(cli(["show", "unknown-pack"], deps, cwd), { code: "role-pack-not-found" });
  await assert.rejects(cli(["remove", "--global", pack], deps, cwd), (error) => {
    assert.ok(error instanceof OrchestratorError);
    assert.equal(error.code, "role-pack-in-use");
    const refs = error.details?.refs as Array<{ kind: string }>;
    assert.deepEqual(refs.map((ref) => ref.kind).sort(), ["default-role", "policy-level", "thread-role"]);
    return true;
  });
  await cli(["remove", "--force", "--project", project, pack], deps, cwd);
  const after = (await list()).packs;
  assert.equal(after.find((entry) => entry.scope === project)?.active, false);
  assert.equal(after.find((entry) => entry.scope === "*")?.effective, true);
  db.close();
});

test("PLUG-540 (CR8) all scaffold archetypes validate and doc uses the caller or an explicit revision", async () => {
  const { store, db } = makeStore();
  const cwd = makeTempDir("role-cli-scaffolds-");
  const deps = depsFor(store, { getThread: async () => makeThreadResponse({ id: "pack-user" }) });
  for (const role of ["orchestrator", "executor", "auditor", "researcher", "architect"]) {
    const id = `fixture-${role}`;
    const result = await cli(["new", id, "--from", role], deps, cwd);
    const valid = await cli(["validate", id], deps, cwd);
    assert.equal((valid.data as any).extends, role);
    assert.match(result.text!, new RegExp(id));
    assert.match(valid.text!, new RegExp(id));
  }
  await assert.rejects(runRoleCli(["validate", "fixture-executor"], {}, deps), { code: "invalid-arguments" });
  await assert.rejects(cli(["doc"], deps, cwd), { code: "invalid-arguments" });
  await cli(["install", "--preset", "security-auditor"], deps, cwd);
  await cli(["set", "pack-user", "pack:security-auditor"], deps, cwd);
  const path = "references/security-checklist.md";
  const rev = String(store.threadRole("pack-user")?.role_pack_rev);
  const context = { cwd, threadId: "pack-user" };
  assert.deepEqual(await runRoleCli(["doc", path], context, deps), await cli(["doc", path, "--rev", rev], deps, cwd));
  assert.deepEqual(await runRoleCli(["doc"], context, deps), await cli(["doc", "--rev", rev], deps, cwd));
  await assert.rejects(runRoleCli(["doc", "references/unknown.md"], context, deps), { code: "role-doc-not-found" });
  db.close();
});

test("PLUG-540 (CR8) registered role CLI renders text and JSON for every subcommand", async (t) => {
  const cwd = makeTempDir("role-cli-output-");
  const host = createFakePluginHost({
    pluginId: "orchestrator",
    dataDir: makeTempDir("role-cli-output-host-"),
    sdk: { threads: { get: async ({ threadId }) => makeThreadResponse({ id: threadId }) } },
  });
  const { store } = await createPlugin(host.bb, { bbCli: { run: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }) } });
  // The fake CLI is invoked outside a thread. Mask the outer runner's agent environment.
  const agentId = process.env.BB_THREAD_ID;
  delete process.env.BB_THREAD_ID;
  t.after(() => {
    if (agentId !== undefined) process.env.BB_THREAD_ID = agentId;
  });
  const pack = "qa-tester";
  for (const json of [false, true]) {
    const target = `fixture-${json ? "json" : "text"}`;
    const run = async (args: string[]) => {
      const result = await host.harness.runCli(["role", ...args, ...(json ? ["--json"] : [])], { cwd });
      assert.equal(result.exitCode, 0, result.stdout + result.stderr);
      assert.ok(result.stdout.trim());
      return json ? JSON.parse(result.stdout) : result.stdout;
    };
    await run(["presets"]);
    await run(["install", "--preset", pack]);
    await run(["list"]);
    await run(["show", pack]);
    await run(["new", target, "--from", "executor"]);
    await run(["validate", target]);
    await run(["export", pack, "--dir", makeTempDir("role-cli-output-export-")]);
    await run(["set", "pack-user", `pack:${pack}`]);
    await run(["doc", "--rev", String(store.threadRole("pack-user")?.role_pack_rev)]);
    await run(["remove", pack, "--force"]);
  }
  await host.harness.lifecycle.dispose();
});

test("PLUG-540 (CR8) an invalid preset in --all leaves the whole catalog uninstalled", async () => {
  const { store, db } = makeStore();
  const cwd = makeTempDir("role-cli-atomic-");
  const presetDir = join(cwd, "presets");
  const deps = depsFor(store, { presetDir });
  await cli(["new", "aa-valid", "--from", "executor", "--dir", presetDir], deps, cwd);
  const bad = join(presetDir, "zz-invalid");
  mkdirSync(bad, { recursive: true });
  writeFileSync(join(bad, "ROLE.md"), "---\nid: zz-invalid\nextends: invalid\n---\nBody.\n");
  await assert.rejects(cli(["install", "--preset", "--all", "--global"], deps, cwd), { code: "role-pack-invalid" });
  assert.deepEqual(store.rolePacksAll(), []);
  assert.deepEqual(db.prepare("SELECT * FROM role_pack_revisions").all(), []);
  db.close();
});

test("PLUG-540 (CR8) owner assignment persists a CLI event and respects delegated and child thread limits", async () => {
  const { store, db } = makeStore();
  const cwd = makeTempDir("role-cli-assignments-");
  const deps = depsFor(store, {
    getThread: async (id) => makeThreadResponse({ id, parentThreadId: id === "child" ? "parent" : null }),
  });
  await cli(["install", "--preset", "security-auditor"], deps, cwd);
  const worker = store.insert({
    taskKey: "PLUG-101", coordinatorThreadId: "parent", level: "high", route: "r", preset: "p", provider: "fixture",
  });
  store.setThreadInfo(worker.id, "worker");
  await assert.rejects(cli(["set", "worker", "pack:security-auditor"], deps, cwd), { code: "role-not-allowed" });
  await assert.rejects(cli(["set", "child", "orchestrator"], deps, cwd), { code: "role-not-allowed" });
  await assert.rejects(cli(["set", "target", "pack:nonexistent"], deps, cwd), { code: "role-pack-not-found" });
  await cli(["set", "target", "pack:security-auditor"], deps, cwd);
  const events = store.listEvents("role.manual");
  assert.equal(events.length, 1);
  const event = JSON.parse(events[0]!.payload);
  assert.equal(event.actor, "cli");
  assert.equal(store.threadRole("target")?.source, "owner");
  db.close();
});
