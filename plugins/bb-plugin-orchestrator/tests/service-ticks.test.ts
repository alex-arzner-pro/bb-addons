/**
 * §32.5 п. 1 (PLUG-535, ADR-0078): разведение 5-секундного такта сервиса (`timersTimer`)
 * и фонового `pumpRunQueue` при отсутствии `strict`-проектов.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { hasStrictWorkGraph, parseWorkGraphProjects } from "../src/workgraph-mode.js";
import { runFastServiceTick } from "../src/service-ticks.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER_TS_PATH = join(HERE, "..", "server.ts");

test("PLUG-535 (A1): hasStrictWorkGraph detects strict globally, in active overrides, and ignores expired overrides", () => {
  assert.equal(hasStrictWorkGraph("shadow", {}), false);
  assert.equal(hasStrictWorkGraph("off", { a: "shadow" }), false);
  assert.equal(hasStrictWorkGraph("off", {}), false);
  assert.equal(hasStrictWorkGraph("strict", {}), true);
  assert.equal(hasStrictWorkGraph("shadow", { a: "strict" }), true);
  assert.equal(hasStrictWorkGraph("off", { a: "shadow", b: "strict" }), true);

  const now = Date.parse("2026-12-13T12:00:00.000Z");
  const expiredStrict = parseWorkGraphProjects(
    {
      a: {
        mode: "strict",
        until: new Date(now - 1_000).toISOString(),
        reason: "expired-trial",
      },
    },
    now,
  );
  assert.equal(hasStrictWorkGraph("shadow", expiredStrict), false);

  const activeStrict = parseWorkGraphProjects(
    {
      a: {
        mode: "strict",
        until: new Date(now + 60_000).toISOString(),
        reason: "active-trial",
      },
    },
    now,
  );
  assert.equal(hasStrictWorkGraph("shadow", activeStrict), true);
});

test("PLUG-535 (A1): runFastServiceTick skips pumpRunQueue without strict and calls it after pumpRelease when strict is active", async () => {
  const callsOff: string[] = [];
  await runFastServiceTick({
    checkWatchdogTimers: async () => {
      callsOff.push("watchdog");
    },
    checkHelperTimers: async () => {
      callsOff.push("helper");
    },
    pumpRelease: async () => {
      callsOff.push("release");
    },
    pumpRunQueue: async () => {
      callsOff.push("runQueue");
    },
    hasStrict: () => false,
  });
  assert.deepEqual(callsOff, ["watchdog", "helper", "release"]);

  const callsOn: string[] = [];
  await runFastServiceTick({
    checkWatchdogTimers: async () => {
      callsOn.push("watchdog");
    },
    checkHelperTimers: async () => {
      callsOn.push("helper");
    },
    pumpRelease: async () => {
      callsOn.push("release");
    },
    pumpRunQueue: async () => {
      callsOn.push("runQueue");
    },
    hasStrict: () => true,
  });
  assert.deepEqual(callsOn, ["watchdog", "helper", "release", "runQueue"]);
});

test("PLUG-535 (A1): timersTimer in server.ts delegates to runFastServiceTick and does not invoke pumpRunQueue() directly", () => {
  const src = readFileSync(SERVER_TS_PATH, "utf8");
  const start = src.indexOf("const timersTimer = setInterval(");
  assert.ok(start >= 0, "timersTimer definition must exist in server.ts");
  const end = src.indexOf("5_000,", start);
  assert.ok(end > start, "timersTimer 5_000 ms interval must exist in server.ts");
  const body = src.slice(start, end);
  assert.ok(
    body.includes("runFastServiceTick("),
    "timersTimer body must call runFastServiceTick(...)",
  );
  assert.equal(
    /pumpRunQueue\s*\(/.test(body),
    false,
    "timersTimer body must not call pumpRunQueue() directly",
  );
});
