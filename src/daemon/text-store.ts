import * as fs from "node:fs";
import * as path from "node:path";
import type * as sqlite from "node:sqlite";
import {
  openForRead,
  samePosition,
  unreadableOr,
  type Position,
  type StoreRead,
} from "../hooks/lib/memory.ts";
import { loadConfig } from "../hooks/lib/config.ts";
import { userVersion } from "../hooks/lib/memory-schema.ts";
import { storeDir } from "../hooks/lib/owner.ts";
import { transaction } from "../hooks/lib/transaction.ts";

// A project's session text: `<storeDir>/sessions.db`, the prose of each digested stretch of a session in
// `deltas` and, in `coverage`, how far each session is accounted for. Every move of a session's coverage is a
// compare-and-set against the position the writer started from, so a stretch is never stored twice and
// coverage never skips a gap.

const SESSION_TEXT_FILE = "sessions.db";
const SCHEMA_VERSION = 1;

const DDL = `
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
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;
`;

/** Session text's switch, read from the config beside the project's store: a linked worktree reads its main checkout's. */
export function sessionTextOn(root: string): boolean {
  return loadConfig(storeDir(root)).session_text;
}

/** The span of a session a write accounts for: from the coverage position it must find, to the position it moves coverage to. */
export type Stretch = { sessionId: string; from: Position | null; to: Position };

/** The `memory.db` digest written from a stretch. */
type DigestLink = { id: number; createdAt: number };

type Outcome = "kept" | "unreachable" | "skipped" | "purged";

/** What a text write did: `off` when the switch read off inside its transaction, `missed` when coverage no longer stood at the stretch's start. */
export type Written = "written" | "missed" | "off";

export type TextWriter = {
  /**
   * Stores the stretch's prose and moves coverage to its end, only while the switch reads on and coverage still
   * stands at the stretch's start. A `link` makes the row a `digest` row, none a `backfill` one; an empty text
   * stores no row.
   */
  keep(stretch: Stretch, text: string, link: DigestLink | null): Written;
  /** Moves coverage over the stretch without storing text, under the same switch read and compare-and-set. */
  mark(stretch: Stretch, outcome: "unreachable" | "skipped"): Written;
  close(): void;
};

export type TextWrite =
  | { status: "open"; store: TextWriter }
  | { status: "newer" | "busy" | "damaged" | "unreadable" };

const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SQLITE_NOTADB = 26;
const SQLITE_CORRUPT = 11;

/** What a failed open says about the file: another process holds the lock, the file is damaged, or neither is known. */
function failedOpen(err: unknown): "busy" | "damaged" | "unreadable" {
  const code = (err as { errcode?: unknown } | null)?.errcode;
  if (code === SQLITE_BUSY || code === SQLITE_LOCKED) return "busy";
  if (code === SQLITE_NOTADB || code === SQLITE_CORRUPT) return "damaged";
  return "unreadable";
}

/**
 * The project's `sessions.db` opened to write, created first; the caller closes it. A store at the current
 * version opens with no write transaction, so a store another process is writing still opens; `busy` means
 * another process held the lock for `busyMs`, and nothing is deleted.
 */
export function openTextForWrite(root: string, busyMs = 10_000): TextWrite {
  const mod = process.getBuiltinModule("node:sqlite") as typeof sqlite | undefined;
  if (!mod) return { status: "unreadable" };
  let db: sqlite.DatabaseSync | undefined;
  try {
    const dir = storeDir(root);
    fs.mkdirSync(dir, { recursive: true });
    db = new mod.DatabaseSync(path.join(dir, SESSION_TEXT_FILE), { timeout: busyMs });
    const v = userVersion(db);
    if (v > SCHEMA_VERSION) {
      db.close();
      return { status: "newer" };
    }
    if (v === 0) db.exec("PRAGMA journal_mode=WAL");
    const open = db;
    if (v < SCHEMA_VERSION && migrate(open) === "newer") {
      open.close();
      return { status: "newer" };
    }
    return {
      status: "open",
      store: {
        keep: (stretch, text, link) =>
          transaction(open, () => (sessionTextOn(root) ? keep(open, stretch, text, link) : "off")),
        mark: (stretch, outcome) =>
          transaction(open, () => (sessionTextOn(root) ? mark(open, stretch, outcome) : "off")),
        close: () => open.close(),
      },
    };
  } catch (err) {
    db?.close();
    return { status: failedOpen(err) };
  }
}

/** Creates the tables under a write lock that re-reads the version a racing process may have moved. */
function migrate(db: sqlite.DatabaseSync): "newer" | null {
  return transaction(db, () => {
    const v = userVersion(db);
    if (v >= SCHEMA_VERSION) return v > SCHEMA_VERSION ? "newer" : null;
    db.exec(DDL);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    return null;
  });
}

/** True while the session's coverage stands at `from`: no row when `from` is null. */
function standsAt(db: sqlite.DatabaseSync, sessionId: string, from: Position | null): boolean {
  const row = db
    .prepare("SELECT through_uuid, through_ts FROM coverage WHERE session_id = ?")
    .get(sessionId) as { through_uuid: string; through_ts: string } | undefined;
  return samePosition(row ? { uuid: row.through_uuid, timestamp: row.through_ts } : null, from);
}

function moveCoverage(
  db: sqlite.DatabaseSync,
  sessionId: string,
  to: Position,
  outcome: Outcome,
  now: number,
): void {
  db.prepare(
    `INSERT INTO coverage (session_id, through_uuid, through_ts, outcome, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET through_uuid = excluded.through_uuid,
         through_ts = excluded.through_ts, outcome = excluded.outcome, updated_at = excluded.updated_at`,
  ).run(sessionId, to.uuid, to.timestamp, outcome, now);
}

function keep(
  db: sqlite.DatabaseSync,
  { sessionId, from, to }: Stretch,
  text: string,
  link: DigestLink | null,
): Written {
  if (!standsAt(db, sessionId, from)) return "missed";
  const now = Date.now();
  if (text !== "") {
    db.prepare(
      `INSERT INTO deltas (session_id, start_uuid, start_ts, end_uuid, end_ts, source, digest_id,
         digest_created_at, created_at, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      sessionId,
      from?.uuid ?? null,
      from?.timestamp ?? null,
      to.uuid,
      to.timestamp,
      link ? "digest" : "backfill",
      link?.id ?? null,
      link?.createdAt ?? null,
      now,
      text,
    );
  }
  moveCoverage(db, sessionId, to, "kept", now);
  return "written";
}

function mark(
  db: sqlite.DatabaseSync,
  { sessionId, from, to }: Stretch,
  outcome: "unreachable" | "skipped",
): Written {
  if (!standsAt(db, sessionId, from)) return "missed";
  moveCoverage(db, sessionId, to, outcome, Date.now());
  return "written";
}

/** Where a session's text is accounted through, and what last moved it. */
export type Covered = { through: Position; outcome: Outcome };

/** Every session's coverage in the project's `sessions.db`; "missing" when the file is absent or holds no tables yet. */
export function readCoverage(root: string): StoreRead<Map<string, Covered>> {
  const mod = process.getBuiltinModule("node:sqlite") as typeof sqlite | undefined;
  if (!mod) return { status: "unreadable" };
  let db: sqlite.DatabaseSync | null = null;
  try {
    db = openForRead(mod, path.join(storeDir(root), SESSION_TEXT_FILE));
    if (db === null) return { status: "missing" };
    const v = userVersion(db);
    if (v !== SCHEMA_VERSION) return { status: v === 0 ? "missing" : "newer" };
    const rows = db
      .prepare("SELECT session_id, through_uuid, through_ts, outcome FROM coverage")
      .all() as {
      session_id: string;
      through_uuid: string;
      through_ts: string;
      outcome: Outcome;
    }[];
    return {
      status: "open",
      value: new Map(
        rows.map((r) => [
          r.session_id,
          { through: { uuid: r.through_uuid, timestamp: r.through_ts }, outcome: r.outcome },
        ]),
      ),
    };
  } catch (err) {
    return db === null ? { status: "unreadable" } : unreadableOr(err);
  } finally {
    db?.close();
  }
}

/** What of a digested session its text may still lack: from its coverage position to its own, null when coverage is at it or later by time; the back-fill confirms by record order. */
export function stretchToFill(
  session: { id: string; position: Position },
  covered: Covered | undefined,
): Stretch | null {
  const { id: sessionId, position: to } = session;
  if (covered === undefined) return { sessionId, from: null, to };
  const { through } = covered;
  if (through.uuid === to.uuid || Date.parse(through.timestamp) > Date.parse(to.timestamp))
    return null;
  return { sessionId, from: through, to };
}
