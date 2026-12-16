import * as fs from "node:fs";
import * as path from "node:path";
import type * as sqlite from "node:sqlite";
import {
  openForRead,
  samePosition,
  unreadableOr,
  type OwnSession,
  type Position,
  type StoreRead,
} from "../hooks/lib/memory.ts";
import { isBusy } from "../hooks/lib/code-db.ts";
import { sessionTextSwitch, setSessionText } from "../hooks/lib/config.ts";
import { userVersion } from "../hooks/lib/memory-schema.ts";
import { storeDir } from "../hooks/lib/owner.ts";
import { isDamaged } from "../hooks/lib/store-upkeep.ts";
import { transaction } from "../hooks/lib/transaction.ts";
import {
  PASSAGES_DDL,
  clearPassages,
  cutIsCurrent,
  putPassageVectors,
  recut,
  storePassages,
  unembeddedPassages,
} from "./passages.ts";
import { placeOf } from "./transcript.ts";

// A project's session text: `<storeDir>/sessions.db`, the prose of each digested stretch of a session in
// `deltas` and, in `coverage`, how far each session is accounted for. Every move of a session's coverage is a
// compare-and-set against the position the writer started from, or runs under the write lock that `on` and
// `purge` hold, so two writers never both move coverage from one position and coverage never skips a gap.

export const SESSION_TEXT_FILE = "sessions.db";
/** How long a write waits on another process holding `sessions.db`. */
export const TEXT_BUSY_MS = 10_000;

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
  updated_at INTEGER NOT NULL,
  ahead_of TEXT
) WITHOUT ROWID;
`;

const STEPS: ((db: sqlite.DatabaseSync) => void)[] = [
  (db) => db.exec(DDL),
  (db) => {
    db.exec(PASSAGES_DDL);
    recut(db);
  },
];
const SCHEMA_VERSION = STEPS.length;

export function sessionTextPath(root: string): string {
  return path.join(storeDir(root), SESSION_TEXT_FILE);
}

/** Session text's switch, read from the config beside the project's store: a linked worktree reads its main checkout's. */
export function sessionTextOn(root: string): boolean {
  return sessionTextSwitch(storeDir(root));
}

/** The span of a session a write accounts for: from the coverage position it must find, to the position it moves coverage to. */
export type Stretch = { sessionId: string; from: Position | null; to: Position };

/** The `memory.db` digest written from a stretch. */
type DigestLink = { id: number; createdAt: number };

type Outcome = "kept" | "unreachable" | "skipped" | "purged";

/** What a text write did: `off` when the switch read off inside its transaction, `missed` when coverage no longer stood at the stretch's start. */
export type Written = "written" | "missed" | "off";

/** Runs a function over the own sessions while the caller holds `memory.db`'s write lock. */
export type WithSessions = <T>(fn: (sessions: OwnSession[]) => T) => T;

export type TextWriter = {
  /**
   * Stores the stretch's prose and moves coverage to its end, only while the switch reads on and coverage still
   * stands at the stretch's start. A `link` makes the row a `digest` row, none a `backfill` one; an empty text
   * stores no row, and neither does a stretch whose end a row of the session already holds: that row stays as it
   * is and coverage moves.
   */
  keep(stretch: Stretch, text: string, link: DigestLink | null): Written;
  /** Moves coverage over the stretch without storing text, under the same switch read and compare-and-set. */
  mark(stretch: Stretch, outcome: "unreachable" | "skipped"): Written;
  /** Records that coverage stands past the stretch's end, under the same switch read and compare-and-set. */
  markAhead(stretch: Stretch): Written;
  /** Passages with no vector for `model`, oldest first; none while the switch is off. */
  unembedded(model: string, limit: number): { id: number; text: string }[];
  /** Stores each passage's vector; a passage that no longer exists is skipped, and nothing is stored while the switch is off. */
  putVectors(model: string, rows: { id: number; vector: Float32Array }[]): void;
  /** Writes the switch off inside a write transaction, so a write that holds the lock finishes first and none starts after. */
  turnOff(): void;
  /**
   * Takes `sessions.db`'s write lock, then `withSessions`' lock on `memory.db`, marks sessions `skipped` as
   * `moveBehind` does and commits, then writes the switch on before `memory.db`'s lock is released, so no
   * digest lands between the marks and the switch; returns how many it marked, 0 with nothing written when the
   * switch already reads on. A switch that cannot be written leaves the marks and the switch off.
   */
  turnOn(withSessions: WithSessions): number;
  /**
   * Under `sessions.db`'s write lock and then `withSessions`' lock on `memory.db`, deletes every stored row with
   * `secure_delete` on, moves coverage as `moveBehind` does and sets every coverage row's outcome to `purged`,
   * in one transaction; returns how many sessions held rows.
   */
  purge(withSessions: WithSessions): number;
  /** Rebuilds the file and empties its log, so a purge leaves no text in either. Throws while another connection's read keeps the log from emptying. */
  compact(): void;
  close(): void;
};

export type TextWrite =
  | { status: "open"; store: TextWriter }
  | { status: "newer" | "busy" | "damaged" | "unreadable" };

export function failedOpen(err: unknown): "busy" | "damaged" | "unreadable" {
  if (isBusy(err)) return "busy";
  if (isDamaged(err)) return "damaged";
  return "unreadable";
}

/**
 * The project's `sessions.db` opened to write, created first; the caller closes it. A store at the current
 * version opens with no write transaction, unless its recorded passage size is not `PASSAGE_CHARS`, which it
 * re-cuts in one, so a store another process is writing still opens; `busy` means another process held the
 * lock for `busyMs`, and nothing is deleted.
 */
export function openTextForWrite(root: string, busyMs = TEXT_BUSY_MS): TextWrite {
  const mod = process.getBuiltinModule("node:sqlite") as typeof sqlite | undefined;
  if (!mod) return { status: "unreadable" };
  let db: sqlite.DatabaseSync | undefined;
  try {
    const dir = storeDir(root);
    fs.mkdirSync(dir, { recursive: true });
    db = new mod.DatabaseSync(sessionTextPath(root), { timeout: busyMs });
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
    if (!cutIsCurrent(open)) {
      transaction(open, () => {
        if (!cutIsCurrent(open)) recut(open);
      });
    }
    return {
      status: "open",
      store: {
        keep: (stretch, text, link) =>
          transaction(open, () => (sessionTextOn(root) ? keep(open, stretch, text, link) : "off")),
        mark: (stretch, outcome) =>
          transaction(open, () => (sessionTextOn(root) ? mark(open, stretch, outcome) : "off")),
        markAhead: (stretch) =>
          transaction(open, () => (sessionTextOn(root) ? markAhead(open, stretch) : "off")),
        unembedded: (model, limit) =>
          transaction(open, () =>
            sessionTextOn(root) ? unembeddedPassages(open, model, limit) : [],
          ),
        putVectors: (model, rows) =>
          transaction(open, () => {
            if (sessionTextOn(root)) putPassageVectors(open, model, rows);
          }),
        turnOff: () => transaction(open, () => setSessionText(storeDir(root), false)),
        turnOn: (withSessions) => turnOn(open, root, withSessions),
        purge: (withSessions) => purge(open, withSessions),
        compact: () => compact(open),
        close: () => open.close(),
      },
    };
  } catch (err) {
    db?.close();
    return { status: failedOpen(err) };
  }
}

/** Applies the schema steps above the file's version under a write lock that re-reads the version a racing process may have moved. */
function migrate(db: sqlite.DatabaseSync): "newer" | null {
  return transaction(db, () => {
    const v = userVersion(db);
    if (v >= SCHEMA_VERSION) return v > SCHEMA_VERSION ? "newer" : null;
    for (const step of STEPS.slice(v)) step(db);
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
         through_ts = excluded.through_ts, outcome = excluded.outcome, updated_at = excluded.updated_at,
         ahead_of = NULL`,
  ).run(sessionId, to.uuid, to.timestamp, outcome, now);
}

/** True when a row for the session already ends at `end`, which the table's UNIQUE constraint would refuse a second of. */
function stored(db: sqlite.DatabaseSync, sessionId: string, end: Position): boolean {
  return (
    db
      .prepare("SELECT 1 FROM deltas WHERE session_id = ? AND end_uuid = ?")
      .get(sessionId, end.uuid) !== undefined
  );
}

function keep(
  db: sqlite.DatabaseSync,
  { sessionId, from, to }: Stretch,
  text: string,
  link: DigestLink | null,
): Written {
  if (!standsAt(db, sessionId, from)) return "missed";
  const now = Date.now();
  if (text !== "" && !stored(db, sessionId, to)) {
    const inserted = db
      .prepare(
        `INSERT INTO deltas (session_id, start_uuid, start_ts, end_uuid, end_ts, source, digest_id,
         digest_created_at, created_at, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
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
    storePassages(db, Number(inserted.lastInsertRowid), text);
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

function markAhead(db: sqlite.DatabaseSync, { sessionId, from, to }: Stretch): Written {
  if (!standsAt(db, sessionId, from)) return "missed";
  db.prepare("UPDATE coverage SET ahead_of = ?, updated_at = ? WHERE session_id = ?").run(
    to.uuid,
    Date.now(),
    sessionId,
  );
  return "written";
}

/** Where a session's text is accounted through, and the `memory.db` position the back-fill found it past. */
export type Covered = { through: Position; aheadOf: string | null };

function coverageOf(db: sqlite.DatabaseSync): Map<string, Covered> {
  const rows = db
    .prepare("SELECT session_id, through_uuid, through_ts, ahead_of FROM coverage")
    .all() as {
    session_id: string;
    through_uuid: string;
    through_ts: string;
    ahead_of: string | null;
  }[];
  return new Map(
    rows.map((r) => [
      r.session_id,
      {
        through: { uuid: r.through_uuid, timestamp: r.through_ts },
        aheadOf: r.ahead_of,
      },
    ]),
  );
}

/** Every session's coverage in the project's `sessions.db`; "missing" when the file is absent or holds no tables yet. */
export function readCoverage(root: string): StoreRead<Map<string, Covered>> {
  const mod = process.getBuiltinModule("node:sqlite") as typeof sqlite | undefined;
  if (!mod) return { status: "unreadable" };
  let db: sqlite.DatabaseSync | null = null;
  try {
    db = openForRead(mod, sessionTextPath(root));
    if (db === null) return { status: "missing" };
    const v = userVersion(db);
    if (v === 0) return { status: "missing" };
    if (v > SCHEMA_VERSION) return { status: "newer" };
    return { status: "open", value: coverageOf(db) };
  } catch (err) {
    return db === null ? { status: "unreadable" } : unreadableOr(err);
  } finally {
    db?.close();
  }
}

export type TextRead<T> = StoreRead<T> | { status: "off" };

/** `fn`'s answer over the project's session text; "off" while the switch is off, "older" until a write open has cut it. */
export function readText<T>(root: string, fn: (db: sqlite.DatabaseSync) => T): TextRead<T> {
  if (!sessionTextOn(root)) return { status: "off" };
  const mod = process.getBuiltinModule("node:sqlite") as typeof sqlite | undefined;
  if (!mod) return { status: "unreadable" };
  let db: sqlite.DatabaseSync | null = null;
  try {
    db = openForRead(mod, sessionTextPath(root));
    const v = db === null ? 0 : userVersion(db);
    if (db === null || v === 0) return { status: "missing" };
    if (v < SCHEMA_VERSION) return { status: "older" };
    if (v > SCHEMA_VERSION) return { status: "newer" };
    return { status: "open", value: fn(db) };
  } catch (err) {
    return db === null ? { status: "unreadable" } : unreadableOr(err);
  } finally {
    db?.close();
  }
}

/** True when coverage may move to the stretch's end: there is none yet, or the transcript does not put the end before it; a transcript that cannot be read or lacks the end counts as behind. */
function behindInRecords(file: string, { from, to }: Stretch): boolean {
  if (from === null) return true;
  try {
    return placeOf(file, from, to) !== "before";
  } catch {
    return true;
  }
}

/** Moves coverage over every session behind its position, under the caller's transaction and no compare-and-set; a session with coverage moves unless its transcript puts the position before the coverage. Returns the count moved. */
function moveBehind(
  db: sqlite.DatabaseSync,
  sessions: OwnSession[],
  outcome: "skipped" | "purged",
): number {
  const covered = coverageOf(db);
  const now = Date.now();
  let moved = 0;
  for (const session of sessions) {
    const stretch = stretchToFill(session, covered.get(session.id));
    if (stretch === null || !behindInRecords(session.transcriptPath, stretch)) continue;
    moveCoverage(db, session.id, stretch.to, outcome, now);
    moved++;
  }
  return moved;
}

function turnOn(db: sqlite.DatabaseSync, root: string, withSessions: WithSessions): number {
  db.exec("BEGIN IMMEDIATE");
  try {
    if (sessionTextOn(root)) {
      db.exec("ROLLBACK");
      return 0;
    }
    return withSessions((sessions) => {
      const marked = moveBehind(db, sessions, "skipped");
      // The marks commit before the switch moves, and `memory.db`'s lock is held until it has.
      db.exec("COMMIT");
      setSessionText(storeDir(root), true);
      return marked;
    });
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* no open transaction */
    }
    throw err;
  }
}

function purge(db: sqlite.DatabaseSync, withSessions: WithSessions): number {
  db.exec("PRAGMA secure_delete=ON");
  return transaction(db, () =>
    withSessions((sessions) => {
      const held = db.prepare("SELECT COUNT(DISTINCT session_id) AS n FROM deltas").get() as {
        n: number;
      };
      db.exec("DELETE FROM deltas");
      clearPassages(db);
      moveBehind(db, sessions, "purged");
      db.prepare("UPDATE coverage SET outcome = 'purged', updated_at = ?").run(Date.now());
      return Number(held.n);
    }),
  );
}

function compact(db: sqlite.DatabaseSync): void {
  db.exec("VACUUM");
  const checkpoint = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number };
  if (checkpoint.busy !== 0) throw new Error("the log still holds earlier pages");
}

/** What of a digested session its text may still lack: from its coverage position to its own, null when coverage is at it or the back-fill found coverage past this very position; callers confirm by record order. */
export function stretchToFill(
  session: { id: string; position: Position },
  covered: Covered | undefined,
): Stretch | null {
  const { id: sessionId, position: to } = session;
  if (covered === undefined) return { sessionId, from: null, to };
  const { through, aheadOf } = covered;
  if (through.uuid === to.uuid || aheadOf === to.uuid) return null;
  return { sessionId, from: through, to };
}
