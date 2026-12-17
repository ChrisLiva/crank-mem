// `bun scripts/recall-eval.ts [--root <dir>] [--set <file>] [--out <dir>]`: replay each digest's
// request, or each question of a labelled set, against the project's store and print recall@5,
// recall@10 and mean reciprocal rank with and without the graph list. `scripts/eval/runner.ts`
// runs the pass. A dev script: it writes only under `--out`, nothing without it, and records no
// usage line.

import * as fs from "node:fs";
import type * as sqlite from "node:sqlite";
import { openNearestProject } from "../src/cli/project.ts";
import { queryVector } from "../src/cli/recall-search.ts";
import { readCodeDb } from "../src/hooks/lib/code-db.ts";
import {
  memoryPath,
  readStore,
  type MemoryReader,
  type SearchQuery,
} from "../src/hooks/lib/memory.ts";
import { LIST_DEPTH } from "../src/hooks/lib/memory-search.ts";
import { relatedFiles } from "../src/hooks/lib/related-files.ts";
import { STORE_TEXT } from "../src/hooks/lib/wire.ts";
import { closingLines, evalFlags, runCases, type Case, type Outcome } from "./eval/runner.ts";

/** A case's `prompt` is the query text; `label` is what its printed line starts with. */
type Query = Case & { label: number; relevant: number[] };
type Scores = { rr: number; recall5: number; recall10: number };
type Arm = Scores & { top: { id: number; score: number; title: string }[]; rank: number | null };

/** Each digest's request with its non-stale observation ids, read over a second read-only connection. */
function queries(file: string): Query[] {
  const mod = process.getBuiltinModule("node:sqlite") as typeof sqlite;
  const db = new mod.DatabaseSync(file, { timeout: 200 });
  try {
    db.exec("PRAGMA query_only=ON");
    // node:sqlite keys a row by column name, so both ids need aliases.
    const rows = db
      .prepare(
        "SELECT d.id AS digest_id, d.request, o.id AS observation_id FROM digests d JOIN observations o ON o.digest_id = d.id WHERE o.stale_at IS NULL ORDER BY d.id, o.id",
      )
      .all() as { digest_id: number; request: string; observation_id: number }[];
    const byDigest = new Map<number, Query>();
    for (const row of rows) {
      const q = byDigest.get(row.digest_id) ?? {
        id: `d${row.digest_id}`,
        prompt: row.request,
        tags: ["digest"],
        label: row.digest_id,
        relevant: [],
      };
      q.relevant.push(row.observation_id);
      byDigest.set(row.digest_id, q);
    }
    return [...byDigest.values()];
  } finally {
    db.close();
  }
}

function recall(relevant: number[], ids: number[], k: number): number {
  const hits = ids.slice(0, k).filter((id) => relevant.includes(id)).length;
  return hits / Math.min(k, relevant.length);
}

function mean(values: number[]): string {
  return (values.reduce((a, b) => a + b, 0) / values.length).toFixed(2);
}

/** One search of the store, scored on its top 10; `rank` is the first relevant row's 1-based place in the list, null past `LIST_DEPTH`. */
function runArm(
  memory: MemoryReader,
  q: Query,
  vector: SearchQuery["vector"],
  related: SearchQuery["related"],
): Arm {
  const hits = memory.search({
    text: q.prompt,
    vector,
    limit: LIST_DEPTH,
    type: null,
    sinceMs: null,
    files: null,
    stale: false,
    related,
  });
  const ids = hits.slice(0, 10).map((hit) => hit.line.id);
  const at = hits.findIndex((hit) => q.relevant.includes(hit.line.id));
  return {
    // 1 over the first relevant row's place in the top 10, or 0 when it holds none.
    rr: at < 0 || at >= 10 ? 0 : 1 / (at + 1),
    recall5: recall(q.relevant, ids, 5),
    recall10: recall(q.relevant, ids, 10),
    top: hits.slice(0, 10).map(({ line, score }) => ({ id: line.id, score, title: line.title })),
    rank: at < 0 ? null : at + 1,
  };
}

/** One query through both arms: the graph arm, which is what `crank-mem search` runs, is the grade, and the arm without the graph list rides in `meta.base`. */
async function replay(root: string, memory: MemoryReader, q: Query): Promise<Outcome> {
  const vector = await queryVector(memory, q.prompt);
  const related = readCodeDb(root, (db) => relatedFiles(db, q.prompt));
  const { top: baseTop, ...base } = runArm(memory, q, vector, { seeds: [], neighbours: [] });
  const { top, rank, ...grade } = runArm(memory, q, vector, related);
  const kept = top.map((hit) => hit.id);
  return {
    grade,
    meta: {
      label: q.label,
      hybrid: vector !== null,
      seeded: related.seeds.length > 0,
      lost: baseTop.some((hit) => q.relevant.includes(hit.id) && !kept.includes(hit.id)),
      rank,
      base,
    },
    trace: [
      { role: "user", content: q.prompt },
      { role: "tool_result", name: "related", content: JSON.stringify(related) },
      { role: "assistant", name: "graph", content: JSON.stringify(top) },
      { role: "assistant", name: "base", content: JSON.stringify(baseTop) },
    ],
  };
}

/**
 * The mode line, one line per query, both arms' means and the lost line, or the stderr text when
 * `out` cannot be used; `no queries` for an empty list. `seeded` counts the queries whose graph
 * list named at least one seed file. With `out` the scope line comes first, and `closing` holds the lines that end the report.
 */
async function evaluate(
  root: string,
  memory: MemoryReader,
  list: Query[],
  out: string | null,
): Promise<{ lines: string[]; seeded: number; closing: string[] } | string> {
  if (list.length === 0) return { lines: ["no queries"], seeded: 0, closing: [] };
  const pass = await runCases({
    name: "recall-eval",
    cases: list,
    reps: 1,
    out,
    deadlineMs: 0,
    announce: out !== null,
    run: (q) => replay(root, memory, q),
  });
  if (typeof pass === "string") return pass;
  const labels = new Map(list.map((q) => [q.id, q.label]));
  const graph = pass.rows.map((row) => row.grade as Scores);
  const metas = pass.rows.map(
    (row) => row.meta as { hybrid: boolean; seeded: boolean; lost: boolean; base: Scores },
  );
  const lines = pass.rows.map(
    (row, i) =>
      `${labels.get(row.prompt_id)} base@10 ${metas[i]!.base.recall10.toFixed(2)} graph@10 ${graph[i]!.recall10.toFixed(2)}`,
  );
  for (const [name, arms] of [
    ["base", metas.map((meta) => meta.base)],
    ["graph", graph],
  ] as const) {
    lines.push(
      `${name} recall@5 ${mean(arms.map((a) => a.recall5))} recall@10 ${mean(arms.map((a) => a.recall10))} mrr ${mean(arms.map((a) => a.rr))}`,
    );
  }
  lines.push(`lost ${metas.filter((meta) => meta.lost).length} of ${pass.rows.length} queries`);
  return {
    closing: out !== null || pass.errors.length > 0 ? closingLines("rr", pass) : [],
    lines: [`mode ${metas.every((meta) => meta.hybrid) ? "hybrid" : "keyword"}`, ...lines],
    seeded: metas.filter((meta) => meta.seeded).length,
  };
}

type Question = { id: number; query: string; tags: string[]; line: number };

/** The set file's questions in file order, blank lines dropped, or the stderr line for an unreadable file or a bad line. */
function readSet(file: string): Question[] | string {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    // Missing, a directory, or no permission: each answers the same way.
    return `recall-eval: cannot read ${file}`;
  }
  const set: Question[] = [];
  const lines = text.split("\n");
  for (const [i, line] of lines.entries()) {
    if (line.trim() === "") continue;
    const question = parseQuestion(line);
    if (!question) return `recall-eval: ${file}:${i + 1}: not a question`;
    set.push({ ...question, line: i + 1 });
  }
  return set;
}

/** A JSON object with a positive-integer `id`, a non-blank string `query` and, when it has `tags`, a list of strings; else null. */
function parseQuestion(line: string): Omit<Question, "line"> | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { id, query, tags = ["set"] } = value as Record<string, unknown>;
  if (typeof id !== "number" || !Number.isInteger(id) || id < 1) return null;
  if (typeof query !== "string" || query.trim() === "") return null;
  if (!Array.isArray(tags) || tags.some((tag) => typeof tag !== "string")) return null;
  return { id, query, tags };
}

/**
 * Replays each live question against its one relevant observation, then prints the skipped count.
 * A case is named by its line in the set, since one observation id can label two questions.
 */
async function replaySet(
  root: string,
  memory: MemoryReader,
  set: Question[],
  out: string | null,
): Promise<string[] | string> {
  const list: Query[] = [];
  for (const { id, query, tags, line } of set) {
    const [observation] = memory.get([id]);
    if (observation && observation.staleFlag === null) {
      list.push({ id: `q${line}`, prompt: query, tags, label: id, relevant: [id] });
    }
  }
  const result = await evaluate(root, memory, list, out);
  if (typeof result === "string") return result;
  return [
    ...result.lines,
    `skipped ${set.length - list.length} of ${set.length} questions`,
    ...(list.length === 0 ? [] : [`seeded ${result.seeded} of ${list.length} queries`]),
    ...result.closing,
  ];
}

const flags = evalFlags(
  process.argv.slice(2),
  ["root", "set", "out"],
  "recall-eval: usage: recall-eval.ts [--root <dir>] [--set <file>] [--out <dir>]",
);
if (flags === null) process.exit(1);
const root = flags.root ?? openNearestProject()?.root;
if (!root) process.exit(1);
const set = flags.set === undefined ? undefined : readSet(flags.set);
if (typeof set === "string") {
  process.stderr.write(`${set}\n`);
  process.exit(1);
}
const out = flags.out ?? null;
const result = await readStore(root, (memory) =>
  set
    ? replaySet(root, memory, set, out)
    : evaluate(root, memory, queries(memoryPath(root)), out).then((r) =>
        typeof r === "string" ? r : [...r.lines, ...r.closing],
      ),
);
if (result.status === "open" && typeof result.value === "string") {
  console.error(`recall-eval: ${result.value}`);
  process.exit(1);
} else if (result.status === "open") {
  for (const line of result.value) console.log(line);
} else if (result.status === "missing") {
  // A missing store is an empty result, as `crank-mem search` answers it.
  console.log(STORE_TEXT.missing.note);
} else {
  console.error(STORE_TEXT[result.status].note);
  process.exit(1);
}
