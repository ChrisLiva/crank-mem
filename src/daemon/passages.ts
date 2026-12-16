import type * as sqlite from "node:sqlite";
import type { SearchQuery } from "../hooks/lib/memory.ts";
import { contentTerms, fuse, ftsQuery, LIST_DEPTH } from "../hooks/lib/memory-search.ts";

/** The most characters one passage holds; the embedding model reads 512 tokens. */
export const PASSAGE_CHARS = 1500;

/** What `src/daemon/transcript.ts` writes at the start of each block after its `\n\n` separator. */
const BLOCK_START = /\[USER\]\n|\[ASSISTANT\]\n|\[TOOL_(?:USE|RESULT) [^\]\n]*\] /y;

function startsBlock(text: string, index: number): boolean {
  BLOCK_START.lastIndex = index;
  return BLOCK_START.test(text);
}

/** The block start in `(low, high]` nearest `high`, or -1. */
function lastBlockStart(text: string, low: number, high: number): number {
  for (let gap = text.lastIndexOf("\n\n", high - 2); gap >= 0 && gap + 2 > low;) {
    if (startsBlock(text, gap + 2)) return gap + 2;
    gap = gap === 0 ? -1 : text.lastIndexOf("\n\n", gap - 1);
  }
  return -1;
}

/** Where the passage starting at `from` ends; more than `max` characters remain. */
function endOf(text: string, from: number, max: number): number {
  const low = from + max / 2;
  const high = from + max;
  const block = lastBlockStart(text, low, high);
  if (block >= 0) return block;
  const blank = text.lastIndexOf("\n\n", high - 2) + 2;
  if (blank > low) return blank;
  const line = text.lastIndexOf("\n", high - 1) + 1;
  if (line > low) return line;
  const last = text.charCodeAt(high - 1);
  return last >= 0xd800 && last <= 0xdbff && high - 1 > from ? high - 1 : high;
}

/** `text` as consecutive passages of at most `max` characters whose concatenation is `text`. */
export function cutPassages(text: string, max = PASSAGE_CHARS): string[] {
  const passages: string[] = [];
  let from = 0;
  while (text.length - from > max) {
    const end = endOf(text, from, max);
    passages.push(text.slice(from, end));
    from = end;
  }
  if (from < text.length) passages.push(text.slice(from));
  return passages;
}

export const PASSAGES_DDL = `
CREATE TABLE passages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  delta_id INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  text TEXT NOT NULL,
  UNIQUE (delta_id, seq)
);
CREATE VIRTUAL TABLE passages_fts USING fts5(text, content='passages', content_rowid='id', tokenize='porter unicode61');
INSERT INTO passages_fts(passages_fts, rank) VALUES('secure-delete', 1);
CREATE TABLE passage_vectors (passage_id INTEGER PRIMARY KEY, model TEXT NOT NULL, vector BLOB NOT NULL);
CREATE TABLE passage_cut (chars INTEGER NOT NULL);
`;

/** Cuts `text` into the stretch's passages and indexes each by its words. */
export function storePassages(db: sqlite.DatabaseSync, deltaId: number, text: string): void {
  const insert = db.prepare("INSERT INTO passages (delta_id, seq, text) VALUES (?, ?, ?)");
  const index = db.prepare("INSERT INTO passages_fts(rowid, text) VALUES (?, ?)");
  cutPassages(text).forEach((passage, seq) => {
    const { lastInsertRowid } = insert.run(deltaId, seq, passage);
    index.run(Number(lastInsertRowid), passage);
  });
}

export function clearPassages(db: sqlite.DatabaseSync): void {
  db.exec("DELETE FROM passages");
  db.exec("INSERT INTO passages_fts(passages_fts) VALUES('delete-all')");
  db.exec("DELETE FROM passage_vectors");
}

/** Cuts every stored stretch again, at the current `PASSAGE_CHARS`. */
export function recut(db: sqlite.DatabaseSync): void {
  clearPassages(db);
  const deltas = db.prepare("SELECT id, text FROM deltas ORDER BY id").all() as {
    id: number;
    text: string;
  }[];
  for (const { id, text } of deltas) storePassages(db, id, text);
  db.exec("DELETE FROM passage_cut");
  db.prepare("INSERT INTO passage_cut (chars) VALUES (?)").run(PASSAGE_CHARS);
}

/** True while the stored passages were cut at `PASSAGE_CHARS`. */
export function cutIsCurrent(db: sqlite.DatabaseSync): boolean {
  const rows = db.prepare("SELECT chars FROM passage_cut").all() as { chars: number }[];
  return rows.length === 1 && rows[0]!.chars === PASSAGE_CHARS;
}

const PREVIEW_CHARS = 160;

export type PassageQuery = {
  text: string;
  vector: SearchQuery["vector"];
  sinceMs: number | null;
  limit: number;
};
export type PassageHit = {
  id: number;
  sessionId: string;
  endTs: string;
  score: number;
  /** How strongly the passage's own words match the query, as its store's `bm25` weighs them: a term counts for more in a store with more passages, so a larger store's passage outscores an equal match in a smaller one; 0 for one only the vector list found. */
  strength: number;
  preview: string;
};

/** A passage standing for its session; `match` is the FTS query that found it, null for one only the vector list found. */
type Row = {
  id: number;
  session_id: string;
  end_ts: string;
  match: string | null;
  strength: number;
};

const LISTING = `
SELECT p.id AS id, d.session_id AS session_id, d.end_ts AS end_ts, -bm25(passages_fts) AS strength
FROM passages_fts JOIN passages p ON p.id = passages_fts.rowid JOIN deltas d ON d.id = p.delta_id
WHERE passages_fts MATCH ? AND d.end_ts >= ?
ORDER BY bm25(passages_fts), d.end_ts DESC, p.id DESC`;

const VECTORS = `
SELECT p.id AS id, d.session_id AS session_id, d.end_ts AS end_ts, v.vector AS vector
FROM passage_vectors v JOIN passages p ON p.id = v.passage_id JOIN deltas d ON d.id = p.delta_id
WHERE v.model = ? AND d.end_ts >= ?`;

/** The first row of each session, in order. */
function onePerSession<T extends { session_id: string }>(rows: T[]): T[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    if (seen.has(row.session_id)) return false;
    seen.add(row.session_id);
    return true;
  });
}

function keywordList(db: sqlite.DatabaseSync, text: string, since: string): Row[] {
  const list = db.prepare(LISTING);
  // bm25() fails under a window or GROUP BY, so one ranked pass reads rows until it holds LIST_DEPTH sessions.
  const run = (match: string): Row[] => {
    if (match === "") return [];
    const seen = new Set<string>();
    const rows: Row[] = [];
    for (const row of list.iterate(match, since) as Iterable<Omit<Row, "match">>) {
      if (seen.has(row.session_id)) continue;
      seen.add(row.session_id);
      rows.push({ ...row, match });
      if (rows.length >= LIST_DEPTH) break;
    }
    return rows;
  };
  const all = run(ftsQuery(text, " "));
  return all.length > 0 ? all : run(ftsQuery(contentTerms(text).join(" "), " OR "));
}

/** The sum of each stored byte times the query's number at its place; NaN reads as the lowest score. */
function byteDot(bytes: Uint8Array, values: Float32Array): number {
  const stored = new Int8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let sum = 0;
  for (let i = 0; i < Math.min(stored.length, values.length); i++) sum += stored[i]! * values[i]!;
  return Number.isNaN(sum) ? -Infinity : sum;
}

function newestFirst(a: { end_ts: string; id: number }, b: { end_ts: string; id: number }): number {
  if (a.end_ts !== b.end_ts) return a.end_ts < b.end_ts ? 1 : -1;
  return b.id - a.id;
}

function vectorList(db: sqlite.DatabaseSync, vector: SearchQuery["vector"], since: string): Row[] {
  if (vector === null) return [];
  const rows = db.prepare(VECTORS).all(vector.model, since) as (Row & { vector: Uint8Array })[];
  const scored = rows
    .map((row) => ({
      ...row,
      match: null,
      strength: 0,
      score: byteDot(row.vector, vector.values),
    }))
    .sort((a, b) => b.score - a.score || newestFirst(a, b));
  return onePerSession(scored).slice(0, LIST_DEPTH);
}

function preview(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, PREVIEW_CHARS);
}

/** The best passage of each session that matches, best session first, at most `limit`. */
export function searchPassages(db: sqlite.DatabaseSync, query: PassageQuery): PassageHit[] {
  const since = query.sinceMs === null ? "" : new Date(query.sinceMs).toISOString();
  const keyword = keywordList(db, query.text, since);
  const vector = vectorList(db, query.vector, since);
  const sessions = new Map<string, number>();
  for (const { session_id } of [...keyword, ...vector]) {
    if (!sessions.has(session_id)) sessions.set(session_id, sessions.size);
  }
  const fused = fuse(
    [
      { rows: keyword, weight: 1 },
      { rows: vector, weight: 1 },
    ],
    (row) => sessions.get(row.session_id)!,
  );
  fused.sort((a, b) => b.score - a.score || newestFirst(a.row, b.row));
  // snippet() costs far more than the ranking, so only the returned hits get one. Bun's SQLite 3.54.0 drops a
  // `rowid = ?` or `rowid IN` beside an FTS5 MATCH and returns every match; a range keeps the one row.
  const snippet = db.prepare(
    "SELECT snippet(passages_fts, 0, '', '', '…', 24) AS preview FROM passages_fts WHERE passages_fts MATCH ? AND rowid >= ? AND rowid <= ?",
  );
  const start = db.prepare("SELECT text FROM passages WHERE id = ?");
  return fused.slice(0, query.limit).map(({ row, score }) => ({
    id: row.id,
    sessionId: row.session_id,
    endTs: row.end_ts,
    score,
    strength: row.strength,
    preview: preview(
      row.match === null
        ? (start.get(row.id) as { text: string }).text
        : (snippet.get(row.match, row.id, row.id) as { preview: string }).preview,
    ),
  }));
}

/** Passages with no vector for `model`, oldest first. */
export function unembeddedPassages(
  db: sqlite.DatabaseSync,
  model: string,
  limit: number,
): { id: number; text: string }[] {
  return db
    .prepare(
      `SELECT p.id AS id, p.text AS text FROM passages p
       WHERE NOT EXISTS (SELECT 1 FROM passage_vectors v WHERE v.passage_id = p.id AND v.model = ?)
       ORDER BY p.id LIMIT ?`,
    )
    .all(model, limit) as { id: number; text: string }[];
}

/** Stores each vector at one signed byte a number; a passage that no longer exists is skipped. */
export function putPassageVectors(
  db: sqlite.DatabaseSync,
  model: string,
  rows: { id: number; vector: Float32Array }[],
): void {
  const put = db.prepare(
    `INSERT OR REPLACE INTO passage_vectors (passage_id, model, vector)
     SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM passages WHERE id = ?)`,
  );
  for (const { id, vector } of rows) {
    const bytes = new Int8Array(vector.length);
    vector.forEach((x, i) => {
      bytes[i] = Math.max(-127, Math.min(127, Math.round(x * 127)));
    });
    put.run(id, model, new Uint8Array(bytes.buffer), id);
  }
}

export type Passage = {
  id: number;
  sessionId: string;
  endTs: string;
  text: string;
  position: number;
  of: number;
  before: number | null;
  after: number | null;
};

/** A session's passages in conversation order. */
export function sessionPassages(
  db: sqlite.DatabaseSync,
  sessionId: string,
): { id: number; text: string }[] {
  return db
    .prepare(
      `SELECT p.id AS id, p.text AS text FROM passages p JOIN deltas d ON d.id = p.delta_id
       WHERE d.session_id = ? ORDER BY d.end_ts, d.id, p.seq`,
    )
    .all(sessionId) as { id: number; text: string }[];
}

export function passageById(db: sqlite.DatabaseSync, id: number): Passage | null {
  const row = db
    .prepare(
      `SELECT p.text AS text, d.session_id AS session_id, d.end_ts AS end_ts
       FROM passages p JOIN deltas d ON d.id = p.delta_id WHERE p.id = ?`,
    )
    .get(id) as { text: string; session_id: string; end_ts: string } | undefined;
  if (row === undefined) return null;
  const all = sessionPassages(db, row.session_id);
  const index = all.findIndex((p) => p.id === id);
  return {
    id,
    sessionId: row.session_id,
    endTs: row.end_ts,
    text: row.text,
    position: index + 1,
    of: all.length,
    before: all[index - 1]?.id ?? null,
    after: all[index + 1]?.id ?? null,
  };
}
