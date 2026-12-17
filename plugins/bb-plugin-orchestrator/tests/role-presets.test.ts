/**
 * PLUG-540 (CR9) — the eight bundled reference role presets, their safe
 * glob anchors, deterministic validation and export-ready metadata.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  composeRolePackInstructions,
  ROLE_PRESETS_DIR,
  rolePackGlobError,
  validateRolePackDir,
} from "../src/role-packs.js";
import { checkRolePackEntry, matchRoleAllowedPath } from "../hooks/leak-scan.js";
import { createT } from "../src/i18n/index.js";

const EXPECTED: Record<string, {
  extends: string;
  git: string;
  defaultLevel: string;
  tools: string[];
  allowedPaths?: string[];
  docPaths: string[];
}> = {
  "spec-writer": {
    extends: "executor", git: "docs-only", defaultLevel: "spec",
    tools: ["orchestrator_helper", "orchestrator_kb"],
    docPaths: ["references/spec-checklist.md", "templates/adr.md", "templates/spec.md"],
  },
  "qa-tester": {
    extends: "executor", git: "paths", defaultLevel: "high",
    tools: ["orchestrator_helper"],
    allowedPaths: ["tests/**", "test/**", "e2e/**", "**/__tests__/**", "**/*.test.*", "**/*.spec.*"],
    docPaths: ["references/qa-edge-cases.md", "templates/bug-report.md"],
  },
  "devops-engineer": {
    extends: "executor", git: "paths", defaultLevel: "high",
    tools: ["orchestrator_helper", "orchestrator_kb"],
    allowedPaths: ["infra/**", "deploy/**", "docker/**", ".github/workflows/**", "scripts/**", "docs/**"],
    docPaths: ["references/sre-safety-checklist.md", "templates/postmortem.md"],
  },
  "security-auditor": {
    extends: "auditor", git: "none", defaultLevel: "review", tools: [],
    docPaths: ["references/security-checklist.md"],
  },
  "ux-auditor": {
    extends: "auditor", git: "none", defaultLevel: "review", tools: [],
    docPaths: ["references/ux-checklist.md"],
  },
  "business-analyst": {
    extends: "architect", git: "none", defaultLevel: "architect", tools: ["orchestrator_tell"],
    docPaths: ["references/ba-discovery-checklist.md", "templates/prd.md"],
  },
  marketer: {
    extends: "researcher", git: "none", defaultLevel: "research", tools: [],
    docPaths: ["references/growth-funnel-checklist.md", "templates/growth-experiment.md"],
  },
  "seo-specialist": {
    extends: "researcher", git: "none", defaultLevel: "research", tools: [],
    docPaths: ["references/seo-geo-checklist.md", "templates/seo-audit.md"],
  },
};

test("PLUG-540 (CR9) exactly eight presets validate with the contract fields", async () => {
  const dirs = readdirSync(ROLE_PRESETS_DIR).sort();
  assert.deepEqual(dirs, Object.keys(EXPECTED).sort());
  for (const id of dirs) {
    const dir = join(ROLE_PRESETS_DIR, id);
    const result = await validateRolePackDir(dir, "*");
    assert.ok(result.ok, `${id}: ${JSON.stringify(!result.ok && result.issues)}`);
    const c = result.compiled;
    const expected = EXPECTED[id]!;
    assert.equal(c.extends, expected.extends, id);
    assert.equal(c.gitMode, expected.git, id);
    assert.equal(c.defaultLevel, expected.defaultLevel, id);
    assert.deepEqual(c.tools, expected.tools, id);
    assert.deepEqual(c.allowedPaths, expected.allowedPaths ?? [], id);
    assert.deepEqual(c.docPaths, expected.docPaths, id);
    assert.ok(c.name.length <= 64, id);
    const rev = {
      body_markdown: c.body,
      extends: c.extends,
      doc_paths_json: JSON.stringify(c.docPaths),
    };
    assert.ok(composeRolePackInstructions(rev, { approvalMode: "auto" }).length <= 2500, `${id} RU L1`);
    assert.ok(composeRolePackInstructions(rev, { t: createT("en"), approvalMode: "auto" }).length <= 2500, `${id} EN L1`);
  }
});

test("PLUG-540 (CR9) preset layout has only regular Markdown files in the declared folders", () => {
  const walk = (dir: string, rel = ""): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((ent) => {
      const p = join(dir, ent.name);
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      assert.equal(lstatSync(p).isSymbolicLink(), false, r);
      return ent.isDirectory() ? walk(p, r) : [r];
    });
  for (const id of readdirSync(ROLE_PRESETS_DIR)) {
    const files = walk(join(ROLE_PRESETS_DIR, id)).sort();
    for (const file of files) {
      assert.ok(
        file === "ROLE.md" || /^(references|templates)\/[^/]+\.md$/.test(file),
        `${id}/${file}`,
      );
    }
  }
});

test("PLUG-540 (CR9) qa-tester path globs cover test layouts and nothing else", () => {
  const globs = EXPECTED["qa-tester"]!.allowedPaths!;
  for (const path of [
    "packages/ui/widget.test.ts",
    "widget.spec.ts",
    "src/a/__tests__/b.ts",
    "tests/x.ts",
    "e2e/y.ts",
  ]) assert.equal(matchRoleAllowedPath(path, globs), true, path);
  for (const path of ["src/widget.ts", "README.md"]) {
    assert.equal(matchRoleAllowedPath(path, globs), false, path);
  }
  for (const path of [
    ".bb/orchestrator/roles/x/a.test.md",
    ".BB/Orchestrator/Roles/x/a.spec.md",
  ]) {
    assert.equal(checkRolePackEntry({ path, oldMode: "100644", newMode: "100644" }, "paths", globs), "protected-role-path");
  }
});

test("PLUG-540 (CR9) safe glob rule accepts anchored patterns and rejects catch-alls/protected tails", () => {
  for (const glob of [
    "**/__tests__/**", "**/*.test.*", "**/*.spec.*", "**/Dockerfile",
    "*.test.ts", "src/**", "tests/*.ts", ".github/workflows/**",
  ]) assert.equal(rolePackGlobError(glob), null, glob);
  for (const glob of [
    "*", "**", "**/*", "**/**", "**/*.ts", "**/*.*", "**/*.d.ts", "*.ts", "*.md",
    "a*/**", "*/foo", "**/.bb/**", "**/orchestrator/**", "**/roles/*.md", "**/ROLES/**",
    "**/*/roles/**", ".bb/orchestrator/roles/**", ".BB/Orchestrator/Roles/x", "../x/**", "/abs/**",
  ]) assert.notEqual(rolePackGlobError(glob), null, glob);
});

import Database from "better-sqlite3";
import { readFile } from "node:fs/promises";
import { DelegationStore, MIGRATIONS } from "../src/store.js";
import { runRoleCli } from "../src/role-cli.js";
import { makeTempDir } from "./helpers/temp.js";

test("PLUG-540 (CR9) bundled names match the contract verbatim", async () => {
  const names = {
    "spec-writer": "Spec writer · Спецификатор",
    "qa-tester": "QA tester · Тестировщик",
    "devops-engineer": "DevOps / SRE engineer · DevOps-инженер",
    "security-auditor": "Security auditor · Security-аудитор",
    "ux-auditor": "UX / UI auditor · UX-аудитор",
    "business-analyst": "Business analyst · Бизнес-аналитик",
    marketer: "Growth marketer · Growth-маркетолог",
    "seo-specialist": "SEO / GEO specialist · SEO-специалист",
  };
  for (const [id, name] of Object.entries(names)) {
    const valid = await validateRolePackDir(join(ROLE_PRESETS_DIR, id), "*");
    assert.ok(valid.ok);
    assert.equal(valid.compiled.name, name);
  }
});

test("PLUG-540 (CR9) DevOps forbids deployments and live changes without exceptions", async () => {
  const manifest = await readFile(join(ROLE_PRESETS_DIR, "devops-engineer", "ROLE.md"), "utf8");
  assert.match(manifest, /^Never deploy anything or modify any live system, infrastructure, network, VPN, or production environment\./m);
  assert.match(manifest, /Only prepare code, configuration, scripts, and documentation in the allowed paths, and plans for the owner to run manually\.$/m);
  assert.doesNotMatch(manifest, /\b(?:approv\w*|authoriz\w*|permission|consent|unless|except)\b/i);
});

test("PLUG-540 (CR9) --preset --all is idempotent and all eight exports round-trip reproducibly", async (t) => {
  const db = new Database(":memory:");
  t.after(() => db.close());
  for (const migration of MIGRATIONS) db.exec(migration);
  const store = new DelegationStore(db);
  const cwd = makeTempDir("role-presets-round-trip-");
  const run = async (args: string[]) => (await runRoleCli(args, { cwd, json: true }, {
    store,
    runRoleSet: async () => assert.fail("not a role assignment"),
  })).data;
  type Installed = { id: string; scope: string; revId: number; reused: boolean };
  const installAll = async (flags: string[]) =>
    (await run(["install", ...flags]) as { installed: Installed[] }).installed;
  const first = await installAll(["--preset", "--all", "--global"]);
  assert.deepEqual(first.map((entry) => entry.id), Object.keys(EXPECTED).sort());
  assert.ok(first.every(({ scope, reused }) => scope === "*" && !reused));
  for (const flags of [["--all", "--global", "--preset"], ["--global", "--preset", "--all"], ["--preset", "--all"]]) {
    assert.deepEqual(await installAll(flags), first.map((entry) => ({ ...entry, reused: true })));
  }
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM role_pack_revisions").get() as { n: number }).n, 8);

  const out1 = makeTempDir("role-presets-exports-a-");
  const out2 = makeTempDir("role-presets-exports-b-");
  for (const { id, revId } of first) {
    assert.equal(store.rolePackRow("*", id)?.source_kind, "preset");
    const rev = store.rolePackRevision(revId)!;
    const source = await validateRolePackDir(join(ROLE_PRESETS_DIR, id), "*");
    assert.ok(source.ok);
    assert.equal(source.compiled.contentSha256, rev.content_sha256);
    for (const out of [out1, out2]) {
      await run(["export", id, "--dir", out]);
      const dir = join(out, id);
      const cli = await run(["validate", dir]) as { packId: string; docPaths: string[] };
      assert.equal(cli.packId, id);
      assert.deepEqual(cli.docPaths, source.compiled.docPaths);
      const exported = await validateRolePackDir(dir, "*");
      assert.ok(exported.ok);
      const { contentSha256: _sourceHash, files: _sourceFiles, ...expected } = source.compiled;
      const { contentSha256: _exportHash, files: _exportFiles, ...actual } = exported.compiled;
      assert.deepEqual(actual, expected, id);
      for (const rel of expected.docPaths) {
        assert.equal(await readFile(join(dir, rel), "utf8"), store.rolePackFile(revId, rel));
      }
    }
    for (const rel of ["ROLE.md", ...source.compiled.docPaths]) {
      assert.deepEqual(await readFile(join(out1, id, rel)), await readFile(join(out2, id, rel)));
    }
  }
});
