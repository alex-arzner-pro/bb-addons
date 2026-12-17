import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runReportHealth } from "../src/modules/report-health.js";
import { JournalStore } from "../src/db.js";
import { createTestDb } from "./mock-db.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { MockThreadEventReader, SdkThreadEventReader } from "../src/thread-events.js";

test("§12.5 / §6.7: report.health identifies heavy threads and protects live ones", async () => {
  const db = createTestDb();
  const journal = new JournalStore(db);
  journal.init();

  const mockArchived = [
    { id: "thr-archived-heavy", title: "Old Heavy Task", archivedAt: Date.now() - 50000 },
    { id: "thr-archived-normal", title: "Old Short Task", archivedAt: Date.now() - 50000 },
  ];
  const mockActive = [
    { id: "thr-live-giant", title: "Active Coordinator", status: "active" },
    { id: "thr-live-normal", title: "Active Normal", status: "active" },
  ];

  const eventReader = new MockThreadEventReader({
    "thr-archived-heavy": 28000,
    "thr-archived-normal": 150,
    "thr-live-giant": 35000,
    "thr-live-normal": 200,
  });

  const { result, data } = await runReportHealth(
    { ...DEFAULT_CONFIG, enabled: true },
    {
      sdkThreads: {
        list: async (args) => (args?.archived ? mockArchived : mockActive),
      },
      journal,
      eventReader,
      mockDiskStats: { totalBytes: 100 * 1024 * 1024 * 1024, freeBytes: 14 * 1024 * 1024 * 1024 },
      mockDbStats: { dbSizeBytes: 8 * 1024 * 1024 * 1024, walSizeBytes: 200 * 1024 * 1024, freePages: 89 },
    },
  );

  assert.equal(result.status, "ok");
  assert.equal(data.giantThreads.length, 2); // 2 threads >= 25,000 events
  assert.equal(data.database.totalThreads, 4);
  assert.equal(data.disk.freeGb, 14);

  const liveGiant = data.giantThreads.find((t) => t.threadId === "thr-live-giant");
  assert.ok(liveGiant);
  assert.equal(liveGiant.isProtected, true);
  assert.ok(liveGiant.recommendation.includes("FORBIDDEN (VETO)"));
});

test("report.health fails closed when eventReader is missing or fails", async () => {
  const db = createTestDb();
  const journal = new JournalStore(db);
  journal.init();

  // 1. Missing eventReader
  const resMissing = await runReportHealth(
    { ...DEFAULT_CONFIG, enabled: true },
    {
      sdkThreads: { list: async () => [] },
      journal,
    },
  );
  assert.equal(resMissing.result.status, "error");
  assert.ok(resMissing.result.error?.includes("reader is unavailable"));

  // 2. Failing eventReader
  const failingReader = new MockThreadEventReader();
  failingReader.shouldFail = true;
  const resFailing = await runReportHealth(
    { ...DEFAULT_CONFIG, enabled: true },
    {
      sdkThreads: { list: async () => [{ id: "thr-1" }] },
      journal,
      eventReader: failingReader,
    },
  );
  assert.equal(resFailing.result.status, "error");
  assert.ok(resFailing.result.error?.includes("Failed to query event counts"));
});

test("§6.7 / §11.21 (H4): report.health skips thread deleted between list and events.list (status ok), fails on non-404 errors, and reads bb.db sizes via stat", async () => {
  const db = createTestDb();
  const journal = new JournalStore(db);
  journal.init();

  const dataDir = await mkdtemp(join(tmpdir(), "hk-health-stat-"));
  try {
    // Plain non-SQLite bytes prove report.health only stats bb.db/bb.db-wal without opening SQLite.
    await writeFile(join(dataDir, "bb.db"), "not-a-sqlite-file-1234567890");
    await writeFile(join(dataDir, "bb.db-wal"), "wal-bytes");

    const sdkReader = new SdkThreadEventReader({
      events: {
        list: async ({ threadId }) => {
          if (threadId === "thr-deleted-midflight") {
            throw Object.assign(new Error("gone"), { code: "thread_not_found" });
          }
          if (threadId === "thr-giant") {
            return [{ seq: 31_000 }];
          }
          return [{ seq: 50 }];
        },
      },
    });

    const { result, data } = await runReportHealth(
      { ...DEFAULT_CONFIG, enabled: true },
      {
        sdkThreads: {
          list: async (args) =>
            args?.archived
              ? []
              : [
                  { id: "thr-giant", title: "Giant", status: "idle" },
                  { id: "thr-deleted-midflight", title: "Vanished", status: "idle" },
                  { id: "thr-small", title: "Small", status: "idle" },
                ],
        },
        journal,
        dataDir,
        eventReader: sdkReader,
        mockDiskStats: { totalBytes: 100 * 1024 * 1024 * 1024, freeBytes: 50 * 1024 * 1024 * 1024 },
      },
    );

    assert.equal(result.status, "ok");
    assert.deepEqual(
      data.giantThreads.map((g) => g.threadId),
      ["thr-giant"],
    );
    assert.equal(data.database.bbDbSizeBytes, Buffer.byteLength("not-a-sqlite-file-1234567890"));
    assert.equal(data.database.walSizeBytes, Buffer.byteLength("wal-bytes"));

    // Non-404 / timeout error still fails report.health closed (status: "error").
    const failingSdkReader = new SdkThreadEventReader(
      {
        events: {
          list: async ({ threadId, signal }) => {
            if (threadId === "thr-timeout") {
              return new Promise<Array<{ seq: number }>>((_, reject) => {
                signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
              });
            }
            return [{ seq: 10 }];
          },
        },
      },
      { timeoutMs: 30 },
    );

    const failed = await runReportHealth(
      { ...DEFAULT_CONFIG, enabled: true },
      {
        sdkThreads: {
          list: async (args) => (args?.archived ? [] : [{ id: "thr-timeout", status: "idle" }]),
        },
        journal,
        dataDir,
        eventReader: failingSdkReader,
      },
    );

    assert.equal(failed.result.status, "error");
    assert.ok(failed.result.error?.includes("Failed to query event counts"));
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});
