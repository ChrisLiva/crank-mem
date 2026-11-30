import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { citationCheck, fileCitations, storeLinks } from "../src/hooks/lib/citations.ts";
import { hookBudget, type GitBudget } from "../src/hooks/lib/git-changes.ts";
import { projectName } from "../src/hooks/lib/owner.ts";
import { registerProject } from "../src/hooks/lib/registry.ts";
import {
  buildGraph,
  git,
  gitCommit,
  gitCommitAt,
  inZone,
  makeCrankProject,
  plantMemory,
  seedMemory,
  ZONES,
} from "./helpers.ts";

const FIRST = "2020-01-01T12:00:00Z";
const SECOND = "2020-03-01T12:00:00Z";
/** A date between the two commits, and one after both. */
const BETWEEN = "2020-01-15";
const AFTER = "2020-04-01";

function write(root: string, rel: string, text = "x\n"): void {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** The commit `root`'s HEAD names. */
const head = (root: string): string => git(root, "rev-parse", "HEAD").trim();

/**
 * Commits `root`'s files at FIRST, changes `changed` and renames `renamed` (old to new), commits at
 * SECOND, and returns both commits. `.crank/` stays out of the repo, so the graph built afterwards
 * is no change.
 */
function twoCommits(root: string, changed: string[], renamed: Record<string, string> = {}) {
  write(root, ".gitignore", ".crank/\n");
  git(root, "init", "-q", "-b", "main");
  gitCommitAt(root, "first", FIRST);
  const first = head(root);
  for (const rel of changed) write(root, rel, "changed\n");
  for (const [from, to] of Object.entries(renamed)) git(root, "mv", from, to);
  gitCommitAt(root, "second", SECOND);
  return { first, second: head(root) };
}

/**
 * A home root, a linked `pay` with a `code.db`, a linked `broken` without one, a linked `vendored`
 * that home also holds as a directory, and the `links` list. Each repo has two commits and changes
 * some files in the second. Home's `src/ghost.ts` is in its `code.db` and gone from disk.
 */
function fixture() {
  const home = makeCrankProject();
  const payRoot = makeCrankProject();
  const brokenRoot = makeCrankProject();
  for (const rel of [
    "src/a.ts",
    "src/ghost.ts",
    "lib/deep/widget.ts",
    "a/shared/dup.ts",
    "b/shared/dup.ts",
    "docs/onDisk.md",
    "vendored/x.ts",
  ])
    write(home, rel);
  write(home, "src/old.ts", "export const old = 1;\n");
  for (const rel of ["src/p.ts", "lib/q/r.ts", "notes/raw.md", "zzz.ts"]) write(payRoot, rel);
  write(payRoot, "src/pay-old.ts", "export const payOld = 1;\n");
  write(brokenRoot, "src/k.ts");
  const commits = twoCommits(
    home,
    ["src/a.ts", "lib/deep/widget.ts", "docs/onDisk.md", "vendored/x.ts"],
    {
      "src/old.ts": "src/new.ts",
    },
  );
  twoCommits(payRoot, ["src/p.ts", "lib/q/r.ts", "notes/raw.md"], {
    "src/pay-old.ts": "src/pay-new.ts",
  });
  twoCommits(brokenRoot, ["src/k.ts"]);
  buildGraph(home);
  buildGraph(payRoot);
  fs.rmSync(path.join(home, "src/ghost.ts"));
  const links = () => [
    { name: "pay", root: payRoot },
    { name: "broken", root: brokenRoot },
    { name: "vendored", root: payRoot },
  ];
  return {
    home,
    payRoot,
    brokenRoot,
    ...commits,
    resolve: (budget: GitBudget | null = hookBudget()) =>
      citationCheck({ root: home }, budget, { resolve: links }),
    ignore: () => citationCheck({ root: home }, hookBudget(), { ignore: links }),
  };
}

let built: ReturnType<typeof fixture> | undefined;
/** One fixture for the rows that only read it; the zone tests and the corrupt-db test write, so they build their own. */
const shared = () => (built ??= fixture());

const none = { missing: [], modified: [], moved: [] };
const missing = (...m: string[]) => ({ ...none, missing: m });
const modified = (...d: string[]) => ({ ...none, modified: d });
const moved = (from: string, to: string) => ({ ...none, moved: [{ from, to }] });

test("fileCitations keeps paths and basenames with an extension, minus ./ and :line", () => {
  expect(
    fileCitations(
      "`src/a.ts` `./lib/b.py:12` `c.md:3-9` `--force` `/abs/x.ts` `~/n.py` `src/*.py` `K=v.ts` `two words.ts` `fs.statSync` `noext`",
    ),
  ).toEqual(["src/a.ts", "lib/b.py", "c.md", "fs.statSync"]);
});

describe("a home citation", () => {
  /** `cite` dated by an `@sha` the note carries (`first`, `second`) or by a date alone (`between`, `after`). */
  const noted = (f: ReturnType<typeof fixture>, cite: string, anchor: string): string =>
    ({
      first: `${cite} (${BETWEEN} @${f.first})`,
      second: `${cite} (${BETWEEN} @${f.second})`,
      between: `${cite} (${BETWEEN})`,
      after: `${cite} (${AFTER})`,
    })[anchor]!;

  test.each([
    ["`src/a.ts`", "first", modified("src/a.ts")],
    ["`src/a.ts`", "second", none],
    ["`src/a.ts`", "between", modified("src/a.ts")],
    ["`src/a.ts`", "after", none],
    ["`src/ghost.ts`", "second", missing("src/ghost.ts")],
    ["`deep/widget.ts`", "first", modified("deep/widget.ts")],
    ["`deep/widget.ts`", "second", none],
    ["`widget.ts`", "between", modified("widget.ts")],
    ["`shared/dup.ts`", "first", none],
    ["`src/gone.ts`", "first", missing("src/gone.ts")],
    ["`gone.ts`", "first", none],
    ["`docs/onDisk.md`", "between", modified("docs/onDisk.md")],
    ["`docs/onDisk.md`", "after", none],
    ["`ep/widget.ts`", "first", missing("ep/widget.ts")],
    ["`src/old.ts`", "first", moved("src/old.ts", "src/new.ts")],
    ["`src/old.ts`", "between", moved("src/old.ts", "src/new.ts")],
    ["`src/old.ts`", "after", missing("src/old.ts")],
  ])("%s anchored at %s", (cite, anchor, expected) => {
    const f = shared();
    expect(f.resolve().status(noted(f, cite, anchor), null)).toEqual(expected);
  });

  test("each file is listed once, as cited", () => {
    const f = shared();
    const text = `\`./src/gone.ts:12\` and \`src/gone.ts\` and \`src/a.ts:3-9\` and \`src/a.ts\` (${BETWEEN})`;
    expect(f.resolve().status(text, null)).toEqual({
      ...none,
      missing: ["src/gone.ts"],
      modified: ["src/a.ts"],
    });
  });

  test("a base commit is the anchor ahead of the note's own sha and date", () => {
    const f = shared();
    const text = `\`src/a.ts\` (${AFTER} @${f.second})`;
    expect(f.resolve().status(text, null)).toEqual(none);
    expect(f.resolve().status(text, f.first)).toEqual(modified("src/a.ts"));
  });

  test("an anchor the checkout lacks, or git not answering, gives no modified or moved tag", () => {
    const f = shared();
    for (const text of [
      "`src/a.ts` (2020-01-15 @deadbeef12)",
      "`src/old.ts` (2020-01-15 @0000000)",
    ])
      expect(f.resolve().status(text, null).modified).toEqual([]);
    expect(f.resolve().status("`src/old.ts` (2020-01-15 @0000000)", null)).toEqual(
      missing("src/old.ts"),
    );
    expect(f.resolve(null).status(`\`src/a.ts\` (${BETWEEN}) \`src/ghost.ts\``, null)).toEqual(
      missing("src/ghost.ts"),
    );
  });

  test("a hostile anchor reads as no anchor", () => {
    const f = shared();
    expect(f.resolve().status("`src/a.ts` (2026-11-24 @--output=x)", null)).toEqual(none);
    expect(f.resolve().status("`src/a.ts` (2026-11-24 @--output=x)", "--output=x")).toEqual(none);
    expect(fs.existsSync(path.join(f.home, "x"))).toBe(false);
  });

  test("an uncommitted edit counts as changed since the note", () => {
    const f = fixture();
    const text = `\`src/stable.ts\` (${AFTER})`;
    write(f.home, "src/stable.ts");
    git(f.home, "add", "src/stable.ts");
    gitCommit(f.home, "stable", {
      GIT_AUTHOR_DATE: "2020-05-01T12:00:00Z",
      GIT_COMMITTER_DATE: "2020-05-01T12:00:00Z",
    });
    buildGraph(f.home);
    expect(f.resolve().status(text, null)).toEqual(none);
    write(f.home, "src/stable.ts", "edited\n");
    expect(f.resolve().status(text, null)).toEqual(modified("src/stable.ts"));
  });
});

describe("with no sha, a citation is modified past the end of the text's latest date", () => {
  for (const zone of ZONES) {
    test(zone, () => {
      inZone(zone, () => {
        const home = makeCrankProject();
        write(home, "a.ts");
        write(home, "b.ts");
        write(home, ".gitignore", ".crank/\n");
        git(home, "init", "-q", "-b", "main");
        gitCommitAt(home, "first", "2019-01-01T00:00:00Z");
        const first = head(home);
        const noon = new Date(2020, 0, 1, 12).toISOString();
        const nextDay = new Date(2020, 0, 2, 0, 0, 1).toISOString();
        write(home, "b.ts", "noon\n");
        gitCommitAt(home, "noon", noon);
        write(home, "a.ts", "next day\n");
        gitCommitAt(home, "next day", nextDay);
        buildGraph(home);
        const status = (text: string, base: string | null = null) =>
          citationCheck({ root: home }, hookBudget(), { resolve: () => [] }).status(text, base);
        const cites = "`a.ts` `b.ts`";
        expect(status(`${cites} (2020-01-01)`)).toEqual(modified("a.ts"));
        expect(status(`${cites} (2019-06-01), revised (2020-01-01)`)).toEqual(modified("a.ts"));
        expect(status(`${cites} (2020-01-02)`)).toEqual(none);
        expect(status(`${cites}`)).toEqual(none);
        expect(status(`${cites} (2020-01-02)`, first)).toEqual(modified("a.ts", "b.ts"));
      });
    });
  }
});

describe("a citation whose first segment names a linked project", () => {
  test.each([
    ["`pay/src/p.ts`", modified("pay/src/p.ts")],
    ["`pay/q/r.ts`", modified("pay/q/r.ts")],
    ["`pay/src/none.ts`", missing("pay/src/none.ts")],
    ["`pay/notes/raw.md`", modified("pay/notes/raw.md")],
    ["`pay/zzz.ts`", none],
    ["`pay/src/pay-old.ts`", moved("pay/src/pay-old.ts", "pay/src/pay-new.ts")],
  ])("resolves %s in that project, by the project's own history", (cite, expected) => {
    expect(shared().resolve().status(`${cite} (${BETWEEN})`, null)).toEqual(expected);
  });

  test("a home commit stamp never anchors a linked citation; the date does, in the linked repo", () => {
    const f = shared();
    const status = (text: string, base: string | null = null) => f.resolve().status(text, base);
    expect(status(`\`pay/src/p.ts\` (${BETWEEN} @${f.first})`)).toEqual(modified("pay/src/p.ts"));
    expect(status(`\`pay/src/p.ts\` (${AFTER} @${f.first})`)).toEqual(none);
    expect(status(`\`pay/src/p.ts\` (${AFTER})`, f.first)).toEqual(none);
    expect(status(`\`pay/src/p.ts\` (${BETWEEN})`, f.first)).toEqual(modified("pay/src/p.ts"));
    expect(status(`\`pay/src/p.ts\` and \`src/a.ts\` (${BETWEEN} @${f.second})`)).toEqual(
      modified("pay/src/p.ts"),
    );
  });

  for (const policy of ["resolve", "ignore"] as const) {
    test.each([
      ["`vendored/x.ts`", modified("vendored/x.ts")],
      ["`vendored/nope.ts`", missing("vendored/nope.ts")],
      ["`other/src/x.ts`", missing("other/src/x.ts")],
    ])(
      `under ${policy}, resolves %s at home when home holds the entry or no link names it`,
      (cite, expected) => {
        expect(shared()[policy]().status(`${cite} (${BETWEEN})`, null)).toEqual(expected);
      },
    );
  }

  test("is skipped under ignore", () => {
    expect(
      shared().ignore().status(`\`pay/src/p.ts\` and \`pay/src/none.ts\` (${BETWEEN})`, null),
    ).toEqual(none);
  });

  test("checks the disk alone when the linked code.db is absent or corrupt", () => {
    const f = fixture();
    const rows = () => {
      const check = f.resolve();
      return [
        check.status(`\`broken/src/k.ts\` (${BETWEEN})`, null),
        check.status(`\`broken/src/none.ts\` (${BETWEEN})`, null),
        check.status(`\`broken/none.ts\` (${BETWEEN})`, null),
        check.status(`\`broken/k.ts\` (${BETWEEN})`, null),
      ];
    };
    const expected = [modified("broken/src/k.ts"), missing("broken/src/none.ts"), none, none];
    expect(rows()).toEqual(expected);
    write(f.brokenRoot, ".crank/code.db", "not a database");
    expect(rows()).toEqual(expected);
  });
});

test("storeLinks lists a store's linked projects, and none when the store cannot be read", () => {
  const linked = makeCrankProject();
  registerProject(linked);
  const root = makeCrankProject();
  seedMemory(root, [], { links: [projectName(linked)] });
  expect(storeLinks(root)).toEqual([{ name: projectName(linked), root: linked }]);
  expect(storeLinks(makeCrankProject())).toEqual([]);
  for (const state of ["newer", "unreadable"] as const) {
    const r = makeCrankProject();
    plantMemory(r, state);
    expect(storeLinks(r)).toEqual([]);
  }
});
