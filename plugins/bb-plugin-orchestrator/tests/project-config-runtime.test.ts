/**
 * PLUG-532 (P3–P6): Runtime tests for fault isolation (`project-policy-invalid`),
 * dual-level limits & shared quotas, nested repository canonical project resolution,
 * and `loadPolicyForProject` propagation across delegate, helper, watchdog,
 * workgraph, merge, release (`verifyReleaseDocumentsGate`), and spec-gate.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
} from "@get-bb/plugin-sdk/testing";
import { createPlugin } from "../server.js";
import type { BbCli, BbCliResult } from "../src/bb-cli.js";
import { createCmd, type CmdRunner } from "../src/cmd.js";
import { runDelegate, type DelegateDeps, type DelegateThreads } from "../src/delegate.js";
import { runHelper, type HelperCallerFacts, type HelperDeps } from "../src/helper.js";
import { createT } from "../src/i18n/index.js";
import { runMerge, type MergeDeps } from "../src/merge.js";
import {
  getNodeTimeoutSeconds,
  parsePolicy,
  type Policy,
  type PolicyLoad,
} from "../src/policy.js";
import {
  delegationEffectiveProjectId,
  parseProjectConfigs,
  resolveProjectPolicyFromParsed,
  type ProjectPolicyLoad,
} from "../src/project-config.js";
import { parseReleaseConfig } from "../src/release-config.js";
import {
  resolveRepoProjectId,
  runRelease,
  settingsProjectId,
  type ReleaseDeps,
} from "../src/release.js";
import {
  isSpecBeforeCodeEnforced,
  verifyReleaseDocumentsGate,
  verifySpecBeforeCodeGate,
} from "../src/spec-gate.js";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import {
  createWatchdog,
  noteCoordinatorFailoverPolicy,
  type WatchdogThreadDto,
} from "../src/watchdog.js";
import { runEnqueue, runRunQueue } from "../src/workgraph.js";
import { withReleaseRepoBinding } from "../src/zero-leak-gate.js";
import { makeTempDir } from "./helpers/temp.js";

const T = createT("ru");
const T0 = 1_700_000_000_000;

const BASE_POLICY_OBJ = {
  version: 1,
  publicProjects: [],
  limits: { maxActive: 3, perLevel: { medium: 2, complex: 1 } },
  firstResponseSeconds: 120,
  timing: { coordinatorIdleMinutes: 10 },
  specBeforeCode: false,
  maxReviewRounds: 6,
  node_policy: {
    code: { timeout_seconds: 1200 },
  },
  levels: {
    complex: { chain: ["complex"], autoFallback: true },
    medium: { chain: ["medium", "simple"], autoFallback: true },
    simple: { chain: ["simple", "simple-alt"], autoFallback: true },
    review: { role: "auditor", chain: ["review"], autoFallback: true },
    "release-audit": { role: "auditor", chain: ["audit"], autoFallback: true },
  },
  routes: {
    complex: { preset: "complex", provider: "claude-code", maxActive: 1 },
    medium: { preset: "medium", provider: "codex", maxActive: 2 },
    simple: { preset: "simple", provider: "claude-code", quotaGroup: "pool-s", maxActive: 1 },
    "simple-alt": { preset: "simple-alt", provider: "codex" },
    review: { preset: "review", provider: "claude-code" },
    audit: { preset: "audit", provider: "claude-code" },
  },
};
const BASE_POLICY_TEXT = JSON.stringify(BASE_POLICY_OBJ);
const BASE_GLOBAL_LOAD = parsePolicy(BASE_POLICY_TEXT, undefined, undefined, T);
assert.ok(BASE_GLOBAL_LOAD.policy);

function makeStore(): DelegationStore {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  return new DelegationStore(db);
}

const ok = (stdout = ""): BbCliResult => ({ exitCode: 0, stdout, stderr: "" });

function makePresetBbCli(opts: {
  linkedProjectByTask?: Record<string, string>;
  projects?: Array<{ id: string; path: string; gitRemoteUrl?: string }>;
} = {}): { cli: BbCli; calls: string[][] } {
  const calls: string[][] = [];
  const presetProviders: Record<string, string> = {
    complex: "claude-code",
    medium: "codex",
    simple: "claude-code",
    "simple-alt": "codex",
    review: "claude-code",
    audit: "claude-code",
    "alpha-med": "codex",
    "alpha-helper": "claude-code",
    "alpha-audit": "codex",
  };
  return {
    calls,
    cli: {
      run: async (args) => {
        calls.push(args);
        const key = args.join(" ");
        if (key.startsWith("tasks preset list")) {
          return ok(
            JSON.stringify({
              presets: Object.keys(presetProviders).map((name, i) => ({
                name,
                id: `pr_${i}`,
              })),
            }),
          );
        }
        if (key.startsWith("tasks preset show")) {
          const name = args[3]!;
          const providerId = presetProviders[name] ?? "claude-code";
          return ok(
            JSON.stringify({
              preset: {
                name,
                providerId,
                modelId: `model-${name}`,
                reasoningLevel: "high",
                permissionMode: "auto",
                environmentKind: "project-default",
              },
            }),
          );
        }
        if (key.startsWith("tasks show")) {
          const taskKey = args[2] ?? "PLUG-1";
          const linked = opts.linkedProjectByTask?.[taskKey] ?? "";
          return ok(
            JSON.stringify({
              task: { id: `tid-${taskKey}`, key: taskKey, title: `Task ${taskKey}`, status: "in_progress" },
              project: { name: "proj", linkedBbProjectId: linked },
              subtasks: [],
              attachments: [],
              comments: [],
            }),
          );
        }
        if (key.startsWith("project list")) {
          return ok(
            JSON.stringify(
              (opts.projects ?? []).map((p) => ({
                id: p.id,
                gitRemoteUrl: p.gitRemoteUrl,
                sources: [{ type: "local_path", path: p.path, isDefault: true }],
              })),
            ),
          );
        }
        return ok();
      },
    },
  };
}

function makeCaller(projectId: string, threadId = "thr_example1") {
  return {
    threadId,
    parentThreadId: null,
    originPluginId: null,
    projectId,
    title: null,
  };
}

function makeDelegateFixture(projectConfigsRaw: string, linkedProjectByTask: Record<string, string> = {}) {
  const store = makeStore();
  const parsed = parseProjectConfigs(projectConfigsRaw, BASE_GLOBAL_LOAD, {
    globalRawText: BASE_POLICY_TEXT,
    t: T,
  });
  const spawned: Record<string, unknown>[] = [];
  const { cli: bbCli, calls: cliCalls } = makePresetBbCli({ linkedProjectByTask });
  let tidSeq = 0;
  const threads: DelegateThreads = {
    spawn: async (a: unknown) => {
      spawned.push(a as Record<string, unknown>);
      return { id: `thr_exec_${++tidSeq}` };
    },
    get: async ({ threadId }: { threadId: string }) => ({ id: threadId, status: "running" }),
    stop: async () => undefined,
    send: async () => undefined,
    update: async () => undefined,
    updatePluginMetadata: async () => undefined,
  } as unknown as DelegateThreads;

  const deps: DelegateDeps = {
    store,
    bbCli,
    threads,
    loadPolicy: async () => parsed.globalLoad,
    loadPolicyForProject: async (pid) => resolveProjectPolicyFromParsed(parsed, pid),
    policyForProject: (pid) =>
      resolveProjectPolicyFromParsed(parsed, pid).policy ?? parsed.globalLoad.policy,
    probes: {
      roleByThreadId: () => "orchestrator",
      delegationByThreadId: () => undefined,
      hasFreshDispatching: () => false,
    },
    primaryHostId: async () => "host_test1",
    t: T,
    now: () => T0,
  };
  return { store, parsed, spawned, bbCli, cliCalls, deps };
}

function initGitRepo(dir: string, remoteUrl?: string): string {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test Author"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: dir });
  if (remoteUrl) {
    execFileSync("git", ["remote", "add", "origin", remoteUrl], { cwd: dir });
  }
  writeFileSync(join(dir, "README.md"), "# repo\n");
  execFileSync("git", ["add", "README.md"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
}

// ── P3: Fault isolation ────────────────────────────────────────────────────

test("PLUG-532 (P3) broken layer isolates proj_alpha across delegate, helper, enqueue, run-queue, release and recovers on onChange", async () => {
  const brokenPc = JSON.stringify({
    proj_alpha: { unknownBadField: 42 },
  });
  const fix = makeDelegateFixture(brokenPc, {
    "T-ALPHA-1": "proj_alpha",
    "T-BETA-1": "proj_beta",
  });

  // 1. delegate on proj_alpha → project-policy-invalid, 0 spawns, 0 delegations
  await assert.rejects(
    () =>
      runDelegate(
        {
          taskKey: "T-ALPHA-1",
          level: "medium",
          caller: makeCaller("proj_alpha"),
        },
        fix.deps,
      ),
    (e: any) =>
      e.code === "project-policy-invalid" &&
      /projectConfigs\.proj_alpha\.unknownBadField/.test(e.message) &&
      /project-config validate --project proj_alpha/.test(e.hint ?? ""),
  );
  assert.equal(fix.spawned.length, 0);
  assert.equal(fix.store.listActive().length, 0);

  // 2. delegate on proj_beta succeeds
  const betaDel = await runDelegate(
    {
      taskKey: "T-BETA-1",
      level: "medium",
      caller: makeCaller("proj_beta"),
    },
    fix.deps,
  );
  assert.equal(betaDel.route, "medium");
  assert.equal(fix.spawned.length, 1);

  // 3. helper on proj_alpha → project-policy-invalid, 0 spawns, 0 helpers
  const helperSpawns: unknown[] = [];
  const helperDeps: HelperDeps = {
    store: fix.store,
    threads: {
      get: async ({ threadId }) => ({ id: threadId, status: "active" }),
      spawn: async (a) => {
        helperSpawns.push(a);
        return { id: "thr_h1" };
      },
      send: async () => undefined,
      stop: async () => undefined,
      list: async () => [],
      events: { list: async () => [] },
    },
    enqueue: (fn) => fn(),
    loadPolicy: async () => fix.parsed.globalLoad,
    loadPolicyForProject: async (pid) => resolveProjectPolicyFromParsed(fix.parsed, pid),
    helpers: () => ({ maxActive: 3, defaultLevel: "simple" }),
    callerFacts: async (threadId): Promise<HelperCallerFacts> => ({
      threadId,
      parentThreadId: null,
      originPluginId: null,
      projectId: "proj_alpha",
      environmentId: "env_1",
      status: "active",
    }),
    presetShow: async () => ({ providerId: "claude-code", modelId: "m1" }),
    t: T,
    now: () => T0,
  };
  fix.store.setThreadRole("thr_example1", "orchestrator", "owner");
  await assert.rejects(
    () => runHelper({ threadId: "thr_example1", prompt: "check something" }, helperDeps),
    (e: any) =>
      e.code === "project-policy-invalid" &&
      /projectConfigs\.proj_alpha\.unknownBadField/.test(e.message),
  );
  assert.equal(helperSpawns.length, 0);
  assert.equal(fix.store.listActiveHelpers().length, 0);

  // 4. enqueue on proj_alpha → project-policy-invalid, 0 task_queue rows
  await assert.rejects(
    () =>
      runEnqueue(
        { taskKey: "T-ALPHA-ENQ", route: "fix", level: "simple" },
        {
          store: fix.store,
          bbCli: fix.bbCli,
          ctx: { cwd: process.cwd(), projectId: "proj_alpha" },
          workGraphMode: "strict",
          projectId: "proj_alpha",
          loadPolicyForProject: async (pid) => resolveProjectPolicyFromParsed(fix.parsed, pid),
          now: () => T0,
        },
      ),
    (e: any) =>
      e.code === "project-policy-invalid" &&
      /projectConfigs\.proj_alpha\.unknownBadField/.test(e.message),
  );
  assert.equal(fix.store.getTask("T-ALPHA-ENQ"), null);

  // 5. run-queue skips proj_alpha (0 transitions) while advancing proj_beta
  const rqStore = makeStore();
  rqStore.insertTask(
    {
      taskKey: "RQ-ALPHA-1",
      projectId: "proj_alpha",
      coordinatorThreadId: "thr_example1",
      route: "docs",
      level: "simple",
      priority: 10,
      confirmationMode: "auto",
      actor: "owner",
    },
    T0,
  );
  rqStore.insertTask(
    {
      taskKey: "RQ-BETA-1",
      projectId: "proj_beta",
      coordinatorThreadId: "thr_example1",
      route: "docs",
      level: "simple",
      priority: 5,
      confirmationMode: "auto",
      actor: "owner",
    },
    T0 + 1,
  );
  const rqWarnings: string[] = [];
  const rqDispatched: string[] = [];
  const rqRes = await runRunQueue({
    store: rqStore,
    workGraphMode: "strict",
    maxActiveTasks: 5,
    policy: fix.parsed.globalLoad.policy,
    loadPolicyForProject: async (pid) => resolveProjectPolicyFromParsed(fix.parsed, pid),
    dispatchNode: async (task) => {
      rqDispatched.push(task.task_key);
      return { ok: true, delegationId: 1 };
    },
    log: { warn: (m) => rqWarnings.push(m) },
    now: () => T0 + 100,
  });
  assert.equal(rqStore.getTask("RQ-ALPHA-1")?.status, "queued");
  assert.equal(rqStore.getTask("RQ-BETA-1")?.status, "running");
  assert.deepEqual(rqDispatched, ["RQ-BETA-1"]);
  assert.ok(rqRes.transitions.every((tr) => tr.task_key !== "RQ-ALPHA-1"));
  assert.ok(rqWarnings.some((w) => w.includes("project-policy-invalid")));

  // 6. Broken top-level JSON → project-policy-invalid for any projectId; empty projectId uses global
  const brokenJson = parseProjectConfigs("{bad-json", BASE_GLOBAL_LOAD, {
    globalRawText: BASE_POLICY_TEXT,
    t: T,
  });
  const forAlphaBroken = resolveProjectPolicyFromParsed(brokenJson, "proj_alpha");
  assert.equal(forAlphaBroken.policy, null);
  assert.equal(forAlphaBroken.errors[0]?.path, "projectConfigs");
  const forNoProject = resolveProjectPolicyFromParsed(brokenJson, null);
  assert.ok(forNoProject.policy);

  // 7. Invalid global policy → policy-invalid for all projects
  const badGlobal = parsePolicy('{"version": 2}', undefined, undefined, T);
  const parsedWithBadGlobal = parseProjectConfigs(brokenPc, badGlobal, {
    globalRawText: '{"version": 2}',
    t: T,
  });
  const badFix = makeDelegateFixture(brokenPc, { "T-A2": "proj_alpha" });
  badFix.deps.loadPolicyForProject = async (pid) =>
    resolveProjectPolicyFromParsed(parsedWithBadGlobal, pid);
  await assert.rejects(
    () =>
      runDelegate(
        {
          taskKey: "T-A2",
          level: "medium",
          caller: makeCaller("proj_alpha"),
        },
        badFix.deps,
      ),
    (e: any) => e.code === "policy-invalid",
  );

  // 8. Live host recovery via settings.onChange without reload
  const host = createFakePluginHost({
    pluginId: "orchestrator",
    dataDir: makeTempDir("orch-p3-reload-"),
    settings: {
      policy: BASE_POLICY_TEXT,
      projectConfigs: brokenPc,
      language: "ru",
    },
    agentSkillIds: ["orchestrator-setup-ru", "orchestrator-coordinator-ru"],
  });
  await createPlugin(host.bb, { bbCli: makePresetBbCli().cli });
  const beforeFix = await host.harness.runCli([
    "instructions",
    "--project",
    "proj_alpha",
    "--json",
  ]);
  assert.equal(beforeFix.exitCode, 1);
  assert.equal(JSON.parse(beforeFix.stdout).error.code, "project-policy-invalid");

  await host.harness.setSettings({
    policy: BASE_POLICY_TEXT,
    projectConfigs: JSON.stringify({
      proj_alpha: { policy: { maxReviewRounds: 4 } },
    }),
    language: "ru",
  });
  const afterFix = await host.harness.runCli([
    "instructions",
    "--project",
    "proj_alpha",
    "--json",
  ]);
  assert.equal(afterFix.exitCode, 0);
  assert.equal(JSON.parse(afterFix.stdout).ok, true);
});

// ── P4: Shared quotas & dual-level limits ──────────────────────────────────

test("PLUG-532 (P4) dual-level limits (delegate + helper), perLevel delegate-only, shared route_holds & quotaGroups", async () => {
  const pc = JSON.stringify({
    proj_alpha: {
      policy: {
        limits: { maxActive: 1, perLevel: { medium: 1 } },
      },
    },
  });
  const fix = makeDelegateFixture(pc, {
    "T-A1": "proj_alpha",
    "T-A2": "proj_alpha",
    "T-B1": "proj_beta",
    "T-B2": "proj_beta",
    "T-B3": "proj_beta",
  });

  // 1st delegation in proj_alpha succeeds
  await runDelegate(
    {
      taskKey: "T-A1",
      level: "medium",
      caller: makeCaller("proj_alpha"),
    },
    fix.deps,
  );
  assert.equal(fix.store.activeCount(), 1);
  assert.equal(fix.store.activeCount({ projectId: "proj_alpha" }), 1);
  assert.equal(fix.store.activeCount({ projectId: "proj_beta" }), 0);
  assert.equal(fix.store.activeCountByLevel("medium", { projectId: "proj_alpha" }), 1);

  // 2nd delegation in proj_alpha refuses with del.limitActiveProject
  await assert.rejects(
    () =>
      runDelegate(
        {
          taskKey: "T-A2",
          level: "simple",
          caller: makeCaller("proj_alpha"),
        },
        fix.deps,
      ),
    (e: any) =>
      e.code === "limit-exceeded" &&
      e.message === T("del.limitActiveProject", { project: "proj_alpha", count: 1, max: 1 }),
  );

  // Helper in proj_alpha also refuses with code `limit` inside insertHelperChecked
  fix.store.setThreadRole("thr_example1", "orchestrator", "owner");
  const makeHelperDeps = (projId: string, parsedObj = fix.parsed): HelperDeps => ({
    store: fix.store,
    threads: {
      get: async ({ threadId }) => ({ id: threadId, status: "active" }),
      spawn: async () => ({ id: `thr_h_${Math.random().toString(36).slice(2, 6)}` }),
      send: async () => undefined,
      stop: async () => undefined,
      list: async () => [],
      events: { list: async () => [] },
    },
    enqueue: (fn) => fn(),
    loadPolicy: async () => parsedObj.globalLoad,
    loadPolicyForProject: async (pid) => resolveProjectPolicyFromParsed(parsedObj, pid),
    policyForProject: (pid) =>
      resolveProjectPolicyFromParsed(parsedObj, pid).policy ?? parsedObj.globalLoad.policy,
    helpers: () => ({ maxActive: 3, defaultLevel: "simple" }),
    callerFacts: async (threadId): Promise<HelperCallerFacts> => ({
      threadId,
      parentThreadId: null,
      originPluginId: null,
      projectId: projId,
      environmentId: "env_1",
      status: "active",
    }),
    presetShow: async (preset) => ({
      providerId: preset === "medium" || preset === "simple-alt" ? "codex" : "claude-code",
      modelId: `m-${preset}`,
    }),
    t: T,
    now: () => T0,
  });

  await assert.rejects(
    () => runHelper({ threadId: "thr_example1", prompt: "help" }, makeHelperDeps("proj_alpha")),
    (e: any) =>
      e.code === "limit" &&
      e.message === T("del.limitActiveProject", { project: "proj_alpha", count: 1, max: 1 }),
  );

  // proj_beta passes up to global maxActive=3, then 4th total refuses with global limit-exceeded
  await runDelegate(
    {
      taskKey: "T-B1",
      level: "simple",
      caller: makeCaller("proj_beta"),
    },
    fix.deps,
  );
  await runDelegate(
    {
      taskKey: "T-B2",
      level: "medium",
      caller: makeCaller("proj_beta"),
    },
    fix.deps,
  );
  await assert.rejects(
    () =>
      runDelegate(
        {
          taskKey: "T-B3",
          level: "simple",
          caller: makeCaller("proj_beta"),
        },
        fix.deps,
      ),
    (e: any) =>
      e.code === "limit-exceeded" &&
      e.message === T("del.limitActive", { count: 3, max: 3 }),
  );

  // perLevel is checked ONLY by delegate; helper ignores perLevel and only checks maxActive
  const pc2 = JSON.stringify({
    proj_alpha: {
      policy: {
        limits: { maxActive: 2, perLevel: { medium: 1 } },
      },
    },
  });
  const fix2 = makeDelegateFixture(pc2, { "M-1": "proj_alpha", "M-2": "proj_alpha" });
  fix2.store.setThreadRole("thr_example1", "orchestrator", "owner");
  await runDelegate(
    {
      taskKey: "M-1",
      level: "medium",
      caller: makeCaller("proj_alpha"),
    },
    fix2.deps,
  );
  await assert.rejects(
    () =>
      runDelegate(
        {
          taskKey: "M-2",
          level: "medium",
          caller: makeCaller("proj_alpha"),
        },
        fix2.deps,
      ),
    (e: any) =>
      e.code === "limit-exceeded" &&
      e.message === T("del.limitLevelProject", { project: "proj_alpha", level: "medium", count: 1, max: 1 }),
  );
  // Helper on level `medium` succeeds because project maxActive (2) has room!
  const helperRes = await runHelper(
    { threadId: "thr_example1", prompt: "help on medium", level: "medium" },
    {
      ...makeHelperDeps("proj_alpha", fix2.parsed),
      store: fix2.store,
    },
  );
  assert.ok(helperRes.helperId > 0);
  assert.equal(fix2.store.helperActiveCount(), 1);
  assert.equal(fix2.store.helperActiveCount({ projectId: "proj_alpha" }), 1);

  // Shared route_holds across projects: hold set during proj_alpha blocks proj_beta
  const fix3 = makeDelegateFixture("{}", { "H-B1": "proj_beta" });
  fix3.store.hold("pool-s", Date.now() + 600_000, "quota from proj_alpha", "quota");
  const heldPick = await runDelegate(
    {
      taskKey: "H-B1",
      level: "simple",
      caller: makeCaller("proj_beta"),
    },
    fix3.deps,
  );
  // `simple` (pool-s) is held, so proj_beta falls through to `simple-alt`
  assert.equal(heldPick.route, "simple-alt");

  // Shared quotaGroup occupancy under route.maxActive across projects, using foreign row's project policy:
  // proj_alpha defines a custom route `alpha-s` sharing global quotaGroup `pool-s` (maxActive: 1).
  // When proj_alpha runs `alpha-s`, proj_beta dispatching `simple` (also `pool-s`, maxActive: 1) queues!
  const pcQuota = JSON.stringify({
    proj_alpha: {
      policy: {
        routes: {
          "alpha-s": { preset: "alpha-helper", provider: "claude-code", quotaGroup: "pool-s" },
        },
        levels: {
          simple: { chain: ["alpha-s", "simple-alt"] },
        },
      },
    },
  });
  const fix4 = makeDelegateFixture(pcQuota, { "Q-A1": "proj_alpha", "Q-B1": "proj_beta" });
  const qa = await runDelegate(
    {
      taskKey: "Q-A1",
      level: "simple",
      caller: makeCaller("proj_alpha"),
    },
    fix4.deps,
  );
  assert.equal(qa.route, "alpha-s");
  assert.equal(qa.status, "running");

  const qb = await runDelegate(
    {
      taskKey: "Q-B1",
      level: "simple",
      caller: makeCaller("proj_beta"),
    },
    fix4.deps,
  );
  // `pool-s` has maxActive=1 occupied by proj_alpha's `alpha-s` → proj_beta's `simple` queues!
  assert.equal(qb.route, "simple");
  assert.equal(qb.status, "queued");
});

test("PLUG-532 (P4) run-queue dual-level maxActiveTasks and identical mode filter", async () => {
  const store = makeStore();
  const pc = JSON.stringify({
    proj_alpha: { maxActiveTasks: 1 },
  });
  const parsed = parseProjectConfigs(pc, BASE_GLOBAL_LOAD, {
    globalRawText: BASE_POLICY_TEXT,
    t: T,
  });

  // 4 queued tasks, equal priority, ascending created_at: alpha-1, alpha-2, beta-1, beta-2
  const keys = [
    ["ALPHA-1", "proj_alpha", T0 + 1],
    ["ALPHA-2", "proj_alpha", T0 + 2],
    ["BETA-1", "proj_beta", T0 + 3],
    ["BETA-2", "proj_beta", T0 + 4],
  ] as const;
  for (const [k, pid, ts] of keys) {
    store.insertTask(
      {
        taskKey: k,
        projectId: pid,
        coordinatorThreadId: "thr_example1",
        route: "docs",
        level: "simple",
        priority: 10,
        confirmationMode: "auto",
        actor: "owner",
      },
      ts,
    );
  }

  const taken: string[] = [];
  await runRunQueue({
    store,
    workGraphMode: "strict",
    maxActiveTasks: 2,
    projectMaxActiveTasks: (pid) =>
      pid ? parsed.projects.get(pid)?.load.maxActiveTasks : undefined,
    loadPolicyForProject: async (pid) => resolveProjectPolicyFromParsed(parsed, pid),
    dispatchNode: async (task) => {
      taken.push(task.task_key);
      return { ok: true, delegationId: taken.length };
    },
    now: () => T0 + 100,
  });

  // Takes exactly ALPHA-1 and BETA-1; ALPHA-2 skipped (project cap 1), BETA-2 skipped (global cap 2)
  assert.deepEqual(taken, ["ALPHA-1", "BETA-1"]);
  assert.equal(store.getTask("ALPHA-1")?.status, "running");
  assert.equal(store.getTask("ALPHA-2")?.status, "queued");
  assert.equal(store.getTask("BETA-1")?.status, "running");
  assert.equal(store.getTask("BETA-2")?.status, "queued");

  // Mode filter parity: active task in shadow without autoAdvance does NOT count toward either cap
  const store2 = makeStore();
  store2.insertTask(
    {
      taskKey: "SHADOW-1",
      projectId: "proj_shadow",
      coordinatorThreadId: "thr_example1",
      route: "docs",
      level: "simple",
      priority: 10,
      confirmationMode: "auto",
      actor: "owner",
    },
    T0,
  );
  store2.transitionTask(
    {
      taskKey: "SHADOW-1",
      expectedNode: "start",
      expectedStatus: "queued",
      toNode: "spec",
      toStatus: "running",
      actor: "test",
      reason: "test-start",
    },
    T0 + 1,
  );
  store2.insertTask(
    {
      taskKey: "STRICT-1",
      projectId: "proj_alpha",
      coordinatorThreadId: "thr_example1",
      route: "docs",
      level: "simple",
      priority: 10,
      confirmationMode: "auto",
      actor: "owner",
    },
    T0 + 2,
  );
  const taken2: string[] = [];
  await runRunQueue({
    store: store2,
    workGraphMode: "off",
    workGraphProjects: { proj_shadow: "shadow", proj_alpha: "strict" },
    autoAdvance: false,
    maxActiveTasks: 1,
    projectMaxActiveTasks: (pid) => (pid === "proj_alpha" ? 1 : undefined),
    dispatchNode: async (task) => {
      taken2.push(task.task_key);
      return { ok: true, delegationId: 1 };
    },
    now: () => T0 + 100,
  });
  // SHADOW-1 did NOT occupy the global cap of 1, so STRICT-1 was taken!
  assert.deepEqual(taken2, ["STRICT-1"]);

  // With autoAdvance: true, a running task in shadow DOES count toward both global and project caps
  const store3 = makeStore();
  store3.insertTask(
    {
      taskKey: "SH-A1",
      projectId: "proj_alpha",
      coordinatorThreadId: "thr_example1",
      route: "docs",
      level: "simple",
      priority: 10,
      confirmationMode: "auto",
      actor: "owner",
    },
    T0,
  );
  store3.transitionTask(
    {
      taskKey: "SH-A1",
      expectedNode: "start",
      expectedStatus: "queued",
      toNode: "spec",
      toStatus: "running",
      actor: "test",
      reason: "test-start",
    },
    T0 + 1,
  );
  store3.insertTask(
    {
      taskKey: "SH-A2",
      projectId: "proj_alpha",
      coordinatorThreadId: "thr_example1",
      route: "docs",
      level: "simple",
      priority: 10,
      confirmationMode: "auto",
      actor: "owner",
    },
    T0 + 2,
  );
  const taken3: string[] = [];
  await runRunQueue({
    store: store3,
    workGraphMode: "shadow",
    autoAdvance: true,
    maxActiveTasks: 5,
    projectMaxActiveTasks: (pid) => (pid === "proj_alpha" ? 1 : undefined),
    dispatchNode: async (task) => {
      taken3.push(task.task_key);
      return { ok: true, delegationId: 1 };
    },
    now: () => T0 + 100,
  });
  assert.deepEqual(taken3, []);
  assert.equal(store3.getTask("SH-A2")?.status, "queued");
});

// ── P5: Nested repo canonical project, fail-closed merge, spec-gate, release-audit ──

test("PLUG-532 (P5) nested repo resolution, zero leaks snapshot in merge, origin fallback, fail-closed repo-project-unresolved, empty projectConfigs skip", async () => {
  const rootDir = makeTempDir("orch-p5-nested-");
  const outerRepo = join(rootDir, "outer");
  const innerRepo = join(outerRepo, "nested");
  initGitRepo(outerRepo, "https://example.invalid/org/outer.git");
  const innerHead = initGitRepo(innerRepo, "https://example.invalid/org/nested.git");

  // Create a commit on a feature branch inside nested repo for merge testing
  execFileSync("git", ["checkout", "-q", "-b", "feat/task"], { cwd: innerRepo });
  writeFileSync(join(innerRepo, "file.txt"), "hello\n");
  execFileSync("git", ["add", "file.txt"], { cwd: innerRepo });
  execFileSync("git", ["commit", "-q", "-m", "feat work"], { cwd: innerRepo });
  const featSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: innerRepo, encoding: "utf8" }).trim();
  execFileSync("git", ["checkout", "-q", "-b", "work", "main"], { cwd: innerRepo });
  assert.notEqual(featSha, innerHead);

  const realCmd = createCmd();
  const { cli: bbCli } = makePresetBbCli({
    projects: [
      { id: "proj_alpha", path: outerRepo, gitRemoteUrl: "https://example.invalid/org/outer.git" },
      { id: "proj_beta", path: innerRepo, gitRemoteUrl: "https://example.invalid/org/nested.git" },
    ],
  });

  // 1. resolveRepoProjectId resolves proj_beta for nested repo WITHOUT writing orchestrator-leaks.json
  const resolved = await resolveRepoProjectId(
    { cmd: realCmd, bbCli, t: T },
    innerRepo,
    "proj_alpha",
    null,
  );
  assert.deepEqual(resolved, { ok: true, projectId: "proj_beta" });
  assert.equal(existsSync(join(innerRepo, ".git", "orchestrator-leaks.json")), false);

  // 2. Origin fallback works when path does not match (e.g. different clone path) with explicit release config entry
  const altClone = makeTempDir("orch-p5-origin-");
  initGitRepo(altClone, "https://example.invalid/org/nested.git");
  const relCfg = parseReleaseConfig(
    JSON.stringify({
      commitIdentity: "Bot <bot@example.invalid>",
      projects: { proj_beta: { target: { branch: "main", action: "push" } } },
    }),
    T,
  );
  assert.ok(relCfg.config);
  const byOrigin = await resolveRepoProjectId(
    { cmd: realCmd, bbCli, t: T },
    altClone,
    "proj_alpha",
    relCfg.config,
  );
  assert.deepEqual(byOrigin, { ok: true, projectId: "proj_beta" });
  assert.equal(existsSync(join(altClone, ".git", "orchestrator-leaks.json")), false);

  // 3. Ambiguity (2 projects at same path, delegation project not among them):
  //    resolveRepoProjectId → ambiguous; settingsProjectId → release-settings-ambiguous
  const { cli: ambigCli } = makePresetBbCli({
    projects: [
      { id: "proj_x", path: innerRepo },
      { id: "proj_y", path: innerRepo },
    ],
  });
  const ambigRes = await resolveRepoProjectId(
    { cmd: realCmd, bbCli: ambigCli, t: T },
    innerRepo,
    "proj_alpha",
    null,
  );
  assert.equal(ambigRes.ok, false);
  if (!ambigRes.ok) assert.equal(ambigRes.kind, "ambiguous");
  await assert.rejects(
    () => settingsProjectId({ cmd: realCmd, bbCli: ambigCli, t: T }, innerRepo, "proj_alpha", null),
    (e: any) => e.code === "release-settings-ambiguous",
  );

  // 4. Zero candidates without failure: settingsProjectId → release-settings-unknown
  const { cli: emptyCli } = makePresetBbCli({ projects: [] });
  await assert.rejects(
    () => settingsProjectId({ cmd: realCmd, bbCli: emptyCli, t: T }, innerRepo, "proj_alpha", null),
    (e: any) => e.code === "release-settings-unknown",
  );

  // 5. Merge behavior with empty vs non-empty projectConfigs
  const makeMergeFixture = (opts: {
    hasProjectConfigs: boolean;
    resolveRepoProject?: MergeDeps["resolveRepoProject"];
    loadPolicyForProject?: MergeDeps["loadPolicyForProject"];
  }) => {
    const store = makeStore();
    const row = store.insert({
      taskKey: "MG-1",
      projectId: "proj_alpha",
      coordinatorThreadId: "thr_example1",
      level: "simple",
      route: "simple",
      preset: "simple",
      provider: "claude-code",
      round: 1,
    });
    store.setRoundResult(row.id, { sha: featSha, branch: "feat/task", commits: 1, dirty: false, envId: null });
    store.setStatus(row.id, "done");
    const warnings: string[] = [];
    const seenPolicyPids: (string | null | undefined)[] = [];
    const deps: MergeDeps = {
      store,
      bbCli,
      git: async (repo, args) => {
        const r = await realCmd.run("git", ["-C", repo, ...args]);
        return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr };
      },
      environment: async () => ({ path: innerRepo }),
      threads: { send: async () => undefined },
      callerIsCoordinator: async () => true,
      delegate: async () => ({ delegationId: 99, threadId: "thr_fix" }),
      hasProjectConfigs: () => opts.hasProjectConfigs,
      resolveRepoProject: opts.resolveRepoProject,
      loadPolicyForProject: async (pid) => {
        seenPolicyPids.push(pid);
        if (opts.loadPolicyForProject) return opts.loadPolicyForProject(pid);
        return { ...BASE_GLOBAL_LOAD, projectId: pid ?? null, source: "global" };
      },
      log: { warn: (m) => warnings.push(m) },
      t: T,
    };
    return { store, row, warnings, seenPolicyPids, deps };
  };

  // (a) Empty projectConfigs → resolveRepoProject is NOT called
  let repoResolveCalls = 0;
  const mEmpty = makeMergeFixture({
    hasProjectConfigs: false,
    resolveRepoProject: async () => {
      repoResolveCalls++;
      return { ok: true, projectId: "proj_beta" };
    },
  });
  const dryRes = await runMerge(
    { ref: String(mEmpty.row.id), callerThreadId: "thr_example1", dryRun: true },
    mEmpty.deps,
  );
  assert.equal(dryRes.ok, true);
  assert.equal(repoResolveCalls, 0);

  // (b) Non-empty projectConfigs + git/bb failure → fail-closed repo-project-unresolved (no origin token leaked)
  const mFail = makeMergeFixture({
    hasProjectConfigs: true,
    resolveRepoProject: async () => ({
      ok: false,
      kind: "failure",
      reason: "git worktree list failed (exit 128)",
    }),
  });
  await assert.rejects(
    () => runMerge({ ref: String(mFail.row.id), callerThreadId: "thr_example1", dryRun: true }, mFail.deps),
    (e: any) =>
      e.code === "repo-project-unresolved" &&
      !e.message.includes("example.invalid") &&
      e.message.includes("proj_alpha"),
  );
  assert.equal(mFail.seenPolicyPids.length, 0);

  // (c) Non-empty projectConfigs + ambiguity → fail-closed repo-project-unresolved
  const mAmbig = makeMergeFixture({
    hasProjectConfigs: true,
    resolveRepoProject: async () => ({
      ok: false,
      kind: "ambiguous",
      candidates: ["proj_x", "proj_y"],
      reason: "ambiguous projects: proj_x, proj_y",
    }),
  });
  await assert.rejects(
    () => runMerge({ ref: String(mAmbig.row.id), callerThreadId: "thr_example1", dryRun: true }, mAmbig.deps),
    (e: any) => e.code === "repo-project-unresolved",
  );
  assert.equal(mAmbig.seenPolicyPids.length, 0);

  // (d) Non-empty projectConfigs + clean no-match → warns and falls back to delegation.project_id
  const mNoMatch = makeMergeFixture({
    hasProjectConfigs: true,
    resolveRepoProject: async () => ({
      ok: false,
      kind: "no-match",
      reason: "no project matched",
    }),
  });
  const nmOut = await runMerge(
    { ref: String(mNoMatch.row.id), callerThreadId: "thr_example1", dryRun: true },
    mNoMatch.deps,
  );
  assert.equal(nmOut.ok, true);
  assert.deepEqual(mNoMatch.seenPolicyPids, ["proj_alpha"]);
  assert.ok(mNoMatch.warnings.some((w) => w.includes("proj_alpha")));

  // (e) Non-empty projectConfigs + nested repo resolves proj_beta → wins over proj_alpha with warning, 0 leaks snapshot
  const mNested = makeMergeFixture({
    hasProjectConfigs: true,
    resolveRepoProject: (r, d) => resolveRepoProjectId({ cmd: realCmd, bbCli, t: T }, r, d, relCfg.config),
  });
  const nestedOut = await runMerge(
    { ref: String(mNested.row.id), callerThreadId: "thr_example1", dryRun: true },
    mNested.deps,
  );
  assert.equal(nestedOut.ok, true);
  assert.deepEqual(mNested.seenPolicyPids, ["proj_beta"]);
  assert.ok(mNested.warnings.some((w) => w.includes("proj_beta") && w.includes("proj_alpha")));
  assert.equal(existsSync(join(innerRepo, ".git", "orchestrator-leaks.json")), false);

  // 6. Task linked to proj_beta delegated from proj_alpha thread → uses proj_beta policy
  const pcBetaRoute = JSON.stringify({
    proj_beta: {
      policy: {
        routes: { "alpha-med": { preset: "alpha-med", provider: "codex" } },
        levels: { medium: { chain: ["alpha-med"] } },
      },
    },
  });
  const fixCross = makeDelegateFixture(pcBetaRoute, { "CROSS-1": "proj_beta", "UNLINKED-1": "" });
  const crossRes = await runDelegate(
    {
      taskKey: "CROSS-1",
      level: "medium",
      caller: makeCaller("proj_alpha"),
    },
    fixCross.deps,
  );
  assert.equal(crossRes.route, "alpha-med");

  // Unlinked task → falls back to caller.projectId (`proj_alpha`, which uses global `medium`)
  const seenUnlinkedPids: (string | null | undefined)[] = [];
  const origLoader = fixCross.deps.loadPolicyForProject!;
  fixCross.deps.loadPolicyForProject = async (pid) => {
    seenUnlinkedPids.push(pid);
    return origLoader(pid);
  };
  await runDelegate(
    {
      taskKey: "UNLINKED-1",
      level: "medium",
      caller: makeCaller("proj_alpha"),
    },
    fixCross.deps,
  ).catch(() => undefined);
  assert.equal(seenUnlinkedPids[0], "proj_alpha");

  // 7. release-audit effective project order: release_repo_binding (matching release_id) →
  //    releases.settings_project_id → releases.project_id → delegations.project_id
  const raStore = makeStore();
  const relRow = raStore.insertRelease(
    {
      taskKey: "RA-1",
      projectId: "proj_rel",
      coordinatorThreadId: "thr_example1",
      repoPath: innerRepo,
      branch: "main",
      targetAction: "push",
      targetBranch: "main",
      settingsProjectId: "proj_settings",
      repoRoot: innerRepo,
      commonDir: join(innerRepo, ".git"),
    },
    T,
  );
  const boundAttach = withReleaseRepoBinding(null, {
    project_id: "proj_beta",
    origin: "https://example.invalid/org/nested.git",
    git_common_dir: join(innerRepo, ".git"),
    has_untrusted_operator_metadata: false,
    has_unconfirmed_docs_map: false,
    release_id: relRow.id,
  });
  const { auditRow } = {
    auditRow: raStore.insertReleaseAuditBinding(
      relRow.id,
      {
        taskKey: "RA-1",
        projectId: "proj_alpha",
        coordinatorThreadId: "thr_example1",
        level: "release-audit",
        route: "audit",
        preset: "audit",
        provider: "claude-code",
        attach: boundAttach,
      },
      { auditPacketPath: "/tmp/p", auditHeadSha: innerHead },
    ),
  };
  assert.equal(delegationEffectiveProjectId(raStore, auditRow), "proj_beta");

  // Mismatched release_id in binding is ignored → falls through to releases.settings_project_id
  const wrongBindingRow = {
    ...auditRow,
    attach: withReleaseRepoBinding(null, {
      project_id: "proj_wrong",
      origin: "https://example.invalid/org/nested.git",
      git_common_dir: join(innerRepo, ".git"),
      has_untrusted_operator_metadata: false,
      has_unconfirmed_docs_map: false,
      release_id: relRow.id + 999,
    }),
  };
  assert.equal(delegationEffectiveProjectId(raStore, wrongBindingRow), "proj_settings");

  // 8. spec-gate.ts never calls `git worktree list` or `bb project list` to choose policy
  const spyCmdCalls: string[][] = [];
  const spyCmd: CmdRunner = {
    run: async (bin, args) => {
      spyCmdCalls.push([bin, ...args]);
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    },
  };
  const alphaSpecPolicy: Policy = { ...BASE_GLOBAL_LOAD.policy!, specBeforeCode: true };
  assert.equal(isSpecBeforeCodeEnforced({ workGraphMode: "off", policy: BASE_GLOBAL_LOAD.policy }), false);
  assert.equal(isSpecBeforeCodeEnforced({ workGraphMode: "off", policy: alphaSpecPolicy }), true);
  await assert.rejects(
    () =>
      verifySpecBeforeCodeGate({
        taskKey: "SG-1",
        role: "executor",
        level: "medium",
        store: makeStore(),
        cmd: spyCmd,
        policy: alphaSpecPolicy,
        workGraphMode: "off",
      }),
    (e: any) => e.code === "spec-gate-violation",
  );
  assert.equal(
    spyCmdCalls.some((c) => c.join(" ").includes("worktree list") || c.join(" ").includes("project list")),
    false,
  );
});

// ── P6: Propagation across watchdog, workgraph, store timeout resolver, release docs gate, configure ──

test("PLUG-532 (P6) watchdog timers, coordinatorIdleMinutes, coordinatorFailover, noteCoordinatorFailoverPolicy", async () => {
  const store = makeStore();
  let nowMs = T0;
  const sends: Array<{ threadId: string; text: string }> = [];

  const pc = JSON.stringify({
    proj_alpha: {
      policy: {
        routes: { simple: { firstResponseSeconds: 30 } },
        timing: { coordinatorIdleMinutes: 1 },
        coordinatorFailover: {
          enabled: true,
          chain: [{ provider: "codex", model: "m-failover" }],
          cooldownMinutes: 1,
          maxFailoversPerHour: 2,
        },
      },
    },
  });
  const parsed = parseProjectConfigs(pc, BASE_GLOBAL_LOAD, {
    globalRawText: BASE_POLICY_TEXT,
    t: T,
  });
  const alphaPolicy = resolveProjectPolicyFromParsed(parsed, "proj_alpha").policy!;
  assert.equal(alphaPolicy.routes.simple?.firstResponseSeconds, 30);
  assert.equal(alphaPolicy.timing?.coordinatorIdleMinutes, 1);

  // noteCoordinatorFailoverPolicy sets epoch when enabled in at least one valid layer
  noteCoordinatorFailoverPolicy(store, parsed.globalLoad.policy, T0, true);
  assert.ok(store.metaGet("coord_failover_epoch"));
  noteCoordinatorFailoverPolicy(store, parsed.globalLoad.policy, T0, false);
  assert.equal(store.metaGet("coord_failover_epoch"), undefined);
  noteCoordinatorFailoverPolicy(store, parsed.globalLoad.policy, T0, true);

  // Running delegation in proj_alpha (firstResponseSeconds=30) vs proj_beta (global 120)
  const alphaRow = store.insert({
    taskKey: "WD-A1",
    projectId: "proj_alpha",
    coordinatorThreadId: "thr_example1",
    level: "simple",
    route: "simple",
    preset: "simple",
    provider: "claude-code",
    round: 1,
  });
  store.setThreadInfo(alphaRow.id, "thr_exec_a");
  store.setStatus(alphaRow.id, "running");
  store.setTurnStarted(alphaRow.id, T0);

  const betaRow = store.insert({
    taskKey: "WD-B1",
    projectId: "proj_beta",
    coordinatorThreadId: "thr_example1",
    level: "simple",
    route: "simple",
    preset: "simple",
    provider: "claude-code",
    round: 1,
  });
  store.setThreadInfo(betaRow.id, "thr_exec_b");
  store.setStatus(betaRow.id, "running");
  store.setTurnStarted(betaRow.id, T0);

  const threadsMap = new Map<string, WatchdogThreadDto>([
    ["thr_exec_a", { id: "thr_exec_a", status: "active", projectId: "proj_alpha" }],
    ["thr_exec_b", { id: "thr_exec_b", status: "active", projectId: "proj_beta" }],
    ["thr_example1", { id: "thr_example1", status: "idle", projectId: "proj_alpha" }],
  ]);

  const wd = createWatchdog({
    store,
    bbCli: makePresetBbCli().cli,
    threads: {
      get: async ({ threadId }) => threadsMap.get(threadId) ?? { id: threadId, status: "idle" },
      stop: async () => undefined,
      update: async () => undefined,
      send: async ({ threadId, input }) => {
        sends.push({ threadId, text: String((input as any)?.[0]?.text ?? "") });
      },
      output: async () => ({ output: "" }),
      events: { list: async () => [] },
      queuedMessages: { list: async () => [], delete: async () => undefined },
    },
    loadPolicy: async () => parsed.globalLoad,
    loadPolicyForProject: async (pid) => resolveProjectPolicyFromParsed(parsed, pid),
    policyForProject: (pid) =>
      resolveProjectPolicyFromParsed(parsed, pid).policy ?? parsed.globalLoad.policy,
    hasAnyCoordinatorFailoverEnabled: () => true,
    dispatch: async () => ({ threadId: "thr_reissued", status: "running", setupErrors: [] }),
    finalize: async () => ({ status: "running", setupErrors: [] }),
    retrySetup: async () => [],
    enqueue: (fn) => fn(),
    now: () => nowMs,
    t: T,
  });

  // At T0 + 45s: proj_alpha (30s) stalls, proj_beta (120s) stays running!
  nowMs = T0 + 45_000;
  await wd.checkTimers();
  assert.equal(store.get(alphaRow.id)?.status, "stalled");
  assert.equal(store.get(betaRow.id)?.status, "running");
});

test("PLUG-532 (P6) setNodeTimeoutResolver(node, projectId), workgraph node_policy, verifyReleaseDocumentsGate with specBeforeCode in layer, and configure instructionsText", async () => {
  const pc = JSON.stringify({
    proj_alpha: {
      policy: {
        node_policy: { code: { timeout_seconds: 180 } },
        specBeforeCode: true,
        levels: {
          "alpha-only": { description: "Alpha dedicated level", chain: ["medium"] },
          "release-audit": { role: "auditor", chain: ["alpha-audit"], autoFallback: true },
        },
        routes: {
          "alpha-audit": { preset: "alpha-audit", provider: "codex" },
        },
      },
    },
  });
  const parsed = parseProjectConfigs(pc, BASE_GLOBAL_LOAD, {
    globalRawText: BASE_POLICY_TEXT,
    t: T,
  });

  // 1. store.setNodeTimeoutResolver(node, projectId) computes node_alarm_at per project
  const store = makeStore();
  const resolverCalls: Array<{ node: string; projectId: string | null | undefined }> = [];
  store.setNodeTimeoutResolver((node, projectId) => {
    resolverCalls.push({ node, projectId });
    const p =
      resolveProjectPolicyFromParsed(parsed, projectId).policy ??
      parsed.globalLoad.policy;
    return getNodeTimeoutSeconds(p, node);
  });

  store.insertTask(
    {
      taskKey: "TM-ALPHA",
      projectId: "proj_alpha",
      coordinatorThreadId: "thr_example1",
      route: "fix",
      level: "simple",
      priority: 10,
      confirmationMode: "auto",
      actor: "owner",
    },
    T0,
  );
  store.transitionTask(
    {
      taskKey: "TM-ALPHA",
      expectedNode: "start",
      expectedStatus: "queued",
      toNode: "code",
      toStatus: "running",
      actor: "run-queue",
      reason: "queue-take",
    },
    T0 + 1000,
  );
  assert.deepEqual(resolverCalls, [{ node: "code", projectId: "proj_alpha" }]);
  assert.equal(store.getTask("TM-ALPHA")?.node_alarm_at, T0 + 1000 + 180_000);

  store.insertTask(
    {
      taskKey: "TM-BETA",
      projectId: "proj_beta",
      coordinatorThreadId: "thr_example1",
      route: "fix",
      level: "simple",
      priority: 10,
      confirmationMode: "auto",
      actor: "owner",
    },
    T0,
  );
  store.transitionTask(
    {
      taskKey: "TM-BETA",
      expectedNode: "start",
      expectedStatus: "queued",
      toNode: "code",
      toStatus: "running",
      actor: "run-queue",
      reason: "queue-take",
    },
    T0 + 1000,
  );
  // proj_beta uses global node_policy.code.timeout_seconds = 1200
  assert.equal(store.getTask("TM-BETA")?.node_alarm_at, T0 + 1000 + 1200_000);

  // 2. verifyReleaseDocumentsGate enforces specBeforeCode: true from project layer (while global is false)
  const repoDir = makeTempDir("orch-p6-reldocs-");
  const baseSha = initGitRepo(repoDir, "https://example.invalid/org/alpha.git");
  writeFileSync(join(repoDir, "app.ts"), "export const x = 1;\n");
  execFileSync("git", ["add", "app.ts"], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "add code without spec"], { cwd: repoDir });
  const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();

  const alphaPolicy = resolveProjectPolicyFromParsed(parsed, "proj_alpha").policy!;
  const betaPolicy = resolveProjectPolicyFromParsed(parsed, "proj_beta").policy!;
  const realCmd = createCmd();

  // Under global / proj_beta policy (specBeforeCode: false) → gate passes
  await verifyReleaseDocumentsGate({
    taskKey: "REL-DOCS-1",
    store: makeStore(),
    cmd: realCmd,
    repoRoot: repoDir,
    publishedSha: headSha,
    remoteBaseSha: baseSha,
    policy: betaPolicy,
    workGraphMode: "off",
  });

  // Under proj_alpha policy (specBeforeCode: true) → gate refuses with spec-gate-violation!
  await assert.rejects(
    () =>
      verifyReleaseDocumentsGate({
        taskKey: "REL-DOCS-1",
        store: makeStore(),
        cmd: realCmd,
        repoRoot: repoDir,
        publishedSha: headSha,
        remoteBaseSha: baseSha,
        policy: alphaPolicy,
        workGraphMode: "off",
      }),
    (e: any) => e.code === "spec-gate-violation",
  );

  // 3. Injected coordinator rule (§3, bb.agents.configure) uses thread's project effective policy
  const host = createFakePluginHost({
    pluginId: "orchestrator",
    dataDir: makeTempDir("orch-p6-cfg-"),
    settings: {
      policy: BASE_POLICY_TEXT,
      projectConfigs: pc,
      language: "ru",
      defaultRole: "orchestrator",
    },
    agentSkillIds: ["orchestrator-setup-ru", "orchestrator-coordinator-ru"],
  });
  await createPlugin(host.bb, { bbCli: makePresetBbCli().cli });

  const alphaCfg = await host.harness.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({
      thread: { id: "thr_coord_alpha", parentThreadId: null },
      project: { id: "proj_alpha" },
    }),
  );
  const betaCfg = await host.harness.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({
      thread: { id: "thr_coord_beta", parentThreadId: null },
      project: { id: "proj_beta" },
    }),
  );
  assert.match(alphaCfg?.instructions ?? "", /alpha-only/);
  assert.doesNotMatch(betaCfg?.instructions ?? "", /alpha-only/);
});

test("PLUG-532 (P3 & P6) runHelper project route/--preset and runRelease project-policy-invalid + project release-audit/specBeforeCode", async () => {
  // 1. runHelper picks project route and allows --preset only from project routes
  const pcHelper = JSON.stringify({
    proj_alpha: {
      policy: {
        routes: {
          "alpha-h": { preset: "alpha-helper", provider: "claude-code" },
        },
        levels: {
          simple: { chain: ["alpha-h"] },
        },
      },
    },
  });
  const parsedH = parseProjectConfigs(pcHelper, BASE_GLOBAL_LOAD, {
    globalRawText: BASE_POLICY_TEXT,
    t: T,
  });
  const hStore = makeStore();
  hStore.setThreadRole("thr_example1", "orchestrator", "owner");
  const hDeps: HelperDeps = {
    store: hStore,
    threads: {
      get: async ({ threadId }) => ({ id: threadId, status: "active" }),
      spawn: async () => ({ id: "thr_h_alpha" }),
      send: async () => undefined,
      stop: async () => undefined,
      list: async () => [],
      events: { list: async () => [] },
    },
    enqueue: (fn) => fn(),
    loadPolicy: async () => parsedH.globalLoad,
    loadPolicyForProject: async (pid) => resolveProjectPolicyFromParsed(parsedH, pid),
    policyForProject: (pid) =>
      resolveProjectPolicyFromParsed(parsedH, pid).policy ?? parsedH.globalLoad.policy,
    helpers: () => ({ maxActive: 3, defaultLevel: "simple" }),
    callerFacts: async (threadId): Promise<HelperCallerFacts> => ({
      threadId,
      parentThreadId: null,
      originPluginId: null,
      projectId: "proj_alpha",
      environmentId: "env_1",
      status: "active",
    }),
    presetShow: async (preset) => ({ providerId: "claude-code", modelId: `m-${preset}` }),
    t: T,
    now: () => T0,
  };
  const hAlpha = await runHelper({ threadId: "thr_example1", prompt: "do work" }, hDeps);
  assert.equal(hAlpha.preset, "alpha-helper");

  // --preset alpha-helper succeeds for proj_alpha, refused for proj_beta (not in proj_beta routes)
  const hAlphaPreset = await runHelper(
    { threadId: "thr_example1", prompt: "by preset", preset: "alpha-helper" },
    hDeps,
  );
  assert.equal(hAlphaPreset.preset, "alpha-helper");
  await assert.rejects(
    () =>
      runHelper(
        { threadId: "thr_example1", prompt: "foreign preset", preset: "alpha-helper" },
        {
          ...hDeps,
          callerFacts: async (threadId) => ({
            threadId,
            parentThreadId: null,
            originPluginId: null,
            projectId: "proj_beta",
            environmentId: "env_1",
            status: "active",
          }),
        },
      ),
    (e: any) => /not in the policy/.test(e.message),
  );

  // 2. runRelease refuses project-policy-invalid when release repository's project layer is broken
  const relRepo = makeTempDir("orch-p3-release-");
  const baseSha = initGitRepo(relRepo, "https://example.invalid/org/alpha.git");
  execFileSync("git", ["checkout", "-q", "-b", "feat/rel"], { cwd: relRepo });
  writeFileSync(join(relRepo, "code.ts"), "export const v = 1;\n");
  execFileSync("git", ["add", "code.ts"], { cwd: relRepo });
  execFileSync("git", ["commit", "-q", "-m", "feat: code"], { cwd: relRepo });
  const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: relRepo, encoding: "utf8" }).trim();

  const relStore = makeStore();
  const execRow = relStore.insert({
    taskKey: "REL-1",
    projectId: "proj_alpha",
    coordinatorThreadId: "thr_example1",
    level: "medium",
    route: "medium",
    preset: "medium",
    provider: "codex",
    round: 1,
  });
  relStore.setThreadInfo(execRow.id, "thr_exec_rel");
  relStore.setRoundResult(execRow.id, {
    sha: headSha,
    branch: "feat/rel",
    commits: 1,
    dirty: false,
    envId: "env_exec",
  });
  relStore.setStatus(execRow.id, "done");
  const revRow = relStore.insert({
    taskKey: "REL-1",
    projectId: "proj_alpha",
    coordinatorThreadId: "thr_example1",
    level: "review",
    route: "review",
    preset: "review",
    provider: "claude-code",
    round: 1,
    continueFrom: headSha,
  });
  relStore.setThreadInfo(revRow.id, "thr_rev_rel");
  relStore.setStatus(revRow.id, "done");

  const relCfg = parseReleaseConfig(
    JSON.stringify({
      commitIdentity: "Test Author <test@example.invalid>",
      defaults: { target: { branch: "main", action: "push" } },
      projects: { proj_alpha: { target: { branch: "main", action: "push" } } },
    }),
    T,
  );
  assert.ok(relCfg.config);

  const brokenParsed = parseProjectConfigs(
    JSON.stringify({ proj_alpha: { badReleaseKey: true } }),
    BASE_GLOBAL_LOAD,
    { globalRawText: BASE_POLICY_TEXT, t: T },
  );
  const { cli: relBbCli } = makePresetBbCli({
    linkedProjectByTask: { "REL-1": "proj_alpha" },
    projects: [{ id: "proj_alpha", path: relRepo, gitRemoteUrl: "https://example.invalid/org/alpha.git" }],
  });
  const relSpawns: unknown[] = [];
  const realCmd = createCmd();
  const hooksDir = makeTempDir("orch-hooks-");
  const relDeps: ReleaseDeps = {
    store: relStore,
    cmd: realCmd,
    bbCli: relBbCli,
    threads: {
      get: async ({ threadId }) => ({
        id: threadId,
        status: "idle",
        environmentPath: relRepo,
        environmentBranchName: "feat/rel",
      }),
      send: async () => undefined,
      output: async () => ({ output: '{"verdict":"OK","blockers":0}' }),
      events: { list: async () => [] },
    },
    stepsDeps: {
      store: relStore,
      bbCli: relBbCli,
      threads: {
        spawn: async (a: unknown) => {
          relSpawns.push(a);
          return { id: "thr_audit_1" };
        },
        get: async ({ threadId }: { threadId: string }) => ({ id: threadId, status: "running" }),
        stop: async () => undefined,
        send: async () => undefined,
        update: async () => undefined,
        updatePluginMetadata: async () => undefined,
      } as unknown as DelegateThreads,
      primaryHostId: async () => "host_test1",
      cmd: realCmd,
      t: T,
    },
    loadPolicy: async () => brokenParsed.globalLoad,
    loadPolicyForProject: async (pid) => resolveProjectPolicyFromParsed(brokenParsed, pid),
    loadReleaseConfig: () => relCfg,
    probes: {
      roleByThreadId: () => "orchestrator",
      delegationByThreadId: () => undefined,
      hasFreshDispatching: () => false,
    },
    hooksDir: () => hooksDir,
    packetDir: () => makeTempDir("orch-pkt-"),
    enqueue: (fn) => fn(),
    now: () => T0,
    t: T,
  };

  await assert.rejects(
    () =>
      runRelease(
        {
          taskKey: "REL-1",
          caller: makeCaller("proj_alpha"),
        },
        relDeps,
      ),
    (e: any) =>
      e.code === "project-policy-invalid" &&
      /projectConfigs\.proj_alpha\.badReleaseKey/.test(e.message),
  );
  assert.equal(relSpawns.length, 0);
  assert.equal(relStore.activeReleaseByTask("REL-1"), undefined);
  assert.notEqual(baseSha, headSha);
});
