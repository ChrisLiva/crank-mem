import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  buildGraph,
  committedProject,
  git,
  gitCommit,
  localDate,
  makeCrankHome,
  PERSON,
  plantMemory,
  plantPassageSize,
  runCli,
  runHook,
  seedBullets,
  seedMemory,
  seedSessionText,
  stopDigests,
  tempDir,
  ZONES,
} from "./helpers.ts";
import { initedCopy } from "./release-fixtures.ts";
import { claudeSessionStart } from "./fixtures/payloads.ts";
import { TEXT_LINES } from "../src/cli/recall-search.ts";
import { deleteCodeDb } from "../src/hooks/lib/code-db.ts";
import { STORE_TEXT } from "../src/hooks/lib/wire.ts";
import { workspace } from "./workspace.ts";

describe("search", () => {
  test("each hit is dated in the local zone", () => {
    const root = initedCopy();
    seedMemory(root, [{ title: "Gizmo today" }]);
    for (const TZ of ZONES) {
      expect(runCli(root, ["search", "gizmo"], { TZ }).stdout).toBe(
        `#1 ${localDate(0, TZ)} discovery Gizmo today\n`,
      );
    }
  });
});

describe("search returns bullets", () => {
  test("a bullet hit is dated in the local zone and prints no project name", () => {
    const root = initedCopy();
    seedBullets(root, [{ kind: "memory", text: "Gizmo torque limit" }]);
    for (const TZ of ZONES) {
      expect(runCli(root, ["search", "torque"], { TZ })).toMatchObject({
        status: 0,
        stdout: `#b1 ${localDate(0, TZ)} memory Gizmo torque limit\n`,
      });
    }
  });

  test("bullets and observations rank in one list, each leading its own", () => {
    const root = initedCopy();
    seedMemory(root, [{ title: "Sprocket torque note" }]);
    seedBullets(root, [{ kind: "memory", text: "Sprocket torque rule" }]);
    const lines = runCli(root, ["search", "sprocket torque"]).stdout.trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^#b1 \S+ memory Sprocket torque rule$/);
    expect(lines[1]).toMatch(/^#1 \S+ discovery Sprocket torque note$/);
  });

  test("a query no bullet matches in full still finds the bullets matching some of its terms", () => {
    const root = initedCopy();
    seedBullets(root, [{ kind: "memory", text: "Flange torque limit" }]);
    expect(runCli(root, ["search", "flange nonexistent"]).stdout).toMatch(
      /^#b1 \S+ memory Flange torque limit\n$/,
    );
  });

  test("--type picks bullets by kind or observations by type, and --stale, --file and --since narrow them", () => {
    const root = initedCopy({ "src/a.ts": "export const a = 1;\n" });
    seedMemory(root, [{ title: "Widget alpha" }]);
    seedBullets(root, [
      { kind: "project_convention", text: "Widget beta" },
      { kind: "memory", text: "Widget gamma" },
    ]);
    const lines = (...args: string[]) =>
      runCli(root, ["search", "widget", ...args])
        .stdout.split("\n")
        .filter(Boolean);
    expect(lines("--type", "convention")).toEqual([
      expect.stringMatching(/^#b1 \S+ convention Widget beta$/),
    ]);
    expect(lines("--type", "memory")).toEqual([
      expect.stringMatching(/^#b2 \S+ memory Widget gamma$/),
    ]);
    expect(lines("--type", "discovery")).toEqual([
      expect.stringMatching(/^#1 \S+ discovery Widget alpha$/),
    ]);
    expect(lines().filter((l) => l.startsWith("#b"))).toHaveLength(2);
    expect(lines("--stale").filter((l) => l.startsWith("#b"))).toEqual([]);
    expect(lines("--file", "src/a.ts").filter((l) => l.startsWith("#b"))).toEqual([]);
    for (const TZ of ZONES) {
      const tomorrow = runCli(root, ["search", "widget", "--since", localDate(1, TZ)], { TZ });
      expect(tomorrow).toMatchObject({ status: 0, stdout: "" });
      const today = runCli(root, ["search", "widget", "--since", localDate(0, TZ)], { TZ });
      expect(today.stdout.split("\n").filter((l) => l.startsWith("#b"))).toHaveLength(2);
    }
    const bad = runCli(root, ["search", "widget", "--type", "nonsense"]);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain(SEARCH_USAGE);
  });
});

describe("store placement", () => {
  test("a commit-mode linked worktree reads its main checkout's store, from a subdirectory", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "crank-recall-git-"));
    const root = path.join(tmp, "main");
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.writeFileSync(path.join(root, "src/a.ts"), "export const a = 1;\n");
    git(root, "init", "-q");
    expect(runCli(root, ["init", "--git", "commit", "--yes", "--codex", "skip"]).status).toBe(0);
    gitCommit(root, "init");
    const worktree = path.join(tmp, "wt");
    git(root, "worktree", "add", "-q", worktree);
    seedMemory(root, [{ title: "Worktrees share the main store" }]);
    const run = runCli(path.join(worktree, "src"), ["search", "worktrees"]);
    expect(run.status).toBe(0);
    expect(run.stdout).toMatch(/^#1 \S+ discovery Worktrees share the main store\n$/);
  });
});

describe("graph search", () => {
  test("a query naming a file surfaces observations linked to its import neighbour", () => {
    const root = initedCopy({
      "src/a.ts": 'import { b } from "./b";\nexport const a = b;\n',
      "src/b.ts": "export const b = 1;\n",
    });
    buildGraph(root);
    const [o1] = seedMemory(root, [
      { title: "Lock budget raised", narrative: "budget", filesModified: ["src/b.ts"] },
    ]) as [number];
    const neighbourOnly = runCli(root, ["search", "src/a.ts"]);
    expect(neighbourOnly.status).toBe(0);
    expect(neighbourOnly.stdout).toMatch(
      new RegExp(`^#${o1} \\d{4}-\\d{2}-\\d{2} discovery Lock budget raised\\n$`),
    );

    const [o2] = seedMemory(root, [{ title: "Alpha src/a.ts notes", narrative: "plain" }]) as [
      number,
    ];
    const ids = (stdout: string) => [...stdout.matchAll(/^#(\d+) /gm)].map((m) => Number(m[1]));
    expect(ids(runCli(root, ["search", "src/a.ts"]).stdout)).toEqual([o2, o1]);

    fs.writeFileSync(path.join(root, ".crank", "code.db"), "not a database");
    const corrupt = runCli(root, ["search", "src/a.ts"]);
    expect(corrupt.status).toBe(0);
    expect(ids(corrupt.stdout)).toEqual([o2]);

    deleteCodeDb(root);
    const absent = runCli(root, ["search", "src/a.ts"]);
    expect(absent.status).toBe(0);
    expect(ids(absent.stdout)).toEqual([o2]);
  });
});

describe("graph search over call edges", () => {
  test("a symbol or a file path reaches observations linked only to a file that calls it", () => {
    const root = initedCopy({
      "src/Store.java": "class Store {\n  void save() {}\n}\n",
      "src/Caller.java": "class Caller {\n  void run(Store s) { s.save(); }\n}\n",
      "src/Other.java": "class Other {\n  void idle() {}\n}\n",
    });
    buildGraph(root);
    const [caller, other] = seedMemory(root, [
      {
        title: "Retry added around the writer",
        narrative: "retry",
        filesModified: ["src/Caller.java"],
      },
      { title: "Unrelated cleanup", narrative: "tidy", filesModified: ["src/Other.java"] },
    ]) as [number, number];
    const ids = (stdout: string) => [...stdout.matchAll(/^#(\d+) /gm)].map((m) => Number(m[1]));
    expect(ids(runCli(root, ["search", "Store.save"]).stdout)).toEqual([caller]);
    expect(ids(runCli(root, ["search", "src/Store.java"]).stdout)).toEqual([caller]);
    expect(ids(runCli(root, ["search", "src/Other.java"]).stdout)).toEqual([other]);
  });
});

const SEARCH_USAGE =
  "Usage: crank-mem search <query> [--limit n] [--type t] [--since YYYY-MM-DD] [--file path]";

describe("search flags", () => {
  test("--limit defaults to 10 and clamps at 50", () => {
    const root = initedCopy();
    seedMemory(
      root,
      Array.from({ length: 60 }, (_, i) => ({ title: `Widget note ${i}` })),
    );
    const lines = (run: { stdout: string }) => run.stdout.split("\n").filter(Boolean).length;
    expect(lines(runCli(root, ["search", "widget"]))).toBe(10);
    expect(lines(runCli(root, ["search", "widget", "--limit", "99"]))).toBe(50);
    expect(lines(runCli(root, ["search", "widget", "--limit", "3"]))).toBe(3);
  });

  test("--file resolves against the shell's directory, and --type keeps only that type", () => {
    const root = initedCopy({ "src/a.ts": "export const a = 1;\n" });
    seedMemory(root, [
      { title: "Gadget lives in src", filesModified: ["src/a.ts"] },
      { type: "decision", title: "Sprocket decision" },
      { type: "bugfix", title: "Sprocket bugfix" },
    ]);
    const src = path.join(root, "src");
    expect(runCli(src, ["search", "gadget", "--file", "src/a.ts"]).stdout).toBe("");
    expect(runCli(src, ["search", "gadget", "--file", "a.ts"]).stdout).toMatch(
      /Gadget lives in src\n$/,
    );
    const outside = runCli(src, ["search", "gadget", "--file", "/elsewhere/a.ts"]);
    expect(outside.status).toBe(0);
    expect(outside.stdout).toBe("");
    expect(runCli(root, ["search", "sprocket", "--type", "decision"]).stdout).toMatch(
      /^#\d+ \S+ decision Sprocket decision\n$/,
    );
  });

  test("--file, a file named in the query and its import neighbour follow the file's renames", () => {
    const body = Array.from({ length: 12 }, (_, i) => `export const line${i} = ${i};`).join("\n");
    const root = committedProject({
      ".gitignore": ".crank/\n",
      "a.ts": body,
      "d.ts": 'import { line0 } from "./c";\nexport const d = line0;\n',
    });
    const env = { CRANK_HOME: makeCrankHome() };
    stopDigests(env.CRANK_HOME);
    const [stored] = seedMemory(
      root,
      [{ title: "Gadget lives under a", filesModified: ["a.ts"] }],
      {
        head: git(root, "rev-parse", "HEAD").trim(),
      },
    ) as [number];
    for (const [from, to] of [
      ["a.ts", "b.ts"],
      ["b.ts", "c.ts"],
    ]) {
      git(root, "mv", from!, to!);
      gitCommit(root, `${from} to ${to}`);
    }
    const start = runHook(
      "src/hooks/session-start.ts",
      JSON.stringify(claudeSessionStart(root)),
      root,
      env,
    );
    expect(start.status).toBe(0);
    expect(runCli(root, ["graph-job", root], env).status).toBe(0);
    const titles = (...args: string[]) => runCli(root, ["search", ...args], env).stdout;
    expect(titles("gadget", "--file", "c.ts")).toMatch(/Gadget lives under a\n$/);
    expect(titles("c.ts")).toMatch(/Gadget lives under a\n$/);
    // d.ts stores nothing; its import neighbour c.ts reaches the row stored under c.ts's oldest name.
    expect(titles("d.ts")).toMatch(
      new RegExp(`^#${stored} \\S+ discovery Gadget lives under a\\n$`),
    );
  }, 30_000);

  test("--since is local midnight", () => {
    const root = initedCopy();
    seedMemory(root, [{ title: "Gizmo today" }]);
    for (const TZ of ZONES) {
      expect(runCli(root, ["search", "gizmo", "--since", localDate(1, TZ)], { TZ }).stdout).toBe(
        "",
      );
      expect(runCli(root, ["search", "gizmo", "--since", localDate(0, TZ)], { TZ }).stdout).toMatch(
        /Gizmo today\n$/,
      );
    }
  });

  test("a malformed flag value or an empty query prints usage and exits 1", () => {
    const root = initedCopy();
    seedMemory(root, [{ title: "Gizmo" }]);
    for (const args of [
      ["search"],
      ["search", "gizmo", "--limit"],
      ["search", "gizmo", "--limit", "0"],
      ["search", "gizmo", "--limit", "-1"],
      ["search", "gizmo", "--limit", "abc"],
      ["search", "gizmo", "--type", "idea"],
      ["search", "gizmo", "--since", "yesterday"],
      ["search", "gizmo", "--since", "2026-13-45"],
      ["search", "gizmo", "--since", "2026-02-31"],
      ["search", "gizmo", "--file"],
    ]) {
      const run = runCli(root, args);
      expect(run.status, args.join(" ")).toBe(1);
      expect(run.stderr).toContain(SEARCH_USAGE);
      expect(run.stdout).toBe("");
    }
  });
});

describe("stale rows", () => {
  const TZ = "America/New_York";

  /** Rows A and B, with A flagged stale. */
  function staleProject(files: Record<string, string> = { "a.ts": "export const a = 1;\n" }) {
    const root = initedCopy(files);
    const [a, b] = seedMemory(root, [
      { title: "Lock retry is two seconds", filesRead: ["a.ts"] },
      { title: "Lock files live in .crank", filesRead: ["a.ts"] },
    ]) as [number, number];
    seedMemory(root, [], { stale: [{ id: a, reason: "retry is 5 s now" }] });
    return {
      root,
      a,
      b,
      staleLine: `#${a} ${localDate(0, TZ)} discovery [stale] Lock retry is two seconds`,
    };
  }

  test("search hides a stale row unless --stale asks for it", () => {
    const { root, a, b, staleLine } = staleProject();
    const plain = runCli(root, ["search", "Lock"], { TZ });
    expect(plain.status).toBe(0);
    expect(plain.stdout).toContain(
      `#${b} ${localDate(0, TZ)} discovery Lock files live in .crank\n`,
    );
    expect(plain.stdout).not.toContain("Lock retry is two seconds");
    const all = runCli(root, ["search", "Lock", "--stale"], { TZ });
    expect(all.status).toBe(0);
    expect(all.stdout.split("\n")).toContain(staleLine);
    expect(all.stdout).toContain(`#${b} ${localDate(0, TZ)} discovery Lock files live in .crank\n`);
    const bare = runCli(root, ["search", "--stale"], { TZ });
    expect(bare.status).toBe(1);
    expect(bare.stdout).toBe("");

    const timeline = runCli(root, ["timeline", String(a)], { TZ });
    expect(timeline.status).toBe(0);
    expect(timeline.stdout.split("\n")).toContain(staleLine);

    const got = runCli(root, ["get", String(a)], { TZ });
    expect(got.status).toBe(0);
    const lines = got.stdout.split("\n");
    expect(lines[1]).toMatch(/^session: seed-\d+$/);
    expect(lines[2]).toBe(`stale: ${localDate(0, TZ)} retry is 5 s now`);
  });
});

describe("search query text", () => {
  test("an unknown flag key is searched as text", () => {
    const root = initedCopy();
    seedMemory(root, [{ title: "Digest runs pass max turns 2" }, { title: "Other note" }]);
    const run = runCli(root, ["search", "--max-turns"]);
    expect(run.status).toBe(0);
    expect(run.stdout).toMatch(/^#1 \S+ discovery Digest runs pass max turns 2\n$/);
  });
});

describe("store states", () => {
  const COMMANDS = [
    ["search", "anything"],
    ["timeline", "1"],
    ["get", "1"],
  ];

  test("no store: search prints the note on stdout and exits 0; timeline and get print it on stderr and exit 1", () => {
    const root = initedCopy();
    const searched = runCli(root, COMMANDS[0]!);
    expect(searched).toMatchObject({
      status: 0,
      stdout: `${STORE_TEXT.missing.note}\n`,
      stderr: "",
    });
    for (const args of COMMANDS.slice(1)) {
      expect(runCli(root, args), args[0]).toMatchObject({
        status: 1,
        stdout: "",
        stderr: `${STORE_TEXT.missing.note}\n`,
      });
    }
  });

  for (const [state, note] of [
    ["newer", STORE_TEXT.newer.note],
    ["unreadable", STORE_TEXT.unreadable.note],
  ] as const) {
    test(`a ${state} store: every command prints its note on stderr and exits 1`, () => {
      const root = initedCopy();
      plantMemory(root, state);
      for (const args of COMMANDS) {
        expect(runCli(root, args), args[0]).toMatchObject({
          status: 1,
          stdout: "",
          stderr: `${note}\n`,
        });
      }
    });
  }
});

const ids = (stdout: string) =>
  stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => Number(/^#(\d+) /.exec(line)![1]));

describe("timeline", () => {
  test("prints 5 either side of the id, oldest first, and --depth changes the span", () => {
    const root = initedCopy();
    seedMemory(
      root,
      Array.from({ length: 12 }, () => ({})),
    );
    const run = runCli(root, ["timeline", "6"]);
    expect(run.status).toBe(0);
    expect(run.stdout).toMatch(/^#1 \d{4}-\d{2}-\d{2} discovery Observation 0\n/);
    expect(ids(run.stdout)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(ids(runCli(root, ["timeline", "6", "--depth", "1"]).stdout)).toEqual([5, 6, 7]);
  });

  test("an unknown id exits 1 and names it", () => {
    const root = initedCopy();
    seedMemory(root, [{}]);
    expect(runCli(root, ["timeline", "99"])).toMatchObject({
      status: 1,
      stdout: "",
      stderr: "crank-mem: no observation #99.\n",
    });
    for (const args of [
      ["timeline"],
      ["timeline", "abc"],
      ["timeline", "1", "--depth", "x"],
      ["timeline", "1", "--depth"],
    ]) {
      const run = runCli(root, args);
      expect(run.status, args.join(" ")).toBe(1);
      expect(run.stderr).toContain("Usage: crank-mem timeline <id> [--depth n]");
    }
  });
});

describe("get", () => {
  test("a row prints every field literally, and (none) for empty facts and file lists", () => {
    const root = initedCopy();
    seedMemory(root, [
      {
        type: "decision",
        title: "Use WAL — für Läufer",
        narrative: "Readers never block the writer.",
        facts: ["WAL is per file", "busy timeout 200 ms"],
        filesRead: ["src/b.ts", "src/a.ts"],
        filesModified: ["src/c.ts"],
      },
      {},
    ]);
    const empty = runCli(root, ["get", "2"]);
    expect(empty.status).toBe(0);
    expect(empty.stdout).toMatch(
      /^#2 \d{4}-\d{2}-\d{2} discovery Observation 1\nsession: seed-\d+\nnarrative: Narrative 1\nfacts: \(none\)\nfiles read: \(none\)\nfiles modified: \(none\)\n$/,
    );
    const run = runCli(root, ["get", "1"]);
    expect(run.status).toBe(0);
    expect(run.stdout).toMatch(
      new RegExp(
        "^#1 \\d{4}-\\d{2}-\\d{2} decision Use WAL — für Läufer\nsession: seed-\\d+\nnarrative: Readers never block the writer\\.\n" +
          "facts:\n- WAL is per file\n- busy timeout 200 ms\nfiles read: src/a.ts, src/b.ts\nfiles modified: src/c.ts\n$",
      ),
    );
  });

  test("prints the first 20 ids given, blocks separated by a blank line", () => {
    const root = initedCopy();
    seedMemory(
      root,
      Array.from({ length: 25 }, () => ({})),
    );
    const run = runCli(root, ["get", ...Array.from({ length: 25 }, (_, i) => String(i + 1))]);
    expect(run.status).toBe(0);
    const blocks = run.stdout.trimEnd().split("\n\n");
    expect(blocks.length).toBe(20);
    expect(blocks.map((b) => Number(/^#(\d+) /.exec(b)![1]))).toEqual(
      Array.from({ length: 20 }, (_, i) => i + 1),
    );
  });

  test("exits 1 when no id is found, and prints usage for a non-numeric id", () => {
    const root = initedCopy();
    seedMemory(root, [{}]);
    expect(runCli(root, ["get", "999"]).status).toBe(1);
    for (const args of [["get"], ["get", "abc"], ["get", "1", "abc"]]) {
      const run = runCli(root, args);
      expect(run.status, args.join(" ")).toBe(1);
      expect(run.stderr).toContain("Usage: crank-mem get <id...>");
    }
  });

  test("an unknown project name exits 1, and ids may carry a # prefix", () => {
    const root = initedCopy();
    const [id] = seedMemory(root, [{}]);
    for (const command of ["get", "timeline"]) {
      const bare = runCli(root, [command, String(id)]);
      expect(bare.status, command).toBe(0);
      expect(runCli(root, [command, `#${id}`]), command).toMatchObject({
        status: 0,
        stdout: bare.stdout,
      });
    }
    for (const command of ["get", "timeline"]) {
      expect(runCli(root, [command, "nowhere#1"]), command).toMatchObject({
        status: 1,
        stdout: "",
        stderr: "crank-mem: no project nowhere.\n",
      });
    }
    const run = runCli(root, ["get", "#x"]);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("Usage: crank-mem get <id...>");
  });
});

describe("get prints bullets", () => {
  const STYLE = {
    kind: "project_convention" as const,
    text: "**Style**: tabs",
    checkedDate: "2026-01-02",
    checkedSha: "9a6627bb9e7c",
  };

  test("a bullet prints its header in the local zone, its checked stamp", () => {
    const root = initedCopy();
    seedBullets(root, [STYLE, { kind: "memory", text: "Lock waits", checkedDate: "2026-01-03" }]);
    for (const TZ of ZONES) {
      const expected = `#b1 ${localDate(0, TZ)} convention **Style**: tabs\nchecked: 2026-01-02 @9a6627bb9e7c\n`;
      expect(runCli(root, ["get", "b1"], { TZ })).toMatchObject({ status: 0, stdout: expected });
      expect(runCli(root, ["get", "#b1"], { TZ }).stdout).toBe(expected);
    }
    expect(runCli(root, ["get", "b2"]).stdout).toMatch(
      /^#b2 \S+ memory Lock waits\nchecked: 2026-01-03\n$/,
    );
  });

  test("handles mix, blocks print in handle order within a store, and only the first 20 handles count", () => {
    const root = initedCopy();
    seedMemory(
      root,
      Array.from({ length: 20 }, (_, i) => ({ title: i === 0 ? "Gizmo today" : `Row ${i}` })),
    );
    seedBullets(root, [STYLE]);
    const bullet = "#b1 ";
    const first = (stdout: string) =>
      stdout
        .trimEnd()
        .split("\n\n")
        .map((b) => b.split(" ")[0]);
    const bulletFirst = runCli(root, ["get", "b1", "1"]);
    expect(bulletFirst.status).toBe(0);
    expect(bulletFirst.stdout).toStartWith(bullet);
    expect(bulletFirst.stdout).toMatch(/\n\n#1 \d{4}-\d{2}-\d{2} discovery Gizmo today\nsession: /);
    expect(first(runCli(root, ["get", "1", "b1"]).stdout)).toEqual(["#1", "#b1"]);
    const many = runCli(root, [
      "get",
      "b1",
      ...Array.from({ length: 20 }, (_, i) => String(i + 1)),
    ]);
    expect(first(many.stdout)).toEqual([
      "#b1",
      ...Array.from({ length: 19 }, (_, i) => `#${i + 1}`),
    ]);
    expect(many.stdout).not.toMatch(/^#20 /m);
  });

  test("another project's bullet prints under its project name, grouped by store in the order named", () => {
    const ws = workspace();
    seedBullets(ws.H, [STYLE]);
    seedBullets(ws.storefront, [{ kind: "memory", text: "Front fact" }]);
    const run = runCli(ws.H, ["get", "storefront#b1", "b1"], { CRANK_HOME: ws.home });
    expect(run.status).toBe(0);
    expect(run.stdout.trimEnd().split("\n\n")).toEqual([
      expect.stringMatching(/^storefront#b1 \S+ memory Front fact\nchecked: 2026-01-02$/),
      expect.stringMatching(/^#b1 \S+ convention \*\*Style\*\*: tabs\n/),
    ]);
  });

  test("no bullet found is a bullet note when every handle was a bullet or preference handle, else an observation note", () => {
    const root = initedCopy();
    seedBullets(root, [STYLE]);
    expect(runCli(root, ["get", "b99"])).toMatchObject({
      status: 1,
      stdout: "",
      stderr: "crank-mem: no bullet found.\n",
    });
    expect(runCli(root, ["get", "b99", "77"])).toMatchObject({
      status: 1,
      stdout: "",
      stderr: "crank-mem: no observation found.\n",
    });
  });

  test("timeline takes an observation id only", () => {
    const root = initedCopy();
    seedBullets(root, [STYLE]);
    for (const handle of ["b12", "#b12", "#t1"]) {
      expect(runCli(root, ["timeline", handle]), handle).toMatchObject({
        status: 1,
        stdout: "",
        stderr: "crank-mem: timeline takes an observation id.\n",
      });
    }
  });

  test("the command list describes get as printing observations, bullets and passages", () => {
    expect(runCli(initedCopy(), []).stdout).toContain(
      "get             Print stored observations, bullets and passages in full\n",
    );
  });
});

describe("get prints passages", () => {
  const END_TS = "2026-01-02T23:30:00.000Z";
  /** Three blocks of about 1,000 characters, each of which is one passage. */
  const block = (role: string, word: string) =>
    `[${role}]\n${`${word} `.repeat(Math.ceil(1000 / (word.length + 1)))}`.trimEnd();
  const SESSION = [
    block("USER", "alpha"),
    block("ASSISTANT", "bravo"),
    block("USER", "charlie"),
  ].join("\n\n");
  const dayIn = (TZ: string) => new Date(END_TS).toLocaleDateString("en-CA", { timeZone: TZ });

  test("a passage prints its header in the local zone, its place in the session and its neighbours, then its text", () => {
    const root = initedCopy();
    seedSessionText(root, [{ id: "s1", text: SESSION, endTs: END_TS }]);
    for (const TZ of ZONES) {
      const day = dayIn(TZ);
      const [first, middle, last] = ["#t1", "t2", "#t3"].map((h) =>
        runCli(root, ["get", h], { TZ }),
      );
      expect(first).toMatchObject({ status: 0 });
      expect(first!.stdout).toStartWith(
        `#t1 ${day} passage 1 of 3 (after #t2)\n[USER]\nalpha alpha `,
      );
      expect(middle!.stdout).toStartWith(
        `#t2 ${day} passage 2 of 3 (before #t1, after #t3)\n[ASSISTANT]\nbravo `,
      );
      expect(last!.stdout).toStartWith(`#t3 ${day} passage 3 of 3 (before #t2)\n[USER]\ncharlie `);
      expect(last!.stdout.endsWith("charlie\n")).toBe(true);
    }
    expect(dayIn(ZONES[0]!)).not.toBe(dayIn(ZONES[1]!));
  });

  test("a lone passage has no parenthesis, and handles mix with observations in the order given", () => {
    const root = initedCopy();
    seedMemory(root, [{ title: "Gizmo today" }]);
    seedSessionText(root, [{ id: "s1", text: "[USER]\nonly one", endTs: END_TS }]);
    const run = runCli(root, ["get", "t1", "1", "t9"]);
    expect(run.status).toBe(0);
    expect(run.stdout.trimEnd().split("\n\n")).toEqual([
      expect.stringMatching(/^#t1 \d{4}-\d{2}-\d{2} passage 1 of 1\n\[USER\]\nonly one$/),
      expect.stringMatching(/^#1 \S+ discovery Gizmo today\nsession: /),
    ]);
  });

  test("another project's passage opens under its project name, and a handle no passage holds is not found", () => {
    const ws = workspace();
    seedSessionText(ws.storefront, [{ id: "front", text: SESSION, endTs: END_TS }]);
    seedSessionText(ws.H, [{ id: "home", text: "[USER]\nhome text", endTs: END_TS }]);
    const run = runCli(ws.H, ["get", "storefront#t2", "t1"], { CRANK_HOME: ws.home });
    expect(run.status).toBe(0);
    expect(run.stdout.trimEnd().split("\n\n")).toEqual([
      expect.stringMatching(
        /^storefront#t2 \S+ passage 2 of 3 \(before storefront#t1, after storefront#t3\)\n\[ASSISTANT\]/,
      ),
      expect.stringMatching(/^#t1 \S+ passage 1 of 1\n\[USER\]\nhome text$/),
    ]);

    expect(runCli(ws.H, ["get", "#t99"], { CRANK_HOME: ws.home })).toMatchObject({
      status: 1,
      stdout: "",
      stderr: "crank-mem: no passage found.\n",
    });

    const root = initedCopy();
    seedSessionText(root, [{ id: "s1", text: SESSION, endTs: END_TS }]);
    expect(runCli(root, ["get", "#t1"]).status).toBe(0);
    plantPassageSize(root, 999);
    // The next write open cuts the stored text again, so the old ids answer as not found.
    seedSessionText(root, [{ id: "s2", text: "[USER]\nlater", endTs: END_TS }]);
    expect(runCli(root, ["get", "#t1"])).toMatchObject({
      status: 1,
      stdout: "",
      stderr: "crank-mem: no passage found.\n",
    });
  });

  test("get refuses a passage while session text is off", () => {
    const root = initedCopy();
    seedSessionText(root, [{ id: "s1", text: SESSION, endTs: END_TS }]);
    expect(runCli(root, ["session-text", "off"], PERSON).status).toBe(0);
    const run = runCli(root, ["get", "#t1"]);
    expect(run.status).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toStartWith(
      "crank-mem: session text is off here; `crank-mem session-text on` shows it again.\n",
    );
  });
});

const PASSAGE_LINE = /^#t(\d+) (\d{4}-\d{2}-\d{2}) .*quokka/;
const HEADING = "Session text (open one: crank-mem get <id>):";
/** Two blocks of about 1,000 characters, each of which is one passage and each of which matches. */
const long = ["[USER]", "[ASSISTANT]"]
  .map((role) => `${role}\n${"quokka ledger ".repeat(72).trimEnd()}`)
  .join("\n\n");

describe("search --type text", () => {
  const SESSIONS = [
    { id: "old", text: long, endTs: "2026-01-02T23:30:00.000Z" },
    { id: "mid", text: "[USER]\nquokka ledger", endTs: "2026-01-10T12:00:00.000Z" },
    { id: "new", text: "[USER]\nquokka ledger", endTs: "2026-01-20T12:00:00.000Z" },
  ];
  const dayIn = (TZ: string, ts: string) =>
    new Date(ts).toLocaleDateString("en-CA", { timeZone: TZ });
  const lines = (stdout: string) => stdout.trimEnd().split("\n");

  test("lists one passage per session up to --limit, dated in the local zone, and --since narrows by the conversation's date", () => {
    const root = initedCopy();
    seedMemory(root, []);
    seedSessionText(root, SESSIONS);
    for (const TZ of ZONES) {
      const all = runCli(root, ["search", "--type", "text", "quokka"], { TZ });
      expect(all.status).toBe(0);
      const [heading, ...rows] = lines(all.stdout);
      expect(heading).toBe(HEADING);
      const dates = rows.map((row) => PASSAGE_LINE.exec(row)![2]);
      expect(dates.sort()).toEqual(SESSIONS.map((s) => dayIn(TZ, s.endTs)).sort());

      const limited = runCli(root, ["search", "--type", "text", "quokka", "--limit", "2"], { TZ });
      expect(lines(limited.stdout)).toHaveLength(3);

      const recent = runCli(root, ["search", "--type", "text", "quokka", "--since", "2026-01-05"], {
        TZ,
      });
      expect(
        lines(recent.stdout)
          .slice(1)
          .map((row) => PASSAGE_LINE.exec(row)![2])
          .sort(),
      ).toEqual([dayIn(TZ, SESSIONS[1]!.endTs), dayIn(TZ, SESSIONS[2]!.endTs)]);
    }
    expect(dayIn(ZONES[0]!, SESSIONS[0]!.endTs)).not.toBe(dayIn(ZONES[1]!, SESSIONS[0]!.endTs));
  });

  test("--type text with --file is a usage error", () => {
    const root = initedCopy();
    seedMemory(root, []);
    seedSessionText(root, SESSIONS);
    const run = runCli(root, ["search", "--type", "text", "quokka", "--file", "src/a.ts"]);
    expect(run).toMatchObject({ status: 1, stdout: "" });
    expect(run.stderr).toContain(SEARCH_USAGE);
  });

  test("--type text prints nothing where no text matches or the switch is off", () => {
    const root = initedCopy();
    seedMemory(root, []);
    expect(runCli(root, ["search", "--type", "text", "quokka"])).toMatchObject({
      status: 0,
      stdout: "",
    });
    seedSessionText(root, SESSIONS);
    expect(runCli(root, ["search", "--type", "text", "zzzunmatched"])).toMatchObject({
      status: 0,
      stdout: "",
    });
    expect(runCli(root, ["search", "--type", "text", "quokka"]).stdout).toStartWith(HEADING);
    expect(runCli(root, ["session-text", "off"], PERSON).status).toBe(0);
    const off = runCli(root, ["search", "--type", "text", "quokka"]);
    expect(off).toMatchObject({ status: 0, stdout: "" });
    expect(off.stderr).toContain(
      "crank-mem: session text is off here; `crank-mem session-text on` shows it again.\n",
    );
  });
});

describe("search shows session text under its ranked list", () => {
  const RANKED = [
    { title: "Quokka ledger habits", type: "decision" as const },
    { title: "Gizmo today" },
  ];
  const sessions = Array.from({ length: TEXT_LINES + 1 }, (_, i) => ({
    id: `s${i}`,
    text: long,
    endTs: `2026-01-${String(2 + i * 3).padStart(2, "0")}T12:00:00.000Z`,
  }));

  test("a plain search prints its ranked list unchanged, then one passage line per session up to the cap", () => {
    const bare = initedCopy();
    seedMemory(bare, RANKED);
    const withText = initedCopy();
    seedMemory(withText, RANKED);
    seedSessionText(withText, sessions);

    const ranked = runCli(bare, ["search", "quokka"]);
    const shown = runCli(withText, ["search", "quokka"]);
    expect(ranked.status).toBe(0);
    expect(shown.status).toBe(0);
    expect(ranked.stdout).toContain("Quokka ledger habits");
    expect(shown.stdout).toStartWith(ranked.stdout);

    const rest = shown.stdout.slice(ranked.stdout.length).split("\n");
    expect(rest.slice(0, 2)).toEqual(["", HEADING]);
    expect(rest.at(-1)).toBe("");
    const rows = rest.slice(2, -1);
    expect(rows).toHaveLength(TEXT_LINES);
    const dates = rows.map((row) => PASSAGE_LINE.exec(row)![2]);
    expect(new Set(dates).size).toBe(TEXT_LINES);
  });

  test("--type decision and --file print no section, and a project with no matching text prints none", () => {
    const root = initedCopy();
    seedMemory(root, RANKED);
    seedSessionText(root, sessions);
    expect(runCli(root, ["search", "quokka"]).stdout).toContain(HEADING);

    const decision = runCli(root, ["search", "quokka", "--type", "decision"]);
    expect(decision.status).toBe(0);
    expect(decision.stdout).toContain("Quokka ledger habits");
    expect(decision.stdout).not.toContain(HEADING);

    const file = runCli(root, ["search", "quokka", "--file", "a.ts"]);
    expect(file.status).toBe(0);
    expect(file.stdout).not.toContain(HEADING);

    const unmatched = runCli(root, ["search", "gizmo"]);
    expect(unmatched.status).toBe(0);
    expect(unmatched.stdout).toContain("Gizmo today");
    expect(unmatched.stdout).not.toContain(HEADING);
  });

  test("a search with no ranked hit prints the section with no empty line before it", () => {
    const root = initedCopy();
    seedMemory(root, []);
    seedSessionText(root, sessions.slice(0, 1));
    const run = runCli(root, ["search", "quokka"]);
    expect(run.status).toBe(0);
    const [heading, row, end] = run.stdout.split("\n");
    expect([heading, end]).toEqual([HEADING, ""]);
    expect(row).toMatch(PASSAGE_LINE);
    expect(run.stdout.split("\n")).toHaveLength(3);
  });
});

describe("where the commands run", () => {
  const COMMANDS = [
    ["search", "anchor"],
    ["timeline", "1"],
    ["get", "1"],
  ];

  test("each command works from a project subdirectory", () => {
    const root = initedCopy({ "src/a.ts": "export const a = 1;\n" });
    seedMemory(root, [{ title: "Anchor row" }]);
    expect(fs.existsSync(path.join(root, ".crank/memory.db"))).toBe(true);
    for (const args of COMMANDS) {
      const run = runCli(path.join(root, "src"), args);
      expect(run.status, args[0]).toBe(0);
      expect(run.stdout).toMatch(/^#1 \S+ discovery Anchor row\n/);
    }
    expect(runCli(path.join(root, "src"), ["outline", "a.ts"])).toMatchObject({
      status: 0,
      stdout: "a.ts\n",
    });
    const abs = path.join(root, "src/a.ts");
    expect(runCli(root, ["outline", abs])).toMatchObject({ status: 0, stdout: `${abs}\n` });
    const alias = path.join(tempDir("crank-alias-"), "root");
    fs.symlinkSync(root, alias);
    const aliased = path.join(alias, "src/a.ts");
    expect(runCli(root, ["outline", aliased])).toMatchObject({ status: 0, stdout: `${aliased}\n` });
  }, 20_000);

  test("outside any project each command prints the init hint and exits 1", () => {
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), "crank-recall-bare-"));
    for (const args of [
      ...COMMANDS,
      ["restore-memory"],
      ["digest", "on"],
      ["digest", "off"],
      ["session-text", "off"],
      ["session-text", "purge", "--yes"],
    ]) {
      const run = runCli(bare, args);
      expect(run.status, args[0]).toBe(1);
      expect(run.stderr).toContain("not initialized here");
      expect(fs.existsSync(path.join(bare, ".crank"))).toBe(false);
    }
  }, 20_000);
});
