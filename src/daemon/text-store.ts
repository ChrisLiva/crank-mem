import * as fs from "node:fs";
import * as path from "node:path";
import type * as sqlite from "node:sqlite";
import { samePosition, type Position } from "../hooks/lib/memory.ts";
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

/** The span of a session a write accounts for: from the coverage position it must find, to the position it moves coverage to. */
type Stretch = { sessionId: string; from: Position | null; to: Position };

/** The `memory.db` digest written from a stretch. */
type DigestLink = { id: number; createdAt: number };

type TextWriter = {
  /**
   * Stores the stretch's prose and moves coverage to its end, only while coverage still stands at its start.
   * A `link` makes the row a `digest` row, none a `backfill` one; an empty text stores no row. Returns whether it wrote.
   */
  keep(stretch: Stretch, text: string, link: DigestLink | null): boolean;
  close(): void;
};

export type TextWrite = { status: "open"; store: TextWriter } | { status: "newer" | "unreadable" };

/** The project's `sessions.db` opened to write, created first; the caller closes it. */
export function openTextForWrite(root: string): TextWrite {
  const mod = process.getBuiltinModule("node:sqlite") as typeof sqlite | undefined;
  if (!mod) return { status: "unreadable" };
  let db: sqlite.DatabaseSync | undefined;
  try {
    const dir = storeDir(root);
    fs.mkdirSync(dir, { recursive: true });
    db = new mod.DatabaseSync(path.join(dir, SESSION_TEXT_FILE), { timeout: 10000 });
    const v = userVersion(db);
    if (v > SCHEMA_VERSION) {
      db.close();
      return { status: "newer" };
    }
    if (v === 0) db.exec("PRAGMA journal_mode=WAL");
    const open = db;
    if (migrate(open) === "newer") {
      open.close();
      return { status: "newer" };
    }
    return {
      status: "open",
      store: {
        keep: (stretch, text, link) => transaction(open, () => keep(open, stretch, text, link)),
        close: () => open.close(),
      },
    };
  } catch {
    db?.close();
    return { status: "unreadable" };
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

function keep(
  db: sqlite.DatabaseSync,
  { sessionId, from, to }: Stretch,
  text: string,
  link: DigestLink | null,
): boolean {
  const row = db
    .prepare("SELECT through_uuid, through_ts FROM coverage WHERE session_id = ?")
    .get(sessionId) as { through_uuid: string; through_ts: string } | undefined;
  const through = row ? { uuid: row.through_uuid, timestamp: row.through_ts } : null;
  if (!samePosition(through, from)) return false;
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
  db.prepare(
    `INSERT INTO coverage (session_id, through_uuid, through_ts, outcome, updated_at)
       VALUES (?, ?, ?, 'kept', ?)
       ON CONFLICT(session_id) DO UPDATE SET through_uuid = excluded.through_uuid,
         through_ts = excluded.through_ts, outcome = 'kept', updated_at = excluded.updated_at`,
  ).run(sessionId, to.uuid, to.timestamp, now);
  return true;
}
