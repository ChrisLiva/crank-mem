import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  childEnv,
  plantVector,
  REPO_ROOT,
  seedMemory,
  seedSessionText,
  tempDir,
} from "./helpers.ts";
import { TEXT_LINES } from "../src/cli/recall-search.ts";
import { initedCopy, makeModelHome } from "./release-fixtures.ts";
import { workspace } from "./workspace.ts";

const SCRIPT = path.join(REPO_ROOT, "scripts/text-search-eval.ts");
const DEFAULT_SET = path.join(".crank", "eval", "text-search-set.jsonl");

function evalRun(cwd: string, args: string[], env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd,
    env: childEnv(env),
    encoding: "utf-8",
  });
}

/** Every path under `root`, each file's bytes, so a run that writes, adds or removes a file changes it. */
function snapshot(root: string): Record<string, Buffer | null> {
  return Object.fromEntries(
    fs
      .readdirSync(root, { recursive: true })
      .map(String)
      .sort()
      .map((name) => {
        const file = path.join(root, name);
        return [name, fs.statSync(file).isFile() ? fs.readFileSync(file) : null];
      }),
  );
}

type Case = {
  id: string;
  query: string;
  session: string;
  quote: string;
  tags: string[];
  project?: string;
};

function writeSet(file: string, cases: Case[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${cases.map((c) => JSON.stringify(c)).join("\n")}\n`);
}

/** A word no other session holds, so a query of it finds its session alone. */
const unique = (i: number) =>
  `quill${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}`;

/** A session whose one passage holds `unique(i)`. */
const own = (i: number) => ({
  id: `own${i}`,
  text: `[USER]\nask about ${unique(i)} please\n\n[ASSISTANT]\nanswer ${i}`,
});
const ownCase = (i: number, tag: string): Case => ({
  id: `own${i}`,
  query: unique(i),
  session: `own${i}`,
  quote: `ask about ${unique(i)} please`,
  tags: [tag],
});

/** One session more than a search shows, each holding `ledger` more often than the gold session `buried`, which holds it once, so the shown lines never reach it. */
const DECOYS = Array.from({ length: TEXT_LINES + 1 }, (_, i) => i + 1).map((n) => ({
  id: `decoy${n}`,
  text: `[USER]\nledger ledger ledger ledger ledger ledger ${n}`,
}));
const BURIED = {
  id: "buried",
  text: `[USER]\nthe ledger is named once in this longer text, which goes on about quite other matters for a while ${"filler words ".repeat(20)}`,
};
const missCase = (n: number, tag: string): Case => ({
  id: `miss${n}`,
  query: "ledger",
  session: "buried",
  quote: "the ledger is named once",
  tags: [tag],
});

/** `kept` 10 of 12 hit, `lost` 15 of 20: 25 hits show one line each, 7 misses show `TEXT_LINES` decoys each. */
function scoredSet(): { root: string; cases: Case[] } {
  const root = initedCopy();
  seedMemory(root, [{ title: "anchor", narrative: "plain" }]);
  seedSessionText(root, [...Array.from({ length: 25 }, (_, i) => own(i)), ...DECOYS, BURIED]);
  const cases = [
    ...Array.from({ length: 10 }, (_, i) => ownCase(i, "kept")),
    ...Array.from({ length: 2 }, (_, n) => missCase(n, "kept")),
    ...Array.from({ length: 15 }, (_, i) => ownCase(10 + i, "lost")),
    ...Array.from({ length: 5 }, (_, n) => missCase(2 + n, "lost")),
  ];
  writeSet(path.join(root, DEFAULT_SET), cases);
  return { root, cases };
}

/** The `lines wrong` line when `misses` cases each show `TEXT_LINES` decoys and `hits` cases each show their one gold line. */
const linesWrong = (misses: number, hits: number) => {
  const wrong = misses * TEXT_LINES;
  return `lines wrong ${(wrong / (wrong + hits)).toFixed(2)} (${wrong} of ${wrong + hits})\n`;
};

/** The timing line varies run to run; every other line is fixed. */
const unTimed = (stdout: string) => stdout.replace(/^ms p95 \d+$/m, "ms p95 N");

describe("text-search-eval", () => {
  test("scores a labelled set as computed by hand and writes nothing without --out", () => {
    const { root, cases } = scoredSet();
    const before = snapshot(root);
    const expected =
      `${cases.length} cases × 1 reps\n` +
      "mode keyword\n" +
      "kept hit 0.83 (10 of 12) session 0.83\n" +
      "lost hit 0.75 (15 of 20) session 0.75\n" +
      linesWrong(7, 25) +
      "ms p95 N\n" +
      "keep PASS\n";
    for (const args of [[], ["--root", root, "--set", path.join(root, DEFAULT_SET)]]) {
      const run = evalRun(root, args);
      expect({ status: run.status, stdout: unTimed(run.stdout), stderr: run.stderr }).toEqual({
        status: 0,
        stdout: expected,
        stderr: "",
      });
    }
    expect(snapshot(root)).toEqual(before);
  });

  test("a quote the stored text does not hold is an error line, and errors that could hide a pass leave keep unjudged", () => {
    const root = initedCopy();
    seedMemory(root, [{ title: "anchor", narrative: "plain" }]);
    seedSessionText(root, [...Array.from({ length: 9 }, (_, i) => own(i)), ...DECOYS, BURIED]);
    const cases: Case[] = [
      ...Array.from({ length: 9 }, (_, i) => ownCase(i, "lost")),
      ...Array.from({ length: 19 }, (_, n) => missCase(n, "lost")),
      ...[0, 1].map((n) => ({ ...missCase(100 + n, "lost"), quote: "a sentence nobody said" })),
    ];
    writeSet(path.join(root, "set.jsonl"), cases);
    const run = evalRun(root, ["--root", root, "--set", path.join(root, "set.jsonl")]);
    expect(run.status).toBe(0);
    expect(run.stderr).toContain("case miss100 rep 0: harness: quote not in the stored text");
    expect(unTimed(run.stdout)).toBe(
      "30 cases × 1 reps\n" +
        "mode keyword\n" +
        "lost hit 0.32 (9 of 28) session 0.32\n" +
        linesWrong(19, 9) +
        "ms p95 N\n" +
        "keep UNJUDGED\n" +
        "hit 0.32 ±0.18 (28 rows)\n" +
        "errors 2 (harness 2)\n",
    );
  });

  test("a case whose answer is in a linked project's text is found through the link", () => {
    const ws = workspace();
    seedMemory(ws.H, [{ title: "anchor", narrative: "plain" }], { links: ["storefront"] });
    seedSessionText(ws.H, [{ id: "home", text: "[USER]\nnothing about the question here" }]);
    seedSessionText(
      ws.storefront,
      Array.from({ length: 30 }, (_, i) => own(i)),
    );
    const linked = tempDir("crank-linked-");
    fs.cpSync(path.join(ws.storefront, ".crank"), path.join(linked, "storefront", ".crank"), {
      recursive: true,
    });
    const cases = Array.from({ length: 30 }, (_, i) => ({
      ...ownCase(i, "lost"),
      project: "storefront",
    }));
    const set = path.join(ws.H, "set.jsonl");
    writeSet(set, cases);
    const found = evalRun(ws.H, ["--root", ws.H, "--set", set, "--linked", linked]);
    expect(found.status).toBe(0);
    expect(unTimed(found.stdout)).toContain("lost hit 1.00 (30 of 30) session 1.00\n");

    const alone = evalRun(ws.H, ["--root", ws.H, "--set", set]);
    expect(alone.stderr).toContain("case own0 rep 0: harness:");
    expect(alone.stdout).toContain("errors 30 (harness 30)\n");
  });

  test("a linked project's weaker passage does not take a line from the project's own stronger ones", () => {
    const ws = workspace();
    seedMemory(ws.H, [{ title: "anchor", narrative: "plain" }], { links: ["storefront"] });
    const gold = { id: "gold", text: "[USER]\nledger ledger is what this short session is about" };
    seedSessionText(ws.H, [
      ...Array.from({ length: 20 }, (_, i) => own(i)),
      ...DECOYS.slice(0, TEXT_LINES - 1),
      gold,
    ]);
    seedSessionText(ws.storefront, [BURIED]);
    const linked = tempDir("crank-linked-");
    fs.cpSync(path.join(ws.storefront, ".crank"), path.join(linked, "storefront", ".crank"), {
      recursive: true,
    });
    const cases = Array.from({ length: 30 }, (_, n) => ({
      ...missCase(n, "lost"),
      session: "gold",
      quote: "ledger ledger is what this short session is about",
    }));
    const set = path.join(ws.H, "set.jsonl");
    writeSet(set, cases);
    const run = evalRun(ws.H, ["--root", ws.H, "--set", set, "--linked", linked]);
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("lost hit 1.00 (30 of 30) session 1.00\n");
  });

  test("with --out, each case is a row with its trace, and a rerun adds none", () => {
    const { root, cases } = scoredSet();
    const out = path.join(root, "runs", "baseline");
    const first = evalRun(root, ["--out", out]);
    expect(first.status).toBe(0);
    const rows = fs
      .readFileSync(path.join(out, "results.jsonl"), "utf-8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    expect(rows).toHaveLength(cases.length);
    expect(rows[0]).toEqual({
      prompt_id: "own0",
      rep: 0,
      prompt: unique(0),
      tags: ["kept"],
      grade: { hit: 1, session: 1, rank: 1, ms: expect.any(Number) },
      meta: { project: "", hybrid: false, shown: ["#t1"], gold: ["#t1"] },
      latency_s: expect.any(Number),
    });
    const miss = rows.find((row) => row.prompt_id === "miss0");
    expect(miss.grade).toEqual({ hit: 0, session: 0, rank: 0, ms: expect.any(Number) });
    expect(miss.meta.shown).toHaveLength(TEXT_LINES);
    const trace = JSON.parse(fs.readFileSync(path.join(out, "traces", "own0_rep0.json"), "utf-8"));
    expect(trace.map((turn: { role: string; name?: string }) => [turn.role, turn.name])).toEqual([
      ["user", undefined],
      ["assistant", "keyword"],
    ]);
    expect(trace[0].content).toBe(unique(0));
    expect(trace[1].content).toContain(`${unique(0)}`);

    const recorded = snapshot(out);
    const again = evalRun(root, ["--out", out]);
    expect(again.stdout).toStartWith(
      `${cases.length} cases × 1 reps (${cases.length} already recorded)\n`,
    );
    expect(again.stdout).toContain(`hit 0.78 ±0.15 (${cases.length} rows)\n`);
    expect(snapshot(out)).toEqual(recorded);
  });

  test("with --vectors, the hybrid arm scores a passage that shares no word with its query, and a rerun embeds nothing", () => {
    const home = makeModelHome();
    const root = initedCopy();
    const [anchor] = seedMemory(root, [{ title: "anchor", narrative: "plain" }]);
    plantVector(root, anchor!);
    seedSessionText(root, [
      { id: "cat", text: "[USER]\nthe cat sat on the warm mat and purred softly" },
      { id: "rocket", text: "[USER]\nthe rocket engine burned liquid oxygen at launch" },
      { id: "tax", text: "[USER]\nfiling the annual income tax return before the deadline" },
      { id: "volcano", text: "[USER]\nmolten lava erupted from the volcano crater overnight" },
    ]);
    const cases = Array.from({ length: 30 }, (_, i) => ({
      id: `kitten${i}`,
      query: "kitten",
      session: "cat",
      quote: "the cat sat on the warm mat",
      tags: ["lost"],
    }));
    writeSet(path.join(root, DEFAULT_SET), cases);
    const cache = path.join(tempDir("crank-vectors-"), "vectors.db");
    const first = evalRun(root, ["--vectors", cache], { CRANK_HOME: home });
    expect(first.status).toBe(0);
    expect(unTimed(first.stdout.replace(/^ms\+v p95 \d+$/m, "ms+v p95 N"))).toBe(
      "30 cases × 1 reps\n" +
        "mode hybrid\n" +
        "lost hit 0.00 (0 of 30) session 0.00\n" +
        "lost hit+v 1.00 (30 of 30) session+v 1.00\n" +
        "lines wrong 0.00 (0 of 0)\n" +
        "ms p95 N\n" +
        "ms+v p95 N\n" +
        "vectors KEEP\n" +
        "keep PASS\n",
    );
    const cached = fs.readFileSync(cache);
    const again = evalRun(root, ["--vectors", cache], { CRANK_HOME: home });
    expect(again.status).toBe(0);
    expect(fs.readFileSync(cache).equals(cached)).toBe(true);
  }, 60_000);

  test("a bad flag, a bad line, a short set or a missing root exits 1 with one line", () => {
    const { root } = scoredSet();
    const set = path.join(root, "bad.jsonl");
    const failed = (args: string[], stderr: string, cwd = root) => {
      const run = evalRun(cwd, args);
      expect({ status: run.status, stdout: run.stdout }).toEqual({ status: 1, stdout: "" });
      expect(run.stderr.trim().split("\n")).toEqual([stderr]);
    };
    const usage =
      "text-search-eval: usage: text-search-eval.ts [--root <dir>] [--linked <dir>] [--set <file>] [--vectors <file>] [--out <dir>]";
    failed(["--bogus", "x"], usage);
    failed(["--set"], usage);
    failed(["--set x.jsonl"], usage);
    failed(["stray"], usage);

    const good = {
      id: "a",
      query: "q",
      session: "s",
      quote: "x",
      tags: ["lost"],
    };
    for (const bad of [
      "not json",
      "[1]",
      JSON.stringify({ ...good, id: "has space" }),
      JSON.stringify({ ...good, id: 1 }),
      JSON.stringify({ ...good, query: " " }),
      JSON.stringify({ ...good, session: "" }),
      JSON.stringify({ ...good, quote: undefined }),
      JSON.stringify({ ...good, tags: [] }),
      JSON.stringify({ ...good, tags: "lost" }),
      JSON.stringify({ ...good, tags: [1] }),
      JSON.stringify({ ...good, project: 4 }),
    ]) {
      fs.writeFileSync(set, `\n${bad}\n`);
      failed(["--set", set], `text-search-eval: ${set}:2: not a case`);
    }
    writeSet(set, [good]);
    failed(["--set", set], `text-search-eval: the set needs at least 30 cases, ${set} has 1`);
    fs.writeFileSync(set, "");
    failed(["--set", set], `text-search-eval: the set needs at least 30 cases, ${set} has 0`);
    failed(
      ["--set", path.join(root, "nope.jsonl")],
      `text-search-eval: cannot read ${path.join(root, "nope.jsonl")}`,
    );
    failed(["--set", root], `text-search-eval: cannot read ${root}`);
    failed(
      ["--linked", path.join(root, "nope")],
      `text-search-eval: cannot read ${path.join(root, "nope")}`,
    );

    const bare = tempDir("crank-noproj-");
    failed([], "crank-mem: not initialized here — run `crank-mem init` first.", bare);
    failed(["--root", bare], `text-search-eval: ${bare} is not an installed project`, bare);
    failed(
      ["--root", path.join(bare, "gone")],
      `text-search-eval: ${path.join(bare, "gone")} is not an installed project`,
      bare,
    );
  });
});
