import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type * as sqlite from "node:sqlite";
import { digestRequest } from "../src/daemon/digest-prompt.ts";
import { EMBED_MODEL } from "../src/daemon/embedder.ts";
import { CRANK_DIR, LOCAL_CONFIG_FILE, loadConfig, saveConfig } from "../src/hooks/lib/config.ts";
import { RECALL_BULLET } from "../src/hooks/lib/injection.ts";
import { memoryPath } from "../src/hooks/lib/memory.ts";
import { STORE_TEXT } from "../src/hooks/lib/wire.ts";
import {
  appendRecords,
  children,
  cleanup,
  digestProject,
  hookContext,
  makeCrankHome,
  makeCrankProject,
  committedProject,
  plantMemory,
  runCli,
  runHook,
  seedMemory,
  stopDigests,
  temps,
  tempDir,
} from "./helpers.ts";
import { projectId, startDashboard } from "./release-fixtures.ts";
import { journey, laterRecords, rerun, search, stop } from "./fake-claude.ts";
import { okStream, okStreamOf } from "./fixtures/claude-scenarios.ts";
import { SAMPLE_DIGEST } from "./fixtures/digest-output.ts";
import { claudePostRead, claudeSessionStart, claudeSubagentStart } from "./fixtures/payloads.ts";
import { V1_DDL } from "./fixtures/schema-v1.ts";
import { V2_DDL } from "./fixtures/schema-v2.ts";
import { V3_DDL } from "./fixtures/schema-v3.ts";
import { V4_DDL } from "./fixtures/schema-v4.ts";
import { V5_DDL } from "./fixtures/schema-v5.ts";
import { V6_DDL } from "./fixtures/schema-v6.ts";
import { V7_DDL } from "./fixtures/schema-v7.ts";

afterEach(cleanup);

const UTC = { TZ: "UTC" };
const MIGRATED_LINE = "  migrated memory.db v1 → v8";
/** `get 1 2` on the two rows writeV1Store seeds, run in the crank home that migrated the store. */
const V1_GET =
  "#1 2026-01-02 discovery Lock retry is two seconds\n" +
  "session: v1-session\n" +
  "by you\n" +
  "narrative: withLock retries EEXIST for two seconds.\n" +
  "facts:\n" +
  "- LOCK_RETRY_MS is 2000\n" +
  "files read: src/lock.ts\n" +
  "files modified: (none)\n" +
  "\n" +
  "#2 2026-01-03 bugfix Scanner skips symlinks\n" +
  "session: v1-session\n" +
  "by you\n" +
  "narrative: walkProject no longer follows symlinked directories.\n" +
  "facts: (none)\n" +
  "files read: (none)\n" +
  "files modified: src/scan.ts\n";

/** A project with digests on in config.local.json and the files the version-1 rows cite. */
function project(): string {
  const root = makeCrankProject({
    "src/lock.ts": "export const LOCK_RETRY_MS = 2000;\n",
    "src/scan.ts": "export {};\n",
  });
  temps.push(root);
  fs.writeFileSync(path.join(root, ".crank", LOCAL_CONFIG_FILE), JSON.stringify({ digest: true }));
  return root;
}

/** Writes .crank/memory.db from the frozen version-1 schema, in WAL mode, with two observations. */
function writeV1Store(root: string): void {
  writeOldStore(root, [V1_DDL], 1);
}

/** Writes .crank/memory.db at version 3, with two observations citing `payments` and `ghost` files. */
function writeV3Store(root: string): void {
  writeOldStore(root, [V1_DDL, V2_DDL, V3_DDL], 3);
  const mod = process.getBuiltinModule("node:sqlite") as typeof sqlite;
  const db = new mod.DatabaseSync(memoryPath(root));
  const ref = db.prepare(
    "INSERT INTO observation_refs (observation_id, project, path, kind) VALUES (?, ?, ?, ?)",
  );
  ref.run(1, "payments", "src/ledger.ts", "read");
  ref.run(1, "ghost", "src/vault.ts", "read");
  ref.run(2, "ghost", "src/door.ts", "modified");
  const link = db.prepare("INSERT INTO project_links (project, last_ms) VALUES (?, 1767441600000)");
  link.run("payments");
  link.run("ghost");
  db.exec("UPDATE digests SET origin = 'payments' WHERE id = 1");
  db.close();
}

/** Writes .crank/memory.db at version 6, with two observations and one `preference` and one `memory` proposal. */
function writeV6Store(root: string): void {
  writeOldStore(root, [V1_DDL, V2_DDL, V3_DDL, V4_DDL, V5_DDL, V6_DDL], 6);
  const mod = process.getBuiltinModule("node:sqlite") as typeof sqlite;
  const db = new mod.DatabaseSync(memoryPath(root));
  const proposal = db.prepare(
    "INSERT INTO proposals (digest_id, kind, bullet, bullet_hash, created_at) VALUES (1, ?, ?, ?, ?)",
  );
  proposal.run("preference", "- **Quiet**: keep é commits small", "v6-hash-1", 1767355200000);
  proposal.run("memory", "- **Lock**: `src/lock.ts` retries", "v6-hash-2", 1767441600000);
  db.close();
}

/** Writes .crank/memory.db at version 7, with two observations, one pending `memory` proposal and one `ok` consolidation. */
function writeV7Store(root: string): void {
  writeOldStore(root, [V1_DDL, V2_DDL, V3_DDL, V4_DDL, V5_DDL, V6_DDL, V7_DDL], 7);
  const mod = process.getBuiltinModule("node:sqlite") as typeof sqlite;
  const db = new mod.DatabaseSync(memoryPath(root));
  db.prepare(
    "INSERT INTO proposals (digest_id, kind, bullet, bullet_hash, created_at) VALUES (1, 'memory', ?, 'v7-hash-1', 1767441600000)",
  ).run("- **Lock**: `src/lock.ts` retries");
  db.exec(
    "INSERT INTO consolidations (started_at, finished_at, outcome, model, cost_usd) VALUES (1767441600000, 1767441660000, 'ok', 'haiku', 0)",
  );
  db.close();
}

/** Writes .crank/memory.db from frozen schema steps, in WAL mode, with two observations. */
function writeOldStore(root: string, ddl: readonly string[], version: number): void {
  const mod = process.getBuiltinModule("node:sqlite") as typeof sqlite;
  const db = new mod.DatabaseSync(memoryPath(root));
  db.exec("PRAGMA journal_mode=WAL");
  for (const step of ddl) db.exec(step);
  db.exec(`PRAGMA user_version = ${version}`);
  db.prepare("INSERT INTO sessions (id, agent, transcript_path) VALUES (?, ?, ?)").run(
    "v1-session",
    "claude",
    "/t/v1-session.jsonl",
  );
  db.prepare(
    `INSERT INTO digests (id, session_id, created_at, model, cost_usd, request, investigated, learned, completed, next_steps)
     VALUES (1, 'v1-session', 1767441600000, 'haiku', 0.01, 'r', 'i', 'l', 'c', 'n')`,
  ).run();
  const observation = db.prepare(
    `INSERT INTO observations (id, digest_id, type, title, narrative, facts, content_hash, created_at)
     VALUES (?, 1, ?, ?, ?, ?, ?, ?)`,
  );
  observation.run(
    1,
    "discovery",
    "Lock retry is two seconds",
    "withLock retries EEXIST for two seconds.",
    JSON.stringify(["LOCK_RETRY_MS is 2000"]),
    "v1-hash-1",
    1767355200000,
  );
  observation.run(
    2,
    "bugfix",
    "Scanner skips symlinks",
    "walkProject no longer follows symlinked directories.",
    JSON.stringify([]),
    "v1-hash-2",
    1767441600000,
  );
  const file = db.prepare(
    "INSERT INTO observation_files (path, observation_id, kind) VALUES (?, ?, ?)",
  );
  file.run("src/lock.ts", 1, "read");
  file.run("src/scan.ts", 2, "modified");
  const unit = new Float32Array(384);
  unit[0] = 1;
  db.prepare(
    "INSERT INTO observation_vectors (observation_id, model, vector) VALUES (1, ?, ?)",
  ).run(EMBED_MODEL, new Uint8Array(unit.buffer));
  db.close();
}

/** A crank home with digests stopped, as `{ CRANK_HOME }`, so the daemon `upgrade` starts stays idle and every call sees one `user.json`. */
function sharedHome(): { CRANK_HOME: string } {
  const home = makeCrankHome();
  stopDigests(home);
  return { CRANK_HOME: home };
}

function snapshots(root: string): string[] {
  return fs.readdirSync(path.join(root, ".crank/backups/memory"));
}

describe("migration", () => {
  test("upgrade migrates a version-1 store and keeps every row, field and vector", () => {
    const root = project();
    writeV1Store(root);
    const env = sharedHome();

    const up = runCli(root, ["upgrade"], env);
    expect(up.status).toBe(0);
    expect(up.stdout.split("\n")).toContain(MIGRATED_LINE);

    expect(runCli(root, ["get", "1", "2"], { ...env, ...UTC }).stdout).toBe(V1_GET);
    expect(runCli(root, ["timeline", "1"], UTC).stdout).toBe(
      "#1 2026-01-02 discovery Lock retry is two seconds\n#2 2026-01-03 bugfix Scanner skips symlinks\n",
    );
    expect(runCli(root, ["search", "symlinks", "--type", "bugfix"], UTC).stdout).toBe(
      "#2 2026-01-03 bugfix Scanner skips symlinks\n",
    );
    const stats = runCli(root, ["stats"]).stdout.split("\n");
    expect(stats).toContain("  observations:     2");
    expect(stats).toContain("  unembedded:       1");
  });

  test("a failed pre-migration snapshot leaves the store at version 1", () => {
    const root = project();
    writeV1Store(root);
    const backups = path.join(root, ".crank/backups");
    fs.mkdirSync(backups);
    fs.chmodSync(backups, 0o555);
    try {
      const up = runCli(root, ["upgrade"]);
      expect(up.status).toBe(1);
      expect(up.stderr).toContain("crank-mem: could not migrate memory.db (");
      expect(fs.existsSync(path.join(root, ".crank/code.db"))).toBe(true);

      const search = runCli(root, ["search", "lock"]);
      expect(search.status).toBe(1);
      expect(search.stderr).toBe(STORE_TEXT.older.note + "\n");

      const j = journey(root, [{ lines: okStream(SAMPLE_DIGEST) }]);
      expect(j.job.status).toBe(1);
      expect(j.fake.calls()).toEqual([]);
    } finally {
      fs.chmodSync(backups, 0o755);
    }
  });

  test("upgrade runs the store step at any version and never creates a store", () => {
    const root = project();
    writeV1Store(root);
    expect(runCli(root, ["upgrade"]).stdout).toContain(MIGRATED_LINE);
    const again = runCli(root, ["upgrade"]);
    expect(again.status).toBe(0);
    expect(again.stdout).not.toContain("migrated memory.db");
    expect(snapshots(root)).toHaveLength(1);

    const empty = project();
    expect(runCli(empty, ["upgrade"]).status).toBe(0);
    expect(fs.existsSync(memoryPath(empty))).toBe(false);

    const broken = project();
    plantMemory(broken, "unreadable");
    const up = runCli(broken, ["upgrade"]);
    expect(up.status).toBe(0);
    expect(up.stderr).toContain("crank-mem: could not migrate memory.db (unreadable)");

    const newer = project();
    plantMemory(newer, "newer");
    const later = runCli(newer, ["upgrade"]);
    expect(later.status).toBe(0);
    expect(later.stdout).not.toContain("migrate");
    expect(later.stderr).not.toContain("migrate");
  });
});

describe("older stores", () => {
  test("a version-1 store reads as older everywhere", () => {
    const root = project();
    writeV1Store(root);
    const home = makeCrankHome();
    temps.push(home);
    const env = { CRANK_HOME: home };

    const start = runHook(
      "src/hooks/session-start.ts",
      JSON.stringify(claudeSessionStart(root)),
      root,
      env,
    );
    const ctx = hookContext(start);
    expect(ctx.split("\n")).toContain(`_Note: ${STORE_TEXT.older.note}_`);
    expect(ctx).not.toContain("## Recent memory");
    expect(ctx).not.toContain(RECALL_BULLET);

    for (const args of [
      ["search", "lock"],
      ["timeline", "1"],
      ["get", "1"],
    ]) {
      const r = runCli(root, args);
      expect(r.status).toBe(1);
      expect(r.stderr).toBe(STORE_TEXT.older.note + "\n");
    }

    const read = runHook(
      "src/hooks/post-read.ts",
      JSON.stringify(claudePostRead(root, path.join(root, "src/lock.ts"), "/t/s.jsonl")),
      root,
      env,
    );
    expect(read.status).toBe(0);
    expect(read.stdout).toBe("");

    expect(runCli(root, ["stats"]).stdout.split("\n")).toContain(
      "  memory:           older than this version; run crank-mem upgrade",
    );

    const sub = runHook(
      "src/hooks/subagent-start.ts",
      JSON.stringify(claudeSubagentStart(root)),
      root,
      env,
    );
    expect(sub.status).toBe(0);
    expect(sub.stdout).not.toContain(RECALL_BULLET);
    expect(fs.existsSync(path.join(root, ".crank/backups"))).toBe(false);
  });
});

describe("maintenance", () => {
  const DAILY = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.db$/;
  const records = (tag: string) => laterRecords(tag).records;

  function backups(root: string): string {
    return path.join(root, ".crank/backups/memory");
  }

  test("the daily pass snapshots once a day, a failed snapshot still consolidates, and the next job retries", () => {
    const root = digestProject({}, temps);
    const j = journey(root, [
      { lines: okStream(SAMPLE_DIGEST) },
      { lines: okStream(SAMPLE_DIGEST) },
      { lines: okStreamOf({ edits: [], proposals: [], stale: [] }) },
      { lines: okStream(SAMPLE_DIGEST) },
    ]);
    // Job 1: no snapshot yet, so the pass writes one; nothing is pending, so no consolidation call.
    expect(j.job.status).toBe(0);
    expect(snapshots(root)).toHaveLength(1);
    expect(snapshots(root)[0]).toMatch(DAILY);
    expect(j.fake.calls().length).toBe(1);
    expect(runCli(root, ["stats"]).stdout).toMatch(/\n  last snapshot:    \d+s ago\n  embedder: /);

    // Job 2: the snapshot fails, the job says so once, and consolidation still runs.
    fs.rmSync(backups(root), { recursive: true });
    fs.writeFileSync(backups(root), "x");
    seedMemory(root, [], {
      proposals: [{ kind: "memory", bullet: "**Keep**: a proposal makes consolidation due" }],
    });
    appendRecords(j.transcript, records("r2"));
    stop(j);
    const failed = rerun(j, 10_000, {}, ["--consolidate-every-ms", "1"]);
    expect(failed.status).toBe(0);
    expect(
      failed.stderr.split("\n").filter((l) => l.startsWith("crank-mem: maintenance skipped (")),
    ).toHaveLength(1);
    expect(j.fake.calls().length).toBe(3);
    expect(runCli(root, ["stats"]).stdout).toMatch(/^  consolidation:    \d+s ago \(ok\)$/m);

    // Job 3: the folder can be written again, so the pass snapshots.
    fs.rmSync(backups(root));
    appendRecords(j.transcript, records("r3"));
    stop(j);
    expect(rerun(j).status).toBe(0);
    expect(snapshots(root)).toHaveLength(1);
    expect(snapshots(root)[0]).toMatch(DAILY);

    // Job 4: job 3's snapshot is fresh, so no second one; the digest continues from r3.
    appendRecords(j.transcript, records("r4"));
    stop(j);
    expect(rerun(j).status).toBe(0);
    expect(snapshots(root)).toHaveLength(1);
    const last = j.fake.calls().at(-1)!.stdin;
    expect(last.startsWith("[PRIOR SUMMARY]\n")).toBe(true);
    expect(last).toContain("r4 r4");
    expect(last).not.toContain("r3 r3");
  }, 30_000);
});

describe("restore-memory", () => {
  const DAILY = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.db$/;

  /** Job 1 stores SAMPLE_DIGEST (row X) and writes snapshot S1; then row Y lands after it. Paths use the realpath spelling. */
  function restoreProject(): {
    root: string;
    real: string;
    s1: string;
    j: ReturnType<typeof journey>;
  } {
    const root = project();
    const j = journey(root, [{ lines: okStream(SAMPLE_DIGEST) }]);
    expect(j.job.status).toBe(0);
    seedMemory(root, [{ title: "Restore canary yankee" }]);
    const real = fs.realpathSync(root);
    const names = snapshots(root);
    expect(names).toHaveLength(1);
    return { root, real, s1: path.join(real, ".crank/backups/memory", names[0]!), j };
  }

  test("the default source is the newest snapshot, and the current store is saved first", () => {
    const { root, real, s1, j } = restoreProject();
    const calls = j.fake.calls().length;
    fs.mkdirSync(path.join(root, "sub"));

    const run = runCli(path.join(root, "sub"), ["restore-memory"]);
    expect(run.status).toBe(0);
    const saved = snapshots(root).filter((n) => n !== path.basename(s1));
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatch(DAILY);
    const p = path.join(real, ".crank/backups/memory", saved[0]!);
    expect(run.stdout).toBe(`restored memory.db from ${s1}\n  the previous store is at ${p}\n`);
    expect(search(root, "EEXIST")).toContain("Lock file writes retry on EEXIST");
    expect(search(root, "canary")).toBe("");
    expect([...fs.readFileSync(memoryPath(root)).subarray(18, 20)]).toEqual([2, 2]);

    const back = runCli(root, ["restore-memory", `.crank/backups/memory/${saved[0]}`]);
    expect(back.status).toBe(0);
    expect(search(root, "canary")).toContain("Restore canary yankee");
    expect(j.fake.calls().length).toBe(calls);
  });

  test("a bad source, or a failed save of the current store, changes nothing", () => {
    const { root, s1, j } = restoreProject();
    const calls = j.fake.calls().length;
    const sha = () =>
      crypto
        .createHash("sha256")
        .update(fs.readFileSync(memoryPath(root)))
        .digest("hex");
    const before = { sha: sha(), names: snapshots(root) };
    const tmp = tempDir("crank-restore-src-");

    const text = path.join(tmp, "text.db");
    fs.writeFileSync(text, "not a database");
    const newer = tempDir("crank-v3-");
    plantMemory(newer, "newer");
    const half = path.join(tmp, "half.db");
    const bytes = fs.readFileSync(s1);
    fs.writeFileSync(half, bytes.subarray(0, bytes.length / 2));

    for (const [file, ending] of [
      [text, "file is not a database\n"],
      [memoryPath(newer), "user_version 9 is not 1 to 8\n"],
      [half, "\n"],
    ] as const) {
      const run = runCli(root, ["restore-memory", file]);
      expect([
        file,
        run.status,
        run.stderr.startsWith(`crank-mem: cannot restore from ${file}: `),
        run.stderr.endsWith(ending),
      ]).toEqual([file, 1, true, true]);
      expect({ sha: sha(), names: snapshots(root) }).toEqual(before);
    }

    const copy = path.join(tmp, "s1.db");
    fs.copyFileSync(s1, copy);
    const dir = path.join(root, ".crank/backups/memory");
    fs.rmSync(dir, { recursive: true });
    fs.writeFileSync(dir, "x");
    const failed = runCli(root, ["restore-memory", copy]);
    expect(failed.status).toBe(1);
    expect(failed.stderr.startsWith("crank-mem: cannot restore: ")).toBe(true);
    expect(sha()).toBe(before.sha);
    expect(j.fake.calls().length).toBe(calls);

    const empty = project();
    fs.mkdirSync(path.join(empty, ".crank/backups/memory"), { recursive: true });
    const none = runCli(empty, ["restore-memory"]);
    expect(none.status).toBe(1);
    expect(none.stderr).toBe(
      `crank-mem: no snapshot in ${fs.realpathSync(empty)}/.crank/backups/memory.\n`,
    );
  });

  /** A child that holds BEGIN IMMEDIATE on the store for `ms`, or until killed when `ms` is omitted, resolved once it prints `locked`; `exited` settles when it ends. */
  async function holdStore(
    root: string,
    ms?: number,
  ): Promise<{ pid: number; exited: Promise<number | null> }> {
    const script = path.join(tempDir("crank-holder-"), "hold.ts");
    fs.writeFileSync(
      script,
      `
const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
const db = new DatabaseSync(${JSON.stringify(memoryPath(root))});
db.exec("BEGIN IMMEDIATE");
process.stdout.write("locked\\n");
await new Promise((r) => ${ms === undefined ? "setInterval(() => {}, 60_000)" : `setTimeout(r, ${ms})`});
db.exec("COMMIT");
db.close();
`,
    );
    const child = spawn(process.execPath, [script], {
      detached: true,
      stdio: ["ignore", "pipe", "inherit"],
    });
    children.push(child);
    const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
    await new Promise<void>((resolve, reject) => {
      let out = "";
      child.stdout!.on("data", (chunk) => {
        out += chunk;
        if (out.includes("locked\n")) resolve();
      });
      child.once("exit", () => reject(new Error(`holder exited before locking: ${out}`)));
    });
    return { pid: child.pid!, exited };
  }

  test("a writer holding the store delays the restore by up to 10 seconds", async () => {
    const short = restoreProject();
    const calls = short.j.fake.calls().length;
    const brief = await holdStore(short.root, 500);
    const waited = runCli(short.root, ["restore-memory"]);
    expect(waited.status).toBe(0);
    await brief.exited;
    expect(search(short.root, "canary")).toBe("");
    expect(short.j.fake.calls().length).toBe(calls);

    const long = restoreProject();
    const held = await holdStore(long.root);
    const gaveUp = runCli(long.root, ["restore-memory"]);
    process.kill(-held.pid, "SIGKILL");
    await held.exited;
    expect(gaveUp.status).toBe(1);
    expect(gaveUp.stderr).toBe("crank-mem: cannot restore: memory.db stayed locked for 10 s.\n");
    expect(search(long.root, "canary")).toContain("Restore canary yankee");
  }, 40_000);

  test("a store the restore cannot write fails at once with SQLite's reason and names the saved copy", () => {
    const { root, real } = restoreProject();
    const store = memoryPath(root);
    const before = snapshots(root);
    fs.chmodSync(store, 0o444);
    const started = Date.now();
    let run: ReturnType<typeof runCli>;
    try {
      run = runCli(root, ["restore-memory"]);
    } finally {
      for (const f of [store, `${store}-wal`, `${store}-shm`])
        if (fs.existsSync(f)) fs.chmodSync(f, 0o644);
    }
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(run.status).toBe(1);
    expect(run.stderr).toBe("crank-mem: cannot restore: attempt to write a readonly database.\n");
    const saved = snapshots(root).filter((n) => !before.includes(n));
    expect(saved).toHaveLength(1);
    expect(run.stdout).toBe(
      `  the store was saved first at ${path.join(real, ".crank/backups/memory", saved[0]!)}\n`,
    );
    expect(search(root, "canary")).toContain("Restore canary yankee");
  }, 30_000);

  test("a version-1 snapshot is migrated after the restore, and a failed migration still counts as restored", () => {
    const root = project();
    writeV1Store(root);
    const env = sharedHome();
    expect(runCli(root, ["upgrade"], env).status).toBe(0);
    const v1 = snapshots(root);
    expect(v1).toHaveLength(1);
    expect(v1[0]).toMatch(/-v1\.db$/);

    const run = runCli(root, ["restore-memory", `.crank/backups/memory/${v1[0]}`], env);
    expect(run.status).toBe(0);
    expect(run.stdout.split("\n")).toContain(MIGRATED_LINE);
    expect(runCli(root, ["get", "1", "2"], { ...env, ...UTC }).stdout).toBe(V1_GET);

    const other = project();
    const dir = path.join(other, ".crank/backups/memory");
    fs.mkdirSync(dir, { recursive: true });
    fs.chmodSync(dir, 0o555);
    try {
      const file = path.join(root, ".crank/backups/memory", v1[0]!);
      const failed = runCli(other, ["restore-memory", file]);
      expect(failed.status).toBe(0);
      expect(failed.stdout).toBe(`restored memory.db from ${file}\n`);
      expect(failed.stderr).toContain("crank-mem: could not migrate memory.db (");
      const older = runCli(other, ["search", "lock"]);
      expect(older.status).toBe(1);
      expect(older.stderr).toBe(STORE_TEXT.older.note + "\n");
    } finally {
      fs.chmodSync(dir, 0o755);
    }
  });

  test("a version-3 store migrates to v8 with every row, names its registered projects by id, and keeps an unregistered name", () => {
    const home = makeCrankHome();
    stopDigests(home);
    const env = { CRANK_HOME: home };
    const registered = (name: string) => {
      const repo = committedProject();
      temps.push(repo);
      const crankDir = path.join(repo, CRANK_DIR);
      saveConfig(crankDir, { ...loadConfig(crankDir), name });
      expect(runCli(repo, ["upgrade"], env).status).toBe(0);
      return repo;
    };
    const payments = registered("payments");
    const root = project();
    writeV3Store(root);

    const up = runCli(root, ["upgrade"], env);
    expect(up.status).toBe(0);
    const lines = up.stdout.split("\n");
    const at = lines.indexOf("  migrated memory.db v3 → v8");
    expect(at).toBeGreaterThanOrEqual(0);
    expect(lines[at + 1]).toBe("  orphaned project ghost: 3 refs resolve to no registered project");
    expect(runCli(root, ["get", "1", "2"], { ...env, ...UTC }).stdout).toBe(V1_GET);
    const v3 = snapshots(root);
    expect(v3).toHaveLength(1);
    expect(v3[0]).toMatch(/-v3\.db$/);

    // `payments` is renamed, and the stored ref still reaches it through its id.
    const paymentsDir = path.join(payments, CRANK_DIR);
    saveConfig(paymentsDir, { ...loadConfig(paymentsDir), name: "billing" });
    expect(runCli(root, ["stats"], env).stdout).toContain("  linked projects:  1 of 2 resolve\n");

    const ghost = registered("ghost");
    const again = runCli(root, ["upgrade"], env);
    expect(again.status).toBe(0);
    expect(again.stdout).not.toContain("migrated memory.db");
    expect(again.stdout).not.toContain("orphaned project");
    expect(runCli(root, ["get", "1", "2"], { ...env, ...UTC }).stdout).toBe(V1_GET);

    const ghostDir = path.join(ghost, CRANK_DIR);
    saveConfig(ghostDir, { ...loadConfig(ghostDir), name: "phantom" });
    expect(runCli(root, ["stats"], env).stdout).toContain("  linked projects:  2 of 2 resolve\n");
  });

  test("a version-6 store migrates to v8 and its preference proposals become project conventions", async () => {
    const root = project();
    writeV6Store(root);
    const env = sharedHome();
    const up = runCli(root, ["upgrade"], env);
    expect(up.status).toBe(0);
    expect(up.stdout.split("\n")).toContain("  migrated memory.db v6 → v8");

    const dash = await startDashboard(env.CRANK_HOME, ["--port", "0"]);
    const res = await dash.get(`/api/projects/${projectId(root)}/proposals`);
    expect(res.status).toBe(200);
    const rows = ((await res.json()) as { rows: unknown }).rows as {
      kind: string;
      bullet: string;
      state: string;
    }[];
    expect(rows.map(({ kind, bullet, state }) => ({ kind, bullet, state })).reverse()).toEqual([
      { kind: "project_convention", bullet: "- **Quiet**: keep é commits small", state: "pending" },
      { kind: "memory", bullet: "- **Lock**: `src/lock.ts` retries", state: "pending" },
    ]);
    const stats = runCli(root, ["stats"], env).stdout.split("\n");
    expect(stats).toContain("  proposals:        2");

    const v6 = snapshots(root);
    expect(v6).toHaveLength(1);
    expect(v6[0]).toMatch(/-v6\.db$/);
  });

  test("a version-7 store migrates to v8 and keeps every row", () => {
    const root = project();
    writeV7Store(root);
    const env = sharedHome();
    const up = runCli(root, ["upgrade"], env);
    expect(up.status).toBe(0);
    expect(up.stdout).toContain("  migrated memory.db v7 → v8");

    expect(snapshots(root).filter((n) => n.endsWith("-v7.db"))).toHaveLength(1);
    const headers = runCli(root, ["get", "1", "2"], { ...env, ...UTC })
      .stdout.split("\n")
      .filter((line) => line.startsWith("#"));
    expect(headers).toEqual([
      "#1 2026-01-02 discovery Lock retry is two seconds",
      "#2 2026-01-03 bugfix Scanner skips symlinks",
    ]);
    const stats = runCli(root, ["stats"], env).stdout;
    expect(stats).toContain("  proposals:        1\n");
    expect(stats).toMatch(/^  consolidation:    .* \(ok\)$/m);
  });

  test("restoring a snapshot older than version 8 replays the imported cerebrum copies, and a version 8 restore replays nothing", () => {
    const root = project();
    writeV7Store(root);
    const env = sharedHome();
    const real = fs.realpathSync(root);
    const backups = path.join(real, ".crank/backups");
    fs.mkdirSync(path.join(backups, "memory"), { recursive: true });
    fs.copyFileSync(memoryPath(root), path.join(backups, "memory/2026-01-01T00-00-00-000Z.db"));
    const planted = {
      "cerebrum-2026-01-01T00-00-00-000Z.md": "## Memory\n- **First**: one\n",
      "cerebrum-2026-02-01T00-00-00-000Z.md": "## Memory\n- **First**: one\n- **Second**: two\n",
      "cerebrum-archive-2026-01-01T00-00-00-000Z.md": "## Memory\n- **Never**: imported\n",
    };
    fs.mkdirSync(path.join(backups, "imported"));
    for (const [name, text] of Object.entries(planted))
      fs.writeFileSync(path.join(backups, "imported", name), text);
    const moved = (name: string) =>
      `crank-mem: moved 1 bullets from .crank/cerebrum.md into memory.db (0 lines left out; copy at ${path.join(backups, "imported", name)}).`;
    const replayed = [
      moved("cerebrum-2026-01-01T00-00-00-000Z.md"),
      moved("cerebrum-2026-02-01T00-00-00-000Z.md"),
    ];
    const bullets = () => runCli(root, ["get", "b1", "b2"], { ...env, ...UTC }).stdout;
    const BULLETS = ["**First**: one", "**Second**: two"];
    const texts = (out: string) =>
      out
        .split("\n")
        .filter((line) => line.startsWith("#b"))
        .map((line) => line.replace(/^#b\d+ \S+ \S+ /, ""));

    const first = runCli(root, ["restore-memory"], env);
    expect(first.status).toBe(0);
    const lines = first.stdout.split("\n");
    const at = lines.indexOf("  migrated memory.db v7 → v8");
    expect(at).toBeGreaterThanOrEqual(0);
    expect(lines.slice(at + 1, at + 3)).toEqual(replayed);
    expect(lines.filter((line) => line.includes("moved "))).toEqual(replayed);
    expect(texts(bullets())).toEqual(BULLETS);
    expect(runCli(root, ["search", "Never"], env).stdout).toBe("");
    expect(fs.readdirSync(path.join(backups, "imported")).sort()).toEqual(Object.keys(planted));

    const v7Copy = snapshots(root).filter((n) => n.endsWith("-v7.db"));
    expect(v7Copy).toHaveLength(1);
    const again = runCli(root, ["restore-memory", path.join(backups, "memory", v7Copy[0]!)], env);
    expect(again.status).toBe(0);
    const againLines = again.stdout.split("\n");
    expect(againLines.filter((line) => line.includes("moved "))).toEqual(replayed);
    const previous = /^ {2}the previous store is at (.+)$/m.exec(again.stdout)?.[1];
    expect(previous).toBeDefined();
    expect(texts(bullets())).toEqual(BULLETS);

    const v8 = runCli(root, ["restore-memory", previous!], env);
    expect(v8.status).toBe(0);
    expect(v8.stdout).not.toContain("moved ");
    expect(v8.stdout).not.toContain("migrated memory.db");
    expect(texts(bullets())).toEqual(BULLETS);
  });

  test("a damaged store is moved aside, then restored over", () => {
    const { root, real, s1, j } = restoreProject();
    const calls = j.fake.calls().length;
    fs.writeFileSync(memoryPath(root), "garbage");

    const run = runCli(root, ["restore-memory"]);
    expect(run.status).toBe(0);
    const dir = path.join(real, ".crank/backups/memory");
    const damaged = snapshots(root).filter((n) => n.endsWith(".damaged"));
    expect(damaged).toHaveLength(1);
    expect(damaged[0]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.damaged$/);
    expect(run.stdout).toBe(
      `restored memory.db from ${s1}\n  the previous store is at ${path.join(dir, damaged[0]!)}\n`,
    );
    expect(fs.readFileSync(path.join(dir, damaged[0]!), "utf8")).toBe("garbage");
    expect(search(root, "EEXIST")).toContain("Lock file writes retry on EEXIST");
    expect([...fs.readFileSync(memoryPath(root)).subarray(18, 20)]).toEqual([2, 2]);

    const again = runCli(root, ["restore-memory"]);
    expect(again.status).toBe(0);
    expect(again.stdout.startsWith(`restored memory.db from ${s1}\n`)).toBe(true);
    expect(j.fake.calls().length).toBe(calls);
  });

  test("after a restore, a session digests from the restored position once it writes a new spool entry", () => {
    const root = project();
    const j = journey(root, [{ lines: okStream(SAMPLE_DIGEST) }], { hooks: true });
    expect(j.job.status).toBe(0);
    expect(snapshots(root)).toHaveLength(1);
    const later = laterRecords();
    appendRecords(j.transcript, later.records);
    stop(j);
    expect(rerun(j).status).toBe(0);
    const digested = j.fake.calls().length;

    expect(runCli(root, ["restore-memory"]).status).toBe(0);
    expect(j.fake.calls().length).toBe(digested);

    rerun(j);
    expect(j.fake.calls().length).toBe(digested);

    stop(j);
    expect(rerun(j).status).toBe(0);
    const calls = j.fake.calls();
    expect(calls).toHaveLength(digested + 1);
    expect(calls.at(-1)!.stdin).toBe(
      digestRequest(later.text, SAMPLE_DIGEST.summary, {
        cerebrum: null,
        projects: null,
        existing: [],
      }).input,
    );
  });
});
