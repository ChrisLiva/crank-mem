import type * as sqlite from "node:sqlite";
import { all } from "./memory-read.ts";
import { normalizedHash } from "./memory-write.ts";
import type { ProposalKind } from "./wire.ts";

export type BulletKind = ProposalKind;
export type Bullet = {
  id: number;
  kind: BulletKind;
  text: string;
  checkedDate: string;
  checkedSha: string | null;
  proposalId: number | null;
  createdAtMs: number;
  archived: { atMs: number; reason: string; replacedBy: number | null } | null;
};
export type NewBullet = {
  kind: BulletKind;
  text: string;
  checkedDate: string;
  checkedSha: string | null;
};

type BulletRow = Record<string, unknown>;

const BULLET_COLUMNS =
  "id, kind, text, checked_date, checked_sha, proposal_id, created_at, archived_at, archived_reason, replaced_by";

function toBullet(row: BulletRow): Bullet {
  return {
    id: Number(row.id),
    kind: row.kind as BulletKind,
    text: String(row.text),
    checkedDate: String(row.checked_date),
    checkedSha: row.checked_sha === null ? null : String(row.checked_sha),
    proposalId: row.proposal_id === null ? null : Number(row.proposal_id),
    createdAtMs: Number(row.created_at),
    archived:
      row.archived_at === null
        ? null
        : {
            atMs: Number(row.archived_at),
            reason: String(row.archived_reason),
            replacedBy: row.replaced_by === null ? null : Number(row.replaced_by),
          },
  };
}

/** The bullets not archived, by id. */
export function liveBullets(db: sqlite.DatabaseSync): Bullet[] {
  return all(db, `SELECT ${BULLET_COLUMNS} FROM bullets WHERE archived_at IS NULL ORDER BY id`).map(
    toBullet,
  );
}

/** The bullets of `ids`, live or archived, in `ids` order; an unknown id has none. */
export function bulletsById(db: sqlite.DatabaseSync, ids: number[]): Bullet[] {
  return ids.flatMap((id) =>
    all(db, `SELECT ${BULLET_COLUMNS} FROM bullets WHERE id = ?`, id).map(toBullet),
  );
}

/**
 * Inserts each bullet whose normalized text matches no bullet in the table, live or archived, nor an
 * earlier bullet of this call, and returns how many it inserted. It opens no transaction.
 */
export function importBullets(
  db: sqlite.DatabaseSync,
  bullets: NewBullet[],
  nowMs: number = Date.now(),
): number {
  const seen = new Set(all(db, "SELECT text_hash FROM bullets").map((r) => String(r.text_hash)));
  const insert = db.prepare(
    `INSERT INTO bullets (kind, text, text_hash, checked_date, checked_sha, proposal_id, created_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?)`,
  );
  let inserted = 0;
  for (const b of bullets) {
    const hash = normalizedHash(b.text);
    if (seen.has(hash)) continue;
    seen.add(hash);
    insert.run(b.kind, b.text, hash, b.checkedDate, b.checkedSha, nowMs);
    inserted++;
  }
  return inserted;
}

/** The SQL that creates the bullet tables, with `kinds` as the values the `kind` column accepts. */
export function bulletTablesDdl(kinds: readonly string[]): string {
  const list = kinds.map((kind) => `'${kind}'`).join(",");
  return `
CREATE TABLE bullets (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN (${list})),
  text TEXT NOT NULL,
  text_hash TEXT NOT NULL,
  checked_date TEXT NOT NULL,
  checked_sha TEXT,
  proposal_id INTEGER,
  created_at INTEGER NOT NULL,
  archived_at INTEGER,
  archived_reason TEXT,
  replaced_by INTEGER REFERENCES bullets(id),
  CHECK ((archived_at IS NULL) = (archived_reason IS NULL))
);
CREATE VIRTUAL TABLE bullets_fts USING fts5(text, content='bullets', content_rowid='id',
  tokenize='porter unicode61');
CREATE TRIGGER bullets_ai AFTER INSERT ON bullets BEGIN
  INSERT INTO bullets_fts(rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER bullets_ad AFTER DELETE ON bullets BEGIN
  INSERT INTO bullets_fts(bullets_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;
CREATE TABLE bullet_vectors (bullet_id INTEGER PRIMARY KEY REFERENCES bullets(id),
  model TEXT NOT NULL, vector BLOB NOT NULL);
`;
}
