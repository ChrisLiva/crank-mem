import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { readCodeDb } from "../src/hooks/lib/code-db.ts";
import { readStore } from "../src/hooks/lib/memory.ts";
import { briefPush, isFailedCheck, outputPaths } from "../src/hooks/lib/push-select.ts";
import { buildGraph, childEnv, REPO_ROOT, seedMemory, tempDir } from "./helpers.ts";
import { initedCopy } from "./release-fixtures.ts";

const SCRIPT = path.join(REPO_ROOT, "scripts/push-replay.ts");
const FILES = {
  "src/a.ts": 'import { b } from "./b";\nexport const a = b;\n',
  "src/b.ts": "export const b = 1;\n",
  "src/c.ts": "export const c = 2;\n",
};

describe("isFailedCheck", () => {
  test("a check command that failed by exit or by its output is a failed check; anything else is not", () => {
    const table: Array<[string, string, boolean, boolean]> = [
      ["bun test tests/a.test.ts", "", true, true],
      ["bun test 2>&1 | tail -20", " 3 pass\n 2 fail\n", false, true],
      ["bun test 2>&1 | tail -20", " 3 pass\n 0 fail\n", false, false],
      ["bunx tsc --noEmit", "src/a.ts(3,1): error TS2304: Cannot find name", false, true],
      ["bun run typecheck", "", true, true],
      ["grep -n foo src/a.ts", "", true, false],
      ["cat missing.ts", "No such file", true, false],
    ];
    for (const [command, output, nonZero, failed] of table) {
      expect([command, output, isFailedCheck(command, output, nonZero)]).toEqual([
        command,
        output,
        failed,
      ]);
    }
  });
});

describe("outputPaths", () => {
  test("names each path with a directory once, in order, with or without a line number", () => {
    const output = [
      "tests/a.test.ts:",
      "(fail) a > b [2.00ms]",
      "      at <anonymous> (/repo/src/b.ts:12:5)",
      "src/a.ts(3,1): error TS2304",
      "error: expected 2 at src/b.ts:14",
      "see README.md and v1.2.3",
    ].join("\n");
    expect(outputPaths(output)).toEqual(["tests/a.test.ts", "/repo/src/b.ts", "src/b.ts"]);
  });
});

describe("briefPush", () => {
  test("shows the history of the code files a prompt names and leaves out its prose files", async () => {
    const root = initedCopy({ ...FILES, "README.md": "# r\n" });
    buildGraph(root);
    seedMemory(root, [
      { title: "readme history", narrative: "plain", filesModified: ["README.md"] },
      { title: "b history", narrative: "plain", filesModified: ["src/b.ts"] },
    ]);

    const read = await readStore(root, (m) =>
      readCodeDb(root, (db) =>
        db === null ? null : briefPush(m, db, "Read README.md, then change src/b.ts", null),
      ),
    );

    if (read.status !== "open") throw new Error(`store ${read.status}`);
    expect(read.value?.files).toEqual(["src/b.ts"]);
    expect(read.value?.text).toContain("b history");
    expect(read.value?.text).not.toContain("readme history");
  });
});

/** One JSONL transcript record. */
const rec = (ts: number, body: Record<string, unknown>) =>
  JSON.stringify({ timestamp: new Date(ts).toISOString(), ...body });

function call(
  ts: number,
  id: string,
  name: string,
  input: Record<string, unknown>,
  output: string,
  failed = false,
) {
  return [
    rec(ts, {
      type: "assistant",
      message: { content: [{ type: "tool_use", id, name, input }] },
    }),
    rec(ts + 1, {
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: id, content: output, is_error: failed }],
      },
    }),
  ];
}

function replay(root: string, transcripts: string, extra: string[] = []) {
  return spawnSync(
    process.execPath,
    [SCRIPT, "--root", root, "--transcripts", transcripts, ...extra],
    { cwd: root, env: childEnv(), encoding: "utf-8" },
  );
}

describe("push-replay", () => {
  test("fires the failure push on a failed test run and scores it by the files the agent goes to next", () => {
    const root = initedCopy(FILES);
    buildGraph(root);
    seedMemory(root, [
      {
        title: "b breaks c",
        narrative: "plain",
        type: "bugfix",
        filesModified: ["src/b.ts", "src/c.ts"],
      },
    ]);
    // Newer rows fill session start's recent list, so the bugfix reaches the agent only by the push.
    seedMemory(
      root,
      Array.from({ length: 10 }, (_, i) => ({ title: `filler ${i}`, narrative: "plain" })),
    );
    const dir = tempDir("push-replay-");
    const t = Date.now() + 60_000;
    const lines = [
      rec(t, {
        type: "user",
        cwd: root,
        message: { content: "fix the failing test in the b module" },
      }),
      ...call(
        t + 10,
        "u1",
        "Bash",
        { command: "bun test" },
        "Exit code 1\n(fail) b\n  at src/b.ts:1:1",
        true,
      ),
      ...call(
        t + 20,
        "u2",
        "Read",
        { file_path: path.join(root, "src/c.ts") },
        "export const c = 2;",
      ),
    ];
    fs.writeFileSync(path.join(dir, "s1.jsonl"), `${lines.join("\n")}\n`);
    const before = fs.readdirSync(path.join(root, ".crank")).sort();

    const run = replay(root, dir);

    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    const out = run.stdout.split("\n");
    expect(out[0]).toBe(
      "replayed 1 sessions, 1 agents, 2 calls, " +
        `${new Date(t).toISOString().slice(0, 10)} to ${new Date(t).toISOString().slice(0, 10)}`,
    );
    expect(out).toContain("failure triggers 1 fires 1 sessions 1 per100calls 50.00");
    expect(out.find((l) => l.startsWith("failure ahead "))).toStartWith(
      "failure ahead hit 1.00 precision 1.00 ",
    );
    expect(out).toContain("failure keep FAIL");
    expect(fs.readdirSync(path.join(root, ".crank")).sort()).toEqual(before);
  });

  test("a row written after the trigger never reaches its push", () => {
    const root = initedCopy(FILES);
    buildGraph(root);
    const dir = tempDir("push-replay-");
    const t = Date.now() - 60_000;
    const lines = call(
      t,
      "u1",
      "Bash",
      { command: "bun test" },
      "Exit code 1\n  at src/b.ts:1:1",
      true,
    );
    fs.writeFileSync(path.join(dir, "s1.jsonl"), `${lines.join("\n")}\n`);
    seedMemory(root, [{ title: "later", narrative: "plain", filesModified: ["src/b.ts"] }]);

    const run = replay(root, dir);

    expect(run.status).toBe(0);
    expect(run.stdout.split("\n")).toContain(
      "failure triggers 1 fires 0 sessions 0 per100calls 0.00",
    );
  });

  test("a flag it does not know, a flag without its value or a bare argument prints usage and replays nothing", () => {
    const root = initedCopy(FILES);
    const dir = tempDir("push-replay-");
    // zsh passes an unquoted variable holding a flag and its value as one argument.
    for (const extra of [["--sinse", "2026-01-01"], ["--since 2026-01-01"], ["--window"], ["x"]]) {
      const run = replay(root, dir, extra);
      expect({ extra, status: run.status, stdout: run.stdout }).toEqual({
        extra,
        status: 1,
        stdout: "",
      });
      expect(run.stderr).toStartWith("push-replay: usage: ");
    }
  });
});
