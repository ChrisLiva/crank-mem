import type * as sqlite from "node:sqlite";
import { fuse, ftsQuery } from "../hooks/lib/memory-search.ts";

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
const PASSAGE_ROWS = 200;

export type PassageQuery = { text: string; sinceMs: number | null; limit: number };
export type PassageHit = {
  id: number;
  sessionId: string;
  endTs: string;
  score: number;
  preview: string;
};

type Row = { id: number; session_id: string; end_ts: string; preview: string };

const LISTING = `
SELECT p.id AS id, d.session_id AS session_id, d.end_ts AS end_ts,
       snippet(passages_fts, 0, '', '', '…', 24) AS preview
FROM passages_fts JOIN passages p ON p.id = passages_fts.rowid JOIN deltas d ON d.id = p.delta_id
WHERE passages_fts MATCH ? AND d.end_ts >= ?
ORDER BY bm25(passages_fts), d.end_ts DESC, p.id DESC LIMIT ?`;

/** The best passage of each session that matches, best session first, at most `limit`. */
export function searchPassages(db: sqlite.DatabaseSync, query: PassageQuery): PassageHit[] {
  const since = query.sinceMs === null ? "" : new Date(query.sinceMs).toISOString();
  const list = db.prepare(LISTING);
  const run = (joiner: " " | " OR ") => {
    const match = ftsQuery(query.text, joiner);
    return match === "" ? [] : (list.all(match, since, PASSAGE_ROWS) as Row[]);
  };
  const all = run(" ");
  const found = all.length > 0 ? all : run(" OR ");
  const sessions = new Map<string, number>();
  const rows = found.filter((row) => {
    if (sessions.has(row.session_id)) return false;
    sessions.set(row.session_id, sessions.size);
    return true;
  });
  const fused = fuse([{ rows, weight: 1 }], (row) => sessions.get(row.session_id)!);
  return fused.slice(0, query.limit).map(({ row, score }) => ({
    id: row.id,
    sessionId: row.session_id,
    endTs: row.end_ts,
    score,
    preview: row.preview.replace(/\s+/g, " ").trim().slice(0, PREVIEW_CHARS),
  }));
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
function sessionPassages(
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
