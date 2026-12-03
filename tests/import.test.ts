import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  cleanup,
  git,
  gitCommitAt,
  hookContext,
  localDate,
  makeCrankHome,
  makeProject,
  plantMemory,
  plantPreferences,
  registerClone,
  runCli,
  runHook,
  seedBullets,
  stopDigests,
} from "./helpers.ts";
import { openStoreForWrite } from "../src/hooks/lib/memory.ts";
import { claudeSessionStart } from "./fixtures/payloads.ts";
import { initedCopy } from "./release-fixtures.ts";

afterEach(cleanup);

const TZ = "Pacific/Kiritimati";
const MOVED = /^crank-mem: moved .*$/gm;

const FIXTURE = `# Cerebrum

intro prose line
<!-- links: payments-api=0123456789abcdef0123456789abcdef01234567 -->

## Project Conventions
- **Style**: tabs (2026-01-02 @9a6627bb9e7c0123)

## User Preferences
- **Tone**: terse

## Memory
- **Wrapped**: first line
  second line
  - sub point (2026-02-03)
- **Dated**: fixed on 2026-03-04, seen 2026-01-05 in \`src/a.ts\`

## Key Learnings
- **Legacy**: learned

## Scratch
- not imported
stray line
`;

function cerebrumFile(root: string): string {
  return path.join(root, ".crank", "cerebrum.md");
}

function importedCopies(root: string, prefix = "cerebrum-"): string[] {
  const dir = path.join(root, ".crank", "backups", "imported");
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => name.startsWith(prefix) && name.endsWith(".md"))
    .sort();
}

/** A project holding `text` as its `.crank/cerebrum.md`, with no store. */
function projectWith(text: string): string {
  const root = initedCopy();
  for (const name of ["memory.db", "memory.db-wal", "memory.db-shm"])
    fs.rmSync(path.join(root, ".crank", name), { force: true });
  fs.writeFileSync(cerebrumFile(root), text);
  return root;
}

function upgrade(root: string): ReturnType<typeof runCli> {
  return runCli(root, ["upgrade"], { TZ });
}

function movedLines(stdout: string): string[] {
  return stdout.match(MOVED) ?? [];
}

function got(root: string, ...handles: string[]): ReturnType<typeof runCli> {
  return runCli(root, ["get", ...handles], { TZ });
}

describe("upgrade moves the cerebrum file into memory.db", () => {
  test("imported bullets rank older than a bullet the store already held, whatever their dates", () => {
    const root = initedCopy();
    seedBullets(root, [{ kind: "memory", text: "Stored first", checkedDate: "2026-01-02" }]);
    fs.writeFileSync(
      cerebrumFile(root),
      "## Memory\n- File one (2026-05-01)\n- File two (2026-05-02)\n",
    );
    expect(upgrade(root).status).toBe(0);
    const home = makeCrankHome();
    stopDigests(home);
    const lines = hookContext(
      runHook("src/hooks/session-start.ts", JSON.stringify(claudeSessionStart(root)), root, {
        CRANK_HOME: home,
        TZ: "UTC",
      }),
    ).split("\n");
    const memory = lines.indexOf("### Memory");
    expect(lines.slice(memory + 1, memory + 4)).toEqual([
      "- File one (2026-05-01)",
      "- File two (2026-05-02)",
      "- Stored first (2026-01-02)",
    ]);
  });

  test("each bullet under the five headings becomes a row, and the file is copied then deleted", () => {
    const root = projectWith(FIXTURE);
    expect(fs.existsSync(path.join(root, ".crank", "memory.db"))).toBe(false);
    const run = upgrade(root);
    expect(run.status).toBe(0);

    const copies = importedCopies(root);
    expect(copies).toHaveLength(1);
    const copy = path.join(fs.realpathSync(root), ".crank", "backups", "imported", copies[0]!);
    expect(movedLines(run.stdout)).toEqual([
      `crank-mem: moved 5 bullets from .crank/cerebrum.md into memory.db (4 lines left out; copy at ${copy}).`,
    ]);
    expect(fs.readFileSync(copy, "utf-8")).toBe(FIXTURE);
    expect(fs.existsSync(cerebrumFile(root))).toBe(false);
    expect(fs.existsSync(path.join(root, ".crank", "memory.db"))).toBe(true);

    const today = localDate(0, TZ);
    const read = got(root, "b1", "b2", "b3", "b4", "b5");
    expect(read.status).toBe(0);
    expect(read.stdout.split("\n").filter((line) => line !== "")).toEqual([
      `#b1 ${today} convention **Style**: tabs`,
      "checked: 2026-01-02 @9a6627bb9e7c",
      `#b2 ${today} convention **Tone**: terse`,
      `checked: ${today}`,
      `#b3 ${today} memory **Wrapped**: first line second line - sub point`,
      "checked: 2026-02-03",
      `#b4 ${today} memory **Dated**: fixed on 2026-03-04, seen 2026-01-05 in \`src/a.ts\``,
      "checked: 2026-03-04",
      `#b5 ${today} memory **Legacy**: learned`,
      `checked: ${today}`,
    ]);
    expect(got(root, "b6").status).toBe(1);
  });

  test("commit mode adds the git note to the line", () => {
    const root = projectWith(FIXTURE);
    const configFile = path.join(root, ".crank", "config.json");
    const config = JSON.parse(fs.readFileSync(configFile, "utf-8"));
    config.git = "commit";
    fs.writeFileSync(configFile, JSON.stringify(config, null, 2));
    const run = upgrade(root);
    expect(run.status).toBe(0);
    expect(movedLines(run.stdout)).toHaveLength(1);
    expect(movedLines(run.stdout)[0]).toEndWith("md). git will show the file as deleted.");
  });

  test("a second upgrade moves nothing, and a returning file adds no duplicate; a new bullet is redacted", () => {
    const root = projectWith(FIXTURE);
    expect(upgrade(root).status).toBe(0);
    expect(movedLines(upgrade(root).stdout)).toEqual([]);

    fs.writeFileSync(cerebrumFile(root), FIXTURE);
    const again = upgrade(root);
    expect(movedLines(again.stdout)).toHaveLength(1);
    expect(movedLines(again.stdout)[0]).toStartWith(
      "crank-mem: moved 0 bullets from .crank/cerebrum.md into memory.db (4 lines left out; copy at ",
    );
    expect(got(root, "b6").status).toBe(1);
    expect(importedCopies(root)).toHaveLength(2);

    // A bullet differing from a stored one only by case and spacing imports nothing.
    fs.writeFileSync(cerebrumFile(root), "## Project Conventions\n- **STYLE**:   Tabs\n");
    const twin = upgrade(root);
    expect(movedLines(twin.stdout)).toHaveLength(1);
    expect(movedLines(twin.stdout)[0]).toStartWith(
      "crank-mem: moved 0 bullets from .crank/cerebrum.md into memory.db (0 lines left out; copy at ",
    );
    expect(got(root, "b6").status).toBe(1);

    const token = "hf_" + "a1".repeat(17);
    fs.writeFileSync(
      cerebrumFile(root),
      `## do-not-repeat\n- **Fresh**: new one, token ${token}\n`,
    );
    const fresh = upgrade(root);
    expect(movedLines(fresh.stdout)).toHaveLength(1);
    expect(movedLines(fresh.stdout)[0]).toMatch(
      /^crank-mem: moved 1 bullets from \.crank\/cerebrum\.md into memory\.db \(0 lines left out; copy at /,
    );
    expect(got(root, "b6").stdout).toStartWith(
      `#b6 ${localDate(0, TZ)} memory **Fresh**: new one, token [redacted]\n`,
    );
  });

  test("a file with no bullet is copied and deleted, and creates no store", () => {
    const root = projectWith("# Cerebrum\n\n## Memory\n");
    const run = upgrade(root);
    expect(run.status).toBe(0);
    expect(movedLines(run.stdout)).toHaveLength(1);
    expect(movedLines(run.stdout)[0]).toStartWith(
      "crank-mem: moved 0 bullets from .crank/cerebrum.md into memory.db (0 lines left out; copy at ",
    );
    expect(fs.existsSync(path.join(root, ".crank", "memory.db"))).toBe(false);
    expect(importedCopies(root)).toHaveLength(1);
    expect(fs.existsSync(cerebrumFile(root))).toBe(false);
  });

  test("a failed copy leaves the file and inserts nothing; the next upgrade moves it", () => {
    const root = projectWith(FIXTURE);
    const backups = path.join(root, ".crank", "backups");
    fs.mkdirSync(backups, { recursive: true });
    fs.chmodSync(backups, 0o555);
    try {
      const run = upgrade(root);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("crank-mem: could not move .crank/cerebrum.md into memory.db (");
      expect(fs.readFileSync(cerebrumFile(root), "utf-8")).toBe(FIXTURE);
    } finally {
      fs.chmodSync(backups, 0o755);
    }
    const retry = upgrade(root);
    expect(retry.status).toBe(0);
    expect(movedLines(retry.stdout)[0]).toContain("moved 5 bullets");
    expect(movedLines(retry.stdout)[0]).toContain("(4 lines left out");
  });

  test("a failed archive copy leaves the file and inserts nothing; the next upgrade moves both", () => {
    const root = projectWith(FIXTURE);
    const archive = path.join(root, ".crank", "cerebrum-archive.md");
    fs.writeFileSync(archive, "## Memory\n- **Archived**: old\n");
    fs.chmodSync(archive, 0o000);
    try {
      const run = upgrade(root);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("crank-mem: could not move .crank/cerebrum.md into memory.db (");
      expect(fs.readFileSync(cerebrumFile(root), "utf-8")).toBe(FIXTURE);
      expect(got(root, "b1").status).toBe(1);
    } finally {
      fs.chmodSync(archive, 0o644);
    }
    const retry = upgrade(root);
    expect(retry.status).toBe(0);
    expect(movedLines(retry.stdout)[0]).toContain("moved 5 bullets");
    expect(fs.existsSync(archive)).toBe(false);
    expect(importedCopies(root, "cerebrum-archive-")).toHaveLength(1);
  });

  test.if(process.platform === "darwin")(
    "a file that cannot be removed stays in place with nothing imported; the next upgrade moves it",
    () => {
      const root = projectWith(FIXTURE);
      const flags = (flag: string) => Bun.spawnSync(["chflags", flag, cerebrumFile(root)]);
      flags("uchg");
      try {
        const run = upgrade(root);
        expect(run.status).toBe(1);
        expect(run.stderr).toContain(
          "crank-mem: could not move .crank/cerebrum.md into memory.db (",
        );
        expect(fs.readFileSync(cerebrumFile(root), "utf-8")).toBe(FIXTURE);
        expect(got(root, "b1").status).toBe(1);
      } finally {
        flags("nouchg");
      }
      const retry = upgrade(root);
      expect(retry.status).toBe(0);
      expect(movedLines(retry.stdout)[0]).toContain("moved 5 bullets");
    },
  );

  test("a store the write cannot open leaves the file and fails", () => {
    const root = projectWith(FIXTURE);
    plantMemory(root, "unreadable");
    const run = upgrade(root);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("crank-mem: could not move .crank/cerebrum.md into memory.db (");
    expect(fs.readFileSync(cerebrumFile(root), "utf-8")).toBe(FIXTURE);
  });

  test("the archive file is copied away and deleted, its contents not imported", () => {
    const root = initedCopy();
    fs.rmSync(cerebrumFile(root), { force: true });
    const archive = path.join(root, ".crank", "cerebrum-archive.md");
    fs.writeFileSync(archive, "## Memory\n- **Archived**: old\n");
    expect(upgrade(root).status).toBe(0);
    expect(fs.existsSync(archive)).toBe(false);
    const copies = importedCopies(root, "cerebrum-archive-");
    expect(copies).toHaveLength(1);
    expect(
      fs.readFileSync(path.join(root, ".crank", "backups", "imported", copies[0]!), "utf-8"),
    ).toBe("## Memory\n- **Archived**: old\n");
    const found = runCli(root, ["search", "Archived"], { TZ });
    expect(found.stdout).not.toContain("Archived");
  });
});

describe("upgrade recovers a cerebrum a pull deleted from git history", () => {
  const OLDER = "## Memory\n- **Older**: before the last edit\n";
  const CLAUSE =
    /^crank-mem: moved 5 bullets from \.crank\/cerebrum\.md \(git [0-9a-f]{12}\) into memory\.db \(4 lines left out; copy at .*\)\.$/m;

  /** A repo that committed `.crank/cerebrum.md` as each text in turn, then deleted it in a commit. */
  function deletedInGit(texts: string[]): string {
    const root = projectWith(texts[0]!);
    git(root, "init", "-q");
    texts.forEach((text, i) => {
      fs.writeFileSync(cerebrumFile(root), text);
      git(root, "add", "-f", ".crank/cerebrum.md");
      gitCommitAt(root, `cerebrum ${i}`, `2026-01-0${i + 1}T00:00:00Z`);
    });
    git(root, "rm", "-q", ".crank/cerebrum.md");
    gitCommitAt(root, "drop cerebrum", "2026-02-01T00:00:00Z");
    return root;
  }

  test("a store with no bullet rows takes the file as it stood before the deleting commit", () => {
    const root = deletedInGit([OLDER, FIXTURE]);
    expect(fs.existsSync(cerebrumFile(root))).toBe(false);
    const run = upgrade(root);
    expect(run.status).toBe(0);
    expect(run.stdout).toMatch(CLAUSE);
    expect(got(root, "b1").stdout).toStartWith(
      `#b1 ${localDate(0, TZ)} convention **Style**: tabs`,
    );
    expect(got(root, "b6").status).toBe(1);
    const copies = importedCopies(root);
    expect(copies).toHaveLength(1);
    expect(
      fs.readFileSync(path.join(root, ".crank", "backups", "imported", copies[0]!), "utf-8"),
    ).toBe(FIXTURE);
  });

  test("a second upgrade inserts no bullet and prints no moved line", () => {
    const root = deletedInGit([FIXTURE]);
    expect(upgrade(root).status).toBe(0);
    const again = upgrade(root);
    expect(again.status).toBe(0);
    expect(movedLines(again.stdout)).toEqual([]);
    expect(got(root, "b5").status).toBe(0);
    expect(got(root, "b6").status).toBe(1);
    expect(importedCopies(root)).toHaveLength(1);
  });

  test("a store whose only bullet row is archived takes nothing", () => {
    const root = deletedInGit([FIXTURE]);
    const [id] = seedBullets(root, [{ kind: "memory", text: "Held once" }]);
    const opened = openStoreForWrite(root);
    if (opened.status !== "open") throw new Error(`store is ${opened.status}`);
    try {
      opened.memory.recordConsolidation({
        outcome: "ok",
        startedMs: Date.now(),
        model: null,
        costUsd: 0,
        sent: [],
        decided: [],
        verdicts: [],
        edits: [{ op: "remove", id: id!, reason: "r" }],
        today: "2026-01-02",
        due: new Set(),
      });
    } finally {
      opened.memory.close();
    }
    const run = upgrade(root);
    expect(run.status).toBe(0);
    expect(movedLines(run.stdout)).toEqual([]);
    expect(got(root, "b2").status).toBe(1);
    expect(importedCopies(root)).toEqual([]);
  });

  test("a tracked file removed with no deleting commit takes nothing and exits 0", () => {
    const root = projectWith(FIXTURE);
    git(root, "init", "-q");
    git(root, "add", "-f", ".crank/cerebrum.md");
    gitCommitAt(root, "start", "2026-01-01T00:00:00Z");
    fs.rmSync(cerebrumFile(root));
    const run = upgrade(root);
    expect(run.status).toBe(0);
    expect(movedLines(run.stdout)).toEqual([]);
    expect(importedCopies(root)).toEqual([]);
  });

  test("a deleted file holding no bullet leaves no copy and prints no moved line", () => {
    const root = deletedInGit(["## Memory\n"]);
    const first = upgrade(root);
    expect(first.status).toBe(0);
    expect(movedLines(first.stdout)).toEqual([]);
    expect(importedCopies(root)).toEqual([]);
    expect(movedLines(upgrade(root).stdout)).toEqual([]);
  });
});

describe("the links line becomes store links", () => {
  const PAY_BULLET = "- **Pay**: see `payments-api/src/pay.ts`.";

  /** A project named `payments-api` holding `src/pay.ts`, registered in `home`; returns it with the id its config holds. */
  function payments(home: string): { root: string; id: string } {
    const root = initedCopy({ "src/pay.ts": "export const pay = 1;\n" });
    const configFile = path.join(root, ".crank", "config.json");
    const config = JSON.parse(fs.readFileSync(configFile, "utf-8"));
    fs.writeFileSync(configFile, JSON.stringify({ ...config, name: "payments-api" }));
    registerClone(root, home);
    return { root, id: JSON.parse(fs.readFileSync(configFile, "utf-8")).id };
  }

  test("an entry with a linkable id is a link the citation check and the stats count; a bad id adds none", () => {
    const home = makeCrankHome();
    const pay = payments(home);
    expect(pay.id).not.toBe("");
    const importer = projectWith(
      FIXTURE.replace(
        /<!-- links:.*-->/,
        `<!-- links: payments-api=${pay.id} bogus=../x weird=${"ab".repeat(20)}:x-->y -->`,
      ).replace("## Key Learnings", `${PAY_BULLET}\n\n## Key Learnings`),
    );
    stopDigests(home);
    const env = { CRANK_HOME: home, TZ };
    expect(runCli(importer, ["upgrade"], env).status).toBe(0);

    const start = () =>
      hookContext(
        runHook(
          "src/hooks/session-start.ts",
          JSON.stringify(claudeSessionStart(importer)),
          importer,
          env,
        ),
      );
    const ctx = start();
    expect(ctx).toContain("**Pay**: see `payments-api/src/pay.ts`.");
    expect(ctx).not.toContain("[cited file missing: payments-api");
    expect(ctx).toContain("- Search also covers linked projects: payments-api.\n");
    expect(ctx).not.toContain("bogus");
    expect(ctx).not.toContain("weird");
    expect(runCli(importer, ["stats"], env).stdout).toContain(
      "  linked projects:  1 of 1 resolve\n",
    );

    fs.rmSync(path.join(pay.root, "src/pay.ts"));
    expect(start()).toContain("[cited file missing: payments-api/src/pay.ts]");
  });
});

describe("nothing seeds the cerebrum file", () => {
  test("init creates none and upgrade seeds none", () => {
    const { root } = makeProject();
    const init = runCli(root, ["init", "--yes", "--codex", "skip"]);
    expect(init.status).toBe(0);
    expect(init.stdout).not.toContain("seeded");
    expect(fs.existsSync(cerebrumFile(root))).toBe(false);
    const run = upgrade(root);
    expect(run.status).toBe(0);
    expect(run.stdout).not.toContain("seeded");
    expect(fs.existsSync(cerebrumFile(root))).toBe(false);
  });
});

describe("upgrade moves the crank home's preferences file into preferences.db", () => {
  const PREFS = `# Preferences

loose text

- **Top**: above headings

## User Preferences
- **Tabs**: always (2026-01-02)

## Anything
- **Other**: too
`;
  const MOVED_PREFS = /^crank-mem: moved .* from preferences\.md into preferences\.db .*$/gm;

  function prefsHome(files: Record<string, string>): string {
    const home = makeCrankHome();
    stopDigests(home);
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(home, name), text);
    return home;
  }

  function copiesIn(home: string, prefix: string): string[] {
    const dir = path.join(home, "backups", "preferences", "imported");
    if (!fs.existsSync(dir)) return [];
    return fs
      .readdirSync(dir)
      .filter((name) => name.startsWith(prefix) && name.endsWith(".md"))
      .sort();
  }

  function inHome(root: string, home: string, ...args: string[]): ReturnType<typeof runCli> {
    return runCli(root, args, { CRANK_HOME: home, TZ });
  }

  test("every bullet becomes a user preference, and the file is copied then deleted, once", () => {
    const root = initedCopy();
    const home = prefsHome({ "preferences.md": PREFS });
    const run = inHome(root, home, "upgrade");
    expect(run.status).toBe(0);

    const copies = copiesIn(home, "preferences-2");
    expect(copies).toHaveLength(1);
    const copy = path.join(home, "backups", "preferences", "imported", copies[0]!);
    expect(run.stdout.match(MOVED_PREFS)).toEqual([
      `crank-mem: moved 3 bullets from preferences.md into preferences.db (1 lines left out; copy at ${copy}).`,
    ]);
    expect(fs.readFileSync(copy, "utf-8")).toBe(PREFS);
    expect(fs.existsSync(path.join(home, "preferences.md"))).toBe(false);

    const today = localDate(0, TZ);
    const read = inHome(root, home, "get", "u1", "u2", "u3");
    expect(read.status).toBe(0);
    expect(read.stdout.split("\n").filter((line) => line !== "")).toEqual([
      `#u1 ${today} preference **Top**: above headings`,
      `checked: ${today}`,
      `#u2 ${today} preference **Tabs**: always`,
      "checked: 2026-01-02",
      `#u3 ${today} preference **Other**: too`,
      `checked: ${today}`,
    ]);

    expect(inHome(root, home, "upgrade").stdout.match(MOVED_PREFS)).toBeNull();
  });

  test("upgrade --all over two projects moves the file once", () => {
    const home = prefsHome({});
    const first = initedCopy();
    const second = initedCopy();
    registerClone(first, home);
    registerClone(second, home);
    stopDigests(home);
    fs.writeFileSync(path.join(home, "preferences.md"), PREFS);
    const run = inHome(first, home, "upgrade", "--all");
    expect(run.status).toBe(0);
    expect(run.stdout.match(MOVED_PREFS)).toHaveLength(1);
    expect(run.stdout.match(MOVED_PREFS)![0]).toContain("moved 3 bullets");
    expect(fs.existsSync(path.join(home, "preferences.md"))).toBe(false);
  });

  test("a store that does not open leaves the file and fails, a newer one too", () => {
    const root = initedCopy();
    const broken = prefsHome({ "preferences.md": PREFS, "preferences.db": "xyz" });
    const newer = prefsHome({ "preferences.md": PREFS });
    plantPreferences(newer, "newer");
    for (const home of [broken, newer]) {
      const run = inHome(root, home, "upgrade");
      expect(run.status).toBe(1);
      expect(run.stderr).toContain(
        "crank-mem: could not move preferences.md into preferences.db (",
      );
      expect(fs.readFileSync(path.join(home, "preferences.md"), "utf-8")).toBe(PREFS);
    }
  });

  test("upgrade --all fails too when the preferences move fails, and leaves the file", () => {
    const root = initedCopy();
    const home = prefsHome({});
    registerClone(root, home);
    stopDigests(home);
    fs.writeFileSync(path.join(home, "preferences.md"), PREFS);
    fs.writeFileSync(path.join(home, "preferences.db"), "xyz");
    const run = inHome(root, home, "upgrade", "--all");
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("crank-mem: could not move preferences.md into preferences.db (");
    expect(fs.readFileSync(path.join(home, "preferences.md"), "utf-8")).toBe(PREFS);
  });

  test("the archive file is copied away and deleted, its contents not imported", () => {
    const root = initedCopy();
    const home = prefsHome({ "preferences-archive.md": "- **Old**: gone\n" });
    expect(inHome(root, home, "upgrade").status).toBe(0);
    expect(fs.existsSync(path.join(home, "preferences-archive.md"))).toBe(false);
    const copies = copiesIn(home, "preferences-archive-");
    expect(copies).toHaveLength(1);
    expect(
      fs.readFileSync(path.join(home, "backups", "preferences", "imported", copies[0]!), "utf-8"),
    ).toBe("- **Old**: gone\n");
    expect(inHome(root, home, "get", "u1").status).toBe(1);
  });
});
