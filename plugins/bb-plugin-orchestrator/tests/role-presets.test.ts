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
