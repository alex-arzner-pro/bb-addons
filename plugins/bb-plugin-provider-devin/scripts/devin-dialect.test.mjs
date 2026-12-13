// node --test scripts/devin-dialect.test.mjs
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as fsSync from "node:fs";
import * as fsPromises from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";

const fakeHome = fsSync.mkdtempSync(path.join(tmpdir(), "devin-dialect-"));
const fakeOs = { homedir: () => fakeHome };

after(() => {
  try {
    fsSync.rmSync(fakeHome, { recursive: true, force: true });
  } catch {}
});

const code = readFileSync(new URL("../src/devin-dialect.js", import.meta.url), "utf8");
const delegationPresentation = (args) => ({
  label: { pending: "Running subagent", completed: "Subagent finished" },
  title: args.label,
  ...(args.detail === undefined ? {} : { detail: args.detail }),
});
const stubReadDevinAccount = async () => null;
const stubReadDevinUsage = async () => ({ supported: true, usage: { status: "unauthenticated" } });
const {
  devinClassifyToolCall,
  DEVIN_ACP_DIALECT,
  DEVIN_ACP_MAINTENANCE,
  persistDevinBbInstructions,
  isBbSystemNotice,
  applyDevinAcpSessionMode,
  DEVIN_ACP_MODE_BY_PERMISSION_MODE,
  devinRecordAcpState,
  devinSelectAndVerifyNativeModel,
  findDevinAcpThoughtLevelOption,
  getDevinLlmIdleMs,
  getDevinCompactionMaxMs,
  getDevinMaxTotalTurnRecycles,
  MAX_TURN_RECYCLES,
  inspectDevinCompactionSignal,
  disarmDevinTurnWatchdog,
} = new Function(
  "devinFsSync",
  "devinFsPromises",
  "devinOs",
  "devinPath",
  "resolveDevinBin",
  "readDevinAccount",
  "readDevinUsage",
  "delegationPresentation",
  `${code}\nreturn { devinClassifyToolCall, DEVIN_ACP_DIALECT, DEVIN_ACP_MAINTENANCE, persistDevinBbInstructions, isBbSystemNotice, applyDevinAcpSessionMode, DEVIN_ACP_MODE_BY_PERMISSION_MODE, devinRecordAcpState, devinSelectAndVerifyNativeModel, findDevinAcpThoughtLevelOption, getDevinLlmIdleMs, getDevinCompactionMaxMs, getDevinMaxTotalTurnRecycles, MAX_TURN_RECYCLES, inspectDevinCompactionSignal, disarmDevinTurnWatchdog };`,
)(fsSync, fsPromises, fakeOs, path, () => "devin", stubReadDevinAccount, stubReadDevinUsage, delegationPresentation);

// Реальное событие из bb (<thread> seq 2346), до выключения субагентов.
const backgroundSubagent = {
  sessionUpdate: "tool_call",
  toolCallId: "da222f19db-i1197",
  title: "Ran general subagent Tracker: PLUG-122/124/125",
  status: "pending",
  rawInput: {
    title: "Tracker: PLUG-122/124/125",
    task: "You are a monitoring agent ...",
    profile: "subagent_general",
    is_background: true,
  },
};

test("background subagent -> delegation", () => {
  const r = devinClassifyToolCall(backgroundSubagent);
  assert.deepEqual(r.item, {
    type: "delegation",
    childRef: "da222f19db-i1197",
    label: "Tracker: PLUG-122/124/125",
    background: true,
  });
  assert.equal(r.presentation.detail, "general · в фоне");
});

test("foreground explore subagent -> delegation", () => {
  const r = devinClassifyToolCall({
    ...backgroundSubagent,
    toolCallId: "x1",
    title: "Ran explore subagent Find auth",
    rawInput: { title: "Find auth", task: "find", profile: "subagent_explore", is_background: false },
  });
  assert.equal(r.item.background, false);
  assert.equal(r.item.label, "Find auth");
  assert.equal(r.presentation.detail, "explore");
});

test("read shell / exec / other tools stay generic", () => {
  assert.equal(devinClassifyToolCall({ toolCallId: "a", title: "Read shell", rawInput: { shell_id: "c8", timeout: 30000 } }), undefined);
  assert.equal(devinClassifyToolCall({ toolCallId: "b", title: "Run command", rawInput: { command: "ls" } }), undefined);
  assert.equal(devinClassifyToolCall({ toolCallId: "c", title: "x", rawInput: undefined }), undefined);
  // поле task без профиля и без слова subagent — не субагент
  assert.equal(devinClassifyToolCall({ toolCallId: "d", title: "Todo", rawInput: { task: "write tests" } }), undefined);
});

test("dialect id", () => {
  assert.equal(DEVIN_ACP_DIALECT.id, "devin");
  assert.equal(typeof DEVIN_ACP_DIALECT.classifyToolCall, "function");
  assert.equal(DEVIN_ACP_DIALECT.maintenance, DEVIN_ACP_MAINTENANCE);
  assert.equal(DEVIN_ACP_MAINTENANCE.loginCommand, "devin auth login");
  assert.equal(DEVIN_ACP_MAINTENANCE.readAccount, stubReadDevinAccount);
  assert.equal(DEVIN_ACP_MAINTENANCE.readUsage, stubReadDevinUsage);
  assert.equal("installer" in DEVIN_ACP_MAINTENANCE, false);
});

test("bb instructions persisted per thread, 0600, dir 0700, junk ids ignored", () => {
  persistDevinBbInstructions("thr_abc123", "RULES-TEXT");
  persistDevinBbInstructions("../evil", "X");
  persistDevinBbInstructions("thr_def456", undefined);

  const dir = path.join(fakeHome, ".local", "state", "bb-devin", "instructions");
  const file = path.join(dir, "thr_abc123.md");
  assert.equal(fsSync.readFileSync(file, "utf8"), "RULES-TEXT");
  assert.equal(fsSync.statSync(file).mode & 0o777, 0o600);
  assert.equal(fsSync.statSync(dir).mode & 0o777, 0o700);
  assert.deepEqual(fsSync.readdirSync(dir), ["thr_abc123.md"]);
});

test("persistDevinBbInstructions: nested non-existent BB_DEVIN_STATE_DIR gets 0700 under umask", () => {
  const customStateDir = path.join(fakeHome, "nested-base", "custom-state-dir");
  process.env.BB_DEVIN_STATE_DIR = customStateDir;
  try {
    persistDevinBbInstructions("thr_nested123", "NESTED-INSTRUCTIONS");
    assert.equal(fsSync.statSync(customStateDir).mode & 0o777, 0o700);
    const instructionsDir = path.join(customStateDir, "instructions");
    assert.equal(fsSync.statSync(instructionsDir).mode & 0o777, 0o700);
    const file = path.join(instructionsDir, "thr_nested123.md");
    assert.equal(fsSync.readFileSync(file, "utf8"), "NESTED-INSTRUCTIONS");
    assert.equal(fsSync.statSync(file).mode & 0o777, 0o600);
  } finally {
    delete process.env.BB_DEVIN_STATE_DIR;
  }
});

test("bb system and orchestrator notices are soft, owner and agent messages are not", () => {
  const t = (text) => [{ type: "text", text }];
  assert.equal(isBbSystemNotice(t("[bb system]\n\n@thread:thr_a completed:\n\nok")), true);
  assert.equal(isBbSystemNotice(t("[bb system]\n\n@thread:thr_a is now a child of this thread.")), true);
  assert.equal(isBbSystemNotice(t("[orchestrator]\n\nстатус волны: 2/3")), true);
  assert.equal(isBbSystemNotice(t("[bb message from thread:thr_x]\n\nстоп")), false);
  assert.equal(isBbSystemNotice(t("стоп, не деплой")), false);
  assert.equal(isBbSystemNotice(t("не [orchestrator] в начале")), false);
  assert.equal(isBbSystemNotice([{ type: "image", url: "x" }]), false);
  assert.equal(isBbSystemNotice(undefined), false);
});

const acpModeOption = {
  id: "mode",
  type: "select",
  options: ["accept-edits", "smart", "ask", "plan", "bypass"].map((value) => ({ value })),
};

function fakeAcpConnection(requests, fail, returnUpdatedConfig = false) {
  return {
    request({ method, params }) {
      requests.push({ method, params });
      if (fail) {
        return Promise.reject(new Error("set_config_option rejected"));
      }
      if (returnUpdatedConfig) {
        return Promise.resolve({
          configOptions: [{ id: "mode", type: "select", options: acpModeOption.options, currentValue: params.value }],
        });
      }
      return Promise.resolve(null);
    },
  };
}

function captureStderr(fn) {
  const warnings = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk, ...rest) => {
    warnings.push(String(chunk));
    return true;
  };
  return fn().finally(() => {
    process.stderr.write = original;
  }).then((result) => ({ result, warnings }));
}

test("permissionMode maps to ACP session mode (including workspace-write and auto)", async () => {
  for (const [permissionMode, mode] of [
    ["full", "bypass"],
    ["accept-edits", "accept-edits"],
    ["workspace-write", "accept-edits"],
    ["auto", "smart"],
  ]) {
    const requests = [];
    const { warnings } = await captureStderr(() => applyDevinAcpSessionMode({
      connection: fakeAcpConnection(requests, false),
      sessionId: "s1",
      permissionMode,
      configOptions: [acpModeOption],
      agentLabel: "devin",
    }));
    assert.deepEqual(requests, [{
      method: "session/set_config_option",
      params: { sessionId: "s1", configId: "mode", value: mode },
    }]);
    assert.deepEqual(warnings, []);
  }
});

test("applyDevinAcpSessionMode updates session.nativeConfig.configOptions if returned", async () => {
  const requests = [];
  const session = { nativeConfig: { configOptions: [acpModeOption] } };
  await applyDevinAcpSessionMode({
    session,
    connection: fakeAcpConnection(requests, false, true),
    sessionId: "s1",
    permissionMode: "full",
    configOptions: [acpModeOption],
    agentLabel: "devin",
  });
  assert.equal(session.nativeConfig.configOptions[0].currentValue, "bypass");
});

test("mode option found by category too", async () => {
  const requests = [];
  await applyDevinAcpSessionMode({
    connection: fakeAcpConnection(requests, false),
    sessionId: "s1",
    permissionMode: "full",
    configOptions: [{ id: "m1", category: "mode", type: "select", options: acpModeOption.options }],
    agentLabel: "devin",
  });
  assert.equal(requests[0].params.configId, "m1");
  assert.equal(requests[0].params.value, "bypass");
});

test("no mode option or missing value -> one warning, no request", async () => {
  for (const configOptions of [
    [],
    [{ id: "mode", type: "select", options: [{ value: "smart" }] }],
    [{ id: "model", category: "model", type: "select", options: [{ value: "bypass" }] }],
  ]) {
    const requests = [];
    const { warnings } = await captureStderr(() => applyDevinAcpSessionMode({
      connection: fakeAcpConnection(requests, false),
      sessionId: "s1",
      permissionMode: "full",
      configOptions,
      agentLabel: "devin",
    }));
    assert.deepEqual(requests, []);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /does not offer session mode "bypass"/);
  }
});

test("set_config_option error is fail-open: warning, no throw", async () => {
  const requests = [];
  const { warnings } = await captureStderr(() => applyDevinAcpSessionMode({
    connection: fakeAcpConnection(requests, true),
    sessionId: "s1",
    permissionMode: "full",
    configOptions: [acpModeOption],
    agentLabel: "devin",
  }));
  assert.equal(requests.length, 1);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /failed to set ACP session mode "bypass"/);
});

// PLUG-438 §11.3: подпись SWE-2.1 в model/list под прежним техническим ID.
test("presentModel labels swe-2-1-medium as SWE-2.1 and keeps id, model and reasoning fields", () => {
  const entry = {
    id: "swe-2-1-medium",
    model: "swe-2-1-medium",
    displayName: "swe-2-1-medium",
    defaultReasoningEffort: "medium",
    supportedReasoningEfforts: [{ reasoningEffort: "max", description: "max" }],
  };
  const presented = DEVIN_ACP_DIALECT.presentModel(entry);
  assert.equal(presented.displayName, "SWE-2.1");
  assert.equal(presented.id, "swe-2-1-medium");
  assert.equal(presented.model, "swe-2-1-medium");
  assert.equal(presented.defaultReasoningEffort, "medium");
  assert.deepEqual(presented.supportedReasoningEfforts, entry.supportedReasoningEfforts);
  const other = { id: "swe-1.6", displayName: "SWE-1.6" };
  assert.equal(DEVIN_ACP_DIALECT.presentModel(other), other);
});

// PLUG-438: после session/set_model без configOptions в ответе reasoning сбрасывается
// и устанавливается заново, не полагаясь на старое значение от прежней модели.
test("devinRecordAcpState clears thought_level currentValue when resetReasoning: true", () => {
  const session = {
    nativeConfig: {
      configOptions: [
        { id: "mode", category: "mode", currentValue: "accept-edits" },
        { id: "thought_level", category: "thought_level", currentValue: "max", options: [{ value: "medium" }, { value: "max" }] },
      ],
      models: { currentModelId: "swe-2" },
    },
  };
  devinRecordAcpState(session, { models: { currentModelId: "swe-2-1-medium" } }, { resetReasoning: true });
  assert.equal(session.nativeConfig.models.currentModelId, "swe-2-1-medium");
  const thoughtOpt = findDevinAcpThoughtLevelOption(session.nativeConfig.configOptions);
  assert.equal(thoughtOpt.currentValue, undefined, "thought_level currentValue must be unconfirmed (undefined)");
  assert.equal(session.nativeConfig.configOptions.find((o) => o.id === "mode").currentValue, "accept-edits");
});

test("devinSelectAndVerifyNativeModel re-applies reasoning after session/set_model without configOptions", async () => {
  const requests = [];
  const connection = {
    async request({ method, params }) {
      requests.push({ method, params });
      if (method === "session/set_model") {
        return { models: { currentModelId: params.modelId } };
      }
      if (method === "session/set_config_option" && params.configId === "thought_level") {
        return {
          configOptions: [
            { id: "thought_level", category: "thought_level", currentValue: params.value, options: [{ value: "medium" }, { value: "max" }] },
          ],
        };
      }
      return null;
    },
  };
  const session = {
    connection,
    nativeConfig: {
      configOptions: [
        { id: "thought_level", category: "thought_level", currentValue: "max", options: [{ value: "medium" }, { value: "max" }] },
      ],
      models: {
        currentModelId: "swe-2",
        availableModels: [{ modelId: "swe-2" }, { modelId: "swe-2-1-medium" }],
      },
    },
  };

  await devinSelectAndVerifyNativeModel({
    session,
    sessionId: "sess-1",
    modelSelection: { modelId: "swe-2-1-medium", reasoningLevel: "max" },
  });

  assert.deepEqual(requests, [
    { method: "session/set_model", params: { sessionId: "sess-1", modelId: "swe-2-1-medium" } },
    { method: "session/set_config_option", params: { sessionId: "sess-1", configId: "thought_level", value: "max" } },
  ]);
  assert.equal(findDevinAcpThoughtLevelOption(session.nativeConfig.configOptions).currentValue, "max");
});

// -------------------------------------------------------------------------------------
// PLUG-528 (P1, P1.1, P6): watchdog thresholds, compaction signal parser, timer disarm
// -------------------------------------------------------------------------------------

function withSavedEnv(keys, fn) {
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    for (const k of keys) delete process.env[k];
    return fn();
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

test("PLUG-528 (P1) timeouts and recycle limits defaults and env overrides", () => {
  const keys = [
    "BB_DEVIN_LLM_IDLE_MS",
    "BB_DEVIN_TURN_IDLE_MS",
    "BB_DEVIN_COMPACTION_MAX_MS",
    "BB_DEVIN_MAX_TOTAL_TURN_RECYCLES",
  ];
  withSavedEnv(keys, () => {
    assert.equal(MAX_TURN_RECYCLES, 2);

    // getDevinLlmIdleMs
    assert.equal(getDevinLlmIdleMs(), 300000);
    process.env.BB_DEVIN_LLM_IDLE_MS = "1234";
    assert.equal(getDevinLlmIdleMs(), 1234);
    process.env.BB_DEVIN_TURN_IDLE_MS = "4321";
    assert.equal(getDevinLlmIdleMs(), 1234);
    process.env.BB_DEVIN_LLM_IDLE_MS = "";
    assert.equal(getDevinLlmIdleMs(), 4321);
    delete process.env.BB_DEVIN_TURN_IDLE_MS;
    for (const bad of ["abc", "0", "-5"]) {
      process.env.BB_DEVIN_LLM_IDLE_MS = bad;
      assert.equal(getDevinLlmIdleMs(), 300000, `invalid BB_DEVIN_LLM_IDLE_MS=${bad}`);
    }
    delete process.env.BB_DEVIN_LLM_IDLE_MS;

    // getDevinCompactionMaxMs
    assert.equal(getDevinCompactionMaxMs(), 600000);
    process.env.BB_DEVIN_COMPACTION_MAX_MS = "900";
    assert.equal(getDevinCompactionMaxMs(), 900);
    for (const bad of ["0", "-10", "abc"]) {
      process.env.BB_DEVIN_COMPACTION_MAX_MS = bad;
      assert.equal(getDevinCompactionMaxMs(), 600000, `invalid BB_DEVIN_COMPACTION_MAX_MS=${bad}`);
    }
    delete process.env.BB_DEVIN_COMPACTION_MAX_MS;

    // getDevinMaxTotalTurnRecycles
    assert.equal(getDevinMaxTotalTurnRecycles(), 6);
    process.env.BB_DEVIN_MAX_TOTAL_TURN_RECYCLES = "3";
    assert.equal(getDevinMaxTotalTurnRecycles(), 3);
    process.env.BB_DEVIN_MAX_TOTAL_TURN_RECYCLES = "2";
    assert.equal(getDevinMaxTotalTurnRecycles(), 2);
    for (const bad of ["1", "2.5", "abc", "0", "-2"]) {
      process.env.BB_DEVIN_MAX_TOTAL_TURN_RECYCLES = bad;
      assert.equal(getDevinMaxTotalTurnRecycles(), 6, `invalid BB_DEVIN_MAX_TOTAL_TURN_RECYCLES=${bad}`);
    }
  });
});

test("PLUG-528 (P1.1) inspectDevinCompactionSignal recognizes both transports and rejects invalid inputs", () => {
  const validStatuses = ["started", "in_progress", "completed", "failed", "cancelled"];

  for (const status of validStatuses) {
    assert.deepEqual(
      inspectDevinCompactionSignal("_cognition.ai/compaction", { sessionId: "sess-1", status }),
      { sessionId: "sess-1", status },
      `Transport A with status=${status}`,
    );
    assert.deepEqual(
      inspectDevinCompactionSignal("_cognition.ai/compaction", { status }),
      { sessionId: null, status },
      `Transport A without sessionId, status=${status}`,
    );
    assert.deepEqual(
      inspectDevinCompactionSignal("session/update", {
        sessionId: "sess-1",
        update: { sessionUpdate: "compaction_update", status },
      }),
      { sessionId: "sess-1", status },
      `Transport B compaction_update status=${status}`,
    );
    assert.deepEqual(
      inspectDevinCompactionSignal("session/update", {
        sessionId: "sess-1",
        update: {
          sessionUpdate: "usage_update",
          used: 100,
          _meta: { "cognition.ai/compaction": { status } },
        },
      }),
      { sessionId: "sess-1", status },
      `Transport B _meta status=${status}`,
    );
  }

  assert.deepEqual(
    inspectDevinCompactionSignal("session/update", {
      sessionId: "sess-1",
      update: { sessionUpdate: "compaction_summary_chunk", content: { type: "text", text: "summary" } },
    }),
    { sessionId: "sess-1", status: "in_progress" },
  );

  // Negative cases
  const invalidCases = [
    ["unknown status on Transport A", "_cognition.ai/compaction", { sessionId: "sess-1", status: "done" }],
    ["unknown status on compaction_update", "session/update", { sessionId: "sess-1", update: { sessionUpdate: "compaction_update", status: "done" } }],
    ["unknown status on _meta", "session/update", { sessionId: "sess-1", update: { sessionUpdate: "usage_update", _meta: { "cognition.ai/compaction": { status: "done" } } } }],
    ["params is null", "_cognition.ai/compaction", null],
    ["params is string", "_cognition.ai/compaction", "started"],
    ["params is array on Transport A", "_cognition.ai/compaction", []],
    ["params is array on session/update", "session/update", []],
    ["update is array", "session/update", { sessionId: "sess-1", update: [] }],
    ["_meta is array", "session/update", { sessionId: "sess-1", update: { sessionUpdate: "usage_update", _meta: [] } }],
    ["_meta compaction entry is array", "session/update", { sessionId: "sess-1", update: { sessionUpdate: "usage_update", _meta: { "cognition.ai/compaction": [] } } }],
    ["method without leading underscore", "cognition.ai/compaction", { sessionId: "sess-1", status: "started" }],
    ["method with extra path segment", "_cognition.ai/compaction/extra", { sessionId: "sess-1", status: "started" }],
    ["normal agent_message_chunk", "session/update", { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } } }],
    ["session/update without sessionId", "session/update", { update: { sessionUpdate: "compaction_update", status: "started" } }],
    ["session/update with empty sessionId", "session/update", { sessionId: "", update: { sessionUpdate: "compaction_summary_chunk" } }],
  ];
  for (const [label, method, params] of invalidCases) {
    assert.equal(inspectDevinCompactionSignal(method, params), null, label);
  }
});

test("PLUG-528 (P6) disarmDevinTurnWatchdog clears all four timers and resets devinCompacting", () => {
  const session = {
    devinIdleTimer: setTimeout(() => {}, 60000),
    devinOpenWorkTimer: setTimeout(() => {}, 60000),
    devinCompactionTimer: setTimeout(() => {}, 60000),
    devinGraceTimer: setTimeout(() => {}, 60000),
    devinCompacting: true,
  };
  disarmDevinTurnWatchdog(session);
  assert.equal(session.devinIdleTimer, undefined);
  assert.equal(session.devinOpenWorkTimer, undefined);
  assert.equal(session.devinCompactionTimer, undefined);
  assert.equal(session.devinGraceTimer, undefined);
  assert.equal(session.devinCompacting, false);
});
