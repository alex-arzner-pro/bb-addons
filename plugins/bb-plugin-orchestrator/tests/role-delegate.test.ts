/**
 * PLUG-540 (CR6/CR7) — role-pack delegation planning, caller powers,
 * coordinator tool advertising, immutable pins and release-review accounting.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import {
  compileRolePackFiles,
  deactivateRolePack,
  installRolePackRevision,
  normalizeRolePackArg,
} from "../src/role-packs.js";
import {
  assertCallerMayDelegate,
  resolveDelegateRolePack,
  runDelegate,
  type DelegateDeps,
} from "../src/delegate.js";
import { buildDelegateToolSelection } from "../src/agent-config.js";
import { isReleaseReviewRow } from "../src/release.js";
import { parsePolicy } from "../src/policy.js";
import { OrchestratorError } from "../src/errors.js";
import { createT } from "../src/i18n/index.js";
import { createCmd } from "../src/cmd.js";
import type { BbCliResult } from "../src/bb-cli.js";
import { makeTempDir } from "./helpers/temp.js";

const enc = new TextEncoder();
const T_EN = createT("en");

function makeStore() {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  return { db, store: new DelegationStore(db) };
}

function installPack(
  store: DelegationStore,
  id: string,
  over: Record<string, unknown> = {},
  scope = "*",
) {
  const fm = {
    id,
    name: `Pack ${id}`,
    description: `Description ${id}`,
    extends: "auditor",
    git: "none",
    defaultLevel: "review",
    tools: [],
    ...over,
  };
  const files = new Map<string, Uint8Array>([
    ["ROLE.md", enc.encode(`---\n${JSON.stringify(fm)}\n---\nDo the ${id} review carefully.\n`)],
  ]);
  const compiled = compileRolePackFiles(files, { scope });
  assert.ok(compiled.ok, JSON.stringify(!compiled.ok && compiled.issues));
  return installRolePackRevision(store, compiled.compiled, { scope, sourceKind: "test" });
}

const POLICY_TEXT = JSON.stringify({
  version: 1,
  publicProjects: [],
  levels: {
    spec: { chain: ["r"] },
    high: { chain: ["r"] },
    review: { role: "auditor", chain: ["r"], rolePack: "inactive-auditor" },
    "review-medium": { role: "auditor", chain: ["r"], rolePack: "active-auditor" },
    architect: { role: "architect", chain: ["r"] },
    research: { role: "researcher", chain: ["r"] },
    "release-audit": { chain: ["r"], autoFallback: true },
  },
  routes: { r: { preset: "p", provider: "acp-devin" } },
});
const POLICY = parsePolicy(POLICY_TEXT, new Set(["p"])).policy!;

function codeOf(fn: () => unknown): string {
  try {
    fn();
    return "no-error";
  } catch (e) {
    return e instanceof OrchestratorError ? e.code : String(e);
  }
}

test("PLUG-540 (CR6 1,2) role-pack id normalization and refusal ordering", () => {
  assert.equal(normalizeRolePackArg("pack:qa-tester"), "qa-tester");
  assert.equal(normalizeRolePackArg("qa-tester"), "qa-tester");
  assert.equal(codeOf(() => normalizeRolePackArg("pack:executor")), "role-pack-not-found");
  assert.equal(codeOf(() => normalizeRolePackArg("pack:QA")), "role-pack-not-found");
  assert.equal(codeOf(() => normalizeRolePackArg("pack:..")), "role-pack-not-found");
  assert.equal(codeOf(() => normalizeRolePackArg("pack:.hidden")), "role-pack-not-found");
  assert.equal(codeOf(() => normalizeRolePackArg("pack:bad id")), "role-pack-not-found");
});

test("PLUG-540 (CR6 3–5) explicit role chooses its level before review remapping and enforces invariants", () => {
  const { store } = makeStore();
  const installed = installPack(store, "active-auditor");
  const resolve = (level: string | undefined) =>
    resolveDelegateRolePack({
      store,
      policy: POLICY,
      projectId: "*",
      role: "pack:active-auditor",
      level,
      reviewMap: (level) => ({ level: level === "review" ? "review-medium" : level }),
    });
  const noLevel = resolve(undefined);
  assert.equal(noLevel.pack!.revId, installed.revId);
  assert.equal(noLevel.packSource, "flag");
  assert.equal(noLevel.level, "review-medium");
    assert.equal(resolve("review").level, "review-medium");
  assert.equal(resolve("review-medium").level, "review-medium");

  assert.equal(codeOf(() => resolveDelegateRolePack({
    store, policy: POLICY, projectId: "*", role: "pack:active-auditor", level: "missing", reviewMap: (level) => ({ level })
  })), "unknown-level");
  assert.equal(codeOf(() => resolveDelegateRolePack({
    store, policy: POLICY, projectId: "*", role: "pack:active-auditor", level: "high", reviewMap: (level) => ({ level })
  })), "role-level-mismatch");
  assert.equal(codeOf(() => resolveDelegateRolePack({
    store, policy: POLICY, projectId: "*", role: "pack:active-auditor", level: "release-audit", reviewMap: (level) => ({ level })
  })), "role-level-mismatch");

  installPack(store, "coord-pack", { extends: "orchestrator", defaultLevel: "high" });
  assert.equal(codeOf(() => resolveDelegateRolePack({
    store, policy: POLICY, projectId: "*", role: "pack:coord-pack", level: "high", reviewMap: (level) => ({ level })
  })), "role-cannot-be-delegated");

  installPack(store, "exec-no-level", { extends: "executor", defaultLevel: "missing", git: "worktree" });
  const highOnly = parsePolicy(JSON.stringify({
    version: 1,
    levels: { review: { role: "auditor", chain: ["r"] }, "release-audit": { chain: ["r"], autoFallback: true } },
    routes: { r: { preset: "p", provider: "acp-devin" } },
  }), new Set(["p"])).policy!;
  assert.equal(codeOf(() => resolveDelegateRolePack({
    store, policy: highOnly, projectId: "*", role: "pack:exec-no-level", reviewMap: (level) => ({ level })
  })), "role-no-matching-level");
});

test("PLUG-540 (CR6 6) inactive policy pack loses to the remapped active pack; unremapped inactive pack refuses", () => {
  const { store } = makeStore();
  const inactive = installPack(store, "inactive-auditor");
  const active = installPack(store, "active-auditor");
  deactivateRolePack(store, "*", "inactive-auditor", {
    force: true,
    isThreadLive: () => false,
    defaultRoles: {},
    policyRolePacks: { global: {}, projects: {} },
  });
  assert.equal(inactive.revId > 0, true);
  const mapped = resolveDelegateRolePack({
    store, policy: POLICY, projectId: "*", level: "review",
    reviewMap: (level) => ({ level: level === "review" ? "review-medium" : level })
  });
  assert.equal(mapped.level, "review-medium");
  assert.equal(mapped.pack!.revId, active.revId);
  assert.equal(mapped.packSource, "policy");
  assert.equal(codeOf(() => resolveDelegateRolePack({
    store, policy: POLICY, projectId: "*", level: "review", reviewMap: (level) => ({ level })
  })), "role-pack-not-found");
});

test("PLUG-540 (CR6 8/11) pure caller-power check computes stale roles without writing thread_roles", () => {
  const { store, db } = makeStore();
  store.setThreadRole("thr_child", "orchestrator", "owner");
  let writes = 0;
  const probes = {
    delegationByThreadId: () => undefined,
    hasFreshDispatching: () => false,
    roleByThreadId: (id: string) => store.threadRole(id)?.role,
    writeRole: () => { writes++; },
    helperByThreadId: () => undefined,
    handoffInherited: () => false,
    threadRolePack: () => undefined,
    rolePackRevision: () => undefined,
  };
  assert.equal(codeOf(() => assertCallerMayDelegate({
    threadId: "thr_child",
    parentThreadId: "thr_parent",
    title: null,
    originPluginId: null,
    projectId: "proj_a",
  }, probes, T_EN)), "no-role");
  assert.equal(writes, 0);
  assert.equal(store.threadRole("thr_child")?.role, "orchestrator");
  const rows = db.prepare("SELECT COUNT(*) AS n FROM thread_roles").get() as { n: number };
  assert.equal(rows.n, 1);
});

test("PLUG-540 (CR6 9) coordinator delegate tool advertises packs in role enum without routing-rule cost", () => {
  const base = { type: "object", properties: { taskKey: { type: "string" }, level: { type: "string" } } };
  const advert = buildDelegateToolSelection({
    baseParameters: base,
    packs: [
      { packId: "qa-tester", name: "QA", extends: "executor", level: "high" },
      { packId: "security-auditor", name: "Security", extends: "auditor", level: "review" },
    ],
    moreCount: 2,
    t: T_EN,
  });
  assert.ok(advert);
  assert.equal(advert.name, "orchestrator_delegate");
  assert.equal(Object.hasOwn(advert, "description"), false);
  const roleSchema = (advert.parameters as { properties: Record<string, { enum?: string[]; description?: string }> }).properties.role;
  assert.deepEqual(roleSchema.enum, ["pack:qa-tester", "pack:security-auditor"]);
  assert.match(roleSchema.description ?? "", /qa-tester/);
  assert.match(roleSchema.description ?? "", /more/i);
  const fallback = buildDelegateToolSelection({
    baseParameters: { type: "object", properties: { filler: { type: "string", description: "x".repeat(140_000) } } },
    packs: [{ packId: "qa-tester", name: "QA", extends: "executor", level: "high" }],
    t: T_EN,
  });
  assert.equal(fallback, undefined);
});

test("PLUG-540 (CR6 10) reissue copies all immutable role-pack pin columns", () => {
  const { store, db } = makeStore();
  const inserted = store.insert({
    taskKey: "PLUG-X", coordinatorThreadId: "thr_c", projectId: "proj_a",
    level: "review", route: "r", preset: "p", provider: "acp-devin",
    rolePack: {
      packId: "active-auditor", rev: 17,
      baseSha: "a".repeat(40), targetUrl: "https://example.invalid/repo.git", targetBranch: "main",
    },
  });
  db.prepare("UPDATE delegations SET status = ? WHERE id = ?").run("quota", inserted.id);
  const copy = store.reissue(inserted.id, { route: "r", preset: "p", provider: "acp-devin" });
  assert.ok(copy);
  assert.equal(copy.role_pack, "active-auditor");
  assert.equal(copy.role_pack_rev, 17);
  assert.equal(copy.role_pack_base_sha, "a".repeat(40));
  assert.equal(copy.role_pack_target_url, "https://example.invalid/repo.git");
  assert.equal(copy.role_pack_target_branch, "main");
});

test("PLUG-540 (CR7) release review selection counts pinned auditors and unconditionally excludes release-audit rows", () => {
  const { store } = makeStore();
  const pack = installPack(store, "active-auditor");
  let rowSeq = 0;
  const mk = (level: string, packRev: number | null = null) => store.insert({
    taskKey: `PLUG-R${++rowSeq}`, coordinatorThreadId: "thr_c", projectId: "proj_a",
    level, route: "r", preset: "p", provider: "acp-devin",
    rolePack: packRev == null ? null : {
      packId: "active-auditor", rev: packRev, baseSha: "b".repeat(40), targetUrl: null, targetBranch: null,
    },
  });
  const plainReview = mk("review");
  const pinnedReview = mk("review-medium", pack.revId);
  const releaseAudit = mk("release-audit", pack.revId);
  const resolver = (rev: number) => store.rolePackRevision(rev);
  assert.equal(isReleaseReviewRow(plainReview, POLICY, resolver), true);
  assert.equal(isReleaseReviewRow(pinnedReview, POLICY, resolver), true);
  assert.equal(isReleaseReviewRow(releaseAudit, POLICY, resolver), false);
  assert.equal(isReleaseReviewRow(pinnedReview, POLICY, () => undefined), false);
});


test("PLUG-540 (CR6 7) first-round pin uses the preset base branch before project/policy defaults", async () => {
  const base = makeTempDir("role-pin-preset-");
  const origin = join(base, "origin.git");
  const seed = join(base, "seed");
  const git = (repo: string, args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-q", "--bare", origin]);
  execFileSync("git", ["init", "-q", seed]);
  git(seed, ["config", "user.email", "test@example.invalid"]);
  git(seed, ["config", "user.name", "Test"]);
  writeFileSync(join(seed, "base.txt"), "base\n");
  git(seed, ["add", "."]);
  git(seed, ["commit", "-qm", "base"]);
  git(seed, ["branch", "-M", "main"]);
  git(seed, ["remote", "add", "origin", origin]);
  git(seed, ["push", "-q", "-u", "origin", "main"]);
  git(seed, ["checkout", "-qb", "dev"]);
  writeFileSync(join(seed, "dev.txt"), "dev\n");
  git(seed, ["add", "."]);
  git(seed, ["commit", "-qm", "dev"]);
  git(seed, ["push", "-q", "-u", "origin", "dev"]);
  const devSha = git(seed, ["rev-parse", "dev"]);
  const mainSha = git(seed, ["rev-parse", "main"]);
  assert.notEqual(devSha, mainSha);
  execFileSync("git", ["-C", origin, "symbolic-ref", "HEAD", "refs/heads/main"]);
  const repo = join(base, "work");
  execFileSync("git", ["clone", "-q", origin, repo]);
  git(repo, ["config", "user.email", "test@example.invalid"]);
  git(repo, ["config", "user.name", "Test"]);

  const { store } = makeStore();
  installPack(store, "pin-auditor");
  const pinPolicyText = JSON.stringify({
    version: 1,
    levels: {
      review: { role: "auditor", chain: ["r"] },
      "release-audit": { chain: ["r"], autoFallback: true },
    },
    routes: { r: { preset: "p", provider: "acp-devin" } },
    presets: { p: { baseBranch: "dev" } },
  });
  const pinPolicy = parsePolicy(pinPolicyText, new Set(["p"])).policy!;
  const ok = (stdout = ""): BbCliResult => ({ exitCode: 0, stdout, stderr: "" });
  const boundThreadJson = JSON.stringify({
    thread: { parentThreadId: "thr_coord", parentNotifications: "auto", visibility: "hidden" },
  });
  const bbCli: DelegateDeps["bbCli"] = {
    run: async (args) => {
      const key = args.join(" ");
      if (key.startsWith("tasks show")) {
        return ok(JSON.stringify({
          task: {
            id: "task-pin",
            key: "PLUG-PIN",
            title: "pin the role round",
            description: "body",
            status: "todo",
          },
          project: { name: "main", linkedBbProjectId: "proj_bb" },
          subtasks: [], attachments: [], comments: [],
        }));
      }
      if (key === "project show proj_bb --json") {
        return ok(JSON.stringify({ project: { id: "proj_bb", gitRemoteUrl: origin } }));
      }
      if (key.startsWith("tasks preset show")) {
        return ok(JSON.stringify({
          preset: {
            providerId: "acp-devin",
            modelId: "swe-2-1-medium",
            reasoningLevel: "max",
            serviceTier: null,
            permissionMode: "full",
            environmentKind: "project-default",
            baseBranch: "dev",
            machineId: null,
            instructions: "",
          },
        }));
      }
      if (key.startsWith("thread show")) return ok(boundThreadJson);
      if (key.startsWith("thread options") && key.includes("--json")) {
        return ok(JSON.stringify({
          options: [{ id: "mode", type: "select", value: "acceptEdits", values: [{ id: "acceptEdits" }, { id: "bypass" }] }],
        }));
      }
      return ok();
    },
  };
  const deps: DelegateDeps = {
    store,
    bbCli,
    threads: {
      spawn: async () => ({ id: "thr_exec" }),
      list: async () => [],
      getPluginMetadata: async () => null,
      update: async () => ({}),
      stop: async () => ({}),
      updatePluginMetadata: async () => ({}),
    },
    loadPolicy: async () => ({ policy: pinPolicy, errors: [], warnings: [], unavailableRoutes: [] }),
    loadPolicyForProject: async (projectId) => ({
      policy: pinPolicy,
      errors: [],
      warnings: [],
      unavailableRoutes: [],
      projectId: projectId ?? null,
      source: "global",
    }),
    probes: {
      delegationByThreadId: (id) => store.byThreadId(id),
      hasFreshDispatching: (scope, projectId) => store.hasFreshDispatching(scope, projectId),
      roleByThreadId: (id) => store.threadRole(id)?.role,
    },
    primaryHostId: async () => "host_1",
    cmd: createCmd(),
    repoRoot: repo,
    localHostId: () => "host_1",
    project: { baseBranch: "main" } as unknown as DelegateDeps["project"],
  };
  const res = await runDelegate(
    {
      taskKey: "PLUG-PIN",
      role: "pack:pin-auditor",
      caller: {
        threadId: "thr_coord",
        parentThreadId: null,
        title: "coordinate work",
        originPluginId: null,
        projectId: "proj_main",
      },
    },
    deps,
  );
  assert.equal(res.ok, true);
  const row = store.get(res.delegationId)!;
  assert.equal(row.role_pack, "pin-auditor");
  assert.equal(row.role_pack_target_url, origin);
  assert.equal(row.role_pack_target_branch, "dev");
  assert.equal(row.role_pack_base_sha, devSha);
});
