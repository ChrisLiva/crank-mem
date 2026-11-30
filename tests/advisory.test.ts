import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  graphProject,
  holdCodeDb,
  makeCrankHome,
  plantCodeDb,
  runHook,
  tempDir,
} from "./helpers.ts";
import {
  claudePostRead,
  claudePreEdit,
  claudePostWrite,
  claudeSessionEnd,
  claudeSessionStart,
  claudeStop,
  claudeSubagentStart,
} from "./fixtures/payloads.ts";
import { usageLines } from "./fixtures/usage-lines.ts";

const HOOKS: Array<[string, (bare: string) => Record<string, unknown>]> = [
  ["session-start", (bare) => claudeSessionStart(bare)],
  ["subagent-start", (bare) => claudeSubagentStart(bare)],
  ["post-write", (bare) => claudePostWrite(bare, "a.ts")],
  ["pre-edit", (bare) => claudePreEdit(bare, "a.ts", "a", "b")],
  ["post-read", (bare) => claudePostRead(bare, "a.ts", path.join(bare, "t.jsonl"))],
  ["stop", (bare) => claudeStop(bare)],
  ["session-end", (bare) => claudeSessionEnd(bare, path.join(bare, "t.jsonl"))],
];

describe.each(HOOKS)("%s hook stays advisory", (hook, payload) => {
  test.each([
    ["garbage stdin", () => "]]garbage"],
    ["empty stdin", () => ""],
    ["a cwd outside any project", (bare: string) => JSON.stringify(payload(bare))],
  ])("%s: exit 0, no output, no spool", (_name, stdin) => {
    const bare = tempDir("crank-bare-");
    const home = makeCrankHome();
    const run = runHook(`src/hooks/${hook}.ts`, stdin(bare), bare, { CRANK_HOME: home });
    expect(run.status).toBe(0);
    expect(run.stdout).toBe("");
    expect(run.stderr).toBe("");
    expect(fs.existsSync(path.join(home, "spool"))).toBe(false);
  });
});

describe("pre-edit stays silent", () => {
  const CALLER = 'import { target } from "./target";\nexport function use() {\n  target();\n}\n';
  const BIG = "// pad\n".repeat(40_000) + "export function big() {\n  return 1;\n}\n";

  function project(): string {
    return graphProject({
      "src/target.ts": "export function target() {\n  return 1;\n}\n",
      "src/use.ts": CALLER,
      "src/big.ts": BIG,
      ".env": "TOKEN=secret\n",
    });
  }

  function push(root: string, file: string, old: string) {
    const payload = claudePreEdit(root, path.join(root, file), old, "x", {
      sessionId: "session-2",
    });
    const started = Date.now();
    const run = runHook("src/hooks/pre-edit.ts", JSON.stringify(payload), root, {
      CRANK_HOME: makeCrankHome(),
    });
    return { run, ms: Date.now() - started };
  }

  const silent = (run: { status: number; stdout: string; stderr: string }) =>
    expect([run.status, run.stdout, run.stderr]).toEqual([0, "", ""]);

  test("the project pushes before it is broken", () => {
    const root = project();
    expect(push(root, "src/target.ts", "return 1;").run.stdout).toContain('"PreToolUse"');
  });

  test.each([
    ["a new file", "src/new.ts", "x"],
    ["a sensitive file", ".env", "TOKEN"],
  ])("%s", (_name, file, old) => {
    silent(push(project(), file, old).run);
  });

  test("a file over 256 KiB", () => {
    const root = project();
    silent(push(root, "src/big.ts", "return 1;").run);
    expect(usageLines(root).findLast((l) => l.channel === "edit-push")).toMatchObject({
      path: "src/big.ts",
      skip: "unparseable",
    });
  });

  test("a missing code.db, or one at a newer version", () => {
    const root = project();
    const crank = path.join(root, ".crank");
    for (const name of ["code.db", "code.db-wal", "code.db-shm"])
      fs.rmSync(path.join(crank, name), { force: true });
    silent(push(root, "src/target.ts", "return 1;").run);
    plantCodeDb(root, "newer");
    silent(push(root, "src/target.ts", "return 1;").run);
  });

  test("a code.db nobody may read", () => {
    const root = project();
    const files = ["code.db", "code.db-wal", "code.db-shm"]
      .map((name) => path.join(root, ".crank", name))
      .filter((file) => fs.existsSync(file));
    try {
      for (const file of files) fs.chmodSync(file, 0o000);
      silent(push(root, "src/target.ts", "return 1;").run);
    } finally {
      for (const file of files) fs.chmodSync(file, 0o644);
    }
  });

  test("a code.db held busy for readers waits 200 ms, not the default second", () => {
    const root = project();
    const unheld = push(root, "src/target.ts", "return 1;");
    const release = holdCodeDb(root, { exclusive: true });
    try {
      const held = push(root, "src/target.ts", "return 1;");
      silent(held.run);
      expect(held.ms - unheld.ms).toBeLessThan(800);
    } finally {
      release();
    }
  });
});
