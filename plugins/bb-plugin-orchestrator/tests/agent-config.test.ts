import assert from "node:assert/strict";
import test from "node:test";
import { makePluginAgentConfigurationContext } from "@get-bb/plugin-sdk/testing";

type CtxOverrides = NonNullable<
  Parameters<typeof makePluginAgentConfigurationContext>[0]
>;
import {
  buildAgentConfiguration,
  fallbackAgentConfiguration,
  isCoordinator,
  SKILL_COORDINATOR,
  SKILL_SETUP,
  type ExecutorProbes,
} from "../src/agent-config.js";
import { ROLES } from "../src/roles.js";

const ORCH_TEXT = ROLES.orchestrator.instructions;

const noProbes: ExecutorProbes = {
  delegationByThreadId: () => undefined,
  hasFreshDispatching: () => false,
};

const ctx = (overrides: CtxOverrides) =>
  makePluginAgentConfigurationContext(overrides);

const deps = {
  injectInstructions: true,
  instructionsText: "RULE",
  probes: noProbes,
};

test("a root app thread is a coordinator: gets tools and the rule", () => {
  const config = buildAgentConfiguration(ctx({}), deps);
  assert.deepEqual(
    config.tools,
    [
      "orchestrator_delegate",
      "orchestrator_status",
      "orchestrator_cancel",
      "orchestrator_merge",
      "orchestrator_helper",
      "orchestrator_kb",
      "orchestrator_tell",
    ],
  );
  // §3 rev 16: a fallback-decided coordinator gets the orchestrator
  // role's text too — instruction + rule.
  assert.equal(config.instructions, `${ORCH_TEXT}

RULE`);
});

test("injectInstructions=false silences texts but keeps the tools", () => {
  const config = buildAgentConfiguration(ctx({}), {
    ...deps,
    injectInstructions: false,
  });
  assert.equal(config.tools.length, 7);
  assert.equal(config.instructions, undefined);
});

test("a thread with a parent is not a coordinator", () => {
  const config = buildAgentConfiguration(
    ctx({ thread: { parentThreadId: "thr_parent" } }),
    deps,
  );
  assert.deepEqual(config.tools, []);
  assert.equal(config.instructions, undefined);
});

test("a tasks-dispatched thread gets nothing (origin.pluginId)", () => {
  const config = buildAgentConfiguration(
    ctx({ origin: { pluginId: "tasks" } }),
    deps,
  );
  assert.deepEqual(config.tools, []);
});

test("a thread recorded in delegations gets nothing", () => {
  const config = buildAgentConfiguration(ctx({}), {
    ...deps,
    probes: { ...noProbes, delegationByThreadId: () => ({ id: 1 }) },
  });
  assert.deepEqual(config.tools, []);
});

test("a dispatch-shaped title marks an executor", () => {
  const config = buildAgentConfiguration(
    ctx({ thread: { title: "PLUG-129 · orchestrator MVP" } }),
    deps,
  );
  assert.deepEqual(config.tools, []);
});

test("a fresh dispatching row without thread_id marks the window", () => {
  const config = buildAgentConfiguration(ctx({}), {
    ...deps,
    probes: { ...noProbes, hasFreshDispatching: () => true },
  });
  assert.deepEqual(config.tools, []);
});

test("a dispatching row that is not fresh does not mark the thread", () => {
  const probes: ExecutorProbes = {
    delegationByThreadId: () => undefined,
    hasFreshDispatching: () => false,
  };
  assert.equal(
    isCoordinator(
      {
        threadId: "t",
        parentThreadId: null,
        title: null,
        originPluginId: null,
        projectId: "proj_x",
      },
      probes,
      Date.now(),
    ),
    true,
  );
});

test("each executor marker alone is enough — one test per marker", () => {
  const clean = ctx({ thread: { title: null } });
  // marker: parent
  assert.deepEqual(
    buildAgentConfiguration(
      ctx({ thread: { title: null, parentThreadId: "thr_p" } }),
      deps,
    ).tools,
    [],
  );
  // marker: origin tasks
  assert.deepEqual(
    buildAgentConfiguration(
      ctx({ thread: { title: null }, origin: { pluginId: "tasks" } }),
      deps,
    ).tools,
    [],
  );
  // marker: recorded in delegations
  assert.deepEqual(
    buildAgentConfiguration(clean, {
      ...deps,
      probes: { ...noProbes, delegationByThreadId: () => ({ id: 1 }) },
    }).tools,
    [],
  );
  // marker: dispatch title
  assert.deepEqual(
    buildAgentConfiguration(
      ctx({ thread: { title: "PLUG-5 · do a thing" } }),
      deps,
    ).tools,
    [],
  );
  // marker: fresh dispatching in the same project
  assert.deepEqual(
    buildAgentConfiguration(clean, {
      ...deps,
      probes: { ...noProbes, hasFreshDispatching: () => true },
    }).tools,
    [],
  );
  // none of the markers → coordinator
  assert.equal(buildAgentConfiguration(clean, deps).tools.length, 7);
});

test("the fallback uses static facts only when probes throw", () => {
  const broken: ExecutorProbes = {
    delegationByThreadId: () => {
      throw new Error("db gone");
    },
    hasFreshDispatching: () => {
      throw new Error("db gone");
    },
  };
  // The production handler catches and calls fallbackAgentConfiguration.
  assert.throws(() =>
    buildAgentConfiguration(ctx({}), { ...deps, probes: broken }),
  );
  const fb = fallbackAgentConfiguration(ctx({}), true, "RULE");
  assert.equal(fb.tools.length, 7);
  const fbExec = fallbackAgentConfiguration(
    ctx({ thread: { parentThreadId: "thr_p" } }),
    true,
    "RULE",
  );
  assert.deepEqual(fbExec.tools, []);
});

test("the fallback issues the same skills: coordinator always gets setup", () => {
  // §3: setup — always (needed before the first delegation even with texts
  // off); coordinator — only when injectInstructions is on.
  const fb = fallbackAgentConfiguration(ctx({}), true, "RULE");
  assert.deepEqual(fb.skills, [SKILL_COORDINATOR, SKILL_SETUP]);
  const fbSilent = fallbackAgentConfiguration(ctx({}), false, "RULE");
  assert.deepEqual(fbSilent.skills, [SKILL_SETUP]);
  assert.equal(fbSilent.instructions, undefined);
  const fbExec = fallbackAgentConfiguration(
    ctx({ thread: { parentThreadId: "thr_p" } }),
    true,
    "RULE",
  );
  assert.deepEqual(fbExec.skills, []);
});

test("a broken role read falls back to the static-facts result", () => {
  // §3 resilience: a store error inside configure must not silence the
  // plugin — the production handler catches and issues from static facts.
  const broken: ExecutorProbes = {
    delegationByThreadId: () => undefined,
    hasFreshDispatching: () => false,
    roleByThreadId: () => {
      throw new Error("db gone");
    },
  };
  assert.throws(() =>
    buildAgentConfiguration(ctx({}), { ...deps, probes: broken }),
  );
  const fb = fallbackAgentConfiguration(ctx({}), true, "RULE");
  assert.equal(fb.tools.length, 7);
  assert.equal(fb.instructions, `${ORCH_TEXT}

RULE`);
});

test("configure without a thread_roles row: fallback gives orchestrator texts", () => {
  // §3 rev 16: a coordinator decided by the fallback criterion (no
  // `thread_roles` row) receives the same as the orchestrator role —
  // its instruction plus the rule — and nothing is recorded.
  const config = buildAgentConfiguration(ctx({}), {
    ...deps,
    probes: { ...noProbes, roleByThreadId: () => undefined },
  });
  assert.equal(config.tools.length, 7);
  assert.equal(config.instructions, `${ORCH_TEXT}

RULE`);
  assert.ok(config.instructions!.length <= 4096);
  const silent = buildAgentConfiguration(ctx({}), {
    injectInstructions: false,
    instructionsText: "RULE",
    probes: { ...noProbes, roleByThreadId: () => undefined },
  });
  assert.equal(silent.instructions, undefined);
});


test("§16.7: invalid policy → role-less root thread gets only the setup skill", () => {
  const config = buildAgentConfiguration(ctx({}), {
    ...deps,
    policyOk: false,
  });
  assert.deepEqual(config.tools, []);
  assert.deepEqual(config.skills, ["orchestrator-setup"]);
  assert.equal(config.instructions, undefined);
  // §16.7 (PLUG-182): a recorded `orchestrator` role gets the same
  // setup-only issuance — the window's pick is not a real choice.
  const withRole = buildAgentConfiguration(ctx({}), {
    ...deps,
    policyOk: false,
    probes: {
      ...noProbes,
      roleByThreadId: () => "orchestrator",
    },
  });
  assert.deepEqual(withRole.tools, []);
  assert.deepEqual(withRole.skills, ["orchestrator-setup"]);
  assert.equal(withRole.instructions, undefined);
  // Valid policy → full coordinator issuance as before.
  const ok = buildAgentConfiguration(ctx({}), { ...deps, policyOk: true });
  assert.equal(ok.tools.length, 7);
});

test("§16.7: the error fallback honors policyOk — coordinator gets setup only", () => {
  // agent-config.ts fallback path: a root thread with an invalid policy
  // must not get coordinator tools or instructions even from the
  // static-facts path.
  const fb = fallbackAgentConfiguration(ctx({}), true, "RULE", false);
  assert.deepEqual(fb.tools, []);
  assert.deepEqual(fb.skills, ["orchestrator-setup"]);
  assert.equal(fb.instructions, undefined);
  // A non-coordinator still gets nothing at all.
  const fbExec = fallbackAgentConfiguration(
    ctx({ thread: { parentThreadId: "thr_p" } }),
    true,
    "RULE",
    false,
  );
  assert.deepEqual(fbExec.tools, []);
  assert.deepEqual(fbExec.skills, []);
});

// ── §17.1 r26 (PLUG-211 Б1/Б2) ────────────────────────────────────────

test("§17.1 r26 (Б1): a stale orchestrator row on a plugin thread is lazily corrected to none", () => {
  const writes: [string, string][] = [];
  const context = ctx({ origin: { pluginId: "advisor" } });
  const config = buildAgentConfiguration(context, {
    ...deps,
    probes: {
      ...noProbes,
      roleByThreadId: () => "orchestrator",
      writeRole: (id, role) => writes.push([id, role]),
    },
  });
  assert.deepEqual(config.tools, []);
  assert.equal(config.instructions, undefined);
  assert.deepEqual(writes, [[context.thread.id, "none"]]);
});

test("§17.1 r26 (Б2): a handoff plugin thread keeps its orchestrator row", () => {
  const writes: [string, string][] = [];
  const config = buildAgentConfiguration(
    ctx({ origin: { pluginId: "handoff" } }),
    {
      ...deps,
      probes: {
        ...noProbes,
        roleByThreadId: () => "orchestrator",
        writeRole: (id, role) => writes.push([id, role]),
        // §18.6: the default list is empty now — a listed plugin is
        // supplied explicitly.
        userThreadPlugins: () => ["handoff", "external-compact"],
      },
    },
  );
  // a userThreadPlugins thread IS a human chat — the row is not stale
  assert.deepEqual(config.tools, [
    "orchestrator_delegate",
    "orchestrator_status",
    "orchestrator_cancel",
    "orchestrator_merge",
    "orchestrator_helper",
    "orchestrator_kb",
    "orchestrator_tell",
  ]);
  assert.deepEqual(writes, []);
});

test("§17.1 r26 (Б2): an unrecorded handoff thread is a coordinator by static facts", () => {
  const config = buildAgentConfiguration(
    ctx({ origin: { pluginId: "handoff" } }),
    {
      ...deps,
      probes: {
        ...noProbes,
        userThreadPlugins: () => ["handoff", "external-compact"],
      },
    },
  );
  assert.equal(config.tools.length, 7);
});

test("§17.1 r26 (Б2): a configured-empty userThreadPlugins denies a handoff thread", () => {
  const config = buildAgentConfiguration(
    ctx({ origin: { pluginId: "handoff" } }),
    {
      ...deps,
      probes: {
        ...noProbes,
        userThreadPlugins: () => [],
      },
    },
  );
  assert.deepEqual(config.tools, []);
});

test("§19.3 (r33): a recorded none row is never rewritten — it is a real verdict", () => {
  const writes: [string, string][] = [];
  const context = ctx({ origin: { pluginId: "external-compact" } });
  const config = buildAgentConfiguration(context, {
    ...deps,
    probes: {
      ...noProbes,
      roleByThreadId: () => "none",
      writeRole: (id, role) => writes.push([id, role]),
      userThreadPlugins: () => ["handoff", "external-compact"],
    },
  });
  // r33 removed the r26 none→orchestrator rewrite: `none` is a real
  // verdict (a window pick, `role set … none`, a CLI thread) and stays.
  assert.deepEqual(config.tools, []);
  assert.deepEqual(config.skills, []);
  assert.equal(config.instructions, undefined);
  assert.deepEqual(writes, []);
});

test("§17.1 r26 (PLUG-215 Б1): a parented none row stays none — the parent beats the plugin list", () => {
  const writes: [string, string][] = [];
  const config = buildAgentConfiguration(
    ctx({
      thread: { parentThreadId: "thr_p" },
      origin: { pluginId: "handoff" },
    }),
    {
      ...deps,
      probes: {
        ...noProbes,
        roleByThreadId: () => "none",
        writeRole: (id, role) => writes.push([id, role]),
      },
    },
  );
  assert.deepEqual(config.tools, []);
  assert.deepEqual(writes, []);
});

test("§17.1 r26 (PLUG-215 Б1): a none row on an unlisted plugin stays none", () => {
  const writes: [string, string][] = [];
  const config = buildAgentConfiguration(
    ctx({ origin: { pluginId: "advisor" } }),
    {
      ...deps,
      probes: {
        ...noProbes,
        roleByThreadId: () => "none",
        writeRole: (id, role) => writes.push([id, role]),
      },
    },
  );
  assert.deepEqual(config.tools, []);
  assert.deepEqual(writes, []);
});

test("§17.1 r26 (PLUG-215 Б1): a none row on a non-plugin thread stands", () => {
  // `none` on an app/cli thread is not a plugin-list question — no fix.
  const writes: [string, string][] = [];
  const config = buildAgentConfiguration(ctx({}), {
    ...deps,
    probes: {
      ...noProbes,
      roleByThreadId: () => "none",
      writeRole: (id, role) => writes.push([id, role]),
    },
  });
  assert.deepEqual(config.tools, []);
  assert.deepEqual(writes, []);
});

test("PLUG-534 (H3) buildAgentConfiguration is pure and deterministic across repeated calls", () => {
  const input = ctx({});
  const architectDeps = {
    ...deps,
    probes: { ...noProbes, roleByThreadId: () => "architect" },
  };
  const first = buildAgentConfiguration(input, architectDeps);
  const second = buildAgentConfiguration(input, architectDeps);
  assert.deepEqual(first, second);
  assert.equal(first.instructions, second.instructions);
});

test("PLUG-539 (CR2) an orchestrator row with a pack binding on a parented thread issues nothing and reads as none", async () => {
  const Database = (await import("better-sqlite3")).default;
  const { DelegationStore, MIGRATIONS } = await import("../src/store.js");
  const { compileRolePackFiles, installRolePackRevision } = await import("../src/role-packs.js");
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);
  const md = `---\n${JSON.stringify({ id: "coord-pack", name: "Coord", description: "Synthetic", extends: "orchestrator" })}\n---\nPack text.\n`;
  const compiled = compileRolePackFiles(new Map([["ROLE.md", new TextEncoder().encode(md)]]), { scope: "*" });
  assert.ok(compiled.ok);
  const { revId } = installRolePackRevision(store, compiled.compiled, { scope: "*", sourceKind: "test" });
  store.setThreadRole("thr_child", "orchestrator", "owner", { packId: "coord-pack", rev: revId });
  const probes: ExecutorProbes = {
    delegationByThreadId: (id) => store.byThreadId(id),
    hasFreshDispatching: () => false,
    roleByThreadId: (id) => store.threadRole(id)?.role,
    writeRole: (id, role) => store.setThreadRole(id, role, "hook"),
    roleSourceByThreadId: (id) => store.threadRole(id)?.source,
    threadRolePack: (id) => store.threadRolePack(id),
    rolePackRevision: (r) => store.rolePackRevision(r),
  };
  const config = buildAgentConfiguration(ctx({ thread: { id: "thr_child", parentThreadId: "thr_parent" } } as CtxOverrides), {
    ...deps,
    probes,
  });
  assert.deepEqual(config, { tools: [], skills: [] });
  assert.equal(store.threadRole("thr_child")?.role, "none");
  assert.equal(store.threadRole("thr_child")?.role_pack ?? null, null);
  db.close();
});

import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createPlugin } from "../server.js";
import { buildDelegateToolSelection } from "../src/agent-config.js";
import { createT } from "../src/i18n/index.js";
import { compileRolePackFiles, installRolePackRevision } from "../src/role-packs.js";
import { makeTempDir } from "./helpers/temp.js";

test("PLUG-540 (CR6) configured coordinators receive the visible packages in the original tool slot", async (t) => {
  const language = createT("en");
  const projectId = "fixture-project";
  const host = createFakePluginHost({
    pluginId: "orchestrator",
    dataDir: makeTempDir("role-advert-host-"),
    settings: {
      language: "en",
      policy: JSON.stringify({
        version: 1,
        levels: { review: { chain: ["r"], role: "auditor" } },
        routes: { r: { preset: "p", provider: "acp-opencode" } },
      }),
    },
  });
  const { store } = await createPlugin(host.bb, { bbCli: { run: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }) } });
  t.after(() => host.harness.lifecycle.dispose());
  const input = ctx({ project: { id: projectId } });
  const provider = host.harness.registrations.agentConfigurationProvider;
  assert.ok(provider);
  const configure = () => provider(input);
  const original = configure();
  assert.ok(original);
  assert.ok(original.tools.every((tool) => typeof tool === "string"));
  const install = (id: string, name: string, role = "auditor", scope = "*", tools: string[] = []) => {
    const md = `---\n${JSON.stringify({ id, name, description: "Fixture", extends: role, git: "none", tools })}\n---\nRole body.\n`;
    const files = new Map([["ROLE.md", new TextEncoder().encode(md)]]);
    const compiled = compileRolePackFiles(files, { scope });
    assert.ok(compiled.ok, JSON.stringify(compiled));
    return installRolePackRevision(store, compiled.compiled, { scope, sourceKind: "test" }).revId;
  };
  install("fixture-01", "First");
  install("fixture-02", "Second global");
  install("fixture-02", "Second project", "auditor", projectId);
  install("fixture-disabled", "Disabled");
  store.setRolePackActive("*", "fixture-disabled", false, Date.now());
  install("fixture-research", "No research level", "researcher");
  install("fixture-hidden", "Different project", "auditor", "other-project");
  const coordRev = install("fixture-coordinator", "Coordinator role", "orchestrator", "*", ["orchestrator_delegate"]);

  function delegateSelection(config: Awaited<ReturnType<typeof configure>>) {
    assert.ok(config);
    const objects = config.tools.filter((tool) => typeof tool !== "string");
    assert.equal(objects.length, 1);
    const selection = objects[0]!;
    assert.equal(selection.name, "orchestrator_delegate");
    assert.equal(selection.parameters.type, "object");
    const role = (selection.parameters.properties as { role: { enum: string[]; description: string } }).role;
    return { selection, role };
  }
  const withPacks = configure();
  const first = delegateSelection(withPacks);
  assert.deepEqual(first.role.enum, ["pack:fixture-01", "pack:fixture-02"]);
  assert.match(first.role.description, /First/);
  assert.match(first.role.description, /Second project/);
  assert.doesNotMatch(first.role.description, /Second global|Different project|No research level|Disabled|Coordinator role/);
  assert.deepEqual(withPacks?.tools, original.tools.map((tool) => tool === "orchestrator_delegate" ? first.selection : tool));
  assert.equal(withPacks?.instructions, original.instructions);

  for (let n = 3; n <= 65; n++) install(`fixture-${String(n).padStart(2, "0")}`, `Package ${n}`);
  const capped = delegateSelection(configure());
  assert.equal(capped.role.enum.length, 64);
  assert.equal(capped.role.enum.at(-1), "pack:fixture-64");
  assert.equal(capped.role.description.split("\n").at(-1), language("tool.delRoleAdvertMore", { count: 1 }));

  store.setThreadRole(input.thread.id, "orchestrator", "owner", { packId: "fixture-coordinator", rev: coordRev });
  const packed = provider({ ...input, pluginMetadata: { role: "orchestrator", rolePack: "fixture-coordinator" } });
  assert.deepEqual(delegateSelection(packed).selection, capped.selection);
  assert.deepEqual(fallbackAgentConfiguration(input, true, "RULE").tools, original.tools);
});

test("PLUG-540 (CR6) delegate schema accepts exactly 131072 UTF-8 bytes and falls back with a log above it", () => {
  const warnings: string[] = [];
  const input = {
    baseParameters: { type: "object" },
    packs: [{ packId: "fixture-pack", name: "Проверка", extends: "auditor", level: "review" }],
    t: createT("en"),
    log: (message: string) => warnings.push(message),
  };
  const small = buildDelegateToolSelection(input);
  assert.ok(small);
  const used = Buffer.byteLength(JSON.stringify(small.parameters), "utf8");
  const available = 131_072 - used;
  input.packs[0]!.level += "я".repeat(Math.floor(available / 2)) + "x".repeat(available % 2);
  const exact = buildDelegateToolSelection(input);
  assert.ok(exact);
  const serialized = JSON.stringify(exact.parameters);
  assert.equal(Buffer.byteLength(serialized, "utf8"), 131_072);
  assert.ok(serialized.length < 131_072);
  assert.deepEqual(warnings, []);

  const original = buildAgentConfiguration(ctx({}), deps);
  input.packs[0]!.level += "я";
  const over = buildAgentConfiguration(ctx({}), {
    ...deps, delegateToolSelection: () => buildDelegateToolSelection(input),
  });
  assert.deepEqual(over, original);
  assert.deepEqual(warnings, ["orchestrator: role-pack-advert-too-large"]);
  assert.deepEqual(buildAgentConfiguration(ctx({}), {
    ...deps, delegateToolSelection: () => buildDelegateToolSelection({ ...input, packs: [] }),
  }), original);
});
