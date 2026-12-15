// `bun scripts/push-replay.ts [--root <dir>] [--transcripts <dir>] [--since <YYYY-MM-DD>] [--window <n>] [--judge <n> [--samples <file>]]`:
// replay the project's past Claude Code sessions, fire each proactive push where its hook would
// have fired (src/hooks/lib/push-select.ts), and score what it pushed against what the agent did
// next, beside a random pick of the same size. A dev script: it writes nothing in the project and
// records no usage line; `--judge` asks the model under a temp CRANK_HOME, as scope-eval does.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseArgs, stringFlag } from "../src/cli/args.ts";
import { claudeTranscripts } from "../src/cli/digest.ts";
import { openNearestProject } from "../src/cli/project.ts";
import { askClaude } from "../src/daemon/gateway.ts";
import { readCodeDb } from "../src/hooks/lib/code-db.ts";
import { readStore, type MemoryReader } from "../src/hooks/lib/memory.ts";
import { PUSH_KINDS, type PushKind } from "../src/hooks/lib/push-select.ts";
import { STORE_TEXT } from "../src/hooks/lib/wire.ts";
import { readAgents, type Ev } from "./replay/sessions.ts";
import { openedIds, Replay, type Counts, type Trial } from "./replay/simulate.ts";

/** The keep rule a push must pass before it is wired into a hook; set before the first reading. */
const KEEP = {
  minFires: 20,
  minLift: 2,
  /** Added after the first reading: lift over random alone rewards any memory on the files at hand, which post-read already shows. */
  minNearLift: 1,
  maxBytesP95: 1024,
  maxMsP95: 150,
  minUseful: 0.5,
};
const DEFAULT_WINDOW = 20;
/** Random picks per trial for the baseline. */
const DRAWS = 5;
const JUDGE_ACTIONS = 10;
const CLIP = 600;

type Label = "ahead" | "edited";
/** A trial's score under one label: whether any pushed item was relevant, and the share that were. */
type Score = { hit: boolean; precision: number };

type Pools = { lines: { id: number; createdAtMs: number }[]; files: string[] };

/** Scores each item a trial pushed, an observation id or, for co-change, a file. */
class Scorer {
  private files = new Map<number, string[]>();
  private readonly m: MemoryReader;
  constructor(m: MemoryReader) {
    this.m = m;
  }

  filesOf(id: number): string[] {
    let files = this.files.get(id);
    if (files === undefined) {
      const [o] = this.m.get([id]);
      files = o ? [...o.filesRead, ...o.filesModified] : [];
      this.files.set(id, files);
    }
    return files;
  }

  private fileRelevant(t: Trial, label: Label, file: string): boolean {
    if (label === "edited") return t.after.edits.includes(file);
    const touched = t.after.reads.includes(file) || t.after.edits.includes(file);
    return touched && !t.touchedBefore.has(file) && !t.triggerFiles.has(file);
  }

  /** Items are observation ids, or file paths for a co-change push. */
  score(t: Trial, label: Label, items: (number | string)[], opened: Set<number>): Score {
    const relevant = items.filter((item) =>
      typeof item === "string"
        ? this.fileRelevant(t, label, item)
        : (label === "ahead" && opened.has(item)) ||
          this.filesOf(item).some((f) => this.fileRelevant(t, label, f)),
    ).length;
    return { hit: relevant > 0, precision: items.length === 0 ? 0 : relevant / items.length };
  }
}

/** A deterministic generator seeded from text, so two runs draw the same baseline. */
function rng(seed: string): () => number {
  let h = 2166136261;
  for (const c of seed) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return () => {
    h = Math.imul(h ^ (h >>> 15), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    return ((h ^= h >>> 16) >>> 0) / 4294967296;
  };
}

function draw<T>(pool: T[], n: number, next: () => number): T[] {
  const out: T[] = [];
  for (let i = 0; i < n && pool.length > 0; i++) out.push(pool[Math.floor(next() * pool.length)]!);
  return out;
}

function itemsOf(t: Trial): (number | string)[] {
  return t.kind === "cochange" ? t.picked.files : t.picked.ids;
}

type Baseline = "random" | "near";

/**
 * A trial's baseline picks, as many items as it pushed: `random` from every row before it (every
 * indexed file for co-change), `near` from the trial's near pool, what a push that knew only where
 * the agent was working would show.
 */
function baselineDraws(t: Trial, pools: Pools, baseline: Baseline): (number | string)[][] {
  const next = rng(`${t.session}:${t.agent}:${t.ts}:${t.kind}:${baseline}`);
  const n = itemsOf(t).length;
  const pool =
    baseline === "near"
      ? t.near
      : t.kind === "cochange"
        ? pools.files
        : pools.lines.filter((l) => l.createdAtMs < t.ts).map((l) => l.id);
  return Array.from({ length: DRAWS }, () => draw(pool, n, next));
}

function quantile(values: number[], q: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
}

const mean = (values: number[]) =>
  values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length;
const f2 = (n: number) => n.toFixed(2);
const lift = (hit: number, base: number) =>
  base === 0 ? (hit === 0 ? "-" : "inf") : f2(hit / base);

type KindResult = {
  kind: PushKind;
  lines: string[];
  pass: boolean;
};

function labelLine(
  kind: PushKind,
  label: Label,
  trials: Trial[],
  scorer: Scorer,
  pools: Pools,
): { line: string; hit: number; base: number; near: number } {
  const hits: number[] = [];
  const precisions: number[] = [];
  const baseHits: Record<Baseline, number[]> = { random: [], near: [] };
  for (const t of trials) {
    const opened = openedIds(t.window);
    const s = scorer.score(t, label, itemsOf(t), opened);
    hits.push(Number(s.hit));
    precisions.push(s.precision);
    for (const baseline of ["random", "near"] as const) {
      const draws = baselineDraws(t, pools, baseline).map((d) => scorer.score(t, label, d, opened));
      baseHits[baseline].push(mean(draws.map((d) => Number(d.hit))));
    }
  }
  const hit = mean(hits);
  const base = mean(baseHits.random);
  const near = mean(baseHits.near);
  return {
    line:
      `${kind} ${label} hit ${f2(hit)} precision ${f2(mean(precisions))} ` +
      `random ${f2(base)} lift ${lift(hit, base)} near ${f2(near)} lift ${lift(hit, near)}`,
    hit,
    base,
    near,
  };
}

function kindResult(
  kind: PushKind,
  trials: Trial[],
  triggers: Counts,
  calls: number,
  scorer: Scorer,
  pools: Pools,
  verdicts: Verdicts | null,
): KindResult {
  const sessions = new Set(trials.map((t) => t.session)).size;
  const bytes = trials.map((t) => Buffer.byteLength(t.picked.text));
  const ms = trials.map((t) => t.ms);
  const items = trials.map((t) => itemsOf(t).length);
  const opened = trials.filter((t) =>
    t.picked.ids.some((id) => openedIds(t.window).has(id)),
  ).length;
  const ahead = labelLine(kind, "ahead", trials, scorer, pools);
  const edited = labelLine(kind, "edited", trials, scorer, pools);
  const per100 = calls === 0 ? 0 : (100 * trials.length) / calls;
  const checks = [
    trials.length >= KEEP.minFires,
    ahead.base === 0 ? ahead.hit > 0 : ahead.hit / ahead.base >= KEEP.minLift,
    ahead.near === 0 ? ahead.hit > 0 : ahead.hit / ahead.near >= KEEP.minNearLift,
    quantile(bytes, 0.95) <= KEEP.maxBytesP95,
    quantile(ms, 0.95) <= KEEP.maxMsP95,
  ];
  // Without the judge a push can fail but never pass: the useful share is part of the rule.
  const unjudged = verdicts === null && checks.every(Boolean);
  const pass =
    verdicts !== null &&
    checks.every(Boolean) &&
    verdicts.useful >= KEEP.minUseful * verdicts.judged;
  return {
    kind,
    pass,
    lines: [
      `${kind} triggers ${triggers[kind]} fires ${trials.length} sessions ${sessions} per100calls ${f2(per100)}`,
      `${kind} items ${f2(mean(items))} bytes p50 ${quantile(bytes, 0.5)} p95 ${quantile(bytes, 0.95)} ms p50 ${f2(quantile(ms, 0.5))} p95 ${f2(quantile(ms, 0.95))}`,
      ahead.line,
      edited.line,
      `${kind} opened ${opened}${verdicts === null ? "" : ` judged ${verdicts.judged} useful ${verdicts.useful} misleading ${verdicts.misleading} cost $${f2(verdicts.costUsd)}`}`,
      `${kind} keep ${pass ? "PASS" : unjudged ? "UNJUDGED" : "FAIL"}`,
    ],
  };
}

function describe(ev: Ev): string {
  if (ev.kind === "prompt") return `user: ${ev.text.slice(0, 200)}`;
  const { file_path, command } = ev.input;
  const what =
    typeof command === "string" ? command : typeof file_path === "string" ? file_path : "";
  return `${ev.name}${ev.failed ? " (failed)" : ""}: ${what.replace(/\s+/g, " ").slice(0, 200)}`;
}

const JUDGE_SYSTEM =
  "You judge whether a note a coding agent's tool hook showed it was useful at that moment. You see what triggered the note, the note, and the agent's next actions. Answer useful when the note bears on what the agent was doing or went on to do, neutral when it is on the topic but changed nothing a competent agent would do, and misleading when it is off-topic or would send the agent the wrong way.";

type Verdicts = { judged: number; useful: number; misleading: number; costUsd: number };

/** `n` of `items` without repeats, in a seeded order. */
function sample<T>(items: T[], n: number, next: () => number): T[] {
  const pool = [...items];
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [pool[i], pool[j]] = [pool[j]!, pool[i]!];
  }
  return pool.slice(0, n);
}

/** The model's verdicts on `n` sampled trials of one kind. */
async function judge(trials: Trial[], n: number, samples: string | undefined): Promise<Verdicts> {
  const verdicts: Verdicts = { judged: 0, useful: 0, misleading: 0, costUsd: 0 };
  for (const t of sample(trials, n, rng(`judge:${trials[0]?.kind ?? ""}`))) {
    const input = [
      `Trigger: ${t.context.slice(0, CLIP)}`,
      `Note shown:\n${t.picked.text}`,
      `Next actions:\n${t.window.slice(0, JUDGE_ACTIONS).map(describe).join("\n") || "(none)"}`,
    ].join("\n\n");
    const result = await askClaude<{ verdict: string; reason: string }>({
      system: JUDGE_SYSTEM,
      input,
      schema: {
        type: "object",
        required: ["verdict", "reason"],
        properties: {
          verdict: { type: "string", enum: ["useful", "neutral", "misleading"] },
          reason: { type: "string" },
        },
      },
    });
    if (result.kind !== "ok") continue;
    if (samples !== undefined)
      fs.appendFileSync(samples, `${JSON.stringify({ kind: t.kind, input, ...result.output })}\n`);
    verdicts.judged++;
    verdicts.costUsd += result.costUsd;
    if (result.output.verdict === "useful") verdicts.useful++;
    if (result.output.verdict === "misleading") verdicts.misleading++;
  }
  return verdicts;
}

function pools(m: MemoryReader, files: string[]): Pools {
  const lines = m
    .list({ limit: Number.MAX_SAFE_INTEGER, type: null, files: null, stale: false, before: null })
    .map((l) => ({ id: l.id, createdAtMs: l.createdAtMs }));
  return { lines, files };
}

type Run = { replay: Replay; pools: Pools; agents: number; sessions: number; range: string };

function replayAll(
  root: string,
  m: MemoryReader,
  dir: string,
  sinceMs: number,
  windowSize: number,
): Run | null {
  const agents = readAgents(dir, sinceMs);
  return readCodeDb(root, (db) => {
    if (db === null) return null;
    const replay = new Replay(root, m, db, windowSize);
    for (const agent of agents) replay.run(agent);
    const files = (db.prepare("SELECT path FROM files").all() as { path: string }[]).map(
      (r) => r.path,
    );
    const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    const range =
      agents.length === 0 ? "none" : `${day(agents[0]!.startTs)} to ${day(agents.at(-1)!.startTs)}`;
    return {
      replay,
      pools: pools(m, files),
      agents: agents.length,
      sessions: new Set(agents.map((a) => a.session)).size,
      range,
    };
  });
}

async function report(root: string, m: MemoryReader, opts: Options): Promise<string[] | string> {
  const run = replayAll(root, m, opts.dir, opts.sinceMs, opts.windowSize);
  if (run === null) return "push-replay: the project's code.db does not open; run `crank-mem scan`";
  const { replay } = run;
  const scorer = new Scorer(m);
  const lines = [
    `replayed ${run.sessions} sessions, ${run.agents} agents, ${replay.calls} calls, ${run.range}`,
    `window ${opts.windowSize} unplaced edits ${replay.unplacedEdits}`,
  ];
  const passed: PushKind[] = [];
  for (const kind of PUSH_KINDS) {
    const trials = replay.trials.filter((t) => t.kind === kind);
    const verdicts =
      opts.judge > 0 && trials.length > 0 ? await judge(trials, opts.judge, opts.samples) : null;
    const result = kindResult(
      kind,
      trials,
      replay.triggers,
      replay.calls,
      scorer,
      run.pools,
      verdicts,
    );
    lines.push(...result.lines);
    if (result.pass) passed.push(kind);
  }
  lines.push(`keep ${passed.length === 0 ? "none" : passed.join(" ")}`);
  return lines;
}

type Options = {
  dir: string;
  sinceMs: number;
  windowSize: number;
  judge: number;
  /** A file outside the project each judged trial is appended to, as one JSON line. */
  samples: string | undefined;
};

function positive(flag: string | undefined, fallback: number, name: string): number {
  if (flag === undefined) return fallback;
  const n = Number(flag);
  if (!Number.isInteger(n) || n < 0) {
    process.stderr.write(`push-replay: --${name} takes a whole number\n`);
    process.exit(1);
  }
  return n;
}

const FLAG_NAMES = ["root", "transcripts", "since", "window", "judge", "samples"] as const;
const { flags } = parseArgs(process.argv.slice(2), [...FLAG_NAMES]);
const named: Partial<Record<(typeof FLAG_NAMES)[number], string>> = {};
for (const k of FLAG_NAMES) {
  const value = stringFlag(flags[k]);
  if (value === null) {
    process.stderr.write(
      "push-replay: usage: push-replay.ts [--root <dir>] [--transcripts <dir>] [--since <YYYY-MM-DD>] [--window <n>] [--judge <n> [--samples <file>]]\n",
    );
    process.exit(1);
  }
  if (value !== undefined) named[k] = value;
}
const found = named.root ?? openNearestProject()?.root;
if (!found) process.exit(1);
const root: string = found;
const sinceMs = named.since === undefined ? 0 : Date.parse(named.since);
if (Number.isNaN(sinceMs)) {
  process.stderr.write("push-replay: --since takes a date, YYYY-MM-DD\n");
  process.exit(1);
}
const opts: Options = {
  dir: named.transcripts ?? claudeTranscripts(root),
  sinceMs,
  windowSize: positive(named.window, DEFAULT_WINDOW, "window") || DEFAULT_WINDOW,
  judge: positive(named.judge, 0, "judge"),
  samples: named.samples,
};
let home: string | null = null;
if (opts.judge > 0) {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "push-replay-"));
  process.env.CRANK_HOME = home;
}
try {
  const result = await readStore(root, (m) => report(root, m, opts));
  if (result.status !== "open") {
    console.error(STORE_TEXT[result.status].note);
    process.exitCode = 1;
  } else if (typeof result.value === "string") {
    console.error(result.value);
    process.exitCode = 1;
  } else {
    for (const line of result.value) console.log(line);
  }
} finally {
  if (home !== null) fs.rmSync(home, { recursive: true, force: true });
}
