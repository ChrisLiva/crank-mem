import { expect } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import type * as sqlite from "node:sqlite";
import { CRANK_DIR, defaultConfig, loadConfig, saveConfig } from "../src/hooks/lib/config.ts";
import { openCodeDb } from "../src/hooks/lib/code-db.ts";
import {
  memoryPath,
  openMemory,
  openStoreForWrite,
  type DigestInput,
  type Memory,
  type NewObservation,
  type OwnSession,
  type ProjectRef,
  type Position,
} from "../src/hooks/lib/memory.ts";
import { SCHEMA_VERSION } from "../src/hooks/lib/memory-schema.ts";
import {
  openPreferencesForWrite,
  PREFERENCES_SCHEMA_VERSION,
  preferencesPath,
  readPreferencesSync,
} from "../src/hooks/lib/preferences-store.ts";
import { DAEMON_FILE, type DaemonState, type SpoolEntry } from "../src/hooks/lib/spool.ts";
import { registerProject } from "../src/hooks/lib/registry.ts";
import { STOP_FILE } from "../src/hooks/lib/user-state.ts";
import { EMBED_MODEL } from "../src/daemon/embedder.ts";
import { openTextForWrite, type WithSessions } from "../src/daemon/text-store.ts";
import { cliVersion } from "../src/cli/version.ts";

export const REPO_ROOT = path.resolve(import.meta.dir, "..");

/** A person's shell: `session_text_announced` is recorded only for a run that is not an agent's. */
export const PERSON = { CLAUDECODE: "" };

/** A `config.local.json` that does not parse, and the line a command that refuses it prints. */
export const BROKEN_LOCAL = '{"digest": true, "clone_root": "/somewhere", ';
export const BROKEN_LOCAL_LINE =
  "config.local.json does not parse as a JSON object; fix or delete it.";

/** What session text keeps: the hand-written oracle for `src/cli/session-text.ts` → `KEPT`. */
export const KEPT =
  "It keeps your messages and answers, the agents' replies and web research, the prompts they give subagents, the paths of files they read or change and the patterns they search for, and the reports and messages agents send each other. It leaves out shell commands and their output, file contents, MCP tool results and pasted blocks, except where a reply, report or message quotes them. `crank-mem search` shows parts of it to agents, here and in projects that link to this one. `crank-mem session-text off` stops it.";

/** The prose of `tests/fixtures/transcript.jsonl`, and its part through record u19. */
export const PROSE = fs.readFileSync(
  path.join(REPO_ROOT, "tests/fixtures/transcript.prose.txt"),
  "utf8",
);
export const PROSE_TO_U19 = PROSE.slice(
  0,
  PROSE.indexOf("\n\n[TOOL_USE Read] [sensitive file omitted]"),
);

/** The permissions.allow rules `crank-mem init` writes, in order: the hand-written oracle for `CRANK_ALLOW_RULES`. */
export const ALLOW_RULES = [
  "Bash(crank-mem search *)",
  "Bash(crank-mem timeline *)",
  "Bash(crank-mem get *)",
  "Bash(crank-mem outline *)",
  "Bash(crank-mem unfold *)",
  "Bash(crank-mem callers *)",
  "Bash(crank-mem callees *)",
  "Bash(crank-mem impact *)",
  "Bash(crank-mem anatomy *)",
];

// Set on import, not in the preload: a probe script, or a `bun test` started outside the repo root,
// loads no preload, and its hooks would write the user's real ~/.crank.
export const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "crank-test-"));
process.env.TMPDIR = TEST_ROOT;
process.env.CRANK_HOME = fs.mkdtempSync(path.join(TEST_ROOT, "crank-home-"));
process.env.CODEX_HOME = fs.mkdtempSync(path.join(TEST_ROOT, "crank-codexhome-"));

// Every child that inherits process.env checks for a release against a closed local port, never
// GitHub, unless its test passes a release server.
process.env.CRANK_RELEASE_URL ??= "http://127.0.0.1:9";

/** Writes each `files` entry under `root`, creating its parent directories. */
export function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}

export function makeCrankProject(files: Record<string, string> = {}): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crank-proj-"));
  fs.mkdirSync(path.join(root, ".crank"), { recursive: true });
  saveConfig(path.join(root, ".crank"), defaultConfig());
  writeFiles(root, files);
  return root;
}

/** Fills and fully parses `root`'s `code.db` through `crank-mem anatomy`. */
export function buildGraph(root: string): void {
  const run = runCli(root, ["anatomy"]);
  if (run.status !== 0 || run.stdout.includes("still pending parse")) {
    throw new Error(`anatomy did not build the graph: ${run.stderr}${run.stdout}`);
  }
}

/** A crank project holding `files`, graph built. */
export function graphProject(files: Record<string, string>): string {
  const root = makeCrankProject(files);
  buildGraph(root);
  return root;
}

export function makeProject(extra: Record<string, string> = {}): {
  root: string;
  codexHome: string;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crank-init-"));
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), "crank-codexhome-"));
  fs.writeFileSync(path.join(codexHome, "config.toml"), 'model = "gpt-5.6"\n');
  fs.writeFileSync(path.join(root, "app.ts"), "/** The app. */\nexport const app = 1;\n");
  fs.writeFileSync(path.join(root, "README.md"), "# Test project\n");
  writeFiles(root, extra);
  spawnSync("git", ["init", "-q"], { cwd: root });
  return { root, codexHome };
}

export function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, item.name);
      const rel = path.relative(root, full);
      if (rel === ".git" || rel === ".crank") continue;
      if (item.isDirectory()) walk(full);
      else out[rel] = fs.readFileSync(full, "utf-8");
    }
  };
  walk(root);
  return out;
}

/** Run git in `root`, throwing on failure; `git(root, "init", "-q")` makes it a repo. */
export function git(root: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf-8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

export function gitCommit(root: string, message: string, env?: Record<string, string>): void {
  git(root, "add", "-A");
  const result = spawnSync(
    "git",
    [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      message,
    ],
    { cwd: root, encoding: "utf-8", env: { ...process.env, ...env } },
  );
  if (result.status !== 0) throw new Error(`git commit: ${result.stderr}`);
}

/** `gitCommit` with the author and committer dates set to `iso`. */
export function gitCommitAt(root: string, message: string, iso: string): void {
  gitCommit(root, message, { GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso });
}

/** Commits `rel` alone as it is on disk, dated `iso`. */
export function commitFileAt(root: string, rel: string, iso: string): void {
  git(root, "add", "--", rel);
  const result = spawnSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"].concat([
      "commit",
      "-qm",
      `commit ${rel}`,
      "--",
      rel,
    ]),
    {
      cwd: root,
      encoding: "utf-8",
      env: { ...process.env, GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso },
    },
  );
  if (result.status !== 0) throw new Error(`git commit: ${result.stderr}`);
}

/** Rewrites `rel` and commits it dated `days` ahead, so a note dated today predates the change. */
export function commitLaterChange(root: string, rel: string, days = 3): void {
  fs.writeFileSync(path.join(root, rel), "changed later\n");
  commitFileAt(root, rel, new Date(Date.now() + days * 86_400_000).toISOString());
}

/** A crank project holding `files`, as a git repo on `main` with one commit. */
export function committedProject(files: Record<string, string> = {}): string {
  const root = makeCrankProject(files);
  git(root, "init", "-q", "-b", "main");
  gitCommit(root, "initial");
  return root;
}

export interface HookRun {
  status: number;
  stdout: string;
  stderr: string;
}

/** `TZ` as the test process started, before an in-process zone test sets it to "UTC". */
const STARTED_TZ = process.env.TZ;

/**
 * `process.env` plus `extra`, for a child process. When the test process started without `TZ`,
 * the child gets none unless `extra` names one, so it runs in the system zone after an
 * in-process zone test left `process.env.TZ` at "UTC".
 */
export function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  if (STARTED_TZ === undefined && extra.TZ === undefined) delete env.TZ;
  return env;
}

export function runHook(
  script: string,
  stdin: string,
  cwd?: string,
  env?: Record<string, string>,
): HookRun {
  const result = spawnSync("bun", [path.join(REPO_ROOT, script)], {
    input: stdin,
    encoding: "utf-8",
    cwd: cwd ?? os.tmpdir(),
    timeout: 15_000,
    env: childEnv(env),
  });
  return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
}

/** The `additionalContext` of a hook run that exited 0, checking `hookEventName` when given. */
export function hookContext(run: HookRun, eventName?: string): string {
  expect(run.status).toBe(0);
  const out = JSON.parse(run.stdout).hookSpecificOutput;
  if (eventName !== undefined) expect(out.hookEventName).toBe(eventName);
  return out.additionalContext;
}

export type CliRun = HookRun;

/** A fresh empty temp directory to stand in for `~/.crank` in a child process. */
export function makeCrankHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "crank-home-"));
}

/** Run `fn` with `vars` set in `process.env`, then put each back as it was, unset ones deleted. */
export function withEnv<T>(vars: Record<string, string>, fn: () => T): T {
  const saved = Object.keys(vars).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, vars);
  try {
    return fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/**
 * Runs `fn` with a stop state in `home`, so the daemon that `init` and `upgrade` start never runs
 * under the test, and puts the home back as it was. A home that already holds a stop state, or is
 * not a directory, runs `fn` as it is.
 */
export function withoutDaemon<T>(home: string, fn: () => T): T {
  const quiet =
    fs.statSync(home, { throwIfNoEntry: false })?.isDirectory() === true &&
    !fs.existsSync(path.join(home, STOP_FILE));
  if (quiet) stopDigests(home);
  try {
    return fn();
  } finally {
    if (quiet) fs.rmSync(path.join(home, STOP_FILE), { force: true });
  }
}

/**
 * Run the crank-mem CLI as a child process, with fresh temp CODEX_HOME and CRANK_HOME and a
 * current dashboard fixture as CRANK_DASHBOARD_DIR unless `env` overrides them. `init` and
 * `upgrade` run under `withoutDaemon`, unless `opts.daemon` lets the daemon start: that daemon
 * rewrites `code.db`, and `config.json`'s id once a first commit exists, under the test.
 */
export function runCli(
  cwd: string,
  args: string[],
  env?: Record<string, string>,
  opts: { daemon?: boolean } = {},
): CliRun {
  const home = env?.CRANK_HOME ?? makeCrankHome();
  const run = () =>
    spawnSync(process.execPath, [path.join(REPO_ROOT, "src/cli/main.ts"), ...args], {
      cwd,
      encoding: "utf-8",
      timeout: 30_000,
      env: childEnv({
        CODEX_HOME: fs.mkdtempSync(path.join(os.tmpdir(), "crank-codexhome-")),
        CRANK_HOME: home,
        CRANK_DASHBOARD_DIR: sharedDashboardDir(),
        ...env,
      }),
    });
  const startsDaemon = (args[0] === "init" || args[0] === "upgrade") && !opts.daemon;
  const result = startsDaemon ? withoutDaemon(home, run) : run();
  return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
}

export function setMtime(p: string, ms: number): void {
  fs.utimesSync(p, new Date(ms), new Date(ms));
}

/**
 * Runs `fn` with `.crank/code.db` and the WAL files beside it made read-only, then restores their
 * modes. SQLite creates a missing `-wal` or `-shm` at the store's mode, so the restore lists the
 * files again after `fn`. A read-only store makes `anatomy` answer without refreshing, so what it
 * lists was written by the hook.
 */
export function withReadOnlyCodeDb<T>(root: string, fn: () => T): T {
  const present = () =>
    ["code.db", "code.db-wal", "code.db-shm"]
      .map((name) => path.join(root, ".crank", name))
      .filter((file) => fs.existsSync(file));
  try {
    for (const file of present()) fs.chmodSync(file, 0o444);
    return fn();
  } finally {
    for (const file of present()) fs.chmodSync(file, 0o644);
  }
}

/** The rows `sql` returns from the project's code.db, which must open. */
export function queryCodeDb<T>(root: string, sql: string, ...params: sqlite.SQLInputValue[]): T[] {
  const opened = openCodeDb(root, "read");
  expect(opened.status).toBe("open");
  try {
    return opened.db!.prepare(sql).all(...params) as T[];
  } finally {
    opened.db!.close();
  }
}

/** Plant a WAL code.db at a user_version no crank-mem reads, which hooks leave alone and the CLI rebuilds. */
export function plantCodeDb(root: string, state: "newer"): void {
  const file = path.join(root, ".crank", "code.db");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const mod = process.getBuiltinModule("node:sqlite") as typeof sqlite;
  const db = new mod.DatabaseSync(file);
  if (state === "newer")
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE files (x); PRAGMA user_version = 99");
  db.close();
}

/**
 * Hold code.db's write lock so the next writer times out; returns the release. A plain hold blocks
 * only writers. With `exclusive`, the holder switches to exclusive locking and writes inside its
 * transaction, which also blocks readers.
 */
export function holdCodeDb(root: string, opts: { exclusive?: boolean } = {}): () => void {
  const opened = openCodeDb(root, "write");
  expect(opened.status).toBe("open");
  if (opts.exclusive) opened.db!.exec("PRAGMA locking_mode=EXCLUSIVE");
  opened.db!.exec("BEGIN IMMEDIATE");
  if (opts.exclusive)
    opened.db!.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('held', 'yes')");
  return () => {
    opened.db!.exec("ROLLBACK");
    opened.db!.close();
  };
}

export function enableDebugConfig(root: string): void {
  const crankDir = path.join(root, ".crank");
  saveConfig(crankDir, { ...defaultConfig(), debug: true });
}

/** One .crank/debug.log line: what `flushDebug` and `runAdvisoryHook` write. */
type DebugRecord = {
  hook: string;
  ok: boolean;
  ms: number;
  ts: string;
  error?: string;
  events: Array<{ event: string; [k: string]: unknown }>;
};

/** Parsed .crank/debug.log records, oldest first ([] when the log is absent). */
export function readDebugLog(root: string): DebugRecord[] {
  try {
    return fs
      .readFileSync(path.join(root, ".crank/debug.log"), "utf-8")
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as DebugRecord);
  } catch {
    return [];
  }
}

let seedCount = 0;

type SeedObservation = Omit<Partial<NewObservation>, "refs"> & {
  refs?: (Omit<NewObservation["refs"][number], "projectId"> & { projectId?: string | null })[];
};

/**
 * Append one digest of `observations` to the project's store and return their ids in input order. A ref or
 * link without an id is stored with none, as a store written before project ids holds it.
 */
export function seedMemory(
  root: string,
  observations: SeedObservation[],
  opts: {
    costUsd?: number;
    nextSteps?: string;
    proposals?: DigestInput["proposals"];
    stale?: DigestInput["stale"];
    request?: string;
    links?: (string | ProjectRef)[];
    session?: string;
    next?: Position;
    /** The commit the digest is anchored to (`digests.head`). */
    head?: string;
    /** The session's transcript; a path no file holds by default. */
    transcriptPath?: string;
  } = {},
): number[] {
  const n = ++seedCount;
  const sessionId = opts.session ?? `seed-${n}`;
  const opened = openStoreForWrite(root);
  if (opened.status !== "open") throw new Error(`seedMemory: store is ${opened.status}`);
  const memory = opened.memory;
  try {
    const before = memory.stats("seed", 0).observations;
    memory.appendDigest({
      session: {
        id: sessionId,
        agent: "claude",
        transcriptPath: opts.transcriptPath ?? `/seed/${sessionId}.jsonl`,
      },
      expected: memory.position(sessionId),
      next: opts.next ?? { uuid: `seed-${n}`, timestamp: new Date().toISOString() },
      model: "seed",
      costUsd: opts.costUsd ?? 0,
      summary: {
        request: opts.request ?? "s",
        investigated: "s",
        learned: "s",
        completed: "s",
        next_steps: opts.nextSteps ?? "none",
      },
      observations: observations.map((o, i) => ({
        type: o.type ?? "discovery",
        title: o.title ?? `Observation ${i}`,
        narrative: o.narrative ?? `Narrative ${i}`,
        facts: o.facts ?? [],
        filesRead: o.filesRead ?? [],
        filesModified: o.filesModified ?? [],
        refs: (o.refs ?? []).map((r) => ({ ...r, projectId: r.projectId ?? null })),
        symbols: o.symbols ?? [],
      })),
      proposals: opts.proposals ?? [],
      stale: opts.stale ?? [],
      origin: null,
      originId: null,
      head: opts.head ?? null,
      links: (opts.links ?? []).map((l) => (typeof l === "string" ? { name: l, id: null } : l)),
      userId: null,
    });
    const after = memory.stats("seed", 0).observations;
    if (after - before !== observations.length) {
      throw new Error(
        `seedMemory: stored ${after - before} of ${observations.length} observations`,
      );
    }
    return memory
      .recent(observations.length)
      .map((line) => line.id)
      .reverse();
  } finally {
    memory.close();
  }
}

/**
 * Import the bullets into the project's store and return the ids of the ones it inserted, in input order;
 * an input whose text another bullet already holds is skipped and contributes no id. Like any import,
 * a second call's bullets rank older than the first call's.
 */
export function seedBullets(
  root: string,
  bullets: {
    kind: "project_convention" | "memory";
    text: string;
    checkedDate?: string;
    checkedSha?: string | null;
  }[],
): number[] {
  const opened = openStoreForWrite(root);
  if (opened.status !== "open") throw new Error(`seedBullets: store is ${opened.status}`);
  const memory = opened.memory;
  try {
    const before = new Set(memory.liveBullets().map((b) => b.id));
    memory.importBullets(
      bullets.map((b) => ({
        kind: b.kind,
        text: b.text,
        checkedDate: b.checkedDate ?? "2026-01-02",
        checkedSha: b.checkedSha ?? null,
      })),
    );
    return memory
      .liveBullets()
      .map((b) => b.id)
      .filter((id) => !before.has(id))
      .sort((a, b) => a - b);
  } finally {
    memory.close();
  }
}

/** Import the preferences into `<home>/preferences.db`, archive the ones flagged `archived`, and return the ids of the live ones it inserted, in input order. */
export function seedPreferences(
  home: string,
  bullets: { text: string; checkedDate?: string; archived?: boolean }[],
): number[] {
  const opened = openPreferencesForWrite(home);
  if (opened.status !== "open") throw new Error(`seedPreferences: store is ${opened.status}`);
  try {
    const before = readPreferencesSync((p) => p.liveBullets(), home);
    const known = new Set(before.status === "open" ? before.value.map((b) => b.id) : []);
    opened.store.importBullets(
      bullets.map((b) => ({
        kind: "user_preference" as const,
        text: b.text,
        checkedDate: b.checkedDate ?? "2026-01-02",
        checkedSha: null,
      })),
    );
    const archived = new Set(bullets.filter((b) => b.archived).map((b) => b.text));
    const live = readPreferencesSync((p) => p.liveBullets(), home);
    opened.store.applyBulletEdits(
      (live.status === "open" ? live.value : [])
        .filter((b) => archived.has(b.text))
        .map((b) => ({ op: "remove" as const, id: b.id, reason: "seed" })),
      "2026-01-02",
    );
    const after = readPreferencesSync((p) => p.liveBullets(), home);
    return (after.status === "open" ? after.value : [])
      .map((b) => b.id)
      .filter((id) => !known.has(id))
      .sort((x, y) => x - y);
  } finally {
    opened.store.close();
  }
}

/** Write `<home>/preferences.db` in WAL mode at a schema version newer than this code's. */
export function plantPreferences(home: string, _state: "newer"): void {
  const file = preferencesPath(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const mod = process.getBuiltinModule("node:sqlite") as typeof sqlite;
  const db = new mod.DatabaseSync(file);
  db.exec("PRAGMA journal_mode=WAL");
  db.exec(`PRAGMA user_version = ${PREFERENCES_SCHEMA_VERSION + 1}`);
  db.close();
}

/** `YYYY-MM-DD` of the day `offsetDays` from now in `timeZone`. */
export function localDate(offsetDays: number, timeZone: string): string {
  return new Date(Date.now() + offsetDays * 86_400_000).toLocaleDateString("en-CA", { timeZone });
}

/** Store one vector so `search` embeds its query. */
export function plantVector(root: string, id: number): void {
  const opened = openStoreForWrite(root);
  if (opened.status !== "open") throw new Error(`store is ${opened.status}`);
  try {
    opened.memory.putVectors(EMBED_MODEL, [{ id, vector: new Float32Array(384) }]);
  } finally {
    opened.memory.close();
  }
}

/**
 * Write the project's store in one bad state: a newer schema, a file that is not a database, or a
 * database at the current schema version with no tables, which opens and then fails every query.
 */
export function plantMemory(root: string, state: "newer" | "unreadable" | "broken"): void {
  const file = memoryPath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (state === "unreadable") {
    fs.writeFileSync(file, "not a database");
    return;
  }
  const mod = process.getBuiltinModule("node:sqlite") as typeof sqlite;
  const db = new mod.DatabaseSync(file);
  if (state === "newer") db.exec("PRAGMA journal_mode=WAL");
  db.exec(`PRAGMA user_version = ${state === "newer" ? SCHEMA_VERSION + 1 : SCHEMA_VERSION}`);
  db.close();
}

/** The rows `sql` returns from the SQLite file at `file`; a read-only open fails on a closed WAL file under bun, so this opens it query-only. */
export function queryFile<T>(file: string, sql: string, ...params: sqlite.SQLInputValue[]): T[] {
  const mod = process.getBuiltinModule("node:sqlite") as typeof sqlite;
  const db = new mod.DatabaseSync(file, { timeout: 2_000 });
  try {
    db.exec("PRAGMA query_only=ON");
    return db.prepare(sql).all(...params) as T[];
  } finally {
    db.close();
  }
}

/** The project's `sessions.db` rows, or null when the file is absent or its tables are not created yet: a writer commits the DDL and `user_version` in one transaction, so version 0 means none exist. */
export function readSessionText(root: string): {
  deltas: Record<string, string | number | null>[];
  coverage: Record<string, string | number | null>[];
} | null {
  const file = path.join(root, ".crank", "sessions.db");
  if (!fs.existsSync(file)) return null;
  if (queryFile<{ user_version: number }>(file, "PRAGMA user_version")[0]?.user_version === 0)
    return null;
  return {
    deltas: queryFile(file, "SELECT * FROM deltas ORDER BY id"),
    coverage: queryFile(file, "SELECT * FROM coverage ORDER BY session_id"),
  };
}

/** Stores each session's text as one back-filled stretch ending at `endTs` (default 2026-01-02T03:04:05.000Z). */
export function seedSessionText(
  root: string,
  sessions: { id: string; text: string; endTs?: string }[],
): void {
  const opened = openTextForWrite(root);
  if (opened.status !== "open") throw new Error(`expected open, got ${opened.status}`);
  try {
    for (const { id, text, endTs } of sessions) {
      const to = { uuid: `end-${id}`, timestamp: endTs ?? "2026-01-02T03:04:05.000Z" };
      const written = opened.store.keep({ sessionId: id, from: null, to }, text, null);
      if (written !== "written") throw new Error(`expected written for ${id}, got ${written}`);
    }
  } finally {
    opened.store.close();
  }
}

/** A literal copy of the `sessions.db` tables as the release before passages created them, held apart from `src/` so a later step never changes it. */
const OLD_SESSION_TEXT_DDL = `
CREATE TABLE deltas (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  start_uuid TEXT,
  start_ts TEXT,
  end_uuid TEXT NOT NULL,
  end_ts TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('digest','backfill')),
  digest_id INTEGER,
  digest_created_at INTEGER,
  created_at INTEGER NOT NULL,
  text TEXT NOT NULL,
  UNIQUE (session_id, end_uuid),
  CHECK ((start_uuid IS NULL) = (start_ts IS NULL)),
  CHECK ((source = 'digest') = (digest_id IS NOT NULL)),
  CHECK ((digest_id IS NULL) = (digest_created_at IS NULL))
);
CREATE INDEX deltas_digest ON deltas(digest_id) WHERE digest_id IS NOT NULL;
CREATE TABLE coverage (
  session_id TEXT PRIMARY KEY,
  through_uuid TEXT NOT NULL,
  through_ts TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('kept','unreachable','skipped','purged')),
  updated_at INTEGER NOT NULL,
  ahead_of TEXT
) WITHOUT ROWID;
`;

/** A sessions.db as the release before passages wrote it: step 1's tables at user_version 1, one stretch per session. */
export function plantOldSessionText(root: string, sessions: { id: string; text: string }[]): void {
  const dir = path.join(root, ".crank");
  fs.mkdirSync(dir, { recursive: true });
  const mod = process.getBuiltinModule("node:sqlite") as typeof sqlite;
  const db = new mod.DatabaseSync(path.join(dir, "sessions.db"));
  try {
    db.exec("PRAGMA journal_mode=WAL");
    db.exec(OLD_SESSION_TEXT_DDL);
    const ts = "2026-01-02T03:04:05.000Z";
    for (const { id, text } of sessions) {
      db.prepare(
        "INSERT INTO deltas (session_id, end_uuid, end_ts, source, created_at, text) VALUES (?, ?, ?, 'backfill', 1, ?)",
      ).run(id, `end-${id}`, ts, text);
      db.prepare(
        "INSERT INTO coverage (session_id, through_uuid, through_ts, outcome, updated_at) VALUES (?, ?, ?, 'kept', 1)",
      ).run(id, `end-${id}`, ts);
    }
    db.exec("PRAGMA user_version = 1");
  } finally {
    db.close();
  }
}

/** Makes the store's recorded passage size `chars`, as a file cut by a build with another size holds. */
export function plantPassageSize(root: string, chars: number): void {
  const mod = process.getBuiltinModule("node:sqlite") as typeof sqlite;
  const db = new mod.DatabaseSync(path.join(root, ".crank", "sessions.db"), { timeout: 2_000 });
  try {
    db.prepare("UPDATE passage_cut SET chars = ?").run(chars);
  } finally {
    db.close();
  }
}

/** Stands in for `memory.db`'s lock: runs the function over `sessions` with nothing held. */
export const held =
  (sessions: OwnSession[]): WithSessions =>
  (fn) =>
    fn(sessions);

/** The bytes of `sessions.db`, its `-wal` and its `-shm`, whichever exist, concatenated. */
export function sessionTextBytes(root: string): Buffer {
  const file = path.join(root, ".crank", "sessions.db");
  return Buffer.concat(
    ["", "-wal", "-shm"].map((suffix) =>
      fs.existsSync(file + suffix) ? fs.readFileSync(file + suffix) : Buffer.alloc(0),
    ),
  );
}

const writables: Memory[] = [];

/** Opens the store at `file` for writing; `closeWritables` closes it. */
export function openWritable(file: string): Memory {
  const result = openMemory(file, "write");
  if (result.status !== "open") throw new Error(`expected open, got ${result.status}`);
  writables.push(result.memory);
  return result.memory;
}

/** Closes every store `openWritable` opened since the last call. */
export function closeWritables(): void {
  for (const memory of writables.splice(0)) memory.close();
}

/** A temp project with digests on; `extraConfig` keys are written into config.json as given, and `temps` registers the root for cleanup. */
export function digestProject(extraConfig: Record<string, unknown> = {}, temps?: string[]): string {
  const root = makeCrankProject();
  temps?.push(root);
  saveConfig(path.join(root, ".crank"), { ...defaultConfig(), digest: true });
  if (Object.keys(extraConfig).length > 0) {
    const file = path.join(root, ".crank/config.json");
    fs.writeFileSync(
      file,
      JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), ...extraConfig }, null, 2),
    );
  }
  return root;
}

/**
 * A digest project committed with its install and a linked worktree checkout of it, so the
 * worktree holds its own install and shares the main checkout's store; each checkout's
 * `config.local.json` holds the `digest` given for it, and the registry of the returned fresh
 * crank home lists both.
 */
export function sharedWorktree(
  digest: { main: boolean; tree: boolean },
  temps: string[],
): { main: string; tree: string; home: string } {
  const main = digestProject({}, temps);
  git(main, "init", "-q", "-b", "main");
  git(main, "add", "-f", ".crank/config.json");
  gitCommit(main, "install");
  const tree = path.join(tempDir("crank-tree-"), "wt");
  git(main, "worktree", "add", "-q", tree);
  const home = makeCrankHome();
  for (const [root, on] of [
    [main, digest.main],
    [tree, digest.tree],
  ] as const) {
    fs.writeFileSync(
      path.join(root, CRANK_DIR, "config.local.json"),
      JSON.stringify({ digest: on }),
    );
    withEnv({ CRANK_HOME: home }, () => registerProject(root));
  }
  return { main, tree, home };
}

/** The names under a crank home's spool/ ([] when it is absent). */
export function spoolFiles(home: string): string[] {
  try {
    return fs.readdirSync(path.join(home, "spool"));
  } catch {
    return [];
  }
}

/**
 * Record a stop under a crank home, as the daemon does when claude is logged out
 * (`login`) or runs on a credential other than the user's login (`credential`).
 */
export function stopDigests(home: string, reason: "login" | "credential" = "login"): void {
  const detail = reason === "login" ? "Not logged in" : "API key in use";
  fs.writeFileSync(
    path.join(home, STOP_FILE),
    JSON.stringify({ reason, atMs: Date.now(), detail }),
  );
}

/** Write a spool entry under a crank home, or under spool/parked/ when `parked`. */
export function spoolEntry(
  home: string,
  stem: string,
  projectRoot: string,
  updatedAt: number,
  parked = false,
  opts: { transcriptPath?: string; ended?: boolean } = {},
): void {
  const dir = parked ? path.join(home, "spool", "parked") : path.join(home, "spool");
  fs.mkdirSync(dir, { recursive: true });
  const entry: SpoolEntry = {
    transcriptPath: opts.transcriptPath ?? `/t/${stem}.jsonl`,
    projectRoot,
    agent: "claude",
    ended: opts.ended ?? true,
    updatedAt,
  };
  fs.writeFileSync(path.join(dir, `${stem}.json`), JSON.stringify(entry));
}

export async function waitFor(cond: () => boolean, timeoutMs = 10_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > end) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

export function userRecord(uuid: string, timestamp: string, content: string): string {
  return JSON.stringify({ type: "user", uuid, timestamp, message: { role: "user", content } });
}

/** An `assistant` transcript record holding one `Read` call of `filePath`, as one JSONL line. */
export function readRecord(uuid: string, timestamp: string, filePath: string): string {
  return JSON.stringify({
    type: "assistant",
    uuid,
    timestamp,
    message: {
      role: "assistant",
      content: [
        { type: "tool_use", id: "toolu_" + uuid, name: "Read", input: { file_path: filePath } },
      ],
    },
  });
}

/** Append records to a transcript; the leading newline ends the fixture's partial last line. */
export function appendRecords(transcript: string, records: string[]): void {
  fs.appendFileSync(transcript, "\n" + records.join("\n") + "\n");
}

/** The parsed daemon.json under a crank home, or null when it is absent or does not parse. */
export function readDaemon(crankHome: string): DaemonState | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(crankHome, DAEMON_FILE), "utf-8"));
  } catch {
    return null;
  }
}

/** Spawn `<cloneRoot ?? REPO_ROOT>/bin/crank-mem daemon ...args`, detached, so the daemon leads its own process group. */
export function startDaemon(
  args: string[],
  env: Record<string, string>,
  cloneRoot?: string,
): { proc: ChildProcess; exited: Promise<number> } {
  const root = cloneRoot ?? REPO_ROOT;
  const proc = spawn(path.join(root, "bin/crank-mem"), ["daemon", ...args], {
    cwd: root,
    env: childEnv(env),
    detached: true,
    stdio: "ignore",
  });
  const exited = new Promise<number>((resolve) => proc.once("exit", (code) => resolve(code ?? -1)));
  return { proc, exited };
}

/** SIGKILL the process group of the pid in daemon.json, if any, so a running job and its fake claude die with the daemon. */
export function killDaemon(crankHome: string): void {
  const pid = readDaemon(crankHome)?.pid;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 1) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // No such group: the daemon already exited.
  }
}

/**
 * A `clone_root` whose `bin/crank-mem` only records that it ran. A daemon that starts under a
 * stop state exits without a trace, so a test that no daemon started reads this record instead.
 */
export function fakeCloneRoot(): { root: string; starts(): number } {
  const root = tempDir("crank-fake-clone-");
  const calls = path.join(root, "calls");
  fs.mkdirSync(path.join(root, "bin"));
  fs.writeFileSync(path.join(root, "bin/crank-mem"), `#!/bin/sh\necho "$@" >> "${calls}"\n`, {
    mode: 0o755,
  });
  return {
    root,
    starts: () =>
      fs.existsSync(calls) ? fs.readFileSync(calls, "utf-8").split("\n").length - 1 : 0,
  };
}

/**
 * A dashboard dir whose `dist/` copies tests/fixtures/dashboard-dist/, with `dist/.crank-version`
 * holding `stamp` unless `stamp` is null. `dir` is a fresh `tempDir` unless given.
 */
export function dashboardFixture(stamp: string | null, dir = tempDir("crank-dashdir-")): string {
  fs.cpSync(path.join(REPO_ROOT, "tests/fixtures/dashboard-dist"), path.join(dir, "dist"), {
    recursive: true,
  });
  if (stamp !== null) fs.writeFileSync(path.join(dir, "dist/.crank-version"), stamp);
  return dir;
}

let sharedDashboard: string | undefined;

/** One current dashboard fixture per process, outside `tempDir` so `cleanup` keeps it; the preload's root holds it. */
export function sharedDashboardDir(): string {
  sharedDashboard ??= dashboardFixture(
    cliVersion(),
    fs.mkdtempSync(path.join(os.tmpdir(), "crank-dashdir-")),
  );
  return sharedDashboard;
}

// bun test runs this process in UTC, so each CLI child gets a pinned zone and dates are computed in it.
// Zones on both sides of UTC make a UTC-midnight reading fail at any hour in one of them.
export const ZONES = ["Pacific/Kiritimati", "Pacific/Pago_Pago"];

/** Runs `fn` in `zone`, then restores the UTC `bun test` starts in; `delete` would fall back to the machine zone. */
export function inZone<T>(zone: string, fn: () => T): T {
  process.env.TZ = zone;
  try {
    return fn();
  } finally {
    process.env.TZ = "UTC";
  }
}

export const temps: string[] = [];
export const children: ChildProcess[] = [];
export async function cleanup(): Promise<void> {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      process.kill(-child.pid!, "SIGKILL");
      await exited;
    }
  }
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
}
export function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

/** A git for PATH that logs each call's arguments, sleeps `diffSleep` seconds on a diff, then runs the real git. */
export function loggingGit(diffSleep = 0): { bin: string; PATH: string; calls(): string[] } {
  const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf-8" }).stdout.trim();
  const bin = tempDir("crank-log-git-");
  const log = path.join(bin, "calls");
  const sleep = diffSleep > 0 ? `case "$*" in *" diff "*) sleep ${diffSleep};; esac\n` : "";
  fs.writeFileSync(
    path.join(bin, "git"),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\n${sleep}exec '${real}' "$@"\n`,
    { mode: 0o755 },
  );
  return {
    bin,
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    calls: () =>
      fs.existsSync(log) ? fs.readFileSync(log, "utf-8").split("\n").filter(Boolean) : [],
  };
}

/**
 * A `git clone` of `root` under a fresh `CRANK_HOME` (or `opts.home`), as a second machine holds it:
 * nested `opts.depth` (2) directories deeper, with `root`'s `.crank/config.json`, digest setting
 * and a closed copy of `memory.db`, bullets included, registered in that home through `upgrade`. Every file
 * in it is newer than any note `root` holds. A test that renames the clone runs `upgrade` in the new
 * folder with the same home, so the registry lists the new path. `shallow` clones one commit deep, so
 * every older commit is beyond the boundary.
 */
export function secondClone(
  root: string,
  opts: { depth?: number; home?: string; shallow?: boolean } = {},
): { root: string; home: string } {
  const levels = Array.from({ length: opts.depth ?? 2 }, (_, i) => `d${i}`);
  const parent = fs.realpathSync(tempDir("crank-clone-"));
  const clone = path.join(parent, ...levels, path.basename(root));
  fs.mkdirSync(path.dirname(clone), { recursive: true });
  if (opts.shallow) git(parent, "clone", "-q", "--depth", "1", `file://${root}`, clone);
  else git(parent, "clone", "-q", root, clone);

  const from = path.join(root, CRANK_DIR);
  const crankDir = path.join(clone, CRANK_DIR);
  fs.mkdirSync(crankDir, { recursive: true });
  fs.copyFileSync(path.join(from, "config.json"), path.join(crankDir, "config.json"));
  saveConfig(crankDir, { ...loadConfig(crankDir), digest: loadConfig(from).digest });
  copyClosedStore(path.join(from, "memory.db"), path.join(crankDir, "memory.db"));

  const home = opts.home ?? makeCrankHome();
  registerClone(clone, home);
  return { root: clone, home };
}

/** Runs `upgrade` in `clone` under `home`, so the registry lists it. */
export function registerClone(clone: string, home: string): void {
  const run = runCli(clone, ["upgrade"], { CRANK_HOME: home });
  if (run.status !== 0) throw new Error(`upgrade in ${clone}: ${run.stderr}${run.stdout}`);
}

/** Copies a store file after a TRUNCATE checkpoint folds its WAL in, so the copy needs no `-wal`. */
function copyClosedStore(from: string, to: string): void {
  if (!fs.existsSync(from)) return;
  const mod = process.getBuiltinModule("node:sqlite") as typeof sqlite;
  const db = new mod.DatabaseSync(from);
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    db.close();
  }
  if (fs.existsSync(`${from}-wal`) && fs.statSync(`${from}-wal`).size > 0)
    throw new Error(`${from}-wal still holds frames after a checkpoint`);
  fs.copyFileSync(from, to);
}
