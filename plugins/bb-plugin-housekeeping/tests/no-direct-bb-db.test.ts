import assert from "node:assert/strict";
import test from "node:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const PLUGIN_ROOT = fileURLToPath(new URL("..", import.meta.url));
const ALLOWED_BB_DB_FILES = new Set([
  "src/modules/report-health.ts",
  "src/backup-check.ts",
]);

function collectTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      results.push(...collectTsFiles(full));
    } else if (entry.endsWith(".ts")) {
      results.push(full);
    }
  }
  return results;
}

function toPosixRelative(absPath: string): string {
  return relative(PLUGIN_ROOT, absPath).split(sep).join("/");
}

test("§5.11 / §8 / §11.19 (H1): server.ts and src/**/*.ts never import SQLite drivers or reference SqliteThreadEventReader", () => {
  const files = [
    join(PLUGIN_ROOT, "server.ts"),
    ...collectTsFiles(join(PLUGIN_ROOT, "src")),
  ];

  assert.ok(files.length > 5, `Expected runtime TypeScript files under src/, found ${files.length}`);

  const forbiddenTokens = [
    "node:sqlite",
    "DatabaseSync",
    "better-sqlite3",
    "SqliteThreadEventReader",
  ];

  for (const absPath of files) {
    const relPath = toPosixRelative(absPath);
    const content = readFileSync(absPath, "utf8");

    for (const token of forbiddenTokens) {
      assert.equal(
        content.includes(token),
        false,
        `Forbidden token "${token}" found in ${relPath} (ADR-0046 / PLUG-544)`,
      );
    }

    if (content.includes("bb.db")) {
      assert.ok(
        ALLOWED_BB_DB_FILES.has(relPath),
        `Unexpected "bb.db" reference in ${relPath}; allowed only in ${Array.from(ALLOWED_BB_DB_FILES).join(", ")}`,
      );
    }
  }
});

test("§5.11 / §6.7 (H1): report-health.ts only uses stat/statfs on bb.db paths, never opens the file", () => {
  const reportHealthPath = join(PLUGIN_ROOT, "src/modules/report-health.ts");
  const content = readFileSync(reportHealthPath, "utf8");

  for (const forbidden of [
    "open(",
    "openSync",
    "readFile",
    "createReadStream",
    "node:sqlite",
    "better-sqlite3",
    "DatabaseSync",
  ]) {
    assert.equal(
      content.includes(forbidden),
      false,
      `report-health.ts must not open bb.db (found "${forbidden}")`,
    );
  }
});

test("§8 (H1): tests/** never open a file-backed bb.db with SQLite", () => {
  const testFiles = collectTsFiles(join(PLUGIN_ROOT, "tests"));
  const thisFile = toPosixRelative(fileURLToPath(import.meta.url));

  for (const absPath of testFiles) {
    const relPath = toPosixRelative(absPath);
    if (relPath === thisFile) continue;
    const content = readFileSync(absPath, "utf8");
    assert.doesNotMatch(
      content,
      /new\s+Database(?:Sync)?\s*\([^)]*bb\.db/,
      `Test ${relPath} must not open bb.db via SQLite`,
    );
  }
});
