import type * as sqlite from "node:sqlite";
import { renderCerebrum } from "./bullets.ts";
import { PRUNE_LINE_LIMIT, PRUNE_TOKEN_LIMIT } from "./cerebrum-files.ts";
import { all, one } from "./memory-read.ts";
import { contentTerms, dot, fuse, ftsQuery, LIST_DEPTH, OR_MIN_TERMS } from "./memory-search.ts";
import { normalizedHash } from "./memory-write.ts";
import { estimateProseTokens } from "./tokens.ts";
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

export type BulletQuery = {
  text: string;
  vector: { model: string; values: Float32Array } | null;
  limit: number;
  kind: BulletKind | null;
  sinceMs: number | null;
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

/** The bullets not archived, oldest first: by when each was stored, then by id. A re-check moves none. */
export function liveBullets(db: sqlite.DatabaseSync): Bullet[] {
  return all(
    db,
    `SELECT ${BULLET_COLUMNS} FROM bullets WHERE archived_at IS NULL ORDER BY created_at, id`,
  ).map(toBullet);
}

/** Every bullet, archived ones included, oldest first: by when each was stored, then by id. */
export function allBullets(db: sqlite.DatabaseSync): Bullet[] {
  return all(db, `SELECT ${BULLET_COLUMNS} FROM bullets ORDER BY created_at, id`).map(toBullet);
}

/** True when the store holds any bullet row, live or archived. */
export function hasBullets(db: sqlite.DatabaseSync): boolean {
  return all(db, "SELECT 1 FROM bullets LIMIT 1").length > 0;
}

/** The live bullets with no vector for `model`, by id, at most `limit`. */
export function unembeddedBullets(
  db: sqlite.DatabaseSync,
  model: string,
  limit: number,
): { id: number; text: string }[] {
  return all(
    db,
    `SELECT b.id, b.text FROM bullets b WHERE b.archived_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM bullet_vectors v WHERE v.bullet_id = b.id AND v.model = ?)
       ORDER BY b.id LIMIT ?`,
    model,
    limit,
  ).map((row) => ({ id: Number(row.id), text: String(row.text) }));
}

/** Stores each row's vector for `model`, replacing the bullet's earlier one; it opens no transaction. */
export function putBulletVectors(
  db: sqlite.DatabaseSync,
  model: string,
  rows: { id: number; vector: Float32Array }[],
): void {
  const put = db.prepare(
    "INSERT OR REPLACE INTO bullet_vectors (bullet_id, model, vector) VALUES (?, ?, ?)",
  );
  for (const { id, vector } of rows) {
    put.run(id, model, new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength));
  }
}

/** The bullets of `ids`, live or archived, in `ids` order; an unknown id has none. */
export function bulletsById(db: sqlite.DatabaseSync, ids: number[]): Bullet[] {
  return ids.flatMap((id) =>
    all(db, `SELECT ${BULLET_COLUMNS} FROM bullets WHERE id = ?`, id).map(toBullet),
  );
}

const SEARCH_COLUMNS = BULLET_COLUMNS.split(", ")
  .map((column) => `b.${column}`)
  .join(", ");

function newestFirst(a: Bullet, b: Bullet): number {
  return b.createdAtMs - a.createdAtMs || b.id - a.id;
}

/**
 * The live bullets matching `query`, by the fused rank of a keyword list and, when the store holds vectors
 * for the query's model, a vector list: equal scores go to the newest bullet. The keyword list is the AND
 * match of every term; when no bullet matches, it falls back to the OR match of every term, or with vectors
 * to the bullets matching at least OR_MIN_TERMS content terms.
 */
export function searchBullets(
  db: sqlite.DatabaseSync,
  query: BulletQuery,
): { bullet: Bullet; score: number }[] {
  const filters = ["b.archived_at IS NULL"];
  const params: sqlite.SQLInputValue[] = [];
  if (query.kind !== null) {
    filters.push("b.kind = ?");
    params.push(query.kind);
  }
  if (query.sinceMs !== null) {
    filters.push("b.created_at >= ?");
    params.push(query.sinceMs);
  }
  const where = filters.map((f) => ` AND ${f}`).join("");
  const keyword = (
    match: string,
    restrict = { clause: "", params: [] as sqlite.SQLInputValue[] },
  ) =>
    match
      ? all(
          db,
          `SELECT ${SEARCH_COLUMNS} FROM bullets_fts JOIN bullets b ON b.id = bullets_fts.rowid
             WHERE bullets_fts MATCH ?${restrict.clause}${where}
             ORDER BY bm25(bullets_fts), b.created_at DESC, b.id DESC LIMIT ?`,
          match,
          ...restrict.params,
          ...params,
          LIST_DEPTH,
        ).map(toBullet)
      : [];
  const partial = (): Bullet[] => {
    const terms = contentTerms(query.text);
    const arms = terms
      .map(() => "SELECT rowid FROM bullets_fts WHERE bullets_fts MATCH ?")
      .join(" UNION ALL ");
    return keyword(ftsQuery(terms.join(" "), " OR "), {
      clause: ` AND b.id IN (SELECT rowid FROM (${arms}) GROUP BY rowid HAVING count(*) >= ?)`,
      params: [...terms.map((t) => ftsQuery(t, " ")), Math.min(OR_MIN_TERMS, terms.length)],
    });
  };
  const vector = query.vector;
  const hasVectors =
    vector !== null &&
    one(db, "SELECT 1 FROM bullet_vectors WHERE model = ? LIMIT 1", vector.model) !== undefined;
  const and = keyword(ftsQuery(query.text, " "));
  const lists: { rows: Bullet[]; weight: number }[] = [
    {
      rows: and.length > 0 ? and : hasVectors ? partial() : keyword(ftsQuery(query.text, " OR ")),
      weight: 1,
    },
  ];
  if (vector !== null && hasVectors) {
    const scored = all(
      db,
      `SELECT ${SEARCH_COLUMNS}, v.vector FROM bullet_vectors v JOIN bullets b ON b.id = v.bullet_id
         WHERE v.model = ?${where}`,
      vector.model,
      ...params,
    ).map((row) => {
      const bytes = row.vector as Uint8Array;
      const stored = new Float32Array(
        bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      );
      return { bullet: toBullet(row), score: dot(stored, vector.values) };
    });
    const rows = scored
      .sort((x, y) => y.score - x.score || newestFirst(x.bullet, y.bullet))
      .slice(0, LIST_DEPTH)
      .map((s) => s.bullet);
    lists.push({ rows, weight: 1 });
  }
  return fuse(lists, (bullet) => bullet.id)
    .sort((x, y) => y.score - x.score || newestFirst(x.row, y.row))
    .map(({ row, score }) => ({ bullet: row, score }))
    .slice(0, query.limit);
}

/**
 * Inserts each bullet whose normalized text matches no bullet in the table, live or archived, nor an
 * earlier bullet of this call, and returns how many it inserted. It opens no transaction.
 *
 * An imported bullet comes from a file written before the table held any row, so the batch is stored
 * as older than every row already there and keeps its own order by id.
 */
export function importBullets(
  db: sqlite.DatabaseSync,
  bullets: NewBullet[],
  nowMs: number = Date.now(),
): number {
  const seen = new Set(all(db, "SELECT text_hash FROM bullets").map((r) => String(r.text_hash)));
  const oldest = all(db, "SELECT MIN(created_at) AS at FROM bullets")[0]?.at;
  const createdAt = oldest == null ? nowMs : Math.min(nowMs, Number(oldest) - 1);
  const insert = db.prepare(
    `INSERT INTO bullets (kind, text, text_hash, checked_date, checked_sha, proposal_id, created_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?)`,
  );
  let inserted = 0;
  for (const b of bullets) {
    const hash = normalizedHash(b.text);
    if (seen.has(hash)) continue;
    seen.add(hash);
    insert.run(b.kind, b.text, hash, b.checkedDate, b.checkedSha, createdAt);
    inserted++;
  }
  return inserted;
}

export type BulletEdit =
  | { op: "add"; kind: BulletKind; text: string; proposal: number | null }
  | { op: "replace"; id: number; text: string; reason: string; proposal: number | null }
  | { op: "remove"; id: number; reason: string };
type SkipCause = "dead" | "limit" | "duplicate-live" | "duplicate-archived";
export type SkippedEdit = { edit: BulletEdit; cause: SkipCause };

/** The proposals `edits` name: a remove names none. */
export const proposalsOf = (edits: BulletEdit[]): number[] =>
  edits.flatMap((e) => (e.op !== "remove" && e.proposal !== null ? [e.proposal] : []));

/** The proposals whose edit did not land: each skipped add or replace that names one, unless a live bullet already holds its text. */
export function unlandedProposals(skipped: SkippedEdit[]): number[] {
  return proposalsOf(skipped.filter((s) => s.cause !== "duplicate-live").map((s) => s.edit));
}

type EditOpts = {
  today: string;
  head: string | null;
  due: ReadonlySet<number>;
  kinds: readonly BulletKind[];
  /** False for a store that holds no proposals: every bullet it inserts stores `proposal_id` null. */
  storeProposal: boolean;
};

/** One `applyBulletEdits` call's view of the bullets, kept current as its edits land. */
class EditRun {
  readonly skipped: SkippedEdit[] = [];
  private readonly nowMs = Date.now();
  private readonly db: sqlite.DatabaseSync;
  private readonly opts: EditOpts;
  private readonly sha: string | null;
  private readonly live: Map<number, Bullet>;
  // Each stored text's hash, true while its bullet is live.
  private readonly hashes: Map<string, boolean>;

  constructor(db: sqlite.DatabaseSync, opts: EditOpts) {
    this.db = db;
    this.opts = opts;
    this.sha = opts.head === null ? null : opts.head.slice(0, 12);
    this.live = new Map(liveBullets(db).map((b) => [b.id, b]));
    this.hashes = new Map(
      all(db, "SELECT text_hash, archived_at IS NULL AS live FROM bullets").map((r) => [
        String(r.text_hash),
        Number(r.live) === 1,
      ]),
    );
  }

  /** A replace or remove: skipped when its bullet is not live or, for a replace, its text is held already; else it archives the bullet. */
  change(edit: Exclude<BulletEdit, { op: "add" }>): void {
    const named = this.live.get(edit.id);
    const cause =
      named === undefined ? "dead" : edit.op === "replace" ? this.duplicate(edit.text) : null;
    if (named === undefined || cause !== null) {
      this.skipped.push({ edit, cause: cause ?? "dead" });
      return;
    }
    this.archive(named, edit.reason);
    if (edit.op === "replace") {
      const id = this.insert(named.kind, edit.text, edit.proposal);
      this.db.prepare("UPDATE bullets SET replaced_by = ? WHERE id = ?").run(id, named.id);
    }
  }

  /** An add: skipped when its text is held already or would take the render past the limits; else it inserts a live bullet. */
  add(edit: Extract<BulletEdit, { op: "add" }>): void {
    const cause =
      this.duplicate(edit.text) ?? (this.overLimit(edit.kind, edit.text) ? "limit" : null);
    if (cause === null) this.insert(edit.kind, edit.text, edit.proposal);
    else this.skipped.push({ edit, cause });
  }

  /** Stamps each due bullet still live with today and the run's commit; with no commit it changes nothing. */
  restamp(): void {
    if (this.sha === null) return;
    const stamp = this.db.prepare(
      "UPDATE bullets SET checked_date = ?, checked_sha = ? WHERE id = ?",
    );
    for (const id of this.opts.due) if (this.live.has(id)) stamp.run(this.opts.today, this.sha, id);
  }

  private duplicate(text: string): SkipCause | null {
    const seen = this.hashes.get(normalizedHash(text));
    return seen === undefined ? null : seen ? "duplicate-live" : "duplicate-archived";
  }

  private bulletOf(id: number, kind: BulletKind, text: string, proposal: number | null): Bullet {
    return {
      id,
      kind,
      text,
      checkedDate: this.opts.today,
      checkedSha: this.sha,
      proposalId: proposal,
      createdAtMs: this.nowMs,
      archived: null,
    };
  }

  private insert(kind: BulletKind, text: string, proposal: number | null): number {
    const stored = this.opts.storeProposal ? proposal : null;
    const hash = normalizedHash(text);
    const id = Number(
      this.db
        .prepare(
          `INSERT INTO bullets (kind, text, text_hash, checked_date, checked_sha, proposal_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(kind, text, hash, this.opts.today, this.sha, stored, this.nowMs).lastInsertRowid,
    );
    this.hashes.set(hash, true);
    this.live.set(id, this.bulletOf(id, kind, text, stored));
    return id;
  }

  private archive(bullet: Bullet, reason: string): void {
    this.db
      .prepare("UPDATE bullets SET archived_at = ?, archived_reason = ? WHERE id = ?")
      .run(this.nowMs, reason, bullet.id);
    this.hashes.set(normalizedHash(bullet.text), false);
    this.live.delete(bullet.id);
  }

  private overLimit(kind: BulletKind, text: string): boolean {
    const render = renderCerebrum(
      [...this.live.values(), this.bulletOf(0, kind, text, null)],
      this.opts.kinds,
    );
    return (
      render.split("\n").length > PRUNE_LINE_LIMIT ||
      estimateProseTokens(render) > PRUNE_TOKEN_LIMIT
    );
  }
}

/**
 * Applies `edits` in three passes and returns the ones it skipped, pass by pass in edit order: the
 * replaces and removes, then the adds, then the restamp of the `due` bullets no applied edit archived.
 * A bullet whose normalized text matches a live bullet's is a duplicate-live skip, one matching an
 * archived bullet's a duplicate-archived skip. An add that takes the render of the live bullets (of
 * `kinds`) past the cerebrum's line or token limit is a limit skip. It opens no transaction and
 * catches nothing: a constraint error throws with the earlier edits written.
 */
export function applyBulletEdits(
  db: sqlite.DatabaseSync,
  edits: BulletEdit[],
  opts: EditOpts,
): SkippedEdit[] {
  const run = new EditRun(db, opts);
  for (const edit of edits) if (edit.op !== "add") run.change(edit);
  for (const edit of edits) if (edit.op === "add") run.add(edit);
  run.restamp();
  return run.skipped;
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
