// `bun scripts/text-search-eval.ts [--root <dir>] [--linked <dir>] [--set <file>] [--vectors <file>] [--out <dir>]`:
// score the passage search on a labelled set of questions against copies of the project's stores,
// with no model call, and print the hit rate of each group, the passage lines that were wrong, the
// search's p95 time and the keep line. `--vectors` adds a hybrid arm over passage vectors a cache
// file holds. `scripts/eval/runner.ts` runs the pass. A dev script: it writes only under `--out`
// and the `--vectors` cache, never under `--root` or `--linked`, and records no usage line.

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import type * as sqlite from "node:sqlite";
import * as path from "node:path";
import { openNearestProject } from "../src/cli/project.ts";
import { passageLines, queryVector, TEXT_LINES } from "../src/cli/recall-search.ts";
import { EMBED_MODEL, embed, modelPresent, modelsDir } from "../src/daemon/embedder.ts";
import { sessionPassages } from "../src/daemon/passages.ts";
import { openTextForWrite, readText, type TextWriter } from "../src/daemon/text-store.ts";
import { readStore, type MemoryReader, type SearchQuery } from "../src/hooks/lib/memory.ts";
import { isInstalled, projectName } from "../src/hooks/lib/owner.ts";
import { registerProject } from "../src/hooks/lib/registry.ts";
import { crankHome } from "../src/hooks/lib/user-state.ts";
import {
  closingLines,
  evalFlags,
  halfWidth,
  mean,
  quantile,
  runCases,
  withTempHome,
  type Case,
  type Outcome,
  type Pass,
} from "./eval/runner.ts";

const USAGE =
  "text-search-eval: usage: text-search-eval.ts [--root <dir>] [--linked <dir>] [--set <file>] [--vectors <file>] [--out <dir>]";
const DEFAULT_SET = path.join(".crank", "eval", "text-search-set.jsonl");
const MIN_CASES = 30;
const EMBED_BATCH = 64;
/** The floor a change to the passage search must hold (ADR 0028): this hit rate over the group's cases, the passage part of a search inside this time. */
const KEEP = { group: "lost", hitMin: 1 / 3, msP95Max: 100 };
/** Left out of each project's copy: no passage search reads them and they can be large. */
const NOT_COPIED = new Set(["backups", "hooks"]);

/** A labelled question as a case: its prompt is the query; `project` names the linked project whose text holds the answer. */
type Labelled = Case & { session: string; quote: string; project: string | null };
type Project = { name: string; root: string };
type Row = Pass["rows"][number];
type Arm = {
  hit: number;
  session: number;
  rank: number;
  ms: number;
  shown: string[];
  printed: string;
};

const isText = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

/** A JSON object holding the fields of a case, else null. */
function parseCase(line: string): Labelled | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { id, query, session, quote, tags, project } = value as Record<string, unknown>;
  if (typeof id !== "string" || !/^[\w.-]+$/.test(id)) return null;
  if (!isText(query) || !isText(session) || !isText(quote)) return null;
  if (!Array.isArray(tags) || tags.length === 0 || !tags.every((tag) => typeof tag === "string")) {
    return null;
  }
  if (project !== undefined && !isText(project)) return null;
  return { id, prompt: query, session, quote, tags, project: project ?? null };
}

/** The set file's cases in file order, blank lines dropped, or the stderr text for an unreadable file, a bad line or a short set. */
function readSet(file: string): Labelled[] | string {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    // Missing, a directory, or no permission: each answers the same way.
    return `cannot read ${file}`;
  }
  const set: Labelled[] = [];
  for (const [i, line] of text.split("\n").entries()) {
    if (line.trim() === "") continue;
    const parsed = parseCase(line);
    if (!parsed) return `${file}:${i + 1}: not a case`;
    set.push(parsed);
  }
  if (set.length < MIN_CASES) {
    return `the set needs at least ${MIN_CASES} cases, ${file} has ${set.length}`;
  }
  return set;
}

/** The roots of the frozen projects under `dir`: each subdirectory holding `.crank/config.json`. */
function linkedSources(dir: string): string[] | string {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && isInstalled(path.join(dir, entry.name)))
      .map((entry) => path.join(dir, entry.name))
      .sort();
  } catch {
    return `cannot read ${dir}`;
  }
}

const STORE_FILE = /\.db(?:-wal|-shm|-journal)?$/;

/**
 * Copies each source's `.crank` under `into`, in a directory named for the project, and lists the copies in the temp
 * home's registry. A daemon may be writing a store, so each `.db` file is copied through SQLite's backup, never byte
 * by byte beside its log.
 */
async function copyProjects(sources: string[], into: string): Promise<Project[]> {
  const mod = process.getBuiltinModule("node:sqlite") as typeof sqlite;
  const projects: Project[] = [];
  for (const source of sources) {
    const name = projectName(source);
    const root = path.join(into, name);
    const crank = path.join(source, ".crank");
    fs.cpSync(crank, path.join(root, ".crank"), {
      recursive: true,
      filter: (from) =>
        !NOT_COPIED.has(path.relative(crank, from).split(path.sep)[0]!) && !STORE_FILE.test(from),
    });
    for (const file of fs.readdirSync(crank).filter((f) => f.endsWith(".db"))) {
      const db = new mod.DatabaseSync(path.join(crank, file));
      try {
        db.exec("PRAGMA query_only = ON");
        await mod.backup(db, path.join(root, ".crank", file));
      } finally {
        db.close();
      }
    }
    registerProject(root);
    projects.push({ name, root });
  }
  return projects;
}

/** Passage vectors by the hash of the model and the text, in a SQLite file that outlives the run. */
class VectorCache {
  private readonly db: sqlite.DatabaseSync;
  constructor(file: string) {
    const mod = process.getBuiltinModule("node:sqlite") as typeof sqlite;
    this.db = new mod.DatabaseSync(file);
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS vectors (hash TEXT PRIMARY KEY, vector BLOB NOT NULL)",
    );
  }

  static key(text: string): string {
    return crypto.createHash("sha256").update(`${EMBED_MODEL}\n${text}`).digest("hex");
  }

  get(key: string): Float32Array | undefined {
    const row = this.db.prepare("SELECT vector FROM vectors WHERE hash = ?").get(key) as
      | { vector: Uint8Array }
      | undefined;
    if (row === undefined) return undefined;
    const { buffer, byteOffset, byteLength } = row.vector;
    return new Float32Array(buffer.slice(byteOffset, byteOffset + byteLength));
  }

  put(key: string, vector: Float32Array): void {
    const bytes = new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength);
    this.db.prepare("INSERT OR REPLACE INTO vectors (hash, vector) VALUES (?, ?)").run(key, bytes);
  }

  close(): void {
    this.db.close();
  }
}

/** Gives every passage of the store a vector, the cache's where it has one and a fresh embedding otherwise. */
async function embedPassages(store: TextWriter, cache: VectorCache): Promise<void> {
  for (;;) {
    const batch = store.unembedded(EMBED_MODEL, EMBED_BATCH);
    if (batch.length === 0) return;
    const keyed = batch.map(({ id, text }) => ({ id, text, key: VectorCache.key(text) }));
    const missing = keyed.filter(({ key }) => cache.get(key) === undefined);
    const fresh =
      missing.length === 0
        ? []
        : await embed(
            missing.map((m) => m.text),
            { remote: false },
          );
    missing.forEach(({ key }, i) => cache.put(key, fresh[i]!));
    store.putVectors(
      EMBED_MODEL,
      keyed.map(({ id, key }) => ({ id, vector: cache.get(key)! })),
    );
  }
}

/** The ids of the session's passages that hold at least half of the quote, or null when the stored text does not hold it. */
function goldIds(db: sqlite.DatabaseSync, c: Labelled): number[] | null {
  const passages = sessionPassages(db, c.session);
  const joined = passages.map((p) => p.text).join("");
  const words = c.quote.trim().split(/\s+/);
  const found = new RegExp(
    words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+"),
    "i",
  ).exec(joined);
  if (found === null) return null;
  const start = found.index;
  const end = start + found[0].length;
  const gold: number[] = [];
  let from = 0;
  for (const { id, text } of passages) {
    const to = from + text.length;
    if (Math.min(end, to) - Math.max(start, from) >= (end - start) / 2) gold.push(id);
    from = to;
  }
  return gold;
}

type Context = { memory: MemoryReader; own: Project; projects: Map<string, Project> };

/** The handle a line or a gold passage is recorded under: `<project>#t<id>`, the searched project's with no name. */
const handle = (name: string, id: number) => `${name}#t${id}`;

/** One timed search of the case's query, scored against the gold passages of `project`. */
function runArm(
  ctx: Context,
  c: Labelled,
  project: Project,
  gold: number[],
  vector: SearchQuery["vector"],
): Arm {
  const start = performance.now();
  const lines = passageLines(ctx.memory, ctx.own.root, null, {
    text: c.prompt,
    vector,
    sinceMs: null,
    limit: TEXT_LINES,
  });
  const ms = performance.now() - start;
  const at = lines.findIndex((l) => l.root === project.root && gold.includes(l.id));
  return {
    hit: at < 0 ? 0 : 1,
    session: lines.some((l) => l.root === project.root && l.sessionId === c.session) ? 1 : 0,
    rank: at + 1,
    ms,
    shown: lines.map((l) => handle(l.name, l.id)),
    printed: lines
      .map((l) => `${handle(l.name, l.id)} ${l.endTs.slice(0, 10)} ${l.preview}`)
      .join("\n"),
  };
}

const harness = (detail: string): Outcome => ({ failure: "harness", detail, attempts: 1 });

/** One question through the keyword arm and, when the cache holds vectors and the query embeds, the hybrid arm. */
async function replay(ctx: Context, c: Labelled, vectors: boolean): Promise<Outcome> {
  const project = ctx.projects.get(c.project ?? ctx.own.name);
  if (project === undefined) return harness(`project ${c.project} is not under --linked`);
  const stored = readText(project.root, (db) => goldIds(db, c));
  if (stored.status !== "open") return harness(`session text is ${stored.status}`);
  if (stored.value === null) return harness("quote not in the stored text");
  const label = project === ctx.own ? "" : project.name;
  const keyword = runArm(ctx, c, project, stored.value, null);
  const vector = vectors ? await queryVector(ctx.memory, c.prompt) : null;
  const hybrid = vector === null ? null : runArm(ctx, c, project, stored.value, vector);
  const grade = (arm: Arm) => ({ hit: arm.hit, session: arm.session, rank: arm.rank, ms: arm.ms });
  return {
    grade: {
      ...grade(keyword),
      ...(hybrid === null
        ? {}
        : { hit_v: hybrid.hit, session_v: hybrid.session, rank_v: hybrid.rank, ms_v: hybrid.ms }),
    },
    meta: {
      project: c.project ?? "",
      hybrid: hybrid !== null,
      shown: keyword.shown,
      gold: stored.value.map((id) => handle(label, id)),
      ...(hybrid === null ? {} : { shown_v: hybrid.shown }),
    },
    trace: [
      { role: "user", content: c.prompt },
      { role: "assistant", name: "keyword", content: keyword.printed },
      ...(hybrid === null
        ? []
        : [{ role: "assistant" as const, name: "hybrid", content: hybrid.printed }]),
    ],
  };
}

const f2 = (n: number) => n.toFixed(2);
const sum = (rows: Row[], key: string) => rows.reduce((a, row) => a + (row.grade[key] ?? 0), 0);
const groupOf = (row: Row) => row.tags[0]!;

/** One line per group and arm: its hit rate with the count behind it, and the share that reached the case's session. */
function groupLines(rows: Row[], hybrid: boolean): string[] {
  const groups = [...new Set(rows.map(groupOf))].sort();
  return groups.flatMap((group) => {
    const inGroup = rows.filter((row) => groupOf(row) === group);
    const arm = (key: "" | "_v") => {
      const tag = key === "" ? "" : "+v";
      const hits = sum(inGroup, `hit${key}`);
      return `${group} hit${tag} ${f2(hits / inGroup.length)} (${hits} of ${inGroup.length}) session${tag} ${f2(sum(inGroup, `session${key}`) / inGroup.length)}`;
    };
    return hybrid ? [arm(""), arm("_v")] : [arm("")];
  });
}

/** The keyword arm's shown lines that are no gold passage of their case, over every line shown. */
function wrongLine(rows: Row[]): string {
  let shown = 0;
  let wrong = 0;
  for (const { meta } of rows) {
    const { shown: lines, gold } = meta as { shown: string[]; gold: string[] };
    shown += lines.length;
    wrong += lines.filter((line) => !gold.includes(line)).length;
  }
  return `lines wrong ${f2(shown === 0 ? 0 : wrong / shown)} (${wrong} of ${shown})`;
}

const p95 = (rows: Row[], key: "ms" | "ms_v") =>
  quantile(
    rows.map((row) => row.grade[key] ?? 0),
    0.95,
  );

/** True when the hybrid arm beats the keyword arm over the keep group by more than its noise, inside the time budget. */
function vectorsKeep(rows: Row[]): boolean {
  const diffs = rows
    .filter((row) => groupOf(row) === KEEP.group)
    .map((row) => (row.grade.hit_v ?? 0) - (row.grade.hit ?? 0));
  if (diffs.length < 2) return false;
  return mean(diffs) > halfWidth(diffs) && p95(rows, "ms_v") <= KEEP.msP95Max;
}

/** PASS or FAIL when the errors in the keep group could not change it, counted all misses or all hits; else UNJUDGED. */
function verdict(rows: Row[], errors: number, arm: "" | "_v"): string {
  const inGroup = rows.filter((row) => groupOf(row) === KEEP.group);
  const total = inGroup.length + errors;
  if (total === 0) return "UNJUDGED";
  const hits = sum(inGroup, `hit${arm}`);
  const over = p95(rows, arm === "" ? "ms" : "ms_v") > KEEP.msP95Max;
  if (hits / total >= KEEP.hitMin && !over) return "PASS";
  return (hits + errors) / total < KEEP.hitMin || over ? "FAIL" : "UNJUDGED";
}

/** The printed report: the lines after the scope line `runCases` prints. */
function report(cases: Labelled[], pass: Pass): string[] {
  const { rows } = pass;
  const hybrid = rows.length > 0 && rows.every((row) => row.meta?.hybrid === true);
  const group = new Map(cases.map((c) => [c.id, c.tags[0]]));
  const errors = pass.errors.filter((e) => group.get(e.prompt_id) === KEEP.group).length;
  const useVectors = hybrid && vectorsKeep(rows);
  return [
    `mode ${hybrid ? "hybrid" : "keyword"}`,
    ...groupLines(rows, hybrid),
    wrongLine(rows),
    `ms p95 ${Math.round(p95(rows, "ms"))}`,
    ...(hybrid ? [`ms+v p95 ${Math.round(p95(rows, "ms_v"))}`] : []),
    ...(hybrid ? [`vectors ${useVectors ? "KEEP" : "DROP"}`] : []),
    `keep ${verdict(rows, errors, useVectors ? "_v" : "")}`,
  ];
}

type Plan = {
  root: string;
  linked: string[];
  cases: Labelled[];
  vectors: string | undefined;
  out: string | null;
  models: string;
};

/** The pass over copies of the stores in the temp home, or the stderr text for a store that cannot be used. */
async function evaluate(plan: Plan): Promise<Pass | string> {
  const home = fs.realpathSync(crankHome());
  const [own, ...others] = await copyProjects(
    [plan.root, ...plan.linked],
    path.join(home, "copies"),
  );
  const projects = new Map([own!, ...others].map((p) => [p.name, p]));
  if (plan.vectors !== undefined) {
    fs.symlinkSync(plan.models, path.join(home, "models"));
    if (!modelPresent()) return "the local search model is not installed";
  }
  const cache = plan.vectors === undefined ? null : new VectorCache(plan.vectors);
  try {
    for (const project of projects.values()) {
      const opened = openTextForWrite(project.root);
      if (opened.status !== "open") return `${project.name}: sessions.db is ${opened.status}`;
      try {
        if (cache !== null) await embedPassages(opened.store, cache);
      } finally {
        opened.store.close();
      }
    }
  } finally {
    cache?.close();
  }
  const read = await readStore(own!.root, (memory) =>
    runCases({
      name: "text-search-eval",
      cases: plan.cases,
      reps: 1,
      out: plan.out,
      deadlineMs: 0,
      run: (c) => replay({ memory, own: own!, projects }, c, plan.vectors !== undefined),
    }),
  );
  return read.status === "open" ? read.value : `memory.db is ${read.status}`;
}

/** The exit code; the temp `CRANK_HOME` is gone before it returns. */
async function main(): Promise<number> {
  const flags = evalFlags(
    process.argv.slice(2),
    ["root", "linked", "set", "vectors", "out"],
    USAGE,
  );
  if (flags === null) return 1;
  const root = flags.root ?? openNearestProject()?.root;
  if (!root) return 1;
  const fail = (text: string) => {
    process.stderr.write(`text-search-eval: ${text}\n`);
    return 1;
  };
  if (!isInstalled(root)) return fail(`${root} is not an installed project`);
  const cases = readSet(flags.set ?? path.join(root, DEFAULT_SET));
  if (typeof cases === "string") return fail(cases);
  const linked = flags.linked === undefined ? [] : linkedSources(flags.linked);
  if (typeof linked === "string") return fail(linked);
  const plan = {
    root,
    linked,
    cases,
    vectors: flags.vectors,
    out: flags.out ?? null,
    models: modelsDir(),
  };
  const pass = await withTempHome("text-search-eval", () => evaluate(plan));
  if (typeof pass === "string") return fail(pass);
  const closing = plan.out !== null || pass.errors.length > 0 ? closingLines("hit", pass) : [];
  for (const line of [...report(cases, pass), ...closing]) console.log(line);
  return 0;
}

process.exit(await main());
