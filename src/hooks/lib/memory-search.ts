import type * as sqlite from "node:sqlite";
import type { Memory } from "./memory.ts";
import { all, hasVectors, LINE_COLUMNS, lineFilters, toLine } from "./memory-read.ts";
import type { ObservationLine } from "./wire.ts";

// Search fuses a keyword list, a vector list and a graph list by weighted reciprocal rank,
// weight / (RRF_K + rank): 1 for the keyword and vector lists, GRAPH_WEIGHT for the graph list,
// so a row only the graph list holds ranks below every row of the other two. Each list is cut
// at LIST_DEPTH rows; equal scores go to the newest row. The keyword list is the AND match of
// every term. In hybrid mode, when no observation matches every term, it keeps observations
// matching at least OR_MIN_TERMS of the query's first OR_MAX_TERMS content terms (stop words
// and punctuation-only terms dropped, duplicates counted once); keyword-only mode falls back to
// OR over every term.
const RRF_K = 60;
const GRAPH_WEIGHT = 0.3;
export const LIST_DEPTH = 50;
export const OR_MIN_TERMS = 2;
const OR_MAX_TERMS = 32;
const STOP_WORDS = new Set(
  "a an and are as at be but by can did do does for from had has have how i if in into is it its me my not of on or our so that the their them then there these this to us was we were what when where which who why will with would you your".split(
    " ",
  ),
);

function newestFirst(a: ObservationLine, b: ObservationLine): number {
  return b.createdAtMs - a.createdAtMs || b.id - a.id;
}

/** Quotes every whitespace-separated term so raw input never parses as FTS5 syntax; "" when there are none. */
export function ftsQuery(text: string, joiner: " " | " OR "): string {
  return text
    .split(/\s+/)
    .filter(Boolean)
    .map((term) => `"${term.replaceAll('"', '""')}"`)
    .join(joiner);
}

/** The first spelling of each distinct content term (normal form not empty, not a stop word), at most OR_MAX_TERMS. */
export function contentTerms(text: string): string[] {
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const term of text.split(/\s+/)) {
    const normal = term.toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "");
    if (!normal || STOP_WORDS.has(normal) || seen.has(normal)) continue;
    seen.add(normal);
    terms.push(term);
  }
  return terms.slice(0, OR_MAX_TERMS);
}

export function dot(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) sum += a[i]! * b[i]!;
  return Number.isNaN(sum) ? -Infinity : sum;
}

/** Each row of `lists` with the sum over the lists holding it of weight / (RRF_K + index + 1), unsorted; `keyOf` identifies a row across lists. */
export function fuse<T>(
  lists: { rows: T[]; weight: number }[],
  keyOf: (row: T) => number,
): { row: T; score: number }[] {
  const fused = new Map<number, { row: T; score: number }>();
  for (const { rows, weight } of lists) {
    rows.forEach((row, i) => {
      const key = keyOf(row);
      const entry = fused.get(key) ?? { row, score: 0 };
      entry.score += weight / (RRF_K + i + 1);
      fused.set(key, entry);
    });
  }
  return [...fused.values()];
}

/** `names` maps a seed or neighbour path to the other names of its file; a path with none has no entry. */
export function search(
  db: sqlite.DatabaseSync,
  query: Parameters<Memory["search"]>[0],
  names: Map<string, string[]>,
): ReturnType<Memory["search"]> {
  const { filters, params } = lineFilters(query);
  const where = filters.map((f) => ` AND ${f}`).join("");
  const keyword = (
    match: string,
    restrict = { clause: "", params: [] as sqlite.SQLInputValue[] },
  ): ObservationLine[] => {
    if (!match) return [];
    return all(
      db,
      `SELECT ${LINE_COLUMNS} FROM observations_fts JOIN observations o ON o.id = observations_fts.rowid
         WHERE observations_fts MATCH ?${restrict.clause}${where}
         ORDER BY bm25(observations_fts), o.created_at DESC, o.id DESC LIMIT ?`,
      match,
      ...restrict.params,
      ...params,
      LIST_DEPTH,
    ).map(toLine);
  };
  // Rows matching at least `need` distinct content terms, one FTS arm per term, ranked by bm25 over their OR.
  const partial = (): ObservationLine[] => {
    const terms = contentTerms(query.text);
    const arms = terms
      .map(() => "SELECT rowid FROM observations_fts WHERE observations_fts MATCH ?")
      .join(" UNION ALL ");
    return keyword(ftsQuery(terms.join(" "), " OR "), {
      clause: ` AND o.id IN (SELECT rowid FROM (${arms}) GROUP BY rowid HAVING count(*) >= ?)`,
      params: [...terms.map((t) => ftsQuery(t, " ")), Math.min(OR_MIN_TERMS, terms.length)],
    });
  };
  // Each related file holds its weight (a seed's 1/seeds, a neighbour's share) and splits it evenly
  // over the rows linked to any of its names; a row scores the sum its files pass on, so a file linked
  // to many rows counts for little toward each, and a renamed file counts once.
  const walked = (): ObservationLine[] => {
    const { seeds, neighbours } = query.related;
    const weighted: [string, number][] = [
      ...seeds.map((s): [string, number] => [s, 1 / seeds.length]),
      ...neighbours.map((n): [string, number] => [n.path, n.weight]),
    ];
    if (weighted.length === 0) return [];
    const known = [...new Set(weighted.map(([file]) => file))].flatMap((file) =>
      [file, ...(names.get(file) ?? [])].map((path): [string, string] => [path, file]),
    );
    return all(
      db,
      `WITH wf(file, weight) AS (VALUES ${weighted.map(() => "(?, ?)").join(", ")}),
         wn(path, file) AS (VALUES ${known.map(() => "(?, ?)").join(", ")}),
         links AS (SELECT DISTINCT wn.file, f.observation_id FROM observation_files f JOIN wn USING (path)),
         per AS (SELECT file, count(*) AS n FROM links GROUP BY file),
         s AS (SELECT l.observation_id AS id, sum(wf.weight / per.n) AS score
                 FROM links l JOIN wf USING (file) JOIN per USING (file) GROUP BY l.observation_id)
       SELECT ${LINE_COLUMNS} FROM observations o JOIN s ON s.id = o.id
         WHERE s.score > 0${where} ORDER BY s.score DESC, o.created_at DESC, o.id DESC LIMIT ?`,
      ...weighted.flat(),
      ...known.flat(),
      ...params,
      LIST_DEPTH,
    ).map(toLine);
  };
  const lists: { rows: ObservationLine[]; weight: number }[] = [];
  const vector = query.vector;
  const and = keyword(ftsQuery(query.text, " "));
  if (!vector || !hasVectors(db, vector.model)) {
    lists.push({ rows: and.length > 0 ? and : keyword(ftsQuery(query.text, " OR ")), weight: 1 });
  } else {
    lists.push({ rows: and.length > 0 ? and : partial(), weight: 1 });
    lists.push({
      rows: all(
        db,
        `SELECT ${LINE_COLUMNS}, v.vector FROM observation_vectors v JOIN observations o ON o.id = v.observation_id
           WHERE v.model = ?${where}`,
        vector.model,
        ...params,
      )
        .map((row) => {
          const bytes = row.vector as Uint8Array;
          const stored = new Float32Array(
            bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
          );
          return { line: toLine(row), score: dot(stored, vector.values) };
        })
        .sort((x, y) => y.score - x.score || newestFirst(x.line, y.line))
        .slice(0, LIST_DEPTH)
        .map((s) => s.line),
      weight: 1,
    });
  }
  const graph = walked();
  if (graph.length > 0) lists.push({ rows: graph, weight: GRAPH_WEIGHT });
  return fuse(lists, (line) => line.id)
    .sort((x, y) => y.score - x.score || newestFirst(x.row, y.row))
    .map(({ row, score }) => ({ line: row, score }))
    .slice(0, query.limit);
}
