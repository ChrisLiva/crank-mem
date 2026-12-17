import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { readCodeDb } from "../src/hooks/lib/code-db.ts";
import { readStore } from "../src/hooks/lib/memory.ts";
import type { Bullet } from "../src/hooks/lib/bullet-store.ts";
import { briefPush, bulletPush, isFailedCheck, outputPaths } from "../src/hooks/lib/push-select.ts";
import { buildGraph, childEnv, REPO_ROOT, seedBullets, seedMemory, tempDir } from "./helpers.ts";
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

describe("bulletPush", () => {
  const bullet = (id: number, text: string): Bullet => ({
    id,
    kind: "memory",
    text,
    checkedDate: "2026-01-02",
    checkedSha: null,
    proposalId: null,
    createdAtMs: id * 1000,
    archived: null,
  });
  const none = new Set<number>();

  test("matches the exact path only, and leaves out a bullet already shown", () => {
    const bullets = [
      bullet(1, "Keep `src/a.ts` fast"),
      bullet(2, "Keep `src/a.tsx` fast"),
      bullet(3, "Keep `src/a.ts` small"),
    ];
    const push = bulletPush(bullets, "src/a.ts", none);
    expect(push?.bullets).toEqual([3, 1]);
    expect(bulletPush(bullets, "src/a.ts", new Set([3]))?.bullets).toEqual([1]);
    expect(bulletPush(bullets, "src/other.ts", none)).toBeNull();
  });

  test("pushes the newest three, newest first, with bullet handles and no observation ids", () => {
    const bullets = [1, 2, 3, 4].map((id) =>
      bullet(id, `Rule ${id} cites \`src/a.ts\` and \`src/b.ts\``),
    );
    const push = bulletPush(bullets, "src/a.ts", none)!;
    expect(push.bullets).toEqual([4, 3, 2]);
    expect(push.ids).toEqual([]);
    expect(push.files).toEqual(["src/b.ts"]);
    const lines = push.text.split("\n");
    expect(lines[0]).toContain("crank-mem get #b<id>");
    expect(lines.slice(1).map((l) => l.slice(0, 6))).toEqual(["- #b4 ", "- #b3 ", "- #b2 "]);
  });

  test("keeps the text within 1,024 bytes and gives nothing when not even one bullet fits", () => {
    const cite = "`src/a.ts` ";
    const bullets = [1, 2, 3].map((id) => bullet(id, cite + "x".repeat(400)));
    const push = bulletPush(bullets, "src/a.ts", none)!;
    expect(Buffer.byteLength(push.text)).toBeLessThanOrEqual(1024);
    expect(push.bullets).toEqual([3, 2]);
    expect(bulletPush([bullet(9, cite + "x".repeat(1100))], "src/a.ts", none)).toBeNull();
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

  /** A replay of a main agent that reads src/b.ts then src/c.ts, with the target bullet newest, which session start shows, or oldest behind seven fillers, which it hides. */
  function bulletReplay(targetNewest: boolean): string[] {
    const root = initedCopy(FILES);
    buildGraph(root);
    seedMemory(root, [{ title: "anchor", narrative: "plain" }]);
    const target = { kind: "memory" as const, text: "Keep `src/b.ts` and `src/c.ts` in step" };
    const fillers = Array.from({ length: 7 }, (_, i) => ({
      kind: "memory" as const,
      text: `filler ${i}`,
    }));
    // A later seedBullets call stores its bullets as older than the first call's.
    if (targetNewest) {
      seedBullets(root, [target]);
      seedBullets(root, fillers);
    } else {
      seedBullets(root, fillers);
      seedBullets(root, [target]);
    }
    const dir = tempDir("push-replay-");
    const t = Date.now() + 60_000;
    const lines = [
      rec(t, { type: "user", cwd: root, message: { content: "look at the b and c modules" } }),
      ...call(
        t + 10,
        "u1",
        "Read",
        { file_path: path.join(root, "src/b.ts") },
        "export const b = 1;",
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
    const run = replay(root, dir);
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    return run.stdout.split("\n");
  }

  test("a bullet hidden at session start fires on a read of a file it cites and is scored by the file the agent reads next", () => {
    const out = bulletReplay(false);
    expect(out).toContain("bullet triggers 2 fires 1 sessions 1 per100calls 50.00");
    expect(out.find((l) => l.startsWith("bullet ahead "))).toStartWith("bullet ahead hit 1.00 ");
  });

  test("a bullet session start showed in full does not fire", () => {
    const out = bulletReplay(true);
    expect(out).toContain("bullet triggers 2 fires 0 sessions 0 per100calls 0.00");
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
