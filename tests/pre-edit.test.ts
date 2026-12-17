import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  buildGraph,
  git,
  gitCommit,
  graphProject,
  hookContext,
  makeCrankHome,
  runHook,
  setMtime,
  stopDigests,
  writeFiles,
  type HookRun,
} from "./helpers.ts";
import {
  claudePreEdit,
  claudePreWrite,
  claudeSessionStart,
  codexPreApplyPatch,
} from "./fixtures/payloads.ts";
import { consumerLine, rpcProject } from "./fixtures/rpc-project.ts";
import { usageLines } from "./fixtures/usage-lines.ts";
import { workspace } from "./workspace.ts";

const HOOK = "src/hooks/pre-edit.ts";
/** A session whose symbols `target`, `core`, `price` and `Cart.total` land in the shown arm. */
const SHOWN = "session-2";
/** A session whose symbols `alpha`, `beta` and `gamma` land in the shown arm. */
const PATCHED = "session-0";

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

function write(root: string, home: string, file: string, content: string): HookRun {
  const payload = claudePreWrite(root, path.join(root, file), content, { sessionId: SHOWN });
  return runHook(HOOK, JSON.stringify(payload), root, { CRANK_HOME: home });
}

function patch(
  root: string,
  home: string,
  text: string,
  opts: { transcriptPath?: string | null } = {},
): HookRun {
  const payload = codexPreApplyPatch(root, text, { sessionId: PATCHED, ...opts });
  return runHook(HOOK, JSON.stringify(payload), root, { CRANK_HOME: home });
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
    "src/big.ts": "// pad\n".repeat(40_000) + "export function big() {\n  return 1;\n}\n",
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
    expect(skipOf("src/big.ts", "return 1;")).toBe("unparseable");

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

  test("a push stops at 1,024 bytes per symbol and three symbols per call", () => {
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
    // Caller rows are 120 bytes and test rows 128: the full text is 1,391 bytes, and dropping
    // `+1 more files`, t5 and t4 leaves 1,119, so t3 goes too and 990 bytes remain.
    const callerFiles = [1, 2, 3, 4, 5].map((i) => `src/${dir}/c${i}.ts`);
    const testFiles = [1, 2].map((i) => `tests/${dir}/t${i}.test.ts`);
    expect(hookContext(run, "PreToolUse")).toBe(
      [
        "Editing core (src/core.ts): 6 calls in 6 other files, 6 in 6 test files.",
        "Callers:",
        ...callerFiles.map((file, i) => `- ${file}:3 useC${i + 1}`),
        "+1 more calls (crank-mem callers core)",
        "Tests:",
        ...testFiles.map((file) => `- ${file} (1 call)`),
      ].join("\n"),
    );
    expect(pushes(long).at(-1)!.symbols[0].files).toEqual([...callerFiles, ...testFiles]);

    const four = graphProject({
      "src/four.ts": [1, 2, 3, 4].map((n) => `export function f${n}() { return ${n}; }\n`).join(""),
      "src/five.ts": [5, 6].map((n) => `export function f${n}() { return ${n}; }\n`).join(""),
      "src/use.ts": `import { f1, f2, f3, f4 } from "./four";\nimport { f5, f6 } from "./five";\nexport function use() {\n  f1();\n  f2();\n  f3();\n  f4();\n  f5();\n  f6();\n}\n`,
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
    // The cut symbol was never marked, so an edit inside it still pushes; one inside `f1` is seen.
    edit(four, home, "src/four.ts", "return 4;");
    expect(pushes(four).at(-1)!.symbols).toMatchObject([{ name: "f4", skip: null }]);
    expect(pushes(four).at(-1)!.symbols[0].arm).not.toBeNull();
    edit(four, home, "src/four.ts", "return 1;");
    expect(pushes(four).at(-1)!.symbols).toMatchObject([{ name: "f1", arm: null, skip: "seen" }]);

    // One call's cap spans its files: f1 and f2 of four.ts leave one arm for five.ts.
    const hunk = (n: number) =>
      `@@\n-export function f${n}() { return ${n}; }\n+export function f${n}() { return ${n}${n}; }`;
    const before = pushes(four).length;
    const call = patch(
      four,
      makeCrankHome(),
      `*** Begin Patch\n*** Update File: src/four.ts\n${hunk(1)}\n${hunk(2)}\n*** Update File: src/five.ts\n${hunk(5)}\n${hunk(6)}\n*** End Patch`,
    );
    expect(call.status).toBe(0);
    const across = pushes(four)
      .slice(before)
      .flatMap((l) =>
        l.symbols.map((s: { name: string; arm: string | null; skip: string | null }) => [
          l.path,
          s.name,
          s.arm !== null,
          s.skip,
        ]),
      );
    expect(across).toEqual([
      ["src/four.ts", "f1", true, null],
      ["src/four.ts", "f2", true, null],
      ["src/five.ts", "f5", true, null],
      ["src/five.ts", "f6", false, "over-cap"],
    ]);
  }, 60_000);

  test("symbols past the cap are not looked up, and an uncalled one before it takes no room", () => {
    const mix = graphProject({
      "src/mix.ts": ["u0", "f1", "f2", "f3", "u4", "f5"]
        .map((n, i) => `export function ${n}() { return ${i}; }\n`)
        .join(""),
      "src/use.ts": `import { f1, f2, f3, f5 } from "./mix";\nexport function use() {\n  f1();\n  f2();\n  f3();\n  f5();\n}\n`,
    });
    const old = fs.readFileSync(path.join(mix, "src/mix.ts"), "utf-8");
    const run = edit(mix, makeCrankHome(), "src/mix.ts", old);
    expect(run.status).toBe(0);
    const symbols = pushes(mix).at(-1)!.symbols;
    expect(
      symbols.map((s: { name: string; arm: string | null; skip: string | null }) => [
        s.name,
        s.arm !== null,
        s.skip,
      ]),
    ).toEqual([
      ["u0", false, "no-callers"],
      ["f1", true, null],
      ["f2", true, null],
      ["f3", true, null],
      ["u4", false, "over-cap"],
      ["f5", false, "over-cap"],
    ]);
  }, 30_000);

  test("a provider method with no callers is pushed with the lines that consume its rpc", () => {
    const rpcRoot = rpcProject();
    buildGraph(rpcRoot);
    const run = edit(rpcRoot, makeCrankHome(), "api/dnd_spell.go", "return nil", {
      sessionId: PATCHED,
    });
    expect(run.stderr).toBe("");
    expect(hookContext(run, "PreToolUse")).toBe(
      [
        "Editing dndSpellServer.ListSpells (api/dnd_spell.go): 0 calls in 0 other files, 0 in 0 test files.",
        "Consumers:",
        "- web/src/queries.ts:5 dndSpells",
      ].join("\n"),
    );
    expect(pushes(rpcRoot).at(-1)!.symbols).toMatchObject([
      { name: "dndSpellServer.ListSpells", arm: "shown", files: ["web/src/queries.ts"] },
    ]);

    const many = Array.from(
      { length: 5 },
      (_, i) => `export function more${i}() {\n${consumerLine("DndSpellService")}\n}\n`,
    );
    const crowded = rpcProject({
      "web/src/more.ts": [
        'import { SpellService as DndSpellService } from "@fx/common/gen/fx/dnd/v1/spell_pb";',
        ...many,
      ].join("\n"),
    });
    buildGraph(crowded);
    const text = hookContext(
      edit(crowded, makeCrankHome(), "api/dnd_spell.go", "return nil", { sessionId: PATCHED }),
      "PreToolUse",
    );
    const lines = text.split("\n");
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(1024);
    expect(lines.slice(1, 3)).toEqual(["Consumers:", "- web/src/more.ts:3 more0"]);
    expect(lines.filter((l) => l.startsWith("- "))).toHaveLength(5);
    expect(lines.at(-1)).toBe("+1 more consumers");
    expect(pushes(crowded).at(-1)!.symbols[0].files).toEqual(["web/src/more.ts"]);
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

  test("an edit in a linked worktree checkout pushes while its file matches the main checkout", () => {
    const main = graphProject({
      "src/target.ts": TARGET,
      "src/a.ts": user("./target", "target", 1, "useA"),
    });
    const home = makeCrankHome();
    git(main, "init", "-q");
    fs.appendFileSync(path.join(main, ".git/info/exclude"), ".crank\n");
    gitCommit(main, "init");
    const linked = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "crank-linked-")), "wt");
    git(main, "worktree", "add", "-q", linked);
    const file = path.join(linked, "src/target.ts");

    const same = edit(linked, home, file, "return 1;");
    expect(hookContext(same, "PreToolUse")).toBe(
      "Editing target (src/target.ts): 1 calls in 1 other files, 0 in 0 test files.\nCallers:\n- src/a.ts:3 useA",
    );
    expect(pushes(main).at(-1)).toMatchObject({
      path: "src/target.ts",
      skip: null,
      symbols: [{ name: "target", arm: "shown", skip: null }],
    });

    fs.writeFileSync(file, TARGET.replace("return 1;", "return 3;"));
    const changed = edit(linked, home, file, "return 3;");
    expect([changed.status, changed.stdout, changed.stderr]).toEqual([0, "", ""]);
    expect(pushes(main).at(-1)).toMatchObject({ skip: "behind-parse", symbols: [] });
  }, 30_000);

  test("a Write shows the symbols whose text changed", () => {
    const cart = (total: string) =>
      `export class Cart {\n  total(): number {\n    return ${total};\n  }\n  count(): number {\n    return 2;\n  }\n}\n`;
    const root = graphProject({
      "src/cart.ts": cart("1"),
      "src/use.ts": `import { Cart } from "./cart";\nexport function use() {\n  const c = new Cart();\n  c.total();\n  c.count();\n}\n`,
    });
    const home = makeCrankHome();
    const run = write(root, home, "src/cart.ts", cart("10"));
    expect(run.stderr).toBe("");
    expect(hookContext(run, "PreToolUse")).toBe(
      "Editing Cart.total (src/cart.ts): 1 calls in 1 other files, 0 in 0 test files.\nCallers:\n- src/use.ts:4 use",
    );
    expect(pushes(root).at(-1)).toMatchObject({
      path: "src/cart.ts",
      skip: null,
      symbols: [{ name: "Cart.total", arm: "shown", skip: null }],
    });

    const before = pushes(root).length;
    const fresh = write(root, home, "src/fresh.ts", "export const fresh = 1;\n");
    expect([fresh.status, fresh.stdout, fresh.stderr]).toEqual([0, "", ""]);
    expect(pushes(root)).toHaveLength(before);
  }, 30_000);

  test("a Codex patch shows the symbols its hunks touch", () => {
    const root = graphProject({
      "src/p.ts":
        "export function alpha(): number {\n  return 1;\n}\nexport function beta(): number {\n  return 2;\n}\n",
      "src/q.ts": "export function gamma(): number {\n  return 3;\n}\n",
      "src/gap.ts": "export function gap(): number {\n  const g = 1;\n\n  return g;\n}\n",
      "src/use-gap.ts": `import { gap } from "./gap";\nexport function useGap() {\n  gap();\n}\n`,
      "src/use.ts": `import { alpha, beta } from "./p";\nimport { gamma } from "./q";\nexport function use() {\n  alpha();\n  beta();\n  gamma();\n}\n`,
    });
    const alpha =
      "Editing alpha (src/p.ts): 1 calls in 1 other files, 0 in 0 test files.\nCallers:\n- src/use.ts:4 use";
    const beta =
      "Editing beta (src/p.ts): 1 calls in 1 other files, 0 in 0 test files.\nCallers:\n- src/use.ts:5 use";
    const gamma =
      "Editing gamma (src/q.ts): 1 calls in 1 other files, 0 in 0 test files.\nCallers:\n- src/use.ts:6 use";
    const alphaHunk = " export function alpha(): number {\n-  return 1;\n+  return 11;\n }";
    const betaHunk = " export function beta(): number {\n-  return 2;\n+  return 22;\n }";
    const gammaHunk = " export function gamma(): number {\n-  return 3;\n+  return 33;\n }";
    const wrap = (...parts: string[]) => `*** Begin Patch\n${parts.join("\n")}\n*** End Patch`;
    const update = (file: string, ...hunks: string[]) =>
      [`*** Update File: ${file}`, ...hunks.map((h) => `@@\n${h}`)].join("\n");

    const relative = patch(root, makeCrankHome(), wrap(update("src/p.ts", alphaHunk, betaHunk)));
    expect(relative.stderr).toBe("");
    expect(hookContext(relative, "PreToolUse")).toBe(`${alpha}\n\n${beta}`);
    expect(pushes(root).at(-1)).toMatchObject({
      agent: "codex",
      session: PATCHED,
      path: "src/p.ts",
      skip: null,
      symbols: [
        { name: "alpha", arm: "shown", skip: null },
        { name: "beta", arm: "shown", skip: null },
      ],
    });

    const absolute = patch(
      root,
      makeCrankHome(),
      wrap(update(path.join(root, "src/p.ts"), alphaHunk, betaHunk)),
    );
    expect(hookContext(absolute, "PreToolUse")).toBe(`${alpha}\n\n${beta}`);

    const before = pushes(root).length;
    const two = patch(
      root,
      makeCrankHome(),
      wrap(update("src/p.ts", alphaHunk), update("src/q.ts", gammaHunk)),
    );
    expect(hookContext(two, "PreToolUse")).toBe(`${alpha}\n\n${gamma}`);
    expect(
      pushes(root)
        .slice(before)
        .map((l) => [l.path, l.symbols.map((s: { name: string }) => s.name)]),
    ).toEqual([
      ["src/p.ts", ["alpha"]],
      ["src/q.ts", ["gamma"]],
    ]);

    const absent = patch(
      root,
      makeCrankHome(),
      wrap(
        update("src/p.ts", " export function delta(): number {\n-  return 4;\n+  return 44;\n }"),
      ),
    );
    expect([absent.status, absent.stdout, absent.stderr]).toEqual([0, "", ""]);
    expect(pushes(root).at(-1)).toMatchObject({
      path: "src/p.ts",
      skip: "no-old-text",
      symbols: [],
    });

    const gapHunk =
      " export function gap(): number {\n   const g = 1;\n\n-  return g;\n+  return g + 1;\n }";
    const blank = patch(root, makeCrankHome(), wrap(update("src/gap.ts", gapHunk)));
    expect(pushes(root).at(-1)).toMatchObject({
      path: "src/gap.ts",
      skip: null,
      symbols: [{ name: "gap", arm: "shown", skip: null }],
    });
    expect(hookContext(blank, "PreToolUse")).toBe(
      "Editing gap (src/gap.ts): 1 calls in 1 other files, 0 in 0 test files.\nCallers:\n- src/use-gap.ts:3 useGap",
    );

    const moved = patch(
      root,
      makeCrankHome(),
      wrap(`${update("src/q.ts", gammaHunk)}\n*** Move to: src/q-renamed.ts`),
    );
    expect(hookContext(moved, "PreToolUse")).toBe(gamma);

    const count = pushes(root).length;
    const added = patch(
      root,
      makeCrankHome(),
      wrap("*** Add File: src/new.ts\n+export const x = 1;"),
    );
    expect([added.status, added.stdout, added.stderr]).toEqual([0, "", ""]);
    expect(pushes(root)).toHaveLength(count);

    const home = makeCrankHome();
    const same = wrap(update("src/p.ts", alphaHunk));
    expect(hookContext(patch(root, home, same, { transcriptPath: null }), "PreToolUse")).toBe(
      alpha,
    );
    const repeat = patch(root, home, same, { transcriptPath: null });
    expect([repeat.status, repeat.stdout, repeat.stderr]).toEqual([0, "", ""]);
    expect(pushes(root).at(-1)).toMatchObject({
      symbols: [{ name: "alpha", arm: null, skip: "seen" }],
    });
  }, 60_000);

  test("a Codex patch touches only the lines it changes, and a hunk of added lines alone silences nothing", () => {
    const root = graphProject({
      "src/p.ts":
        "export function alpha(): number {\n  return 1;\n}\nexport function beta(): number {\n  return 2;\n}\n",
      "src/q.ts": "export function gamma(): number {\r\n  return 3;\r\n}\r\n",
      "src/use.ts": `import { alpha, beta } from "./p";\nimport { gamma } from "./q";\nexport function use() {\n  alpha();\n  beta();\n  gamma();\n}\n`,
    });
    const beta =
      "Editing beta (src/p.ts): 1 calls in 1 other files, 0 in 0 test files.\nCallers:\n- src/use.ts:5 use";
    const wrap = (...parts: string[]) => `*** Begin Patch\n${parts.join("\n")}\n*** End Patch`;
    const betaHunk = "@@\n }\n export function beta(): number {\n-  return 2;\n+  return 22;\n }";

    const context = patch(root, makeCrankHome(), wrap(`*** Update File: src/p.ts\n${betaHunk}`));
    expect(hookContext(context, "PreToolUse")).toBe(beta);
    expect(pushes(root).at(-1)).toMatchObject({
      symbols: [{ name: "beta", arm: "shown", skip: null }],
    });

    const insert = patch(
      root,
      makeCrankHome(),
      wrap(`*** Update File: src/p.ts\n@@ export function alpha\n+// note\n${betaHunk}`),
    );
    expect(hookContext(insert, "PreToolUse")).toBe(beta);

    const gammaHunk = "@@\n export function gamma(): number {\n-  return 3;\n+  return 33;\n }";
    const crlf = patch(root, makeCrankHome(), wrap(`*** Update File: src/q.ts\n${gammaHunk}`));
    expect(hookContext(crlf, "PreToolUse")).toBe(
      "Editing gamma (src/q.ts): 1 calls in 1 other files, 0 in 0 test files.\nCallers:\n- src/use.ts:6 use",
    );
  }, 30_000);

  test("a subagent gets its own push, and a compaction lets the main agent see it again", () => {
    const root = graphProject({
      "src/target.ts": TARGET,
      "src/a.ts": user("./target", "target", 1, "useA"),
    });
    const home = makeCrankHome();
    const text =
      "Editing target (src/target.ts): 1 calls in 1 other files, 0 in 0 test files.\nCallers:\n- src/a.ts:3 useA";
    const run = (agentId?: string): HookRun => {
      const payload = claudePreEdit(root, path.join(root, "src/target.ts"), "return 1;", "x", {
        sessionId: SHOWN,
        agentId,
      });
      return runHook(HOOK, JSON.stringify(payload), root, { CRANK_HOME: home });
    };
    expect(hookContext(run(), "PreToolUse")).toBe(text);
    expect(run().stdout).toBe("");
    expect(hookContext(run("a1b2"), "PreToolUse")).toBe(text);
    expect(run("a1b2").stdout).toBe("");

    stopDigests(home);
    const start = runHook(
      "src/hooks/session-start.ts",
      JSON.stringify({ ...claudeSessionStart(root), source: "compact" }),
      root,
      { CRANK_HOME: home },
    );
    expect(start.status).toBe(0);
    expect(hookContext(run(), "PreToolUse")).toBe(text);
    expect(run("a1b2").stdout).toBe("");
  }, 30_000);
});
