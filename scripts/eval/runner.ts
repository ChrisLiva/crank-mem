// What every eval runner under `scripts/` shares: its flags, the pass over each (case, rep) with
// resume, the rows, error lines and traces under `--out`, the model call with its retries and
// case deadline, and the closing lines. `.claude/skills/build-eval/harness.md` holds the on-disk
// contract.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseArgs, unknownFlag } from "../../src/cli/args.ts";
import { askClaude, type ModelRequest } from "../../src/daemon/gateway.ts";
import { errorMessage } from "../../src/hooks/lib/config.ts";

const RESULTS = "results.jsonl";
const ERRORS = "errors.jsonl";
const TRACES = "traces";
const ATTEMPTS = 3;
const WAIT_MS = 250;

/** One case of a set: `id` names it in the split and in its trace file, `tags[0]` is its stratum. */
export type Case = { id: string; prompt: string; tags: string[] };
type Turn = {
  role: "system" | "user" | "assistant" | "tool_call" | "tool_result";
  content: string;
  name?: string;
};
type Scored = {
  grade: Record<string, number>;
  explanation?: Record<string, string>;
  model?: string;
  costUsd?: number;
  meta?: Record<string, unknown>;
  trace?: Turn[];
};
type Failed = {
  failure: "serving" | "rejected" | "timeout" | "harness";
  detail: string;
  attempts: number;
};
type Stopped = { stopped: string };
/** What one (case, rep) came to: a graded row, a final failure, or the login gone. */
export type Outcome = Scored | Failed | Stopped;

type Row = Omit<Scored, "costUsd" | "trace"> & {
  prompt_id: string;
  rep: number;
  prompt: string;
  tags: string[];
  cost_usd?: number;
  latency_s: number;
};
type ErrorLine = {
  prompt_id: string;
  rep: number;
  failure_class: Failed["failure"];
  detail: string;
  attempts: number;
};
/** A pass's rows and error lines, the ones an earlier run recorded included. */
export type Pass = { rows: Row[]; errors: ErrorLine[]; stopped: string | null };

type Spec<C extends Case> = {
  /** The script's name, which starts each stderr line. */
  name: string;
  cases: C[];
  reps: number;
  /** The variant directory, or null to write nothing. */
  out: string | null;
  deadlineMs: number;
  /** False leaves the scope line out, for a runner whose printed lines predate it. */
  announce?: boolean;
  run(c: C, rep: number, deadlineAt: number): Promise<Outcome>;
};

/**
 * Each named flag's value, or null after printing `usage` when argv holds a flag outside `names`,
 * a flag without its value, or a bare argument.
 */
export function evalFlags<K extends string>(
  argv: string[],
  names: readonly K[],
  usage: string,
): Partial<Record<K, string>> | null {
  const { flags, rest } = parseArgs(argv, [...names]);
  const named: Partial<Record<K, string>> = {};
  let bad = rest.length > 0 || unknownFlag(argv, [...names], []) !== null;
  for (const name of names) {
    const value = flags[name];
    if (typeof value === "string") named[name] = value;
    else if (value !== undefined) bad = true;
  }
  if (!bad) return named;
  process.stderr.write(`${usage}\n`);
  return null;
}

/** A flag's whole number of at least 1, the fallback when the flag is absent, or null for anything else. */
export function wholeFlag(value: string | undefined, fallback: number): number | null {
  if (value === undefined) return fallback;
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 ? n : null;
}

/**
 * Runs `fn` with `CRANK_HOME` at a fresh temp dir, then removes the dir: a stopped model call
 * writes its stop state there and not into the user's home. The dir starts empty, so a flow that
 * reads the search model, the project registry or the preferences from the home links them in.
 */
export async function withTempHome<T>(prefix: string, fn: () => Promise<T>): Promise<T> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
  const before = process.env.CRANK_HOME;
  process.env.CRANK_HOME = home;
  try {
    return await fn();
  } finally {
    if (before === undefined) delete process.env.CRANK_HOME;
    else process.env.CRANK_HOME = before;
    fs.rmSync(home, { recursive: true, force: true });
  }
}

/**
 * One model answer through `askClaude`: a `retry` result is tried again after a jittered wait,
 * `ATTEMPTS` times in all, and no attempt starts or runs past `deadlineAt`.
 */
export async function askModel<T>(
  request: ModelRequest<T>,
  deadlineAt: number,
  opts: { project?: string } = {},
): Promise<{ output: T; model: string; costUsd: number } | Failed | Stopped> {
  for (let attempt = 1; ; attempt++) {
    const left = deadlineAt - Date.now();
    if (left <= 0) {
      return { failure: "timeout", detail: "the case deadline passed", attempts: attempt - 1 };
    }
    const result = await askClaude(request, { ...opts, timeoutMs: left });
    if (result.kind === "ok") return result;
    if (result.kind === "stopped") return { stopped: result.detail };
    if (result.kind === "rejected") {
      return { failure: "rejected", detail: result.detail, attempts: attempt };
    }
    if (attempt === ATTEMPTS) {
      return { failure: "serving", detail: result.detail, attempts: attempt };
    }
    const wait = WAIT_MS * 2 ** attempt + Math.random() * WAIT_MS;
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}

/** A file's JSON lines, none for a missing file, or the stderr text naming the first line that does not parse. */
function jsonLines<T>(file: string): T[] | string {
  if (!fs.existsSync(file)) return [];
  const lines: T[] = [];
  for (const [i, line] of fs.readFileSync(file, "utf8").split("\n").entries()) {
    if (line === "") continue;
    try {
      lines.push(JSON.parse(line));
    } catch {
      return `${file}:${i + 1}: not a JSON line`;
    }
  }
  return lines;
}

/** What `out` already holds, or the stderr text when a line does not parse or names a case the set does not hold with that input. */
function recorded(cases: Case[], out: string | null): Pass | string {
  if (out === null) return { rows: [], errors: [], stopped: null };
  const rows = jsonLines<Row>(path.join(out, RESULTS));
  if (typeof rows === "string") return rows;
  const errors = jsonLines<ErrorLine>(path.join(out, ERRORS));
  if (typeof errors === "string") return errors;
  const prompts = new Map(cases.map((c) => [c.id, c.prompt]));
  const stray =
    rows.find((row) => prompts.get(row.prompt_id) !== row.prompt) ??
    errors.find((line) => !prompts.has(line.prompt_id));
  if (stray) return `${out} holds case ${stray.prompt_id} of another set; use a new --out`;
  return { rows, errors, stopped: null };
}

/** The stderr text for an id that repeats or cannot name a trace file, or null. */
function badId(cases: Case[]): string | null {
  const seen = new Set<string>();
  for (const { id } of cases) {
    if (!/^[\w.-]+$/.test(id)) return `case id ${JSON.stringify(id)} cannot name a trace file`;
    if (seen.has(id)) return `case id ${id} repeats`;
    seen.add(id);
  }
  return null;
}

function append(out: string | null, name: string, line: object): void {
  if (out === null) return;
  fs.appendFileSync(path.join(out, name), `${JSON.stringify(line)}\n`);
}

/** Runs one (case, rep) and records what it came to; returns the stop detail when the login is gone, else null. */
async function runOne<C extends Case>(
  spec: Spec<C>,
  pass: Pass,
  c: C,
  rep: number,
): Promise<string | null> {
  const startMs = Date.now();
  let outcome: Outcome;
  try {
    outcome = await spec.run(c, rep, startMs + spec.deadlineMs);
  } catch (err) {
    outcome = { failure: "harness", detail: errorMessage(err), attempts: 1 };
  }
  if ("stopped" in outcome) return outcome.stopped;
  if ("failure" in outcome) {
    const { failure, detail, attempts } = outcome;
    const line = { prompt_id: c.id, rep, failure_class: failure, detail, attempts };
    process.stderr.write(`${spec.name}: case ${c.id} rep ${rep}: ${failure}: ${detail}\n`);
    pass.errors.push(line);
    append(spec.out, ERRORS, line);
    return null;
  }
  const { trace, costUsd, ...graded } = outcome;
  const row: Row = {
    prompt_id: c.id,
    rep,
    prompt: c.prompt,
    tags: c.tags,
    ...graded,
    ...(costUsd === undefined ? {} : { cost_usd: costUsd }),
    latency_s: (Date.now() - startMs) / 1000,
  };
  pass.rows.push(row);
  // The trace lands first, so a row on disk always has its trace.
  if (spec.out !== null && trace) {
    fs.writeFileSync(path.join(spec.out, TRACES, `${c.id}_rep${rep}.json`), JSON.stringify(trace));
  }
  append(spec.out, RESULTS, row);
  return null;
}

/**
 * One pass over every (case, rep): prints the scope line, skips each pair `out` already holds as
 * a row or an error line, and appends each new one as it finishes, so a run that died resumes
 * under the same command. A failed pair is final. Returns the stderr text, without the script's
 * name, when the ids or `out` cannot be used.
 */
export async function runCases<C extends Case>(spec: Spec<C>): Promise<Pass | string> {
  const pass = badId(spec.cases) ?? recorded(spec.cases, spec.out);
  if (typeof pass === "string") return pass;
  const done = new Set(
    [...pass.rows, ...pass.errors].map((line) => `${line.prompt_id}\t${line.rep}`),
  );
  const resumed = done.size === 0 ? "" : ` (${done.size} already recorded)`;
  if (spec.announce !== false)
    console.log(`${spec.cases.length} cases × ${spec.reps} reps${resumed}`);
  if (spec.out !== null) fs.mkdirSync(path.join(spec.out, TRACES), { recursive: true });
  for (let rep = 0; rep < spec.reps; rep++) {
    for (const c of spec.cases) {
      if (done.has(`${c.id}\t${rep}`)) continue;
      const stopped = await runOne(spec, pass, c, rep);
      if (stopped !== null) return { ...pass, stopped };
    }
  }
  return pass;
}

export function quantile(values: number[], q: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
}

/** The arithmetic mean of `values`; 0 for none. */
export const mean = (values: number[]) =>
  values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length;

/** The half-width of the 95% interval of `values`' mean (normal approximation); 0 for fewer than 2 values. */
export function halfWidth(values: number[]): number {
  if (values.length < 2) return 0;
  const m = mean(values);
  const spread = Math.sqrt(values.reduce((a, v) => a + (v - m) ** 2, 0) / (values.length - 1));
  return (1.96 * spread) / Math.sqrt(values.length);
}

/**
 * The metric's mean over cases, each case's reps averaged first, with the half-width of its 95%
 * interval (normal approximation), then the error lines counted by class when there are any.
 */
export function closingLines(metric: string, pass: Pass): string[] {
  const byCase = new Map<string, number[]>();
  for (const row of pass.rows) {
    byCase.set(row.prompt_id, [...(byCase.get(row.prompt_id) ?? []), row.grade[metric] ?? NaN]);
  }
  const means = [...byCase.values()].map(mean);
  const lines: string[] = [];
  if (means.length === 0) {
    lines.push(`${metric} no rows`);
  } else {
    const m = mean(means);
    lines.push(
      `${metric} ${m.toFixed(2)} ±${halfWidth(means).toFixed(2)} (${pass.rows.length} rows)`,
    );
  }
  if (pass.errors.length > 0) {
    const counts = new Map<string, number>();
    for (const { failure_class } of pass.errors) {
      counts.set(failure_class, (counts.get(failure_class) ?? 0) + 1);
    }
    const byClass = [...counts].sort().map(([name, n]) => `${name} ${n}`);
    lines.push(`errors ${pass.errors.length} (${byClass.join(", ")})`);
  }
  return lines;
}
