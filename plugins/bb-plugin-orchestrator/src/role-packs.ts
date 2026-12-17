/**
 * custom-roles §3–§5, §7.1 (PLUG-539, ADR-0083): role packs over the
 * built-in archetypes — the `ROLE.md` validator, the revision compiler
 * (`content_sha256` with length-prefixed framing), the SQLite install /
 * deactivation operations, the pack resolution and the `L1` instruction
 * composition with its worst-case budget.
 *
 * Everything is synchronous except reading a pack folder
 * (`validateRolePackDir`: async `lstat` / `readdir` / `readFile` from
 * `node:fs/promises` — sync FS walks are banned in `src/*.ts` by
 * `tests/boundaries.test.ts`). Pack folders are never watched and never
 * read at issuance time: only compiled revisions in SQLite are issued.
 */
import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { OrchestratorError } from "./errors.js";
import { createT, T_RU, type T } from "./i18n/index.js";
import { ROLE_INSTRUCTIONS_MAX, ROLES, roleForLevel, type RoleId } from "./roles.js";
import type {
  DelegationStore,
  RolePackRevisionRow,
  RolePackRow,
} from "./store.js";

/** custom-roles §6 п.3: the read-only role materials tool. */
export const ROLE_DOC_TOOL = "orchestrator_role_doc";

/** custom-roles §0: the archetypes a pack may extend. */
export const ROLE_PACK_ARCHETYPES = [
  "orchestrator",
  "executor",
  "auditor",
  "researcher",
  "architect",
] as const;
export type RolePackArchetype = (typeof ROLE_PACK_ARCHETYPES)[number];

export type RolePackGitMode = "none" | "docs-only" | "paths" | "worktree";

/** custom-roles §3.3 п.2: allowed `git` per archetype, the first is the default. */
export const ROLE_PACK_GIT_MATRIX: Record<RolePackArchetype, readonly RolePackGitMode[]> = {
  executor: ["worktree", "paths", "docs-only"],
  architect: ["none", "docs-only"],
  auditor: ["none"],
  researcher: ["none"],
  orchestrator: ["docs-only", "none"],
};

/** custom-roles §3.3 п.1. */
export const RESERVED_ROLE_IDS: readonly string[] = [
  "none",
  "orchestrator",
  "executor",
  "auditor",
  "release-auditor",
  "release-audit",
  "researcher",
  "helper",
  "architect",
  "spec",
  "set",
  "list",
  "show",
  "new",
  "install",
  "export",
  "remove",
  "presets",
  "validate",
  "doc",
];

export const ROLE_PACK_ID_RE = /^[a-z][a-z0-9-]{1,47}$/;
/** custom-roles §1 п.5: the selector token of a pack. */
export const ROLE_PACK_TOKEN_RE = /^pack:[a-z][a-z0-9-]{1,47}$/;
export type RolePackToken = `pack:${string}`;

/** custom-roles §12.5: bundled reference presets, reachable from src and dist. */
export const ROLE_PRESETS_DIR = fileURLToPath(new URL("../role-presets", import.meta.url));
/** custom-roles §12.3: at most this many packs are advertised in one schema. */
export const ROLE_PACK_ADVERT_MAX = 64;

const DOC_FILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.(md|txt)$/;
const DEFAULT_LEVEL_RE = /^[a-z][a-z0-9-]{0,31}$/;
export const ROLE_PACK_MAX_FILES_PER_DIR = 16;
export const ROLE_PACK_MAX_BYTES = 262_144;
export const ROLE_PACK_MAX_GLOBS = 32;
const GLOB_MAX = 200;
const GLOB_CHARS_RE = /^[A-Za-z0-9._@+/*-]+$/;
const ROLE_PACK_KEYS = new Set([
  "id",
  "name",
  "description",
  "extends",
  "defaultLevel",
  "git",
  "allowedPaths",
  "tools",
]);
const FORBIDDEN_KEYS = new Set(["skills", "output", "pickable"]);

export type RolePackIssueCode =
  | "reserved-role-id"
  | "symlink-forbidden"
  | "role-pack-invalid"
  | "role-pack-too-large"
  | "role-pack-too-long"
  | "role-pack-git-mode"
  | "role-pack-scope";

export interface RolePackIssue {
  code: RolePackIssueCode;
  /** Path relative to the pack root (`""` for the pack itself). */
  path: string;
  message: string;
}

export interface RolePackCompiled {
  scope: string;
  packId: string;
  name: string;
  description: string;
  extends: RolePackArchetype;
  defaultLevel: string | null;
  gitMode: RolePackGitMode;
  allowedPaths: string[];
  tools: string[];
  body: string;
  /** `references/*` and `templates/*` sorted by code points. */
  files: Array<{ relPath: string; content: string }>;
  docPaths: string[];
  contentSha256: string;
}

export type RolePackCompileResult =
  | { ok: true; compiled: RolePackCompiled }
  | { ok: false; issues: RolePackIssue[] };

export const isRolePackArchetype = (v: unknown): v is RolePackArchetype =>
  typeof v === "string" && (ROLE_PACK_ARCHETYPES as readonly string[]).includes(v);

export const isRolePackToken = (v: unknown): v is RolePackToken =>
  typeof v === "string" && ROLE_PACK_TOKEN_RE.test(v);

/** `pack:<id>` → `<id>`; anything else → undefined. */
export const rolePackIdFromToken = (v: unknown): string | undefined =>
  isRolePackToken(v) ? v.slice("pack:".length) : undefined;

const cmpCodePoints = (a: string, b: string): number => {
  const ac = Array.from(a);
  const bc = Array.from(b);
  const n = Math.min(ac.length, bc.length);
  for (let i = 0; i < n; i++) {
    const d = ac[i]!.codePointAt(0)! - bc[i]!.codePointAt(0)!;
    if (d !== 0) return d;
  }
  return ac.length - bc.length;
};

// ── content_sha256 (custom-roles §4 п.2) ─────────────────────────────

const FORMAT_LABEL = "bb-role-pack/v1\n";

/**
 * custom-roles §4 п.2: SHA-256 over the canonical length-prefixed record —
 * a pure function WITHOUT validation (any bytes, NUL included). `ROLE.md`
 * first, then the other entries by path in code-point order; the input
 * order does not matter. The scope is not part of the hash.
 */
export function computeRolePackContentSha256(
  entries: ReadonlyArray<{ path: string; bytes: Uint8Array }>,
): string {
  const sorted = [...entries].sort((a, b) =>
    a.path === b.path
      ? 0
      : a.path === "ROLE.md"
        ? -1
        : b.path === "ROLE.md"
          ? 1
          : cmpCodePoints(a.path, b.path),
  );
  const h = createHash("sha256");
  h.update(Buffer.from(FORMAT_LABEL, "ascii"));
  const u32 = (n: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n >>> 0, 0);
    return b;
  };
  const u64 = (n: number) => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64BE(BigInt(n), 0);
    return b;
  };
  h.update(u32(sorted.length));
  for (const e of sorted) {
    const p = Buffer.from(e.path, "utf8");
    h.update(u32(p.length));
    h.update(p);
    h.update(u64(e.bytes.length));
    h.update(e.bytes);
  }
  return h.digest("hex");
}

// ── Safe globs (custom-roles §3.3 п.3) ──────────────────────────────

const segmentRegex = (seg: string, flags = ""): RegExp =>
  new RegExp(
    "^" +
      seg
        .split("*")
        .map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
        .join("[^/]*") +
      "$",
    flags,
  );

const PROTECTED_SEGMENTS = [".bb", "orchestrator", "roles"];

/** Can the glob match `.bb/orchestrator/roles` or anything under it
 * (case-insensitive)? */
function globReachesProtected(segs: readonly string[]): boolean {
  const go = (i: number, j: number): boolean => {
    if (j === PROTECTED_SEGMENTS.length) return true;
    if (i === segs.length) return false;
    const g = segs[i]!;
    if (g === "**") return go(i + 1, j) || go(i, j + 1);
    return segmentRegex(g.normalize("NFC").toLowerCase(), "i").test(PROTECTED_SEGMENTS[j]!)
      ? go(i + 1, j + 1)
      : false;
  };
  return go(0, 0);
}

/** custom-roles §3.3 п.3: null when the glob is safe, else the reason. */
export function rolePackGlobError(glob: unknown): string | null {
  if (typeof glob !== "string") return "not a string";
  if (glob.length < 1 || glob.length > GLOB_MAX) return `length must be 1..${GLOB_MAX}`;
  if (!GLOB_CHARS_RE.test(glob)) return "only [A-Za-z0-9._@+/*-] are allowed";
  if (glob.startsWith("/")) return "leading / is not allowed";
  const segs = glob.split("/");
  for (const s of segs) {
    if (s === "") return "empty segment";
    if (s === "." || s === "..") return "segments . and .. are not allowed";
    if (s.includes("**") && s !== "**") return "** must be a whole segment";
  }
  // (a) the exact first segment `*` is never anchored; leading `**`
  // segments are allowed only when the remainder carries an anchor.
  if (segs[0] === "*") return "the first segment cannot be *";
  let leading = 0;
  while (leading < segs.length && segs[leading] === "**") leading++;
  const rest = segs.slice(leading);
  // (b) an anchor is a literal segment (no `*`) or a filename marker
  // `.<word>.` in the final segment of the remainder (`*.test.*`).
  const final = rest[rest.length - 1] ?? "";
  const hasLiteral = rest.some((seg) => seg !== "**" && !seg.includes("*"));
  const hasNameMarker = /\.[A-Za-z0-9_-]{2,32}\./.test(final);
  if (rest.length === 0 || (!hasLiteral && !hasNameMarker)) {
    return "glob has no literal or filename anchor";
  }
  // (c) the protected role directory stays closed. Without a leading
  // `**` the historical root check applies unchanged; with one, the
  // remainder must not reach any protected suffix (`.bb/orchestrator/roles`,
  // `orchestrator/roles`, `roles`) — the leading `**` itself already
  // accounts for the missing prefix.
  if (leading === 0) {
    if (globReachesProtected(segs)) return "matches .bb/orchestrator/roles/";
  } else {
    const tails = [
      PROTECTED_SEGMENTS,
      PROTECTED_SEGMENTS.slice(1),
      PROTECTED_SEGMENTS.slice(2),
    ];
    const reachesTail = (tail: readonly string[]): boolean => {
      const go = (i: number, j: number): boolean => {
        if (j === tail.length) return true;
        if (i === rest.length) return false;
        const g = rest[i]!;
        if (g === "**") return go(i + 1, j) || go(i, j + 1);
        return segmentRegex(g.normalize("NFC").toLowerCase(), "i").test(tail[j]!)
          ? go(i + 1, j + 1)
          : false;
      };
      return go(0, 0);
    };
    if (tails.some(reachesTail)) return "matches .bb/orchestrator/roles/";
  }
  return null;
}

// ── Compiler (custom-roles §3, §4 п.1) ──────────────────────────────

const issue = (
  t: T,
  code: RolePackIssueCode,
  path: string,
  detail: string,
): RolePackIssue => ({
  code,
  path,
  message: t(`rp.${code}`, { path: path || ".", detail }),
});

const isOneLine = (v: unknown, max: number): v is string =>
  typeof v === "string" && v.length >= 1 && v.length <= max && !/[\r\n]/.test(v);

/** Split `ROLE.md` into its YAML frontmatter and body. */
function splitFrontmatter(text: string): { yaml: string; body: string } | null {
  const lines = text.split("\n");
  if ((lines[0] ?? "").replace(/\r$/, "") !== "---") return null;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]!.replace(/\r$/, "") === "---") {
      return {
        yaml: lines.slice(1, i).join("\n"),
        body: lines.slice(i + 1).join("\n"),
      };
    }
  }
  return null;
}

/** Body without leading / trailing blank lines. */
export function trimBlankLines(text: string): string {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  while (lines.length && lines[0]!.trim() === "") lines.shift();
  while (lines.length && lines[lines.length - 1]!.trim() === "") lines.pop();
  return lines.join("\n");
}

export interface CompileRolePackOptions {
  scope: string;
  /** The folder name — `id` must equal it when given. */
  dirName?: string;
  /** Message catalog (default RU). */
  t?: T;
}

/**
 * custom-roles §4 п.1: pure compiler over `rel_path → bytes`. Runs every
 * §3 check (including the NUL ban) and only for a passing set computes
 * `content_sha256`.
 */
export function compileRolePackFiles(
  input:
    | ReadonlyMap<string, Uint8Array>
    | ReadonlyArray<{ path: string; bytes: Uint8Array }>,
  opts: CompileRolePackOptions,
): RolePackCompileResult {
  const t = opts.t ?? T_RU;
  const entries: Array<{ path: string; bytes: Uint8Array }> =
    input instanceof Map
      ? [...input.entries()].map(([path, bytes]) => ({ path, bytes }))
      : [...(input as ReadonlyArray<{ path: string; bytes: Uint8Array }>)];
  const issues: RolePackIssue[] = [];
  const fail = (): RolePackCompileResult => ({ ok: false, issues });

  // §3.2 п.1–п.2: layout and names.
  let refs = 0;
  let tpls = 0;
  let total = 0;
  let roleMd: Uint8Array | undefined;
  for (const e of entries) {
    total += e.bytes.length;
    if (e.path === "ROLE.md") {
      roleMd = e.bytes;
      continue;
    }
    const m = /^(references|templates)\/([^/]+)$/.exec(e.path);
    if (!m || !DOC_FILE_NAME_RE.test(m[2]!)) {
      issues.push(issue(t, "role-pack-invalid", e.path, "unexpected file"));
      continue;
    }
    if (m[1] === "references") refs++;
    else tpls++;
  }
  if (refs > ROLE_PACK_MAX_FILES_PER_DIR) {
    issues.push(
      issue(t, "role-pack-invalid", "references/", `more than ${ROLE_PACK_MAX_FILES_PER_DIR} files`),
    );
  }
  if (tpls > ROLE_PACK_MAX_FILES_PER_DIR) {
    issues.push(
      issue(t, "role-pack-invalid", "templates/", `more than ${ROLE_PACK_MAX_FILES_PER_DIR} files`),
    );
  }
  if (!roleMd) issues.push(issue(t, "role-pack-invalid", "ROLE.md", "ROLE.md is required"));
  // §3.2 п.4: size.
  if (total > ROLE_PACK_MAX_BYTES) {
    issues.push(issue(t, "role-pack-too-large", "", `${total} > ${ROLE_PACK_MAX_BYTES} bytes`));
  }
  if (issues.length) return fail();

  // §3.2 п.5: NUL ban (bytes, before decoding), then strict UTF-8.
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const texts = new Map<string, string>();
  for (const e of entries) {
    if (e.bytes.includes(0)) {
      issues.push(issue(t, "role-pack-invalid", e.path, "NUL byte in file / NUL-байт в файле"));
      continue;
    }
    try {
      texts.set(e.path, decoder.decode(e.bytes));
    } catch {
      issues.push(issue(t, "role-pack-invalid", e.path, "not valid UTF-8"));
    }
  }
  if (issues.length) return fail();

  // §3.3: frontmatter.
  const split = splitFrontmatter(texts.get("ROLE.md")!);
  if (!split) {
    issues.push(issue(t, "role-pack-invalid", "ROLE.md", "missing --- frontmatter"));
    return fail();
  }
  let fm: unknown;
  try {
    fm = parseYaml(split.yaml, { uniqueKeys: true, maxAliasCount: 0 });
  } catch (e) {
    issues.push(
      issue(t, "role-pack-invalid", "ROLE.md", `YAML: ${e instanceof Error ? e.message : String(e)}`),
    );
    return fail();
  }
  if (typeof fm !== "object" || fm === null || Array.isArray(fm)) {
    issues.push(issue(t, "role-pack-invalid", "ROLE.md", "frontmatter must be an object"));
    return fail();
  }
  const raw = fm as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_KEYS.has(key)) {
      issues.push(
        issue(t, "role-pack-invalid", "ROLE.md", `field "${key}" is not supported / поле не поддерживается`),
      );
    } else if (!ROLE_PACK_KEYS.has(key)) {
      issues.push(issue(t, "role-pack-invalid", "ROLE.md", `unknown key "${key}"`));
    }
  }
  if (issues.length) return fail();

  const id = raw.id;
  if (typeof id !== "string" || !ROLE_PACK_ID_RE.test(id)) {
    issues.push(issue(t, "role-pack-invalid", "ROLE.md", "id must match ^[a-z][a-z0-9-]{1,47}$"));
  } else if (RESERVED_ROLE_IDS.includes(id)) {
    issues.push(issue(t, "reserved-role-id", "ROLE.md", `id "${id}" is reserved`));
  } else if (opts.dirName !== undefined && opts.dirName !== id) {
    issues.push(issue(t, "role-pack-invalid", "ROLE.md", `id "${id}" must equal the folder name`));
  }
  if (!isOneLine(raw.name, 64)) {
    issues.push(issue(t, "role-pack-invalid", "ROLE.md", "name: one line, 1..64 characters"));
  }
  if (!isOneLine(raw.description, 160)) {
    issues.push(issue(t, "role-pack-invalid", "ROLE.md", "description: one line, 1..160 characters"));
  }
  if (!isRolePackArchetype(raw.extends)) {
    issues.push(
      issue(t, "role-pack-invalid", "ROLE.md", `extends: one of ${ROLE_PACK_ARCHETYPES.join(", ")}`),
    );
    return fail();
  }
  const ext = raw.extends;
  let defaultLevel: string | null = null;
  if (raw.defaultLevel !== undefined) {
    if (typeof raw.defaultLevel !== "string" || !DEFAULT_LEVEL_RE.test(raw.defaultLevel)) {
      issues.push(issue(t, "role-pack-invalid", "ROLE.md", "defaultLevel must match ^[a-z][a-z0-9-]{0,31}$"));
    } else defaultLevel = raw.defaultLevel;
  }
  const allowedGit = ROLE_PACK_GIT_MATRIX[ext];
  let gitMode: RolePackGitMode = allowedGit[0]!;
  if (raw.git !== undefined) {
    if (
      typeof raw.git !== "string" ||
      !["none", "docs-only", "paths", "worktree"].includes(raw.git)
    ) {
      issues.push(issue(t, "role-pack-invalid", "ROLE.md", "git: none | docs-only | paths | worktree"));
    } else if (!allowedGit.includes(raw.git as RolePackGitMode)) {
      issues.push(
        issue(t, "role-pack-git-mode", "ROLE.md", `extends ${ext} allows git: ${allowedGit.join(", ")}`),
      );
    } else gitMode = raw.git as RolePackGitMode;
  }
  if (ext === "orchestrator" && opts.scope !== "*") {
    issues.push(issue(t, "role-pack-scope", "ROLE.md", "extends orchestrator is global-only"));
  }
  let allowedPaths: string[] = [];
  if (gitMode === "paths") {
    const ap = raw.allowedPaths;
    if (!Array.isArray(ap) || ap.length < 1 || ap.length > ROLE_PACK_MAX_GLOBS) {
      issues.push(
        issue(t, "role-pack-invalid", "ROLE.md", `allowedPaths: 1..${ROLE_PACK_MAX_GLOBS} globs required for git: paths`),
      );
    } else {
      ap.forEach((g, i) => {
        const err = rolePackGlobError(g);
        if (err) {
          issues.push(issue(t, "role-pack-invalid", "ROLE.md", `allowedPaths[${i}]: ${err}`));
        }
      });
      allowedPaths = ap.filter((g): g is string => typeof g === "string");
    }
  } else if (raw.allowedPaths !== undefined) {
    issues.push(issue(t, "role-pack-invalid", "ROLE.md", "allowedPaths is allowed only with git: paths"));
  }
  const archetypeTools = ROLES[ext as RoleId].tools;
  let tools: string[] = [...archetypeTools];
  if (raw.tools !== undefined) {
    const tl = raw.tools;
    if (!Array.isArray(tl) || tl.some((x) => typeof x !== "string")) {
      issues.push(issue(t, "role-pack-invalid", "ROLE.md", "tools must be a list of strings"));
    } else if (new Set(tl).size !== tl.length) {
      issues.push(issue(t, "role-pack-invalid", "ROLE.md", "tools: duplicates"));
    } else {
      const foreign = (tl as string[]).filter((x) => !archetypeTools.includes(x));
      if (foreign.length) {
        issues.push(
          issue(t, "role-pack-invalid", "ROLE.md", `tools outside extends ${ext}: ${foreign.join(", ")}`),
        );
      } else tools = [...(tl as string[])];
    }
  }
  const body = trimBlankLines(split.body);
  if (!body) issues.push(issue(t, "role-pack-invalid", "ROLE.md", "body is empty"));
  if (issues.length) return fail();

  const files = entries
    .filter((e) => e.path !== "ROLE.md")
    .map((e) => ({ relPath: e.path, content: texts.get(e.path)! }))
    .sort((a, b) => cmpCodePoints(a.relPath, b.relPath));
  const docPaths = files.map((f) => f.relPath);

  // §5 п.3: worst-case budget in both languages with approvalMode auto.
  for (const lt of [T_RU, createT("en")]) {
    const composed = composeRolePackInstructions(
      { body_markdown: body, extends: ext, doc_paths_json: JSON.stringify(docPaths) },
      { t: lt, approvalMode: "auto" },
    );
    if (composed.length > ROLE_INSTRUCTIONS_MAX) {
      issues.push(
        issue(
          t,
          "role-pack-too-long",
          "ROLE.md",
          `${lt.lang.toUpperCase()}: ${composed.length} > ${ROLE_INSTRUCTIONS_MAX}`,
        ),
      );
    }
  }
  if (issues.length) return fail();

  return {
    ok: true,
    compiled: {
      scope: opts.scope,
      packId: id as string,
      name: raw.name as string,
      description: raw.description as string,
      extends: ext,
      defaultLevel,
      gitMode,
      allowedPaths,
      tools,
      body,
      files,
      docPaths,
      contentSha256: computeRolePackContentSha256(entries),
    },
  };
}

/**
 * custom-roles §4 п.1: read a pack folder (async `lstat` before every read,
 * symlinks refused) and compile it.
 */
export async function validateRolePackDir(
  dir: string,
  scope: string,
  opts?: { t?: T },
): Promise<RolePackCompileResult> {
  const t = opts?.t ?? T_RU;
  const issues: RolePackIssue[] = [];
  const fail = (): RolePackCompileResult => ({ ok: false, issues });
  const check = async (abs: string, rel: string, kind: "dir" | "file"): Promise<boolean> => {
    let st;
    try {
      st = await lstat(abs);
    } catch (e) {
      issues.push(
        issue(t, "role-pack-invalid", rel, e instanceof Error ? e.message : String(e)),
      );
      return false;
    }
    if (st.isSymbolicLink()) {
      issues.push(issue(t, "symlink-forbidden", rel, "symbolic link"));
      return false;
    }
    if (kind === "dir" ? !st.isDirectory() : !st.isFile()) {
      issues.push(issue(t, "role-pack-invalid", rel, kind === "dir" ? "not a directory" : "not a regular file"));
      return false;
    }
    return true;
  };
  if (!(await check(dir, "", "dir"))) return fail();
  const entries: Array<{ path: string; bytes: Uint8Array }> = [];
  let total = 0;
  const top = (await readdir(dir)).sort();
  for (const name of top) {
    const abs = join(dir, name);
    if (name === "ROLE.md") {
      if (!(await check(abs, name, "file"))) return fail();
      const bytes = await readFile(abs);
      total += bytes.length;
      entries.push({ path: name, bytes });
      continue;
    }
    if (name === "references" || name === "templates") {
      if (!(await check(abs, `${name}/`, "dir"))) return fail();
      const inner = (await readdir(abs)).sort();
      if (inner.length > ROLE_PACK_MAX_FILES_PER_DIR) {
        issues.push(
          issue(t, "role-pack-invalid", `${name}/`, `more than ${ROLE_PACK_MAX_FILES_PER_DIR} files`),
        );
        return fail();
      }
      for (const f of inner) {
        const rel = `${name}/${f}`;
        if (!(await check(join(abs, f), rel, "file"))) return fail();
        const bytes = await readFile(join(abs, f));
        total += bytes.length;
        if (total > ROLE_PACK_MAX_BYTES) {
          issues.push(issue(t, "role-pack-too-large", "", `> ${ROLE_PACK_MAX_BYTES} bytes`));
          return fail();
        }
        entries.push({ path: rel, bytes });
      }
      continue;
    }
    // Any other entry — lstat first so a symlink is reported as such.
    if (await check(abs, name, "file")) {
      issues.push(issue(t, "role-pack-invalid", name, "unexpected file"));
    }
    return fail();
  }
  return compileRolePackFiles(entries, { scope, dirName: basename(dir), t });
}


/** custom-roles §12.1 п.2: bare `id` and `pack:<id>` both normalize to
 * the id; every syntax failure is the delegation-time `role-pack-not-found`. */
export function normalizeRolePackArg(value: string): string {
  const raw = value.trim();
  const id = raw.startsWith("pack:") ? raw.slice("pack:".length) : raw;
  if (!ROLE_PACK_ID_RE.test(id) || RESERVED_ROLE_IDS.includes(id)) {
    throw new OrchestratorError(
      "role-pack-not-found",
      `role pack "${value}" was not found`,
      "built-in roles are selected by the level; --role is only for packs — see bb orchestrator role list",
    );
  }
  return id;
}

/** custom-roles §12.4: canonical manifest of an exported revision. */
export function renderRolePackManifest(rev: RolePackRevisionRow): string {
  const obj: Record<string, unknown> = {
    id: rev.pack_id,
    name: rev.name,
    description: rev.description,
    extends: rev.extends,
    ...(rev.default_level ? { defaultLevel: rev.default_level } : {}),
    git: rev.git_mode,
    ...(rev.git_mode === "paths" ? { allowedPaths: parseJsonStringArray(rev.allowed_paths_json) } : {}),
    tools: parseJsonStringArray(rev.tools_json),
  };
  return `---
${stringifyYaml(obj).trimEnd()}
---

${rev.body_markdown}
`;
}

/** custom-roles §12.3 п.3: active delegable packs visible in a project. */
export function delegableRolePacks(
  store: Pick<DelegationStore, "activeRolePacks" | "rolePackRevision">,
  policy: { levels: Record<string, { role?: string }> } | null | undefined,
  projectId: string | null | undefined,
  max = ROLE_PACK_ADVERT_MAX,
): Array<ResolvedRolePack & { level: string }> {
  if (!policy) return [];
  const out: Array<ResolvedRolePack & { level: string }> = [];
  for (const pack of listResolvedRolePacks(store, projectId)) {
    if (pack.extends === "orchestrator") continue;
    const rev = store.rolePackRevision(pack.revId);
    const preferred = rev?.default_level;
    let level: string | undefined;
    if (
      preferred &&
      preferred !== "release-audit" &&
      Object.prototype.hasOwnProperty.call(policy.levels, preferred) &&
      roleForLevel(preferred, policy as never) === pack.extends
    ) {
      level = preferred;
    } else {
      level = Object.keys(policy.levels).find(
        (name) => name !== "release-audit" && roleForLevel(name, policy as never) === pack.extends,
      );
    }
    if (level) out.push({ ...pack, level });
  }
  return out.sort((a, b) => cmpCodePoints(a.packId, b.packId)).slice(0, max);
}

// ── Instruction composition (custom-roles §5) ───────────────────────

const AUTO_ARCHETYPES = new Set(["orchestrator", "architect"]);
const MANDATORY_KEYS: Record<string, string | undefined> = {
  orchestrator: "role.mand.orchestrator",
  executor: "role.mand.executor",
  auditor: "role.mand.auditor",
};

export const parseJsonStringArray = (json: string | null | undefined): string[] => {
  try {
    const v = JSON.parse(json ?? "[]") as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
};

/** custom-roles §5 п.1: body + archetype tail (never removable). */
export function composeRolePackInstructions(
  rev: Pick<RolePackRevisionRow, "body_markdown" | "extends" | "doc_paths_json">,
  opts: { t?: T; approvalMode?: "auto" | "manual" | null | undefined },
): string {
  const t = opts.t ?? T_RU;
  const ext = rev.extends;
  const docs = parseJsonStringArray(rev.doc_paths_json);
  const autoText =
    opts.approvalMode === "auto" && AUTO_ARCHETYPES.has(ext) ? t(`role.auto.${ext}`) : undefined;
  const mandKey = MANDATORY_KEYS[ext];
  return (
    rev.body_markdown +
    (autoText ? `\n${autoText}` : "") +
    (docs.length ? `\n${t("role.pack.docs", { files: docs.join(", ") })}` : "") +
    `\n${t("role.mand.roleOwner")}` +
    (mandKey ? `\n${t(mandKey)}` : "")
  );
}

// ── Store operations (custom-roles §4 пп. 3–5, §7.1) ────────────────

/** custom-roles §4 п.3. */
export function installRolePackRevision(
  store: DelegationStore,
  compiled: RolePackCompiled,
  opts: { scope: string; sourceKind: "repo" | "global" | "preset" | "test"; now?: number },
): { revId: number; reused: boolean } {
  if (compiled.scope !== opts.scope) {
    throw new OrchestratorError(
      "role-pack-scope",
      `pack ${compiled.packId} was compiled for scope ${compiled.scope}, not ${opts.scope}`,
    );
  }
  if (compiled.extends === "orchestrator" && opts.scope !== "*") {
    throw new OrchestratorError("role-pack-scope", "extends orchestrator is global-only");
  }
  if (opts.scope !== "*") {
    const global = store.rolePackRow("*", compiled.packId);
    const globalRev = global ? store.rolePackRevision(global.active_rev) : undefined;
    if (globalRev?.extends === "orchestrator") {
      throw new OrchestratorError(
        "role-pack-scope",
        `the global pack ${compiled.packId} extends orchestrator — a project pack cannot shadow it`,
      );
    }
  }
  return store.installRolePackRevisionRows({
    scope: opts.scope,
    packId: compiled.packId,
    contentSha256: compiled.contentSha256,
    name: compiled.name,
    description: compiled.description,
    extends: compiled.extends,
    defaultLevel: compiled.defaultLevel,
    gitMode: compiled.gitMode,
    allowedPathsJson: JSON.stringify(compiled.allowedPaths),
    toolsJson: JSON.stringify(compiled.tools),
    bodyMarkdown: compiled.body,
    docPathsJson: JSON.stringify(compiled.docPaths),
    files: compiled.files,
    sourceKind: opts.sourceKind,
    now: opts.now ?? Date.now(),
  });
}

export interface ResolvedRolePack {
  packId: string;
  scope: string;
  revId: number;
  extends: RolePackArchetype;
  name: string;
  description: string;
}

/** custom-roles §7.1: active pack for a token (or bare id) in a project. */
export function resolveRolePack(
  store: Pick<DelegationStore, "activeRolePacks" | "rolePackRevision">,
  token: string,
  projectId: string | null | undefined,
): ResolvedRolePack | undefined {
  const packId = token.startsWith("pack:") ? rolePackIdFromToken(token) : token;
  if (!packId || !ROLE_PACK_ID_RE.test(packId)) return undefined;
  const scopes = projectId ? [projectId, "*"] : ["*"];
  const rows = store.activeRolePacks(scopes).filter((r) => r.pack_id === packId);
  const withRev = (row: RolePackRow | undefined) => {
    if (!row) return undefined;
    const rev = store.rolePackRevision(row.active_rev);
    return rev && isRolePackArchetype(rev.extends) ? { row, rev } : undefined;
  };
  const global = withRev(rows.find((r) => r.scope === "*"));
  const project = projectId ? withRev(rows.find((r) => r.scope === projectId)) : undefined;
  const pick =
    global?.rev.extends === "orchestrator" ? global : (project ?? global);
  if (!pick) return undefined;
  return {
    packId,
    scope: pick.row.scope,
    revId: pick.rev.id,
    extends: pick.rev.extends as RolePackArchetype,
    name: pick.rev.name,
    description: pick.rev.description,
  };
}

/** All active packs visible from a project, one per pack id (§7.1). */
export function listResolvedRolePacks(
  store: Pick<DelegationStore, "activeRolePacks" | "rolePackRevision">,
  projectId: string | null | undefined,
): ResolvedRolePack[] {
  const scopes = projectId ? [projectId, "*"] : ["*"];
  const ids = [...new Set(store.activeRolePacks(scopes).map((r) => r.pack_id))].sort(cmpCodePoints);
  const out: ResolvedRolePack[] = [];
  for (const id of ids) {
    const r = resolveRolePack(store, id, projectId);
    if (r) out.push(r);
  }
  return out;
}

export interface RolePackReference {
  kind: "delegation" | "pending-role" | "default-role" | "thread-role" | "policy-level";
  ref: string;
}

/** custom-roles §4 п.5. */
export function deactivateRolePack(
  store: DelegationStore,
  scope: string,
  packId: string,
  opts: {
    force?: boolean;
    isThreadLive?: (threadId: string) => boolean;
    /** Global `defaultRole` and `projectConfigs.<proj>.defaultRole`. */
    defaultRoles?: { global?: string | null; projects?: Record<string, string | null | undefined> };
    /** custom-roles §12.2 п.3: level → pack id, global and per project. */
    policyRolePacks?: { global?: Record<string, string>; projects?: Record<string, Record<string, string>> };
    now?: number;
  } = {},
): { ok: true; refs: RolePackReference[] } {
  if (!store.rolePackRow(scope, packId)) {
    throw new OrchestratorError("role-pack-not-found", `pack ${packId} is not installed in ${scope}`);
  }
  const rows = store.rolePackReferenceRows(scope, packId);
  const refs: RolePackReference[] = [];
  for (const d of rows.delegations) refs.push({ kind: "delegation", ref: `${d.task_key}#${d.id}` });
  for (const p of rows.pendingRoles) refs.push({ kind: "pending-role", ref: p.project_id });
  const token = `pack:${packId}`;
  const dr = opts.defaultRoles;
  if (dr) {
    if (dr.global === token) {
      // A global default reaches every project without its own pack of that id.
      if (scope === "*") refs.push({ kind: "default-role", ref: "defaultRole" });
    }
    for (const [proj, v] of Object.entries(dr.projects ?? {})) {
      if (v !== token) continue;
      if (scope === proj || (scope === "*" && !store.rolePackRow(proj, packId))) {
        refs.push({ kind: "default-role", ref: `projectConfigs.${proj}.defaultRole` });
      }
    }
    if (scope !== "*" && dr.global === token && !(dr.projects ?? {})[scope]) {
      refs.push({ kind: "default-role", ref: "defaultRole" });
    }
  }
  const pr = opts.policyRolePacks;
  if (pr) {
    for (const [level, id] of Object.entries(pr.global ?? {})) {
      if (id === packId && scope === "*") refs.push({ kind: "policy-level", ref: `*:${level}` });
    }
    for (const [proj, levels] of Object.entries(pr.projects ?? {})) {
      for (const [level, id] of Object.entries(levels ?? {})) {
        if (id !== packId) continue;
        if (scope === proj || (scope === "*" && !store.rolePackRow(proj, packId))) {
          refs.push({ kind: "policy-level", ref: `${proj}:${level}` });
        }
      }
    }
  }
  for (const r of rows.threadRoles) {
    if (!opts.isThreadLive || opts.isThreadLive(r.thread_id)) {
      refs.push({ kind: "thread-role", ref: r.thread_id });
    }
  }
  if (refs.length && !opts.force) {
    throw new OrchestratorError(
      "role-pack-in-use",
      `pack ${packId} is in use (${refs.length}): ${refs
        .slice(0, 20)
        .map((r) => `${r.kind}:${r.ref}`)
        .join(", ")}`,
      "pass force to deactivate anyway",
      { total: refs.length, refs: refs.slice(0, 20) },
    );
  }
  store.setRolePackActive(scope, packId, false, opts.now ?? Date.now());
  return { ok: true, refs };
}

/**
 * custom-roles §6 п.4: `orchestrator_role_doc({ path? })` over the thread's
 * active binding — list without `path`, exact-match content with it. The
 * host file system is never read: content comes from `role_pack_files`.
 */
export function roleDocResult(
  rev: Pick<RolePackRevisionRow, "id" | "doc_paths_json"> | undefined,
  path: string | undefined,
  readFile: (revId: number, relPath: string) => string | undefined,
): { ok: true; files: string[] } | { ok: true; path: string; content: string } {
  const files = rev ? parseJsonStringArray(rev.doc_paths_json) : [];
  if (!rev || files.length === 0) {
    throw new OrchestratorError("role-doc-unavailable", "this thread has no role materials");
  }
  if (path === undefined) return { ok: true, files };
  if (!files.includes(path)) {
    throw new OrchestratorError("role-doc-not-found", `no role material "${path}"`, files.join(", "));
  }
  const content = readFile(rev.id, path);
  if (content === undefined) {
    throw new OrchestratorError("role-doc-not-found", `no role material "${path}"`);
  }
  return { ok: true, path, content };
}
