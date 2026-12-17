import assert from "node:assert/strict";
import test from "node:test";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  EVENT_COUNT_CONCURRENCY,
  EVENT_COUNT_TIMEOUT_MS,
  SdkThreadEventReader,
  isThreadNotFoundError,
  type SdkThreadEventsLike,
} from "../src/thread-events.js";
import type { SdkThreadsApi } from "../src/modules/threads-delete-archived.js";

// Compile-time check: `@get-bb/plugin-sdk`'s `ThreadEventsArea` matches `SdkThreadEventsLike`
// and `SdkThreadsApi["events"]` without double nesting.
const _sdkEventsCompat: SdkThreadEventsLike = null as unknown as BbPluginApi["sdk"]["threads"]["events"];
const _sdkThreadsCompat: SdkThreadsApi["events"] = _sdkEventsCompat;
void _sdkThreadsCompat;

test("§8 / §11.20 (H2): exported defaults match contract (concurrency=4, timeoutMs=5000)", () => {
  assert.equal(EVENT_COUNT_CONCURRENCY, 4);
  assert.equal(EVENT_COUNT_TIMEOUT_MS, 5_000);
});

test("§8 / §11.20 (H2): calls events.list with exact args, reads seq / [], caches, and honours bypassCache & clearCache", async () => {
  const counts = new Map<string, Array<{ seq: number }>>([
    ["thr-1", [{ seq: 5 }]],
    ["thr-2", [{ seq: 12 }]],
    ["thr-zero", [{ seq: 0 }]],
    ["thr-empty", []],
  ]);
  const calls: Array<{ threadId: string; order?: string; limit?: string; signal?: AbortSignal }> = [];

  const reader = new SdkThreadEventReader({
    events: {
      list: async (args) => {
        calls.push(args);
        return counts.get(args.threadId) ?? [];
      },
    },
  });

  assert.equal(await reader.getEventCount("thr-1"), 5);
  assert.equal(await reader.getEventCount("thr-2"), 12);
  assert.equal(await reader.getEventCount("thr-zero"), 0);
  assert.equal(await reader.getEventCount("thr-empty"), 0);

  assert.equal(calls.length, 4);
  assert.equal(calls[0].threadId, "thr-1");
  assert.equal(calls[0].order, "desc");
  assert.equal(calls[0].limit, "1");
  assert.equal(typeof calls[0].limit, "string");
  assert.ok(calls[0].signal instanceof AbortSignal);

  // Underlying count changes, but cache serves previous value without hitting SDK.
  counts.set("thr-1", [{ seq: 42 }]);
  assert.equal(await reader.getEventCount("thr-1"), 5);
  assert.equal(calls.length, 4);

  // bypassCache: true hits SDK and updates the cache.
  assert.equal(await reader.getEventCount("thr-1", { bypassCache: true }), 42);
  assert.equal(calls.length, 5);
  assert.equal(await reader.getEventCount("thr-1"), 42);
  assert.equal(calls.length, 5);

  // clearCache() invalidates cached entries.
  counts.set("thr-1", [{ seq: 99 }]);
  reader.clearCache();
  assert.equal(await reader.getEventCount("thr-1"), 99);
  assert.equal(calls.length, 6);

  reader.close();
});

test("§8 / §11.20 (H2): getEventCounts deduplicates inputs, reuses cache, and caps concurrency at 4", async () => {
  let inFlight = 0;
  let peakInFlight = 0;
  const calledIds: string[] = [];
  const signals = new Set<AbortSignal>();

  const reader = new SdkThreadEventReader({
    events: {
      list: async ({ threadId, signal }) => {
        calledIds.push(threadId);
        if (signal) signals.add(signal);
        inFlight++;
        if (inFlight > peakInFlight) peakInFlight = inFlight;
        await new Promise((resolve) => setTimeout(resolve, 15));
        inFlight--;
        const num = Number(threadId.split("-")[1] ?? 0);
        return [{ seq: num * 10 }];
      },
    },
  });

  // Pre-warm cache for thr-1
  assert.equal(await reader.getEventCount("thr-1"), 10);
  calledIds.length = 0;
  signals.clear();
  peakInFlight = 0;

  const ids = [
    "thr-1",
    "thr-2",
    "thr-2",
    "thr-3",
    "thr-4",
    "thr-5",
    "thr-6",
    "thr-7",
    "thr-8",
    "thr-9",
    "thr-5",
  ];
  const map = await reader.getEventCounts(ids);

  // Deduplicated and cached thr-1 skipped -> exactly 8 SDK calls (thr-2..thr-9)
  assert.equal(calledIds.length, 8);
  assert.equal(calledIds.includes("thr-1"), false);
  assert.equal(new Set(calledIds).size, 8);
  assert.equal(signals.size, 8, "Each SDK call must receive its own AbortSignal");
  assert.ok(peakInFlight <= EVENT_COUNT_CONCURRENCY, `Expected peak concurrency <= 4, got ${peakInFlight}`);
  assert.equal(peakInFlight, EVENT_COUNT_CONCURRENCY);

  assert.equal(map.size, 9);
  assert.equal(map.get("thr-1"), 10);
  assert.equal(map.get("thr-2"), 20);
  assert.equal(map.get("thr-9"), 90);
});

test("§8 / §11.20 (H2): hung events.list call rejects via AbortSignal timeout and is not cached", async () => {
  let attempts = 0;
  let observedSignal: AbortSignal | undefined;

  const reader = new SdkThreadEventReader(
    {
      events: {
        list: async ({ signal }) => {
          attempts++;
          observedSignal = signal;
          if (attempts === 1) {
            return new Promise<Array<{ seq: number }>>((_, reject) => {
              signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
            });
          }
          return [{ seq: 77 }];
        },
      },
    },
    { timeoutMs: 40 },
  );

  await assert.rejects(
    () => reader.getEventCount("thr-slow"),
    (err: unknown) => err instanceof Error && (err.name === "TimeoutError" || /timed out|aborted/i.test(err.message)),
  );
  assert.equal(observedSignal?.aborted, true);

  // Failed timeout must not have cached 0; retry succeeds.
  assert.equal(await reader.getEventCount("thr-slow"), 77);
  assert.equal(attempts, 2);
});

test("§8 / §11.20 (H2): hung events.list ignoring signal still rejects on timeout", async () => {
  const reader = new SdkThreadEventReader(
    {
      events: {
        list: () => new Promise<Array<{ seq: number }>>(() => {}),
      },
    },
    { timeoutMs: 40 },
  );

  await assert.rejects(() => reader.getEventCount("thr-stuck"));
});

test("§8 / §11.20 (H3): missing events.list, SDK exception, non-array or invalid seq all fail closed without caching", async () => {
  // 1. Missing events / events.list: constructor succeeds, calls reject
  const readerNoEvents = new SdkThreadEventReader({});
  await assert.rejects(() => readerNoEvents.getEventCount("thr-1"), /threads\.events\.list is unavailable/);
  await assert.rejects(() => readerNoEvents.getEventCounts(["thr-1"]), /threads\.events\.list is unavailable/);
  await assert.rejects(() => readerNoEvents.getEventCounts([]), /threads\.events\.list is unavailable/);

  // 2. SDK exception is propagated and not cached
  let failOnce = true;
  const readerErr = new SdkThreadEventReader({
    events: {
      list: async () => {
        if (failOnce) {
          failOnce = false;
          throw new Error("boom");
        }
        return [{ seq: 15 }];
      },
    },
  });
  await assert.rejects(() => readerErr.getEventCount("thr-err"), /boom/);
  assert.equal(await readerErr.getEventCount("thr-err"), 15);

  // 3. Non-array and invalid seq responses are never coerced to 0 and never cached
  const badResponses: unknown[] = [
    null,
    undefined,
    { rows: [] },
    "123",
    [{}],
    [null],
    [{ seq: undefined }],
    [{ seq: null }],
    [{ seq: -1 }],
    [{ seq: Number.NaN }],
    [{ seq: Number.POSITIVE_INFINITY }],
    [{ seq: "42" }],
  ];

  for (const bad of badResponses) {
    let returnBad = true;
    const readerBad = new SdkThreadEventReader({
      events: {
        list: async () => {
          if (returnBad) {
            returnBad = false;
            return bad as Array<{ seq: number }>;
          }
          return [{ seq: 3 }];
        },
      },
    });
    await assert.rejects(() => readerBad.getEventCount("thr-bad"));
    // Not cached: next read reaches SDK and gets 3
    assert.equal(await readerBad.getEventCount("thr-bad"), 3);
  }
});

test("§8 / §11.20 (H3): getEventCounts stops launching new calls on first error and returns no partial result", async () => {
  const started: string[] = [];
  const reader = new SdkThreadEventReader(
    {
      events: {
        list: async ({ threadId }) => {
          started.push(threadId);
          if (threadId === "thr-2") {
            throw new Error("sdk failure on thr-2");
          }
          await new Promise((resolve) => setTimeout(resolve, 25));
          return [{ seq: 10 }];
        },
      },
    },
    { concurrency: 2 },
  );

  await assert.rejects(
    () => reader.getEventCounts(["thr-1", "thr-2", "thr-3", "thr-4", "thr-5"]),
    /sdk failure on thr-2/,
  );

  // Wait briefly to confirm no further IDs are started after the failure
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(started.includes("thr-4"), false);
  assert.equal(started.includes("thr-5"), false);
});

test("§8 / §11.20 (H4): isThreadNotFoundError matches only structural SDK errors", () => {
  assert.equal(isThreadNotFoundError(Object.assign(new Error("x"), { code: "not_found" })), true);
  assert.equal(isThreadNotFoundError(Object.assign(new Error("x"), { code: "thread_not_found" })), true);
  assert.equal(isThreadNotFoundError(Object.assign(new Error("x"), { status: 404 })), true);
  assert.equal(isThreadNotFoundError(Object.assign(new Error("x"), { statusCode: 404 })), true);

  // Message text alone, timeouts, aborts, 500s, and primitives must NOT match
  assert.equal(isThreadNotFoundError(new Error("HTTP 404 thread_not_found")), false);
  assert.equal(isThreadNotFoundError(new DOMException("timed out", "TimeoutError")), false);
  assert.equal(isThreadNotFoundError(new DOMException("aborted", "AbortError")), false);
  assert.equal(isThreadNotFoundError(Object.assign(new Error("x"), { status: 500 })), false);
  assert.equal(isThreadNotFoundError(Object.assign(new Error("x"), { code: "timeout" })), false);
  assert.equal(isThreadNotFoundError(null), false);
  assert.equal(isThreadNotFoundError("not_found"), false);
});

test("§8 / §11.20 (H4): skipNotFound omits structural not-found threads only when enabled, and never swallows timeouts", async () => {
  const notFoundErr = Object.assign(new Error("gone"), { code: "thread_not_found" });
  const http404Err = Object.assign(new Error("gone 404"), { status: 404 });

  const reader = new SdkThreadEventReader({
    events: {
      list: async ({ threadId }) => {
        if (threadId === "thr-gone-code") throw notFoundErr;
        if (threadId === "thr-gone-404") throw http404Err;
        return [{ seq: 25 }];
      },
    },
  });

  // Without skipNotFound -> rejects (fail-closed)
  await assert.rejects(() => reader.getEventCounts(["thr-ok", "thr-gone-code"]), /gone/);

  // With skipNotFound: true -> omits missing threads, keeps ok threads, does not cache missing
  reader.clearCache();
  const res = await reader.getEventCounts(["thr-ok", "thr-gone-code", "thr-gone-404"], { skipNotFound: true });
  assert.equal(res.get("thr-ok"), 25);
  assert.equal(res.has("thr-gone-code"), false);
  assert.equal(res.has("thr-gone-404"), false);
  assert.equal(res.size, 1);

  // Missing thread was NOT cached as 0: direct getEventCount still throws
  await assert.rejects(() => reader.getEventCount("thr-gone-code"), /gone/);

  // Timeout is NOT treated as not-found even with skipNotFound: true
  const slowReader = new SdkThreadEventReader(
    {
      events: {
        list: async ({ threadId, signal }) => {
          if (threadId === "thr-timeout") {
            return new Promise<Array<{ seq: number }>>((_, reject) => {
              signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
            });
          }
          return [{ seq: 5 }];
        },
      },
    },
    { timeoutMs: 30 },
  );

  await assert.rejects(
    () => slowReader.getEventCounts(["thr-ok", "thr-timeout"], { skipNotFound: true }),
  );
});
