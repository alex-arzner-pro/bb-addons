/**
 * PLUG-532 (P3 CLI / P5 CLI / P7): CLI tests for `bb orchestrator project-config`,
 * `--project <id>` on `policy` and `instructions`, `config set`/`set projectConfigs`,
 * owner-only gates, nested repo `cwd` detection, and status/warning isolation.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createPlugin } from "../server.js";
import type { BbCli, BbCliResult } from "../src/bb-cli.js";
import { createCmd, type CmdRunner } from "../src/cmd.js";
import { makeTempDir } from "./helpers/temp.js";

const GLOBAL_POLICY = JSON.stringify({
  version: 1,
  limits: { maxActive: 3, perLevel: { medium: 2 } },
  levels: {
    complex: { chain: ["complex"], autoFallback: true },
    medium: { chain: ["medium", "simple"], autoFallback: true },
    simple: { chain: ["simple", "simple-alt"], autoFallback: true },
    review: { role: "auditor", chain: ["review"], autoFallback: true },
    "release-audit": { role: "auditor", chain: ["audit"], autoFallback: true },
  },
  routes: {
    complex: { preset: "complex", provider: "claude-code" },
    medium: { preset: "medium", provider: "codex" },
    simple: { preset: "simple", provider: "acp-opencode" },
    "simple-alt": { preset: "simple-alt", provider: "acp-opencode" },
    review: { preset: "review", provider: "claude-code" },
    audit: { preset: "audit", provider: "claude-code" },
  },
});

const ok = (stdout = ""): BbCliResult => ({ exitCode: 0, stdout, stderr: "" });

function makeFakeCli(
  projects: Array<{ id: string; path: string }> = [],
  respond?: (args: string[]) => BbCliResult | undefined,
): BbCli {
  return {
    run: async (args) => {
      const custom = respond?.(args);
      if (custom) return custom;
      const key = args.join(" ");
      if (key.startsWith("tasks preset list")) {
        return ok(
          JSON.stringify({
            presets: [
              { name: "complex", id: "p-c" },
              { name: "medium", id: "p-m" },
              { name: "simple", id: "p-s" },
              { name: "simple-alt", id: "p-sa" },
              { name: "review", id: "p-r" },
              { name: "audit", id: "p-a" },
              { name: "alpha-p", id: "p-ap" },
            ],
          }),
        );
      }
      if (key.startsWith("project list")) {
        return ok(
          JSON.stringify(
            projects.map((p) => ({
              id: p.id,
              sources: [{ type: "local_path", path: p.path, isDefault: true }],
            })),
          ),
        );
      }
      return ok();
    },
  };
}

function initGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test Author"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: dir });
  writeFileSync(join(dir, "README.md"), "# repo\n");
  execFileSync("git", ["add", "README.md"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
}

async function createCliHost(opts: {
  settings?: Record<string, string | boolean>;
  cli?: BbCli;
  cmd?: CmdRunner;
} = {}) {
  const savedWrites: Record<string, unknown>[] = [];
  const warnings: string[] = [];
  const needsConfigMessages: string[] = [];

  const host = createFakePluginHost({
    pluginId: "orchestrator",
    dataDir: makeTempDir("orch-pc-cli-"),
    settings: {
      policy: GLOBAL_POLICY,
      language: "ru",
      ...(opts.settings ?? {}),
    },
    agentSkillIds: [
      "orchestrator-setup",
      "orchestrator-coordinator",
      "orchestrator-setup-ru",
      "orchestrator-coordinator-ru",
    ],
  });

  // Spy on experimental_set, log.warn, status.needsConfiguration
  const origSet = (host.bb.settings as any).experimental_set?.bind(host.bb.settings);
  (host.bb.settings as any).experimental_set = async (patch: Record<string, unknown>) => {
    savedWrites.push(patch);
    if (origSet) return await origSet(patch);
  };
  const origWarn = host.bb.log.warn.bind(host.bb.log);
  host.bb.log.warn = (msg: string) => {
    warnings.push(msg);
    return origWarn(msg);
  };
  const origNeeds = host.bb.status.needsConfiguration.bind(host.bb.status);
  host.bb.status.needsConfiguration = (msg: string) => {
    needsConfigMessages.push(msg);
    return origNeeds(msg);
  };

  // Patch bb.settings.define so experimental_set on the returned handle is also spied.
  const origDefine = host.bb.settings.define.bind(host.bb.settings);
  host.bb.settings.define = ((schema: any) => {
    const handle = origDefine(schema);
    const origHandleSet = (handle as any).experimental_set?.bind(handle);
    (handle as any).experimental_set = async (patch: Record<string, unknown>) => {
      savedWrites.push(patch);
      if (origHandleSet) return await origHandleSet(patch);
    };
    return handle;
  }) as typeof host.bb.settings.define;

  await createPlugin(host.bb, {
    bbCli: opts.cli ?? makeFakeCli(),
    cmd: opts.cmd ?? createCmd(),
  });

  return { host, savedWrites, warnings, needsConfigMessages };
}

test("PLUG-532 (P7) project-config show (all & --project) reports layer, policy, projectLimits, inactiveFields", async () => {
  const pc = JSON.stringify({
    proj_alpha: {
      policy: {
        routes: { medium: { firstResponseSeconds: 240 } },
        limits: { maxActive: 2 },
      },
      approvalMode: "auto",
      maxActiveTasks: 1,
    },
    proj_beta: {
      unknownField: 123,
    },
  });
  const { host, needsConfigMessages, warnings } = await createCliHost({
    settings: { projectConfigs: pc },
  });

  // P3: broken layer proj_beta does NOT trigger needsConfiguration, logs warning once
  assert.equal(needsConfigMessages.length, 0);
  const pcWarns = warnings.filter((w) => w.includes("projectConfigs.proj_beta.unknownField"));
  assert.equal(pcWarns.length, 1);

  // show without project → full dict & summary of every layer
  const showAll = await host.harness.runCli(["project-config", "show", "--json"], {
    cwd: makeTempDir("orch-nogit-"),
  });
  assert.equal(showAll.exitCode, 0);
  const allBody = JSON.parse(showAll.stdout);
  assert.equal(allBody.projectId, null);
  assert.equal(allBody.layers.length, 2);
  const alphaSum = allBody.layers.find((l: any) => l.projectId === "proj_alpha");
  const betaSum = allBody.layers.find((l: any) => l.projectId === "proj_beta");
  assert.equal(alphaSum.valid, true);
  assert.equal(betaSum.valid, false);
  assert.equal(betaSum.firstError.path, "projectConfigs.proj_beta.unknownField");

  // show --project proj_alpha --json → layer, policy, projectLimits, inactiveFields
  const showAlpha = await host.harness.runCli([
    "project-config",
    "show",
    "--project",
    "proj_alpha",
    "--json",
  ]);
  assert.equal(showAlpha.exitCode, 0);
  const alphaBody = JSON.parse(showAlpha.stdout);
  assert.equal(alphaBody.ok, true);
  assert.equal(alphaBody.projectId, "proj_alpha");
  assert.equal(alphaBody.source, "project");
  assert.equal(alphaBody.policy.routes.medium.firstResponseSeconds, 240);
  assert.deepEqual(alphaBody.projectLimits, { maxActive: 2 });
  assert.equal(alphaBody.maxActiveTasks, 1);
  // §41.9 п.12 (r34.56): Wave 2 behavioral fields are active; inactiveFields is always empty and inactiveFieldsNote is absent.
  assert.deepEqual(alphaBody.inactiveFields, []);
  assert.equal("inactiveFieldsNote" in alphaBody, false);

  // validate --project proj_beta → exit 1, project-policy-invalid
  const valBeta = await host.harness.runCli([
    "project-config",
    "validate",
    "--project",
    "proj_beta",
    "--json",
  ]);
  assert.equal(valBeta.exitCode, 1);
  const valBetaBody = JSON.parse(valBeta.stdout);
  assert.equal(valBetaBody.error.code, "project-policy-invalid");
  assert.match(valBetaBody.error.message, /projectConfigs\.proj_beta\.unknownField/);

  // policy validate without project → exit 0, broken layer surfaced as warning
  const valGlobal = await host.harness.runCli(["policy", "validate", "--json"]);
  assert.equal(valGlobal.exitCode, 0);
  const valGlobalBody = JSON.parse(valGlobal.stdout);
  assert.equal(valGlobalBody.ok, true);
  assert.ok(
    valGlobalBody.warnings.some((w: any) => w.path === "projectConfigs.proj_beta.unknownField"),
  );
});

test("PLUG-532 (P7) project-config set/unset/reset validation, warnings, other-layer tolerance, broken JSON", async () => {
  const prevEnv = process.env.BB_THREAD_ID;
  delete process.env.BB_THREAD_ID;
  try {
    const { host, savedWrites } = await createCliHost({
      settings: {
        projectConfigs: JSON.stringify({
          proj_beta: { badBrokenKey: true },
        }),
      },
    });

    // Valid set on proj_alpha succeeds EVEN THOUGH proj_beta is broken (warning returned)
    const setOk = await host.harness.runCli([
      "project-config",
      "set",
      "--project",
      "proj_alpha",
      "policy.routes.medium.firstResponseSeconds",
      "240",
      "--json",
    ]);
    assert.equal(setOk.exitCode, 0, setOk.stderr || setOk.stdout);
    const setOkBody = JSON.parse(setOk.stdout);
    assert.equal(setOkBody.ok, true);
    assert.ok(
      setOkBody.warnings.some((w: any) => w.path === "projectConfigs.proj_beta.badBrokenKey"),
    );
    assert.equal(savedWrites.length, 1);
    const writtenDict = JSON.parse(String(savedWrites[0]!.projectConfigs));
    assert.equal(writtenDict.proj_alpha.policy.routes.medium.firstResponseSeconds, 240);

    // Structural errors reject write (0 new calls to experimental_set)
    const writesBefore = savedWrites.length;
    for (const [pathStr, valStr] of [
      ["policy.routes.badnew", '{"preset":"p1"}'],
      ["policy.levels.medium.chain", '["missing-route"]'],
      ["policy.quotaGroupAliases", "{}"],
    ]) {
      const badSet = await host.harness.runCli([
        "project-config",
        "set",
        "--project",
        "proj_alpha",
        pathStr!,
        valStr!,
        "--json",
      ]);
      assert.equal(badSet.exitCode, 1, `expected failure for ${pathStr}`);
      const badBody = JSON.parse(badSet.stdout);
      assert.equal(badBody.error.code, "project-policy-invalid");
      assert.equal(savedWrites.length, writesBefore);
    }

    // parsePolicy warning-level fields (maxReviewRounds: 0) ARE written with exit 0 + warning
    const warnSet = await host.harness.runCli([
      "project-config",
      "set",
      "--project",
      "proj_alpha",
      "policy.maxReviewRounds",
      "0",
      "--json",
    ]);
    assert.equal(warnSet.exitCode, 0, warnSet.stderr || warnSet.stdout);
    const warnBody = JSON.parse(warnSet.stdout);
    assert.equal(warnBody.ok, true);
    assert.ok(
      warnBody.warnings.some(
        (w: any) => w.path === "projectConfigs.proj_alpha.policy.maxReviewRounds",
      ),
      `expected warning on maxReviewRounds, got ${JSON.stringify(warnBody.warnings)}`,
    );
    assert.equal(savedWrites.length, writesBefore + 1);

    // unset removes key; unsetting last key deletes the emptied layer
    const unset1 = await host.harness.runCli([
      "project-config",
      "unset",
      "--project",
      "proj_alpha",
      "policy.maxReviewRounds",
      "--json",
    ]);
    assert.equal(unset1.exitCode, 0);
    const unset2 = await host.harness.runCli([
      "project-config",
      "unset",
      "--project",
      "proj_alpha",
      "policy.routes.medium.firstResponseSeconds",
      "--json",
    ]);
    assert.equal(unset2.exitCode, 0);
    const afterUnset = JSON.parse(
      String(savedWrites[savedWrites.length - 1]!.projectConfigs),
    );
    assert.equal("proj_alpha" in afterUnset, false);

    // reset --project removes layer; reset --all writes ""
    const resetBeta = await host.harness.runCli([
      "project-config",
      "reset",
      "--project",
      "proj_beta",
      "--json",
    ]);
    assert.equal(resetBeta.exitCode, 0);
    assert.equal(savedWrites[savedWrites.length - 1]!.projectConfigs, "");

    // Broken saved JSON: set/unset/reset --project refuse; reset --all passes
    const brokenHost = await createCliHost({
      settings: { projectConfigs: "{broken-json" },
    });
    assert.ok(
      brokenHost.needsConfigMessages.some((m) => m.includes("projectConfigs")),
    );
    for (const args of [
      ["project-config", "set", "--project", "proj_alpha", "maxActiveTasks", "1", "--json"],
      ["project-config", "unset", "--project", "proj_alpha", "maxActiveTasks", "--json"],
      ["project-config", "reset", "--project", "proj_alpha", "--json"],
    ]) {
      const r = await brokenHost.host.harness.runCli(args);
      assert.equal(r.exitCode, 1);
      assert.equal(JSON.parse(r.stdout).error.code, "project-policy-invalid");
    }
    assert.equal(brokenHost.savedWrites.length, 0);

    const resetAll = await brokenHost.host.harness.runCli([
      "project-config",
      "reset",
      "--all",
      "--json",
    ]);
    assert.equal(resetAll.exitCode, 0);
    assert.equal(brokenHost.savedWrites.length, 1);
    assert.equal(brokenHost.savedWrites[0]!.projectConfigs, "");
  } finally {
    if (prevEnv !== undefined) process.env.BB_THREAD_ID = prevEnv;
  }
});

test("PLUG-532 (P7) owner-only gate, missing --project, config set / set projectConfigs validation", async () => {
  const prevEnv = process.env.BB_THREAD_ID;
  delete process.env.BB_THREAD_ID;
  try {
    const { host, savedWrites } = await createCliHost();

    // Mutation with ctx.threadId → permission-denied: owner-only, 0 writes
    for (const args of [
      ["project-config", "set", "--project", "proj_alpha", "maxActiveTasks", "2", "--json"],
      ["project-config", "unset", "--project", "proj_alpha", "maxActiveTasks", "--json"],
      ["project-config", "reset", "--all", "--json"],
    ]) {
      const r = await host.harness.runCli(args, { threadId: "thr_example1" });
      assert.equal(r.exitCode, 1);
      const b = JSON.parse(r.stdout);
      assert.equal(b.error.code, "permission-denied");
      assert.match(b.error.message, /owner-only/);
    }
    assert.equal(savedWrites.length, 0);

    // Mutation with BB_THREAD_ID env → permission-denied: owner-only, 0 writes
    process.env.BB_THREAD_ID = "thr_example1";
    const envDenied = await host.harness.runCli([
      "project-config",
      "set",
      "--project",
      "proj_alpha",
      "maxActiveTasks",
      "2",
      "--json",
    ]);
    assert.equal(envDenied.exitCode, 1);
    assert.equal(JSON.parse(envDenied.stdout).error.code, "permission-denied");
    assert.equal(savedWrites.length, 0);
    delete process.env.BB_THREAD_ID;

    // Mutation without --project → invalid-arguments
    for (const args of [
      ["project-config", "set", "maxActiveTasks", "2", "--json"],
      ["project-config", "unset", "maxActiveTasks", "--json"],
      ["project-config", "reset", "--json"],
    ]) {
      const r = await host.harness.runCli(args);
      assert.equal(r.exitCode, 1);
      assert.equal(JSON.parse(r.stdout).error.code, "invalid-arguments");
    }
    assert.equal(savedWrites.length, 0);

    // config set projectConfigs & set projectConfigs reject invalid JSON or invalid layer without write
    for (const args of [
      ["config", "set", "projectConfigs", "{bad-json", "--json"],
      ["config", "set", "projectConfigs", '{"proj_alpha":{"badKey":1}}', "--json"],
      ["set", "projectConfigs", "{bad-json", "--json"],
      ["set", "projectConfigs", '{"proj_alpha":{"badKey":1}}', "--json"],
    ]) {
      const r = await host.harness.runCli(args);
      assert.equal(r.exitCode, 1);
      assert.equal(JSON.parse(r.stdout).error.code, "project-policy-invalid");
    }
    assert.equal(savedWrites.length, 0);
  } finally {
    if (prevEnv !== undefined) process.env.BB_THREAD_ID = prevEnv;
    else delete process.env.BB_THREAD_ID;
  }
});

test("PLUG-532 (P5 & P7) policy show/validate and instructions with --project, nested repo cwd, git failure, zero leaks snapshot", async () => {
  const rootDir = makeTempDir("orch-nested-cli-");
  const outerRepo = join(rootDir, "outer");
  const innerRepo = join(outerRepo, "nested");
  const outsideDir = makeTempDir("orch-outside-cli-");
  initGitRepo(outerRepo);
  initGitRepo(innerRepo);

  const pc = JSON.stringify({
    proj_alpha: {
      policy: {
        levels: {
          "alpha-special": { description: "Alpha custom level", chain: ["medium"] },
        },
      },
    },
    proj_beta: {
      policy: {
        levels: {
          "beta-special": { description: "Beta custom level", chain: ["simple"] },
        },
        public: true,
      },
    },
    proj_broken: {
      unknownField: 1,
    },
  });

  const { host } = await createCliHost({
    settings: { projectConfigs: pc },
    cli: makeFakeCli([
      { id: "proj_alpha", path: outerRepo },
      { id: "proj_beta", path: innerRepo },
    ]),
  });

  // policy show from cwd inside nested repo without --project → proj_beta, projectSource="cwd"
  const fromNested = await host.harness.runCli(["policy", "show", "--json"], {
    cwd: innerRepo,
    projectId: "proj_alpha",
  });
  assert.equal(fromNested.exitCode, 0);
  const nestedBody = JSON.parse(fromNested.stdout);
  assert.equal(nestedBody.projectId, "proj_beta");
  assert.equal(nestedBody.projectSource, "cwd");
  assert.equal(nestedBody.source, "project");
  assert.ok(nestedBody.policy.levels["beta-special"]);
  assert.ok(nestedBody.zeroLeak.publicProjects.includes("proj_beta"));

  // Zero writeLeaksSnapshot files written by CLI
  assert.equal(existsSync(join(innerRepo, ".git", "orchestrator-leaks.json")), false);
  assert.equal(existsSync(join(outerRepo, ".git", "orchestrator-leaks.json")), false);

  // With --project proj_alpha from same nested cwd → proj_alpha, projectSource="flag"
  const withFlag = await host.harness.runCli(
    ["policy", "show", "--project", "proj_alpha", "--json"],
    { cwd: innerRepo, projectId: "proj_beta" },
  );
  assert.equal(withFlag.exitCode, 0);
  const flagBody = JSON.parse(withFlag.stdout);
  assert.equal(flagBody.projectId, "proj_alpha");
  assert.equal(flagBody.projectSource, "flag");
  assert.ok(flagBody.policy.levels["alpha-special"]);

  // Outside repo → ctx.projectId, projectSource="context"
  const fromOutside = await host.harness.runCli(["policy", "show", "--json"], {
    cwd: outsideDir,
    projectId: "proj_alpha",
  });
  assert.equal(fromOutside.exitCode, 0);
  const outBody = JSON.parse(fromOutside.stdout);
  assert.equal(outBody.projectId, "proj_alpha");
  assert.equal(outBody.projectSource, "context");

  // Git failure in cwd → fallback to ctx.projectId with warning
  const failingCmd: CmdRunner = {
    run: async () => ({ exitCode: 128, stdout: "", stderr: "fatal: git boom", timedOut: false }),
  };
  const failHost = await createCliHost({
    settings: { projectConfigs: pc },
    cmd: failingCmd,
  });
  const gitFail = await failHost.host.harness.runCli(["policy", "show", "--json"], {
    cwd: innerRepo,
    projectId: "proj_alpha",
  });
  assert.equal(gitFail.exitCode, 0);
  const gitFailBody = JSON.parse(gitFail.stdout);
  assert.equal(gitFailBody.projectId, "proj_alpha");
  assert.equal(gitFailBody.projectSource, "context");
  assert.ok(gitFailBody.warnings.some((w: any) => w.path === "cwd"));

  // instructions --project proj_alpha → uses proj_alpha policy
  const instrAlpha = await host.harness.runCli([
    "instructions",
    "--project",
    "proj_alpha",
    "--json",
  ]);
  assert.equal(instrAlpha.exitCode, 0);
  const instrBody = JSON.parse(instrAlpha.stdout);
  assert.match(instrBody.instructions, /alpha-special/);

  // instructions --project proj_broken → project-policy-invalid
  const instrBroken = await host.harness.runCli([
    "instructions",
    "--project",
    "proj_broken",
    "--json",
  ]);
  assert.equal(instrBroken.exitCode, 1);
  assert.equal(JSON.parse(instrBroken.stdout).error.code, "project-policy-invalid");
});
