/**
 * PLUG-539 — custom role packs, wave 1 (custom-roles r1.0 §1–§9):
 * validator/compiler (CR1), archetype and anti-nesting (CR2),
 * immutability and role materials (CR3), selection, binding and
 * fallback (CR4). Synthetic ids only.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { makePluginAgentConfigurationContext } from "@get-bb/plugin-sdk/testing";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import {
  compileRolePackFiles,
  composeRolePackInstructions,
  computeRolePackContentSha256,
  deactivateRolePack,
  installRolePackRevision,
  listResolvedRolePacks,
  RESERVED_ROLE_IDS,
  resolveRolePack,
  ROLE_DOC_TOOL,
  ROLE_PACK_ARCHETYPES,
  ROLE_PACK_GIT_MATRIX,
  ROLE_PACK_ID_RE,
  validateRolePackDir,
  type RolePackCompiled,
} from "../src/role-packs.js";
import {
  buildAgentConfiguration,
  effectiveRoleId,
  SKILL_COORDINATOR,
  SKILL_SETUP,
  type ExecutorProbes,
} from "../src/agent-config.js";
import { ROLE_INSTRUCTIONS_MAX, ROLES, WINDOW_ROLE_IDS, decideRoleBinding, type RoleDecisionProbes } from "../src/roles.js";
import { createT, T_RU } from "../src/i18n/index.js";
import { pendingRoleRpc, roleDocForThread, threadRoleRpc } from "../server.js";
import { makeTempDir } from "./helpers/temp.js";

const enc = (s: string) => new TextEncoder().encode(s);

function roleMd(fm: Record<string, unknown>, body = "Pack body line."): string {
  return `---\n${JSON.stringify(fm)}\n---\n${body}\n`;
}

function packFiles(
  fm: Record<string, unknown>,
  extra: Record<string, string | Uint8Array> = {},
  body?: string,
): Map<string, Uint8Array> {
  const m = new Map<string, Uint8Array>();
  m.set("ROLE.md", enc(roleMd(fm, body)));
  for (const [k, v] of Object.entries(extra)) m.set(k, typeof v === "string" ? enc(v) : v);
  return m;
}

const baseFm = (over: Record<string, unknown> = {}) => ({
  id: "pack-one",
  name: "Pack one",
  description: "A synthetic pack",
  extends: "executor",
  ...over,
});

function compileOk(files: Map<string, Uint8Array>, scope = "*"): RolePackCompiled {
  const res = compileRolePackFiles(files, { scope });
  assert.ok(res.ok, `compile failed: ${JSON.stringify(!res.ok && res.issues)}`);
  return res.compiled;
}

function compileCodes(files: Map<string, Uint8Array>, scope = "*"): string[] {
  const res = compileRolePackFiles(files, { scope });
  return res.ok ? [] : res.issues.map((i) => i.code);
}

function makeStore() {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  return { db, store: new DelegationStore(db) };
}

function install(
  store: DelegationStore,
  fm: Record<string, unknown>,
  scope = "*",
  extra: Record<string, string> = {},
  body?: string,
) {
  const compiled = compileOk(packFiles(fm, extra, body), scope);
  return installRolePackRevision(store, compiled, { scope, sourceKind: "test" });
}

function probesFor(store: DelegationStore): ExecutorProbes {
  return {
    delegationByThreadId: (id) => store.byThreadId(id),
    hasFreshDispatching: () => false,
    roleByThreadId: (id) => store.threadRole(id)?.role,
    writeRole: (id, role) => store.setThreadRole(id, role, "hook"),
    roleSourceByThreadId: (id) => store.threadRole(id)?.source,
    handoffInherited: (id) => store.handoffInherited(id),
    helperByThreadId: (id) => store.helperByThreadId(id),
    threadRolePack: (id) => store.threadRolePack(id),
    rolePackRevision: (rev) => store.rolePackRevision(rev),
  };
}

const SKILLS = { coordinator: SKILL_COORDINATOR, setup: SKILL_SETUP } as const;

function configFor(
  store: DelegationStore,
  threadId: string,
  opts: { parentThreadId?: string | null; inject?: boolean; policyOk?: boolean; projectId?: string } = {},
) {
  return buildAgentConfiguration(
    makePluginAgentConfigurationContext({
      thread: { id: threadId, parentThreadId: opts.parentThreadId ?? null, title: null },
      project: { id: opts.projectId ?? "proj_a" },
    } as never),
    {
      injectInstructions: opts.inject ?? true,
      instructionsText: "RULE",
      probes: probesFor(store),
      policyOk: opts.policyOk,
    },
  );
}

function insertDelegation(
  db: InstanceType<typeof Database>,
  store: DelegationStore,
  threadId: string,
  over: { level?: string; rolePack?: string | null; rolePackRev?: number | null; taskKey?: string } = {},
) {
  const row = store.insert({
    taskKey: over.taskKey ?? "TST-1",
    coordinatorThreadId: "thr_coord",
    projectId: "proj_a",
    level: over.level ?? "simple",
    route: "r",
    preset: "p",
    provider: "claude-code",
  });
  db.prepare(
    "UPDATE delegations SET thread_id = ?, status = 'running', role_pack = ?, role_pack_rev = ? WHERE id = ?",
  ).run(threadId, over.rolePack ?? null, over.rolePackRev ?? null, row.id);
  return store.get(row.id)!;
}

// ── CR1 ──────────────────────────────────────────────────────────────

test("PLUG-539 (CR1) reserved ids are refused with reserved-role-id", () => {
  const ids = RESERVED_ROLE_IDS.filter((id) => ROLE_PACK_ID_RE.test(id));
  assert.ok(ids.length >= 5);
  for (const id of ids) {
    assert.deepEqual(compileCodes(packFiles(baseFm({ id }))), ["reserved-role-id"], id);
  }
});

test("PLUG-539 (CR1) symlinks anywhere in a pack folder are refused by async lstat", async () => {
  const root = makeTempDir("orch-rp-symlink-");
  const real = join(root, "real");
  mkdirSync(join(real, "references"), { recursive: true });
  mkdirSync(join(real, "templates"), { recursive: true });
  writeFileSync(join(real, "ROLE.md"), roleMd(baseFm({ id: "real" })));
  writeFileSync(join(real, "references", "a.md"), "ref\n");
  const ok = await validateRolePackDir(real, "*");
  assert.ok(ok.ok, JSON.stringify(!ok.ok && ok.issues));

  // (1) the root itself
  const rootLink = join(root, "real-link");
  symlinkSync(real, rootLink);
  let res = await validateRolePackDir(rootLink, "*");
  assert.ok(!res.ok && res.issues.some((i) => i.code === "symlink-forbidden"), "root");

  const mk = (name: string) => {
    const d = join(root, name);
    mkdirSync(d, { recursive: true });
    return d;
  };
  // (2) ROLE.md
  const p2 = mk("p2");
  symlinkSync(join(real, "ROLE.md"), join(p2, "ROLE.md"));
  res = await validateRolePackDir(p2, "*");
  assert.ok(!res.ok && res.issues.some((i) => i.code === "symlink-forbidden"), "ROLE.md");
  // (3) references/ and (4) templates/
  for (const dir of ["references", "templates"]) {
    const p = mk(`p-${dir}`);
    writeFileSync(join(p, "ROLE.md"), roleMd(baseFm({ id: `p-${dir}` })));
    symlinkSync(join(real, dir), join(p, dir));
    res = await validateRolePackDir(p, "*");
    assert.ok(!res.ok && res.issues.some((i) => i.code === "symlink-forbidden"), dir);
  }
  // (5) a file inside references/
  const p5 = mk("p5");
  writeFileSync(join(p5, "ROLE.md"), roleMd(baseFm({ id: "p5" })));
  mkdirSync(join(p5, "references"));
  symlinkSync(join(real, "references", "a.md"), join(p5, "references", "b.md"));
  res = await validateRolePackDir(p5, "*");
  assert.ok(!res.ok && res.issues.some((i) => i.code === "symlink-forbidden"), "file");
});

test("PLUG-539 (CR1) a pack of 262145 bytes is role-pack-too-large", () => {
  const md = enc(roleMd(baseFm()));
  const filler = new Uint8Array(262_145 - md.length).fill(0x61);
  const files = new Map<string, Uint8Array>([["ROLE.md", md], ["references/big.md", filler]]);
  assert.deepEqual(compileCodes(files), ["role-pack-too-large"]);
});

test("PLUG-539 (CR1) role-pack-invalid: foreign tools, skills/output/pickable, 17th reference, unsafe glob, allowedPaths without paths, NUL", () => {
  const foreign = ROLES.orchestrator.tools.find((x) => !ROLES.executor.tools.includes(x))!;
  assert.ok(foreign);
  assert.deepEqual(compileCodes(packFiles(baseFm({ tools: [foreign] }))), ["role-pack-invalid"]);
  for (const key of ["skills", "output", "pickable"]) {
    assert.deepEqual(compileCodes(packFiles(baseFm({ [key]: [] }))), ["role-pack-invalid"], key);
  }
  const refs: Record<string, string> = {};
  for (let i = 0; i < 17; i++) refs[`references/r${String(i).padStart(2, "0")}.md`] = "x\n";
  assert.ok(compileCodes(packFiles(baseFm(), refs)).includes("role-pack-invalid"));
  for (const glob of ["../x/**", "/abs/**", ".bb/orchestrator/roles/**", "**"]) {
    assert.ok(
      compileCodes(packFiles(baseFm({ git: "paths", allowedPaths: [glob] }))).includes("role-pack-invalid"),
      glob,
    );
  }
  assert.deepEqual(
    compileCodes(packFiles(baseFm({ git: "docs-only", allowedPaths: ["docs/**"] }))),
    ["role-pack-invalid"],
  );
  // NUL in ROLE.md and in a references/ file — no hash is computed.
  const nulRole = new Map<string, Uint8Array>([["ROLE.md", enc(roleMd(baseFm(), "a\u0000b"))]]);
  assert.deepEqual(compileCodes(nulRole), ["role-pack-invalid"]);
  const nulRef = packFiles(baseFm(), { "references/a.md": new Uint8Array([0x61, 0x00, 0x62]) });
  assert.deepEqual(compileCodes(nulRef), ["role-pack-invalid"]);
  // the valid control passes
  compileOk(packFiles(baseFm({ git: "paths", allowedPaths: ["src/**", "tests/*.ts"] })));
});

test("PLUG-539 (CR1) every disallowed archetype × git pair is role-pack-git-mode", () => {
  const modes = ["none", "docs-only", "paths", "worktree"] as const;
  let checked = 0;
  for (const ext of ROLE_PACK_ARCHETYPES) {
    for (const git of modes) {
      if (ROLE_PACK_GIT_MATRIX[ext].includes(git)) continue;
      const fm = baseFm({ extends: ext, git, ...(git === "paths" ? { allowedPaths: ["src/**"] } : {}) });
      assert.ok(compileCodes(packFiles(fm)).includes("role-pack-git-mode"), `${ext}/${git}`);
      checked++;
    }
  }
  assert.ok(checked >= 10);
});

test("PLUG-539 (CR1) worst-case L1 budget: too long in one language only fails, exactly 2500 passes", () => {
  const ext = "orchestrator";
  const overhead = (t: typeof T_RU) =>
    composeRolePackInstructions(
      { body_markdown: "x", extends: ext, doc_paths_json: "[]" },
      { t, approvalMode: "auto" },
    ).length - 1;
  const oRu = overhead(T_RU);
  const oEn = overhead(createT("en"));
  assert.notEqual(oRu, oEn);
  const fm = baseFm({ extends: ext, id: "budget-pack" });
  // fits exactly in the larger-overhead language → both pass
  const exact = 2500 - Math.max(oRu, oEn);
  const okRes = compileRolePackFiles(packFiles(fm, {}, "a".repeat(exact)), { scope: "*" });
  assert.ok(okRes.ok, JSON.stringify(!okRes.ok && okRes.issues));
  assert.equal(ROLE_INSTRUCTIONS_MAX, 2500);
  // one character more → too long only in that language
  const over = compileRolePackFiles(packFiles(fm, {}, "a".repeat(exact + 1)), { scope: "*" });
  assert.ok(!over.ok);
  const issues = over.issues.filter((i) => i.code === "role-pack-too-long");
  assert.equal(issues.length, 1);
  assert.match(issues[0]!.message, oRu > oEn ? /RU/ : /EN/);
});

test("PLUG-539 (CR1) content hash: length-prefixed framing, order-independent, equals the compiler's", () => {
  const glued = computeRolePackContentSha256([
    { path: "ROLE.md", bytes: enc("x") },
    { path: "references/a.md", bytes: enc("a\u0000references/b.md\u0000c") },
  ]);
  const split = computeRolePackContentSha256([
    { path: "ROLE.md", bytes: enc("x") },
    { path: "references/a.md", bytes: enc("a") },
    { path: "references/b.md", bytes: enc("c") },
  ]);
  assert.notEqual(glued, split);
  const files = packFiles(baseFm(), { "templates/t.md": "tpl\n", "references/z.md": "z\n", "references/a.md": "a\n" });
  const entries = [...files.entries()].map(([path, bytes]) => ({ path, bytes }));
  const h1 = computeRolePackContentSha256(entries);
  const h2 = computeRolePackContentSha256([...entries].reverse());
  assert.equal(h1, h2);
  // independent reference implementation of the framing
  const order = ["ROLE.md", "references/a.md", "references/z.md", "templates/t.md"];
  const h = createHash("sha256");
  h.update(Buffer.from("bb-role-pack/v1\n", "ascii"));
  const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  const u64 = (n: number) => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; };
  h.update(u32(order.length));
  for (const p of order) {
    const pb = Buffer.from(p, "utf8");
    const cb = files.get(p)!;
    h.update(u32(pb.length)); h.update(pb); h.update(u64(cb.length)); h.update(cb);
  }
  const reference = h.digest("hex");
  assert.equal(h1, reference);
  assert.equal(compileOk(files).contentSha256, reference);
});

test("PLUG-539 (CR1) reinstalling the same content reuses the revision", () => {
  const { db, store } = makeStore();
  const a = install(store, baseFm(), "*", { "references/a.md": "a\n" });
  const count = () => (db.prepare("SELECT COUNT(*) AS n FROM role_pack_revisions").get() as { n: number }).n;
  const files = () => (db.prepare("SELECT COUNT(*) AS n FROM role_pack_files").get() as { n: number }).n;
  const before = [count(), files()];
  const b = install(store, baseFm(), "*", { "references/a.md": "a\n" });
  assert.equal(a.reused, false);
  assert.equal(b.reused, true);
  assert.equal(b.revId, a.revId);
  assert.deepEqual([count(), files()], before);
});

test("PLUG-539 (CR1) the plugin sources never use fs.watch", () => {
  const root = new URL("..", import.meta.url).pathname;
  const scan = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const p = join(dir, name);
      if (name === "node_modules" || name === "dist" || name === "tests") return [];
      if (statSync(p).isDirectory()) return scan(p);
      return /\.(ts|tsx|mjs)$/.test(name) ? [p] : [];
    });
  for (const file of scan(root)) {
    assert.doesNotMatch(readFileSync(file, "utf8"), /\bfs\.watch\b|\bwatch\(\s*["'`]/, file);
  }
});

test("PLUG-539 (CR1) a thread with an active binding gets skills: [] for every archetype", () => {
  for (const ext of ROLE_PACK_ARCHETYPES) {
    const { store } = makeStore();
    const git = ROLE_PACK_GIT_MATRIX[ext][0];
    const { revId } = install(store, baseFm({ id: `p-${ext}`, extends: ext, git }), "*", { "references/a.md": "a\n" });
    store.setThreadRole("thr_root", ext, "owner", { packId: `p-${ext}`, rev: revId });
    for (const inject of ext === "orchestrator" ? [true, false] : [true]) {
      const cfg = configFor(store, "thr_root", { inject });
      assert.deepEqual(cfg.skills, [], `${ext} inject=${inject}`);
      assert.ok(cfg.tools.includes(ROLE_DOC_TOOL), ext);
    }
  }
  // root orchestrator pack under an invalid policy
  const { store } = makeStore();
  const { revId } = install(store, baseFm({ id: "coord-pack", extends: "orchestrator" }));
  store.setThreadRole("thr_root", "orchestrator", "owner", { packId: "coord-pack", rev: revId });
  assert.deepEqual(configFor(store, "thr_root", { policyOk: false }), { tools: [], skills: [] });
  // built-in threads keep their skills
  const plain = makeStore().store;
  plain.setThreadRole("thr_root", "orchestrator", "owner");
  assert.deepEqual(configFor(plain, "thr_root").skills, [SKILLS.coordinator, SKILLS.setup]);
  assert.deepEqual(configFor(plain, "thr_root", { policyOk: false }).skills, [SKILLS.setup]);
});

// ── CR2 ──────────────────────────────────────────────────────────────

test("PLUG-539 (CR2) thread_roles.role stays a built-in id; orchestrator packs are global-only and never shadowed", () => {
  const { store } = makeStore();
  const res = compileRolePackFiles(packFiles(baseFm({ id: "coord", extends: "orchestrator" })), { scope: "proj_a" });
  assert.ok(!res.ok && res.issues.some((i) => i.code === "role-pack-scope"));
  const { revId } = install(store, baseFm({ id: "coord", extends: "orchestrator" }));
  assert.throws(
    () => install(store, baseFm({ id: "coord", extends: "executor" }), "proj_a"),
    (e: { code?: string }) => e.code === "role-pack-scope",
  );
  assert.equal(resolveRolePack(store, "pack:coord", "proj_a")?.scope, "*");
  store.setThreadRole("thr_root", "orchestrator", "owner", { packId: "coord", rev: revId });
  assert.equal(store.threadRole("thr_root")?.role, "orchestrator");
  assert.equal(store.threadRole("thr_root")?.role_pack, "coord");
});

test("PLUG-539 (CR2) setThreadRole refuses the coordinator archetype on parented, delegated and helper threads; a delegate source alone passes", async () => {
  const { db, store } = makeStore();
  install(store, baseFm({ id: "coord", extends: "orchestrator" }));
  install(store, baseFm({ id: "exec-pack" }));
  const parents = new Map<string, string | null>([
    ["thr_child", "thr_parent"],
    ["thr_deleg", null],
    ["thr_helper", null],
    ["thr_dsrc", null],
    ["thr_root", null],
  ]);
  const rpc = threadRoleRpc(store, {
    getThread: async (id) => ({ parentThreadId: parents.get(id) ?? null, projectId: "proj_a" }),
  });
  insertDelegation(db, store, "thr_deleg");
  store.setThreadRole("thr_helper", "helper", "delegate");
  store.setThreadRole("thr_dsrc", "executor", "delegate");
  for (const id of ["thr_child", "thr_deleg", "thr_helper"]) {
    for (const role of ["orchestrator", "pack:coord"]) {
      await assert.rejects(rpc.setThreadRole({ threadId: id, role }), (e: { code?: string }) => e.code === "role-not-allowed", `${id} ${role}`);
    }
  }
  // §9 п.7: `source = "delegate"` itself is not part of anti-nesting —
  // a root row written by worktree-create or role-set-none may coordinate.
  assert.deepEqual(await rpc.setThreadRole({ threadId: "thr_dsrc", role: "orchestrator" }), { ok: true });
  await assert.rejects(
    rpc.setThreadRole({ threadId: "thr_deleg", role: "pack:exec-pack" }),
    (e: { code?: string }) => e.code === "role-not-allowed",
  );
  assert.deepEqual(await rpc.setThreadRole({ threadId: "thr_root", role: "pack:coord" }), { ok: true });
  assert.equal(store.threadRole("thr_root")?.role, "orchestrator");
});


test("PLUG-539 (CR2) a legacy orchestrator/delegate row is not lazily reset on configure or threadRole", () => {
  const { store } = makeStore();
  store.setThreadRole("thr_legacy", "orchestrator", "delegate");
  const roleId = effectiveRoleId(
    { threadId: "thr_legacy", parentThreadId: null, title: null, originPluginId: null, projectId: "proj_a" },
    probesFor(store),
  );
  assert.equal(roleId, "orchestrator");
  assert.equal(store.threadRole("thr_legacy")?.role, "orchestrator");
  const view = threadRoleRpc(store).threadRole({ threadId: "thr_legacy" });
  assert.equal(view.role, "orchestrator");
  assert.equal(view.base, "orchestrator");
});


test("PLUG-539 (CR2) setThreadRole orders helper/delegation refusals before DTO and uses thread_facts on DTO failure for non-coordinator packs", async () => {
  const { db, store } = makeStore();
  install(store, baseFm({ id: "exec-pack" }), "proj_a");
  install(store, baseFm({ id: "coord", extends: "orchestrator" }));
  let dtoReads = 0;
  const rpc = threadRoleRpc(store, {
    getThread: async () => {
      dtoReads++;
      throw new Error("dto unavailable");
    },
  });
  store.setThreadRole("thr_helper", "helper", "delegate");
  await assert.rejects(
    rpc.setThreadRole({ threadId: "thr_helper", role: "pack:missing" }),
    (e: { code?: string }) => e.code === "role-not-allowed",
  );
  insertDelegation(db, store, "thr_deleg");
  await assert.rejects(
    rpc.setThreadRole({ threadId: "thr_deleg", role: "pack:missing" }),
    (e: { code?: string }) => e.code === "role-not-allowed",
  );
  assert.equal(dtoReads, 0, "helper/delegated refusals do not read the DTO or resolve the pack");

  store.noteThreadSeen("thr_exec", 1, "proj_a", null);
  assert.deepEqual(await rpc.setThreadRole({ threadId: "thr_exec", role: "pack:exec-pack" }), { ok: true });
  assert.equal(store.threadRole("thr_exec")?.role, "executor");
  assert.equal(store.threadRole("thr_exec")?.role_pack, "exec-pack");

  store.noteThreadSeen("thr_coord_root", 1, "proj_a", null);
  await assert.rejects(
    rpc.setThreadRole({ threadId: "thr_coord_root", role: "pack:coord" }),
    (e: { code?: string }) => e.code === "role-not-allowed",
  );
});

test("PLUG-539 (CR2) side chats: a parented child gets executor without binding, a root side chat inherits role and binding", () => {
  const { store } = makeStore();
  const { revId } = install(store, baseFm({ id: "coord", extends: "orchestrator" }));
  store.setThreadRole("thr_src", "orchestrator", "owner", { packId: "coord", rev: revId });
  store.setThreadRole("thr_src2", "orchestrator", "owner");
  const probes: RoleDecisionProbes = {
    threadRole: (id) => store.threadRole(id),
    pendingRole: (p) => store.pendingRole(p),
    activeDelegationByTaskKey: (k) => store.activeByTaskKey(k),
    rolePackRevision: (r) => store.rolePackRevision(r),
  };
  const base = {
    status: "pending" as const, originPluginId: null, title: null, attempt: "start-turn" as const,
    origin: "app" as const, projectId: "proj_a",
  };
  for (const src of ["thr_src", "thr_src2"]) {
    const child = decideRoleBinding({ ...base, threadId: `c-${src}`, sourceThreadId: src, parentThreadId: src }, probes);
    assert.deepEqual(child, { role: "executor", pack: null }, src);
  }
  const root = decideRoleBinding({ ...base, threadId: "thr_side", sourceThreadId: "thr_src", parentThreadId: null }, probes);
  assert.deepEqual(root, { role: "orchestrator", pack: { packId: "coord", rev: revId } });
});

test("PLUG-539 (CR2) read side: a parented orchestrator row with a binding reads as none; threadRole reports none", () => {
  const { store } = makeStore();
  const { revId } = install(store, baseFm({ id: "coord", extends: "orchestrator" }));
  store.noteThreadSeen("thr_child", 1, "proj_a", "thr_parent");
  store.setThreadRole("thr_child", "orchestrator", "owner", { packId: "coord", rev: revId });
  const cfg = configFor(store, "thr_child", { parentThreadId: "thr_parent" });
  assert.deepEqual(cfg, { tools: [], skills: [] });
  assert.equal(store.threadRole("thr_child")?.role, "none");
  assert.equal(store.threadRole("thr_child")?.role_pack ?? null, null);
  store.setThreadRole("thr_child", "orchestrator", "owner", { packId: "coord", rev: revId });
  const view = threadRoleRpc(store).threadRole({ threadId: "thr_child" });
  assert.equal(view.role, "none");
  assert.equal(view.rolePackRev ?? null, null);
  // the old foreign-plugin reset still works
  const other = makeStore().store;
  other.setThreadRole("thr_f", "orchestrator", "owner");
  const roleId = effectiveRoleId(
    { threadId: "thr_f", parentThreadId: null, title: null, originPluginId: "foreign-plugin", projectId: "proj_a" },
    probesFor(other),
  );
  assert.equal(roleId, "none");
});

// ── CR3 ──────────────────────────────────────────────────────────────

test("PLUG-539 (CR3) a pinned revision keeps its instructions after a new revision; new threads get the new one", () => {
  const { store } = makeStore();
  const r1 = install(store, baseFm(), "*", { "references/a.md": "a\n" }, "First body.");
  store.setThreadRole("thr_old", "executor", "owner", { packId: "pack-one", rev: r1.revId });
  const before = configFor(store, "thr_old").instructions;
  const r2 = install(store, baseFm(), "*", { "references/a.md": "a\n" }, "Second body.");
  assert.notEqual(r2.revId, r1.revId);
  assert.equal(configFor(store, "thr_old").instructions, before);
  assert.match(before ?? "", /First body\./);
  assert.equal(resolveRolePack(store, "pack:pack-one", "proj_a")?.revId, r2.revId);
});

test("PLUG-539 (CR3) orchestrator_role_doc: list, exact content, refusals, no binding, no absolute paths", async () => {
  const { store } = makeStore();
  const root = makeTempDir("orch-rp-doc-");
  const dir = join(root, "doc-pack");
  mkdirSync(join(dir, "references"), { recursive: true });
  writeFileSync(join(dir, "ROLE.md"), roleMd(baseFm({ id: "doc-pack" })));
  writeFileSync(join(dir, "references", "guide.md"), "Guide text\n");
  const compiled = await validateRolePackDir(dir, "*");
  assert.ok(compiled.ok);
  const { revId } = installRolePackRevision(store, compiled.compiled, { scope: "*", sourceKind: "test" });
  store.setThreadRole("thr_doc", "executor", "owner", { packId: "doc-pack", rev: revId });
  assert.deepEqual(roleDocForThread(store, "thr_doc", undefined), { ok: true, files: ["references/guide.md"] });
  assert.deepEqual(roleDocForThread(store, "thr_doc", "references/guide.md"), {
    ok: true, path: "references/guide.md", content: "Guide text\n",
  });
  for (const bad of ["../ROLE.md", join(dir, "references", "guide.md"), "References/Guide.md"]) {
    assert.throws(() => roleDocForThread(store, "thr_doc", bad), (e: { code?: string }) => e.code === "role-doc-not-found", bad);
  }
  store.setThreadRole("thr_plain", "executor", "owner");
  assert.throws(() => roleDocForThread(store, "thr_plain", undefined), (e: { code?: string }) => e.code === "role-doc-unavailable");
  const text = configFor(store, "thr_doc").instructions ?? "";
  assert.ok(!text.includes(root), "no fixture path in instructions");
});

// ── CR4 ──────────────────────────────────────────────────────────────

test("PLUG-539 (CR4) availableRoles: built-ins in order, active packs only, project overrides global", () => {
  const { store } = makeStore();
  install(store, baseFm({ id: "foo", name: "Global foo" }));
  install(store, baseFm({ id: "foo", name: "Project foo" }), "proj_a");
  install(store, baseFm({ id: "bar", name: "Bar" }));
  install(store, baseFm({ id: "gone", name: "Gone" }));
  deactivateRolePack(store, "*", "gone");
  const { roles } = threadRoleRpc(store).availableRoles({ projectId: "proj_a" });
  assert.deepEqual(roles.slice(0, WINDOW_ROLE_IDS.length).map((r) => r.token), [...WINDOW_ROLE_IDS]);
  const packs = roles.filter((r) => r.kind === "pack");
  assert.deepEqual(packs.map((r) => r.token), ["pack:bar", "pack:foo"]);
  assert.equal(packs.find((r) => r.token === "pack:foo")?.name, "Project foo");
  assert.equal(new Set(roles.map((r) => r.token)).size, roles.length);
});

test("PLUG-539 (CR4) a deactivated or shadowed pinned pack: unique tokens, inactive flags", () => {
  const { store } = makeStore();
  const g = install(store, baseFm({ id: "foo", name: "Global foo" }));
  store.noteThreadSeen("thr_a", 1, "proj_a", null);
  store.setThreadRole("thr_a", "executor", "owner", { packId: "foo", rev: g.revId });
  // shadowed by an active project pack
  install(store, baseFm({ id: "foo", name: "Project foo" }), "proj_a");
  const rpc = threadRoleRpc(store);
  let roles = rpc.availableRoles({ threadId: "thr_a" }).roles;
  const foo = roles.filter((r) => r.token === "pack:foo");
  assert.equal(foo.length, 1);
  assert.equal(foo[0]!.pinned, undefined);
  assert.notEqual(foo[0]!.disabled, true);
  let view = rpc.threadRole({ threadId: "thr_a" });
  assert.equal(view.role, "pack:foo");
  assert.equal(view.base, "executor");
  assert.equal(view.rolePackActive, false);
  assert.equal(view.rolePackName, "Global foo");
  // deactivated pinned pack: one extra disabled entry
  const { store: s2 } = makeStore();
  const r = install(s2, baseFm({ id: "solo", name: "Solo" }));
  s2.setThreadRole("thr_b", "executor", "owner", { packId: "solo", rev: r.revId });
  deactivateRolePack(s2, "*", "solo", { force: true });
  roles = threadRoleRpc(s2).availableRoles({ threadId: "thr_b" }).roles;
  const solo = roles.filter((x) => x.token === "pack:solo");
  assert.equal(solo.length, 1);
  assert.deepEqual(solo[0]!.pinned, { rev: r.revId, active: false });
  assert.equal(solo[0]!.disabled, true);
  view = threadRoleRpc(s2).threadRole({ threadId: "thr_b" });
  assert.equal(view.role, "pack:solo");
  assert.equal(view.rolePackActive, false);
  // the thread keeps getting its own revision
  assert.match(configFor(s2, "thr_b").instructions ?? "", /Pack body line\./);
});

test("PLUG-539 (CR4) strict writes and soft reads of pending roles", async () => {
  const { store } = makeStore();
  install(store, baseFm({ id: "foo" }));
  install(store, baseFm({ id: "off" }));
  deactivateRolePack(store, "*", "off");
  const pending = pendingRoleRpc(store, () => "executor");
  for (const role of ["pack:off", "pack:missing", "pack:INVALID"]) {
    assert.throws(() => pending.setPendingRole({ projectId: "proj_a", role }), (e: { code?: string }) => e.code === "role-pack-not-found");
    await assert.rejects(
      threadRoleRpc(store).setThreadRole({ threadId: "thr_x", role }),
      (e: { code?: string }) => e.code === "role-pack-not-found",
    );
  }
  assert.equal(store.pendingRoleRow("proj_a"), undefined);
  assert.equal(store.threadRole("thr_x"), undefined);
  pending.setPendingRole({ projectId: "proj_a", role: "pack:foo" });
  assert.deepEqual(pending.pendingRole({ projectId: "proj_a" }), { role: "pack:foo", base: "executor" });
  deactivateRolePack(store, "*", "foo", { force: true });
  assert.deepEqual(pending.pendingRole({ projectId: "proj_a" }), { role: "executor" });
  const vanished = pendingRoleRpc(store, () => "pack:nope");
  assert.deepEqual(vanished.pendingRole({ projectId: "proj_b" }), { role: "executor" });
});

test("PLUG-539 (CR4) deactivation: every reference kind blocks without force; force keeps pinned issuance", () => {
  const setup = () => {
    const { db, store } = makeStore();
    const r = install(store, baseFm({ id: "foo" }));
    return { db, store, rev: r.revId };
  };
  const inUse = (fn: () => unknown) =>
    assert.throws(fn, (e: { code?: string }) => e.code === "role-pack-in-use");
  {
    const { db, store, rev } = setup();
    insertDelegation(db, store, "thr_d", { rolePack: "foo", rolePackRev: rev });
    inUse(() => deactivateRolePack(store, "*", "foo"));
  }
  {
    const { store } = setup();
    store.setPendingRole("proj_a", "executor", "foo");
    inUse(() => deactivateRolePack(store, "*", "foo"));
  }
  {
    const { store } = setup();
    inUse(() => deactivateRolePack(store, "*", "foo", { defaultRoles: { global: "pack:foo" } }));
  }
  {
    const { store, rev } = setup();
    store.setThreadRole("thr_t", "executor", "owner", { packId: "foo", rev });
    inUse(() => deactivateRolePack(store, "*", "foo"));
    assert.deepEqual(deactivateRolePack(store, "*", "foo", { isThreadLive: () => false }).ok, true);
  }
  {
    const { store, rev } = setup();
    store.setThreadRole("thr_t", "executor", "owner", { packId: "foo", rev });
    const res = deactivateRolePack(store, "*", "foo", { force: true });
    assert.equal(res.ok, true);
    assert.equal(store.rolePackRow("*", "foo")?.active, 0);
    assert.match(configFor(store, "thr_t").instructions ?? "", /Pack body line\./);
  }
});

test("PLUG-539 (CR4) a missing revision falls back to the built-in role; pending/default pack tokens bind the active revision", () => {
  const { db, store } = makeStore();
  const r = install(store, baseFm({ id: "foo" }));
  store.setThreadRole("thr_m", "executor", "owner", { packId: "foo", rev: r.revId + 100 });
  const cfg = configFor(store, "thr_m");
  assert.deepEqual(cfg.tools, [...ROLES.executor.tools]);
  assert.equal(cfg.instructions, ROLES.executor.instructions);
  const probes: RoleDecisionProbes = {
    threadRole: (id) => store.threadRole(id),
    pendingRole: (p) => store.pendingRole(p),
    pendingRoleRow: (p) => store.pendingRoleRow(p),
    activeDelegationByTaskKey: (k) => store.activeByTaskKey(k),
    rolePackRevision: (x) => store.rolePackRevision(x),
    resolveRolePack: (tok, p) => resolveRolePack(store, tok, p),
    defaultRole: () => "pack:foo",
  };
  const base = {
    status: "pending" as const, originPluginId: null, title: null, attempt: "start-turn" as const,
    origin: "app" as const, projectId: "proj_a", sourceThreadId: null, parentThreadId: null,
  };
  assert.deepEqual(decideRoleBinding({ ...base, threadId: "thr_n1" }, probes), {
    role: "executor", pack: { packId: "foo", rev: r.revId },
  });
  store.setPendingRole("proj_a", "executor", "foo");
  assert.deepEqual(decideRoleBinding({ ...base, threadId: "thr_n2" }, probes), {
    role: "executor", pack: { packId: "foo", rev: r.revId },
  });
  const gone = { ...probes, pendingRoleRow: () => undefined, defaultRole: () => "pack:nope" as const };
  assert.deepEqual(decideRoleBinding({ ...base, threadId: "thr_n3" }, gone as RoleDecisionProbes), {
    role: "executor", pack: null,
  });
  assert.equal(listResolvedRolePacks(store, "proj_a").length, 1);
  void db;
});

test("PLUG-539 (CR4) RoleApprovalMenu source: list from availableRoles, token keys, current row by revision, inactive header, approval by base", () => {
  const app = readFileSync(new URL("../app.tsx", import.meta.url), "utf8");
  assert.match(app, /rpc\s*\.call\("availableRoles"/);
  assert.match(app, /key=\{entry\.token\}/);
  assert.match(app, /entry\.pinned\?\.rev === packView\.rev/);
  assert.match(app, /t\("app\.rolePackInactive"\)/);
  assert.match(app, /t\("app\.rolePackBadge"/);
  assert.match(app, /shouldShowApprovalMenu\(workGraphVal, base\)/);
  assert.match(app, /disabled=\{disabled\}/);
  assert.match(app, /\.catch\(reportError\)/);
  assert.match(app, /\.then\(\(\) => setRoleRefresh/);
});
