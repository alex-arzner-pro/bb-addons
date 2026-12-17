/**
 * custom-roles §10.3 (PLUG-539, ADR-0083): the authoritative server gate of
 * a role-pack round's commit paths — `verifyRolePackPathsRange`, the pin
 * precondition `checkRolePackPin`, the isolated git environment
 * `rolePackGateGitEnv`, the read repository `openRolePackReadRepo` and the
 * trusted target `resolveRolePackTarget`.
 *
 * Every object-reading git command runs in a fresh bare READ repository
 * whose config the server writes and whose `objects/info/alternates`
 * points at the shared store of `repoPath` — the shared repository's
 * config (promisor remotes, `include.path`, `includeIf`, `config.worktree`,
 * transport keys) never applies, so a missing object is `unverifiable`,
 * never a lazy fetch, and nothing is ever written into `repoPath`.
 */
import { spawn } from "node:child_process";
import { lstat, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkRolePackEntry,
  parseRawDiffZ,
  scanGitConfigArgs,
  type RolePackViolationReason,
} from "../hooks/leak-scan.js";
import type { BbCli } from "./bb-cli.js";
import type { DelegationRow, RolePackRevisionRow } from "./store.js";

export type { RolePackViolationReason };

/** custom-roles §10.3 п.3: repository / store / config overrides removed
 * from the inherited environment (plus everything `cleanScanGitEnv`
 * strips). `GIT_CONFIG_KEY_*` / `GIT_CONFIG_VALUE_*` go by prefix. */
export const ROLE_PACK_GATE_STRIP_ENV: readonly string[] = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_INDEX_FILE",
  "GIT_NAMESPACE",
  "GIT_SHALLOW_FILE",
  "GIT_CEILING_DIRECTORIES",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM",
  "GIT_QUARANTINE_PATH",
  "GIT_CONFIG",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_EXTERNAL_DIFF",
  "GIT_DIFF_OPTS",
  "GIT_ATTR_SOURCE",
  "GIT_GRAFT_FILE",
  "GIT_REPLACE_REF_BASE",
];

export type RolePackGateMode = "read" | "transport";

/** custom-roles §10.3 п.3: every git command of the gate is bounded and
 * killed on timeout — neither the watchdog final nor `runMerge` (under the
 * coordinator copy lock) may hang on a network or graph-read command. */
export const ROLE_PACK_GATE_GIT_TIMEOUT_MS = 60_000;

/** custom-roles §10.3 п.3: the gate's own isolated environment. */
export function rolePackGateGitEnv(
  baseEnv: NodeJS.ProcessEnv,
  opts: { mode: RolePackGateMode },
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  const strip = new Set(ROLE_PACK_GATE_STRIP_ENV);
  for (const k of Object.keys(env)) {
    if (strip.has(k) || k.startsWith("GIT_CONFIG_KEY_") || k.startsWith("GIT_CONFIG_VALUE_")) {
      delete env[k];
    }
  }
  env.GIT_NO_REPLACE_OBJECTS = "1";
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_NO_LAZY_FETCH = "1";
  if (opts.mode === "read") env.GIT_CONFIG_GLOBAL = "/dev/null";
  return env;
}

/** custom-roles §10.3 п.3: the `-c` arguments of every gate command. */
export function rolePackGateConfigArgs(): string[] {
  return [
    ...scanGitConfigArgs(),
    "-c",
    "core.commitGraph=false",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "gc.auto=0",
    "-c",
    "maintenance.auto=false",
  ];
}

export interface GateGitResult {
  status: number | null;
  stdout: Buffer;
  stderr: string;
  error?: Error;
  /** true when ROLE_PACK_GATE_GIT_TIMEOUT_MS expired and the process was killed. */
  timedOut?: boolean;
}

/** Async git runner — injectable so tests can spy on every gate command. */
export type GateGitRunner = (
  args: string[],
  opts: { env: NodeJS.ProcessEnv; cwd?: string },
) => Promise<GateGitResult>;

export interface GateGitRunnerOptions {
  timeoutMs?: number;
  command?: string;
}

/** custom-roles §10.3 п.3 (Wave 2): factory for tests — the command and
 * timeout are injectable; production uses `git` and the 60 s constant. */
export function createGateGitRunner(options: GateGitRunnerOptions = {}): GateGitRunner {
  const timeoutMs = options.timeoutMs ?? ROLE_PACK_GATE_GIT_TIMEOUT_MS;
  const command = options.command ?? "git";
  return (args, opts) =>
    new Promise((resolvePromise) => {
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(command, args, {
          env: opts.env,
          ...(opts.cwd ? { cwd: opts.cwd } : {}),
          stdio: ["ignore", "pipe", "pipe"],
          // Wave 2: the transport child (`ssh`, `git-remote-https`) is part
          // of the timeout contract too — git leads its own process group.
          detached: true,
        });
      } catch (e) {
        resolvePromise({ status: null, stdout: Buffer.alloc(0), stderr: "", error: e as Error });
        return;
      }
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let settled = false;
      const finish = (result: GateGitResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolvePromise(result);
      };
      const detachListeners = () => {
        child.stdout?.removeAllListeners("data");
        child.stderr?.removeAllListeners("data");
        child.removeAllListeners("exit");
        child.removeAllListeners("close");
        child.removeAllListeners("error");
      };
      const timer = setTimeout(() => {
        if (settled) return;
        // One synchronous timer handler: kill the whole process group,
        // drop listeners, destroy held pipes and answer immediately. A
        // child transport may keep `close` pending forever and the leader
        // may already have emitted `exit`; neither is awaited here.
        try {
          if (typeof child.pid === "number") process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            // ESRCH — the group is already gone.
          }
        }
        detachListeners();
        try { child.stdout?.destroy(); } catch {}
        try { child.stderr?.destroy(); } catch {}
        finish({
          status: null,
          stdout: Buffer.concat(out),
          stderr: Buffer.concat(err).toString("utf8"),
          timedOut: true,
        });
      }, timeoutMs);
      timer.unref?.();
      child.stdout?.on("data", (c: Buffer) => out.push(c));
      child.stderr?.on("data", (c: Buffer) => err.push(c));
      child.on("error", (e) => {
        finish({ status: null, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString("utf8"), error: e });
      });
      child.on("close", (code, signal) => {
        finish({
          status: signal ? null : code,
          stdout: Buffer.concat(out),
          stderr: Buffer.concat(err).toString("utf8"),
        });
      });
    });
}

export const defaultGateGitRunner: GateGitRunner = createGateGitRunner();

export interface RolePackGateDeps {
  git?: GateGitRunner;
  /** Base environment the isolation starts from (default `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Journal (e.g. `role-pack-target-unverified`); URLs never logged. */
  log?: (message: string) => void;
  /** Temp root for the read repo and the ls-remote cwd (default os tmpdir). */
  tmpRoot?: string;
}

const SHA_RE = /^[0-9a-f]{40}$/;

class GateFailure extends Error {}

function gateRunner(deps: RolePackGateDeps) {
  const run = deps.git ?? defaultGateGitRunner;
  const base = deps.env ?? process.env;
  return async (
    mode: RolePackGateMode,
    dir: { C?: string; cwd?: string },
    args: string[],
  ): Promise<GateGitResult> =>
    run(
      [...rolePackGateConfigArgs(), ...(dir.C ? ["-C", dir.C] : []), ...args],
      { env: rolePackGateGitEnv(base, { mode }), ...(dir.cwd ? { cwd: dir.cwd } : {}) },
    );
}

const ok = (r: GateGitResult) => r.status === 0 && !r.error;

export interface RolePackReadRepo {
  readRepo: string;
  commonDir: string;
  /** Removes the temporary read repository (also after errors). */
  cleanup(): Promise<void>;
}

/** custom-roles §10.3 п.3: a fresh bare repository with server config and
 * `alternates` = `<commonDir>/objects`. */
export async function openRolePackReadRepo(
  repoPath: string,
  deps: RolePackGateDeps = {},
): Promise<RolePackReadRepo> {
  const git = gateRunner(deps);
  const cd = await git("read", { C: repoPath }, [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]);
  const commonDir = cd.stdout.toString("utf8").trim();
  if (!ok(cd) || !commonDir) throw new GateFailure("git-common-dir unavailable");
  const root = await mkdtemp(join(deps.tmpRoot ?? tmpdir(), "orch-role-gate-"));
  const cleanup = () => rm(root, { recursive: true, force: true }).catch(() => undefined);
  try {
    const readRepo = join(root, "read.git");
    const init = await git("read", {}, ["init", "-q", "--bare", "--template=", readRepo]);
    if (!ok(init)) throw new GateFailure("read repo init failed");
    await writeFile(join(readRepo, "objects", "info", "alternates"), `${join(commonDir, "objects")}\n`);
    return { readRepo, commonDir, cleanup };
  } catch (e) {
    await cleanup();
    throw e;
  }
}

export interface RolePackPinRow {
  role_pack_rev?: number | null;
  role_pack_base_sha?: string | null;
  role_pack_target_url?: string | null;
  role_pack_target_branch?: string | null;
  remote_base_sha?: string | null;
}

export interface RolePackViolation {
  commit: string;
  path: string;
  reason: RolePackViolationReason;
}

export type RolePackGateResult =
  | { ok: true; trustedTargetSha: string | null }
  | {
      ok: false;
      code: "role-path-violation";
      violations: RolePackViolation[];
      total: number;
    };

const unverifiable = (commit: string): RolePackGateResult => ({
  ok: false,
  code: "role-path-violation",
  violations: [{ commit, path: "", reason: "unverifiable" }],
  total: 1,
});

/**
 * custom-roles §10.3 п.2: the pin precondition of ANY pass — the pinned
 * revision exists, the anchor is a full SHA with a commit object (read in
 * the gate's read repo), and a remote row starts on the anchor.
 */
export async function checkRolePackPin(
  input: {
    repoPath: string;
    row: RolePackPinRow;
    rev: Pick<RolePackRevisionRow, "id"> | undefined;
    remote: boolean;
    /** An already open read repo (inside `verifyRolePackPathsRange`). */
    readRepo?: string;
  },
  deps: RolePackGateDeps = {},
): Promise<{ ok: true } | Extract<RolePackGateResult, { ok: false }>> {
  const { row, rev } = input;
  const anchor = row.role_pack_base_sha ?? "";
  const fail = unverifiable(anchor) as Extract<RolePackGateResult, { ok: false }>;
  if (row.role_pack_rev == null || !rev || rev.id !== row.role_pack_rev) return fail;
  if (!SHA_RE.test(anchor)) return fail;
  if (input.remote && row.remote_base_sha !== anchor) return fail;
  let own: RolePackReadRepo | undefined;
  try {
    let readRepo = input.readRepo;
    if (!readRepo) {
      own = await openRolePackReadRepo(input.repoPath, deps);
      readRepo = own.readRepo;
    }
    const r = await gateRunner(deps)("read", { C: readRepo }, ["cat-file", "-e", `${anchor}^{commit}`]);
    return ok(r) ? { ok: true } : fail;
  } catch {
    return fail;
  } finally {
    await own?.cleanup();
  }
}

const exists = async (p: string): Promise<boolean> => {
  try {
    await lstat(p);
    return true;
  } catch {
    return false;
  }
};

/**
 * custom-roles §10.3: the authoritative check of one round's commits.
 * Input: the server repository, the round's pin (the delegation row), the
 * pinned revision row (or undefined), and the SHA that is checked and then
 * recorded as the result.
 */
export async function verifyRolePackPathsRange(
  input: {
    repoPath: string;
    row: RolePackPinRow;
    rev: RolePackRevisionRow | undefined;
    resultSha: string;
    remote?: boolean;
  },
  deps: RolePackGateDeps = {},
): Promise<RolePackGateResult> {
  const { row, rev, resultSha } = input;
  const anchor = row.role_pack_base_sha ?? "";
  let repo: RolePackReadRepo;
  try {
    repo = await openRolePackReadRepo(input.repoPath, deps);
  } catch {
    return unverifiable(anchor);
  }
  const tmpDirs: string[] = [];
  try {
    const git = gateRunner(deps);
    const read = (args: string[]) => git("read", { C: repo.readRepo }, args);
    // п.2: the pin precondition first — before every early pass.
    const pin = await checkRolePackPin(
      { repoPath: input.repoPath, row, rev, remote: input.remote === true, readRepo: repo.readRepo },
      deps,
    );
    if (!pin.ok) return pin;
    const pinnedRev = rev!;
    // п.3: replaced/hidden parents in the shared store.
    if (
      (await exists(join(repo.commonDir, "info", "grafts"))) ||
      (await exists(join(repo.commonDir, "shallow")))
    ) {
      return unverifiable(anchor);
    }
    if (!SHA_RE.test(resultSha)) return unverifiable(resultSha);
    // п.6: git none — strictly resultSha === anchor.
    if (pinnedRev.git_mode === "none") {
      if (resultSha === anchor) return { ok: true, trustedTargetSha: null };
      return {
        ok: false,
        code: "role-path-violation",
        violations: [{ commit: resultSha, path: "", reason: "commit-forbidden" }],
        total: 1,
      };
    }
    if (!ok(await read(["cat-file", "-e", `${resultSha}^{commit}`]))) return unverifiable(resultSha);
    if (!ok(await read(["merge-base", "--is-ancestor", anchor, resultSha]))) return unverifiable(resultSha);

    // п.4: the trusted target — ls-remote outside any repository, objects
    // delivered into the read repo only.
    let trustedTargetSha: string | null = null;
    const url = row.role_pack_target_url;
    const branch = row.role_pack_target_branch;
    if (url && branch) {
      try {
        const cwd = await mkdtemp(join(deps.tmpRoot ?? tmpdir(), "orch-role-lsr-"));
        tmpDirs.push(cwd);
        const ref = `refs/heads/${branch}`;
        const ls = await git("transport", { cwd }, ["ls-remote", "--exit-code", "--", url, ref]);
        const lines = ls.stdout.toString("utf8").split("\n").filter((l) => l.length > 0);
        const m = lines.length === 1 ? /^([0-9a-f]{40})\t(.+)$/.exec(lines[0]!) : null;
        if (ok(ls) && m && m[2] === ref) {
          const sha = m[1]!;
          let have = ok(await read(["cat-file", "-e", `${sha}^{commit}`]));
          if (!have) {
            await git("transport", { C: repo.readRepo }, [
              "fetch",
              "--no-tags",
              "--no-write-fetch-head",
              "--",
              url,
              ref,
            ]);
            have = ok(await read(["cat-file", "-e", `${sha}^{commit}`]));
          }
          if (have) trustedTargetSha = sha;
        }
      } catch {
        trustedTargetSha = null;
      }
    }
    if (trustedTargetSha === null) {
      deps.log?.("orchestrator: role-pack-target-unverified: own history checked in strict mode");
    }

    // п.5: own commits and the tree base.
    const revList = await read([
      "rev-list",
      "--topo-order",
      "--reverse",
      "--parents",
      resultSha,
      `^${anchor}`,
      ...(trustedTargetSha ? [`^${trustedTargetSha}`] : []),
    ]);
    if (!ok(revList)) return unverifiable(resultSha);
    const own = revList.stdout
      .toString("utf8")
      .split("\n")
      .filter((l) => l.trim().length > 0)
      .map((l) => l.trim().split(/\s+/));
    if (own.some((parts) => parts.some((x) => !SHA_RE.test(x)))) return unverifiable(resultSha);
    const ownSet = new Set(own.map((p) => p[0]!));
    let treeBase = anchor;
    if (trustedTargetSha && ok(await read(["merge-base", "--is-ancestor", anchor, trustedTargetSha]))) {
      const mb = await read(["merge-base", resultSha, trustedTargetSha]);
      const sha = mb.stdout.toString("utf8").trim();
      if (!ok(mb) || !SHA_RE.test(sha)) return unverifiable(resultSha);
      treeBase = sha;
    }

    // п.7: per commit, per merge against non-own parents, final tree.
    const gitMode = pinnedRev.git_mode;
    let allowedPaths: string[] = [];
    try {
      const v = JSON.parse(pinnedRev.allowed_paths_json) as unknown;
      allowedPaths = Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
    } catch {
      return unverifiable(anchor);
    }
    const violations: RolePackViolation[] = [];
    const seen = new Set<string>();
    const checkDiff = async (commit: string, args: string[]): Promise<boolean> => {
      const r = await read(args);
      if (!ok(r)) return false;
      let entries;
      try {
        entries = parseRawDiffZ(r.stdout);
      } catch {
        return false;
      }
      for (const e of entries) {
        const reason = checkRolePackEntry(e, gitMode, allowedPaths);
        if (!reason) continue;
        const key = `${commit}\0${e.path}\0${reason}`;
        if (seen.has(key)) continue;
        seen.add(key);
        violations.push({ commit, path: e.path, reason });
      }
      return true;
    };
    const DIFF_FLAGS = ["--raw", "-z", "--no-abbrev", "--no-renames", "--ignore-submodules=none"];
    for (const [c, ...parents] of own) {
      if (parents.length <= 1) {
        if (!(await checkDiff(c!, ["diff-tree", "-r", "--root", ...DIFF_FLAGS, "--no-commit-id", c!]))) {
          return unverifiable(c!);
        }
        continue;
      }
      const foreign = parents.filter((p) => !ownSet.has(p));
      for (const p of foreign.length ? foreign : parents) {
        if (!(await checkDiff(c!, ["diff-tree", "-r", ...DIFF_FLAGS, "--no-commit-id", p, c!]))) {
          return unverifiable(c!);
        }
      }
    }
    if (!(await checkDiff(resultSha, ["diff", ...DIFF_FLAGS, treeBase, resultSha]))) {
      return unverifiable(resultSha);
    }
    if (violations.length) {
      return {
        ok: false,
        code: "role-path-violation",
        violations: violations.slice(0, 20),
        total: violations.length,
      };
    }
    return { ok: true, trustedTargetSha };
  } catch {
    return unverifiable(anchor);
  } finally {
    for (const d of tmpDirs) await rm(d, { recursive: true, force: true }).catch(() => undefined);
    await repo.cleanup();
  }
}

/** First violation paths for messages (`<до 5 путей>`). */
export function rolePackViolationSummary(
  violations: readonly RolePackViolation[],
  max = 5,
): string {
  return violations
    .slice(0, max)
    .map((v) => (v.path ? `${v.path} (${v.reason})` : `${v.commit.slice(0, 12)} (${v.reason})`))
    .join(", ");
}

/**
 * custom-roles §2 п.1: the round's trusted target — the URL from the BB
 * project record (`gitRemoteUrl` of `bb project show <id> --json`), the
 * branch from the plugin settings. Git config is never read. Anything
 * missing → both `null` (strict mode).
 */
export async function resolveRolePackTarget(
  input: { projectId: string | null | undefined; baseBranch: string | null | undefined },
  deps: { bbCli: BbCli },
): Promise<{ url: string | null; branch: string | null }> {
  const none = { url: null, branch: null };
  if (!input.projectId || !input.baseBranch) return none;
  try {
    const res = await deps.bbCli.run(["project", "show", input.projectId, "--json"]);
    if (res.exitCode !== 0) return none;
    const body = JSON.parse(res.stdout) as unknown;
    const rec =
      body && typeof body === "object" && "project" in (body as Record<string, unknown>)
        ? (body as { project: unknown }).project
        : body;
    const url =
      rec && typeof rec === "object" ? (rec as { gitRemoteUrl?: unknown }).gitRemoteUrl : undefined;
    return typeof url === "string" && url.trim()
      ? { url: url.trim(), branch: input.baseBranch }
      : none;
  } catch {
    return none;
  }
}

/** The pin columns of a delegation row (convenience for call sites). */
export const rolePackPinOf = (row: DelegationRow): RolePackPinRow => ({
  role_pack_rev: row.role_pack_rev ?? null,
  role_pack_base_sha: row.role_pack_base_sha ?? null,
  role_pack_target_url: row.role_pack_target_url ?? null,
  role_pack_target_branch: row.role_pack_target_branch ?? null,
  remote_base_sha: row.remote_base_sha ?? null,
});
