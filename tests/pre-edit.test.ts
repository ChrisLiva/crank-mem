import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  buildGraph,
  graphProject,
  hookContext,
  makeCrankHome,
  runHook,
  setMtime,
  writeFiles,
  type HookRun,
} from "./helpers.ts";
import { claudePreEdit } from "./fixtures/payloads.ts";
import { usageLines } from "./fixtures/usage-lines.ts";
import { workspace } from "./workspace.ts";

const HOOK = "src/hooks/pre-edit.ts";
/** A session whose symbols `target`, `core` and `price` land in the shown arm. */
const SHOWN = "session-2";

function edit(
  root: string,
  home: string,
  file: string,
  old: string,
  opts: { sessionId?: string; replaceAll?: boolean; cwd?: string } = {},
): HookRun {
  const abs = path.isAbsolute(file) ? file : path.join(root, file);
  const payload = claudePreEdit(opts.cwd ?? root, abs, old, "replaced", {
    sessionId: opts.sessionId ?? SHOWN,
    replaceAll: opts.replaceAll,
  });
  return runHook(HOOK, JSON.stringify(payload), opts.cwd ?? root, { CRANK_HOME: home });
}

/** The edit-push usage lines of a project, oldest first. */
function pushes(root: string): Array<Record<string, any>> {
  return usageLines(root).filter((l) => l.channel === "edit-push");
}

/** `n` calls to `fn` from one exported function. */
function user(from: string, fn: string, n: number, name: string): string {
  return `import { ${fn} } from "${from}";\nexport function ${name}() {\n${`  ${fn}();\n`.repeat(n)}}\n`;
}

const TARGET =
  "export function target(): number {\n  return 1;\n}\nexport function uncalled(): number {\n  return 2;\n}\n";

let shared: string | undefined;
/** One graphed project every test below reads; the hook never changes a file. */
function fixture(): string {
  shared ??= graphProject({
    "src/target.ts": TARGET,
    "src/a.ts": user("./target", "target", 4, "useA"),
    "src/b.ts": user("./target", "target", 2, "useB"),
    "src/c.ts": user("./target", "target", 1, "useC"),
    "tests/t1.test.ts": user("../src/target", "target", 3, "check1"),
    "tests/t2.test.ts": user("../src/target", "target", 2, "check2"),
    "tests/t3.test.ts": user("../src/target", "target", 2, "check3"),
    "tests/t4.test.ts": user("../src/target", "target", 1, "check4"),
    "tests/t5.test.ts": user("../src/target", "target", 1, "check5"),
    "tests/t6.test.ts": user("../src/target", "target", 1, "check6"),
    "src/misc.ts": "// note\nexport function misc() {\n  return 1;\n}\n",
    "notes.md": "# Notes\n",
  });
  return shared;
}

const FULL = [
  "Editing target (src/target.ts): 7 calls in 3 other files, 10 in 6 test files.",
  "Callers:",
  "- src/a.ts:3 useA",
  "- src/a.ts:4 useA",
  "- src/a.ts:5 useA",
  "- src/a.ts:6 useA",
  "- src/b.ts:3 useB",
  "+2 more calls (crank-mem callers target)",
  "Tests:",
  "- tests/t1.test.ts (3 calls)",
  "- tests/t2.test.ts (2 calls)",
  "- tests/t3.test.ts (2 calls)",
  "- tests/t4.test.ts (1 call)",
  "- tests/t5.test.ts (1 call)",
  "+1 more files",
].join("\n");

const FULL_FILES = [
  "src/a.ts",
  "src/b.ts",
  "tests/t1.test.ts",
  "tests/t2.test.ts",
  "tests/t3.test.ts",
  "tests/t4.test.ts",
  "tests/t5.test.ts",
];

describe("pre-edit push", () => {
  test("an Edit inside a function shows its callers and tests once, and records the edit", () => {
    const root = fixture();
    const home = makeCrankHome();
    const before = pushes(root).length;

    const first = edit(root, home, "src/target.ts", "return 1;");
    expect(first.stderr).toBe("");
    expect(hookContext(first, "PreToolUse")).toBe(FULL);
    const line = pushes(root).at(-1)!;
    expect(pushes(root)).toHaveLength(before + 1);
    expect(line).toMatchObject({
      agent: "claude",
      session: SHOWN,
      path: "src/target.ts",
      skip: null,
      symbols: [{ name: "target", arm: "shown", files: FULL_FILES, skip: null }],
    });

    const again = edit(root, home, "src/target.ts", "return 1;");
    expect([again.status, again.stdout, again.stderr]).toEqual([0, "", ""]);
    expect(pushes(root).at(-1)).toMatchObject({
      skip: null,
      symbols: [{ name: "target", arm: null, files: [], skip: "seen" }],
    });

    const uncalled = edit(root, home, "src/target.ts", "return 2;");
    expect([uncalled.status, uncalled.stdout, uncalled.stderr]).toEqual([0, "", ""]);
    expect(pushes(root).at(-1)).toMatchObject({
      symbols: [{ name: "uncalled", arm: null, files: [], skip: "no-callers" }],
    });
  }, 30_000);

  test("half the symbols stay silent, and a session treats a symbol the same way each time", () => {
    const root = fixture();
    const ids = Array.from({ length: 16 }, (_, i) => `session-${i}`);
    const arms = new Map<string, string>();
    for (const id of ids) {
      const run = edit(root, makeCrankHome(), "src/target.ts", "return 1;", { sessionId: id });
      const symbol = pushes(root).at(-1)!.symbols[0];
      expect(symbol.files).toEqual(FULL_FILES);
      if (symbol.arm === "shown") expect(hookContext(run, "PreToolUse")).toBe(FULL);
      else {
        expect(symbol.arm).toBe("silent");
        expect([run.status, run.stdout, run.stderr]).toEqual([0, "", ""]);
      }
      arms.set(id, symbol.arm);
    }
    expect(new Set(arms.values())).toEqual(new Set(["shown", "silent"]));
    for (const id of [ids[0]!, ids[2]!]) {
      edit(root, makeCrankHome(), "src/target.ts", "return 1;", { sessionId: id });
      expect(pushes(root).at(-1)!.symbols[0].arm).toBe(arms.get(id));
    }
  }, 60_000);

  test("an edit outside every symbol, behind its parse, or with text the file lacks prints nothing and says why", () => {
    const root = fixture();
    const skipOf = (file: string, old: string): string | null => {
      const run = edit(root, makeCrankHome(), file, old);
      expect([run.status, run.stdout, run.stderr]).toEqual([0, "", ""]);
      const line = pushes(root).at(-1)!;
      expect(line.path).toBe(file);
      expect(line.symbols).toEqual([]);
      return line.skip;
    };
    expect(skipOf("src/misc.ts", "// note")).toBe("outside-symbol");
    expect(skipOf("src/misc.ts", "absent text")).toBe("no-old-text");
    expect(skipOf("src/misc.ts", "")).toBe("no-old-text");
    expect(skipOf("notes.md", "# Notes")).toBe("unparseable");

    const file = path.join(root, "src/misc.ts");
    const stamp = fs.statSync(file).mtimeMs;
    setMtime(file, stamp + 5000);
    try {
      expect(skipOf("src/misc.ts", "return 1;")).toBe("behind-parse");
    } finally {
      setMtime(file, stamp);
    }
  }, 30_000);

  test("replace_all touches every function holding the text, a plain edit only the first", () => {
    const root = graphProject({
      "src/pq.ts":
        "export function first() {\n  return 7;\n}\nexport function second() {\n  return 7;\n}\n",
      "src/use.ts": `import { first, second } from "./pq";\nexport function use() {\n  first();\n  second();\n}\n`,
    });
    edit(root, makeCrankHome(), "src/pq.ts", "return 7;", { replaceAll: true });
    expect(
      pushes(root)
        .at(-1)!
        .symbols.map((s: { name: string }) => s.name),
    ).toEqual(["first", "second"]);
    edit(root, makeCrankHome(), "src/pq.ts", "return 7;");
    expect(
      pushes(root)
        .at(-1)!
        .symbols.map((s: { name: string }) => s.name),
    ).toEqual(["first"]);
  }, 30_000);

  test("a push stops at 1,024 bytes per symbol and three symbols per edit", () => {
    const dir = "x".repeat(100);
    const files: Record<string, string> = {
      "src/core.ts": "export function core() {\n  return 1;\n}\n",
    };
    for (let i = 1; i <= 6; i++) {
      files[`src/${dir}/c${i}.ts`] = user("../core", "core", 1, `useC${i}`);
      files[`tests/${dir}/t${i}.test.ts`] = user("../../src/core", "core", 1, `check${i}`);
    }
    const long = graphProject(files);
    const run = edit(long, makeCrankHome(), "src/core.ts", "return 1;");
    const text = hookContext(run, "PreToolUse");
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(1024);
    const lines = text.split("\n");
    expect(lines[0]).toStartWith(
      "Editing core (src/core.ts): 6 calls in 6 other files, 6 in 6 test files.",
    );
    expect(lines.at(-1)).toMatch(/^- tests\/x+\/t\d\.test\.ts \(1 call\)$/);
    const named = lines.filter((l) => l.startsWith("- ")).map((l) => l.split(/[ :]/)[1]!);
    expect(pushes(long).at(-1)!.symbols[0].files).toEqual([...new Set(named)]);
    expect(named.length).toBeLessThan(10);

    const four = graphProject({
      "src/four.ts": [1, 2, 3, 4].map((n) => `export function f${n}() { return ${n}; }\n`).join(""),
      "src/use.ts": `import { f1, f2, f3, f4 } from "./four";\nexport function use() {\n  f1();\n  f2();\n  f3();\n  f4();\n}\n`,
    });
    const home = makeCrankHome();
    const old = fs.readFileSync(path.join(four, "src/four.ts"), "utf-8");
    const capped = edit(four, home, "src/four.ts", old);
    expect(capped.status).toBe(0);
    const symbols = pushes(four).at(-1)!.symbols;
    expect(symbols.map((s: { name: string; skip: string | null }) => [s.name, s.skip])).toEqual([
      ["f1", null],
      ["f2", null],
      ["f3", null],
      ["f4", "over-cap"],
    ]);
    expect(symbols[3].arm).toBeNull();
    const marks = fs.readFileSync(path.join(home, "seen/a46b6073-main.seen"), "utf-8");
    expect(marks.split("\n").filter(Boolean)).toEqual(
      ["f1", "f2", "f3"].map((n) => `edit:${path.join(four, "src/four.ts")}#${n}`),
    );
  }, 60_000);

  test("an edit to another project's file pushes from that project's graph and records there", () => {
    const ws = workspace();
    writeFiles(ws.storefront, {
      "src/price.ts": "export function price() {\n  return 1;\n}\n",
      "src/cart.ts": user("./price", "price", 1, "total"),
    });
    buildGraph(ws.storefront);
    const run = edit(
      ws.storefront,
      ws.home,
      path.join(ws.storefront, "src/price.ts"),
      "return 1;",
      {
        cwd: ws.H,
      },
    );
    expect(hookContext(run, "PreToolUse")).toBe(
      "Editing price (src/price.ts): 1 calls in 1 other files, 0 in 0 test files.\nCallers:\n- src/cart.ts:3 total",
    );
    expect(pushes(ws.storefront).at(-1)).toMatchObject({
      path: "src/price.ts",
      symbols: [{ name: "price", arm: "shown", files: ["src/cart.ts"] }],
    });
    expect(fs.existsSync(path.join(ws.H, ".crank/usage.jsonl"))).toBe(false);
  }, 30_000);
});
