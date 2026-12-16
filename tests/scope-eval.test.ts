import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { SCOPE_INSTRUCTION_SHIPPED } from "../src/daemon/digest-prompt.ts";
import { PROPOSAL_KINDS, type ProposalKind } from "../src/hooks/lib/wire.ts";
import { fakeClaude, stopState, type FakeScenario } from "./fake-claude.ts";
import {
  AUTH_LOGGED_OUT,
  invalidOutputStream,
  okStreamOf,
  status500Stream,
} from "./fixtures/claude-scenarios.ts";
import { childEnv, makeCrankHome, REPO_ROOT, snapshot, tempDir } from "./helpers.ts";

const SCRIPT = path.join(REPO_ROOT, "scripts/scope-eval.ts");
const USAGE =
  "scope-eval: usage: scope-eval.ts [--set <file>] [--out <dir>] [--reps <n>] [--deadline <seconds>]\n";
const [USER, PROJECT, MEMORY] = PROPOSAL_KINDS;

/** 30 bullets, ids 1 to 30: ten labelled with each kind, in `PROPOSAL_KINDS` order. */
const LABELS: ProposalKind[] = PROPOSAL_KINDS.flatMap((kind) => Array<ProposalKind>(10).fill(kind));
const SET = LABELS.map((scope, i) => JSON.stringify({ bullet: `bullet ${i + 1}`, scope }));

const answer = (scope: ProposalKind): FakeScenario => ({ lines: okStreamOf({ scope }) });
const SERVER_ERROR: FakeScenario = { lines: status500Stream(), exit: 1 };

function project(set = SET): { dir: string; home: string } {
  const dir = tempDir("crank-scope-");
  fs.writeFileSync(path.join(dir, "set.jsonl"), set.join("\n") + "\n");
  return { dir, home: makeCrankHome() };
}

function evalRun(p: { dir: string; home: string }, scenarios: FakeScenario[], args: string[]) {
  const fake = fakeClaude(tempDir("crank-scope-fake-"), scenarios);
  const run = spawnSync(process.execPath, [SCRIPT, "--set", "set.jsonl", ...args], {
    cwd: p.dir,
    env: childEnv({ ...fake.env, CRANK_HOME: p.home }),
    encoding: "utf-8",
  });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr, calls: fake.calls() };
}

function jsonl(file: string): any[] {
  return fs
    .readFileSync(file, "utf-8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

/** The printed confusion matrix: rows the labelled kinds, columns the model's. */
function matrix(counts: number[][]): string {
  const cell = (text: string | number) => String(text).padStart(18);
  return [
    `${"labelled \\ model".padEnd(18)} ${PROPOSAL_KINDS.map(cell).join(" ")}`,
    ...PROPOSAL_KINDS.map((kind, row) => `${kind.padEnd(18)} ${counts[row]!.map(cell).join(" ")}`),
  ]
    .map((line) => `${line}\n`)
    .join("");
}

const SHIPPED = `scope instruction shipped ${SCOPE_INSTRUCTION_SHIPPED}\n`;

describe("scope-eval", () => {
  test("scores a labelled set as computed by hand and writes nothing without --out", () => {
    const p = project();
    const answers = [...LABELS];
    answers[0] = MEMORY;
    answers[12] = USER;
    answers[25] = PROJECT;
    const before = snapshot(p.dir);
    const run = evalRun(p, answers.map(answer), []);
    expect({ status: run.status, stdout: run.stdout, stderr: run.stderr }).toEqual({
      status: 0,
      stdout:
        "30 cases × 1 reps\n" +
        "accuracy 0.90 (27 of 30)\n" +
        "correct 0.90 ±0.11 (30 rows)\n" +
        matrix([
          [9, 0, 1],
          [1, 9, 0],
          [0, 1, 9],
        ]) +
        SHIPPED +
        "keep PASS\n",
      stderr: "",
    });
    expect(run.calls.map((c) => c.stdin)).toEqual(LABELS.map((_, i) => `bullet ${i + 1}`));
    expect(snapshot(p.dir)).toEqual(before);
  }, 30_000);

  test("with --out, a scored case is a row with its trace, a failed one an error line, and a rerun calls nothing", () => {
    const p = project();
    const out = path.join(p.dir, "run", "baseline");
    // Case 1 answers, case 2's output fails the schema, case 3 gets a 500 three times, the rest answer `memory`.
    const first = evalRun(
      p,
      [
        answer(USER!),
        { lines: invalidOutputStream() },
        SERVER_ERROR,
        SERVER_ERROR,
        SERVER_ERROR,
        answer(MEMORY!),
      ],
      ["--out", out],
    );
    const stdout =
      "accuracy 0.37 (11 of 30)\n" +
      "correct 0.39 ±0.18 (28 rows)\n" +
      "errors 2 (rejected 1, serving 1)\n" +
      matrix([
        [1, 0, 7],
        [0, 0, 10],
        [0, 0, 10],
      ]) +
      SHIPPED +
      "keep FAIL\n";
    expect({ status: first.status, stdout: first.stdout }).toEqual({
      status: 0,
      stdout: `30 cases × 1 reps\n${stdout}`,
    });
    expect(first.stderr.split("\n").filter(Boolean)).toEqual([
      expect.stringContaining("scope-eval: case 2 rep 0: rejected: "),
      expect.stringContaining("scope-eval: case 3 rep 0: serving: "),
    ]);
    expect(first.calls.length).toBe(32);

    const rows = jsonl(path.join(out, "results.jsonl"));
    expect(rows.map((r) => r.prompt_id)).toEqual(
      LABELS.map((_, i) => String(i + 1)).filter((id) => id !== "2" && id !== "3"),
    );
    expect(rows[0]).toEqual({
      prompt_id: "1",
      rep: 0,
      prompt: "bullet 1",
      tags: [USER],
      grade: { correct: 1 },
      model: "claude-haiku-5-5",
      cost_usd: 0.0123,
      latency_s: expect.any(Number),
      meta: { expected: USER, answer: USER },
    });
    expect(rows[1].grade).toEqual({ correct: 0 });
    expect(jsonl(path.join(out, "errors.jsonl"))).toEqual([
      {
        prompt_id: "2",
        rep: 0,
        failure_class: "rejected",
        detail: expect.any(String),
        attempts: 1,
      },
      { prompt_id: "3", rep: 0, failure_class: "serving", detail: expect.any(String), attempts: 3 },
    ]);
    expect(fs.readdirSync(path.join(out, "traces")).sort()).toEqual(
      rows.map((r) => `${r.prompt_id}_rep0.json`).sort(),
    );
    const trace = JSON.parse(fs.readFileSync(path.join(out, "traces", "1_rep0.json"), "utf-8"));
    expect(trace.map((turn: { role: string }) => turn.role)).toEqual([
      "system",
      "user",
      "assistant",
    ]);
    expect(trace[1].content).toBe("bullet 1");
    expect(JSON.parse(trace[2].content)).toEqual({ scope: USER });

    const recorded = snapshot(out);
    const again = evalRun(p, [answer(USER!)], ["--out", out]);
    expect({ status: again.status, stdout: again.stdout, stderr: again.stderr }).toEqual({
      status: 0,
      stdout: `30 cases × 1 reps (30 already recorded)\n${stdout}`,
      stderr: "",
    });
    expect(again.calls).toEqual([]);
    expect(snapshot(out)).toEqual(recorded);
  }, 30_000);

  test("a stopped run exits 1 without touching the user's stop state, and the same command finishes it", () => {
    const p = project();
    const out = path.join(p.dir, "out");
    const keys = () => jsonl(path.join(out, "results.jsonl")).map((r) => `${r.prompt_id}/${r.rep}`);
    const all = (rep: number) => LABELS.map((_, i) => `${i + 1}/${rep}`);

    const stopped = evalRun(
      p,
      [...Array<FakeScenario>(5).fill(answer(MEMORY!)), { auth: AUTH_LOGGED_OUT }],
      ["--out", out],
    );
    expect({ status: stopped.status, stdout: stopped.stdout, stderr: stopped.stderr }).toEqual({
      status: 1,
      stdout: "30 cases × 1 reps\n",
      stderr: "scope-eval: stopped: claude auth status: not logged in\n",
    });
    expect(keys()).toEqual(all(0).slice(0, 5));
    expect(fs.existsSync(path.join(out, "errors.jsonl"))).toBe(false);
    expect(stopState(p.home)).toBeNull();
    // The calls ran under the run's own home, which is gone.
    expect(stopped.calls.some((c) => c.cwd.startsWith(p.home))).toBe(false);
    expect(fs.existsSync(stopped.calls[0]!.cwd)).toBe(false);

    const resumed = evalRun(p, [answer(MEMORY!)], ["--out", out]);
    expect(resumed.status).toBe(0);
    expect(resumed.stdout).toStartWith("30 cases × 1 reps (5 already recorded)\n");
    expect(resumed.calls.length).toBe(25);
    expect(keys()).toEqual(all(0));

    const second = evalRun(p, [answer(MEMORY!)], ["--out", out, "--reps", "2"]);
    expect(second.status).toBe(0);
    expect(second.stdout).toStartWith(
      "30 cases × 2 reps (30 already recorded)\naccuracy 0.33 (20 of 60)\ncorrect 0.33 ±0.17 (60 rows)\n",
    );
    expect(second.calls.length).toBe(30);
    expect(keys()).toEqual([...all(0), ...all(1)]);
  }, 60_000);

  test("a case that runs past its deadline is a timeout line, and the cases after it still run", () => {
    const p = project();
    const out = path.join(p.dir, "out");
    const run = evalRun(
      p,
      [{ ...answer(MEMORY!), sleepMs: 60_000 }, answer(MEMORY!)],
      ["--out", out, "--deadline", "3"],
    );
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("errors 1 (timeout 1)\n");
    expect(run.stdout).toEndWith("keep FAIL\n");
    expect(jsonl(path.join(out, "errors.jsonl"))).toEqual([
      { prompt_id: "1", rep: 0, failure_class: "timeout", detail: expect.any(String), attempts: 1 },
    ]);
    expect(jsonl(path.join(out, "results.jsonl")).length).toBe(29);
  }, 60_000);

  test("a run whose errors could hide a pass is unjudged", () => {
    const p = project();
    // 26 right and 4 unanswered: 0.87 with the errors counted wrong, 1.00 with them counted right.
    const run = evalRun(
      p,
      [
        ...Array<FakeScenario>(4).fill({ lines: invalidOutputStream() }),
        ...LABELS.slice(4).map(answer),
      ],
      [],
    );
    expect(run.status).toBe(0);
    expect(run.stdout).toContain(
      "accuracy 0.87 (26 of 30)\ncorrect 1.00 ±0.00 (26 rows)\nerrors 4 (rejected 4)\n",
    );
    expect(run.stdout).toEndWith("keep UNJUDGED\n");
  }, 30_000);

  test("a bad flag, set or --out exits 1 with one line and calls no model", () => {
    const p = project();
    const failed = (args: string[], stderr: string, at = p) => {
      const run = evalRun(at, [answer(MEMORY!)], args);
      expect({ args, status: run.status, stdout: run.stdout, stderr: run.stderr }).toEqual({
        args,
        status: 1,
        stdout: "",
        stderr,
      });
      expect(run.calls).toEqual([]);
    };
    // zsh passes an unquoted variable holding a flag and its value as one argument.
    for (const args of [
      ["--sets", "x.jsonl"],
      ["--set other.jsonl"],
      ["--out"],
      ["--reps", "0"],
      ["--reps", "two"],
      ["--deadline", "0"],
      ["stray.jsonl"],
    ]) {
      failed(args, USAGE);
    }
    failed(["--set", "nope.jsonl"], "scope-eval: cannot read nope.jsonl\n");

    const bad = project([SET[0]!, '{"bullet": "x", "scope": "other"}']);
    failed([], "scope-eval: set.jsonl:2: not a labelled bullet\n", bad);
    const short = project(SET.slice(0, 29));
    failed([], "scope-eval: scope-set needs at least 30 lines, set.jsonl has 29\n", short);

    const row = { prompt_id: "1", rep: 0, prompt: "another bullet", tags: [], grade: {} };
    fs.mkdirSync(path.join(p.dir, "other"));
    fs.writeFileSync(path.join(p.dir, "other", "results.jsonl"), `${JSON.stringify(row)}\n`);
    failed(["--out", "other"], "scope-eval: other holds case 1 of another set; use a new --out\n");
    fs.mkdirSync(path.join(p.dir, "cut"));
    fs.writeFileSync(path.join(p.dir, "cut", "errors.jsonl"), '{"prompt_id": "1", "re');
    failed(["--out", "cut"], "scope-eval: cut/errors.jsonl:1: not a JSON line\n");
  }, 30_000);
});
