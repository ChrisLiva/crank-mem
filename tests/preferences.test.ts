import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  appendRecords,
  cleanup,
  digestProject,
  hookContext,
  localDate,
  makeCrankHome,
  plantPreferences,
  readRecord,
  runCli,
  runHook,
  seedBullets,
  seedMemory,
  seedPreferences,
  temps,
  ZONES,
} from "./helpers.ts";
import { FIXTURE, journey, laterRecords, rerun, stop, type FakeScenario } from "./fake-claude.ts";
import { initedCopy } from "./release-fixtures.ts";
import { okStreamOf } from "./fixtures/claude-scenarios.ts";
import { SAMPLE_DIGEST } from "./fixtures/digest-output.ts";
import { claudeSessionStart } from "./fixtures/payloads.ts";
import { claudeCli, usageLines } from "./fixtures/usage-lines.ts";
import { projectName } from "../src/hooks/lib/owner.ts";
import { openPreferencesForWrite, preferencesPath } from "../src/hooks/lib/preferences-store.ts";

afterEach(cleanup);

const NO_BULLET = "crank-mem: no bullet found.\n";

describe("get prints preferences", () => {
  test("a preference a replace archived names its replacement as #u", () => {
    const root = initedCopy();
    const home = makeCrankHome();
    const [old] = seedPreferences(home, [{ text: "Prefers tabs" }]);
    const opened = openPreferencesForWrite(home);
    if (opened.status !== "open") throw new Error(`preferences are ${opened.status}`);
    try {
      opened.store.applyBulletEdits(
        [{ op: "replace", id: old!, text: "Prefers spaces", reason: "r", proposal: null }],
        "2026-01-02",
      );
    } finally {
      opened.store.close();
    }
    const out = runCli(root, ["get", `u${old}`], { CRANK_HOME: home }).stdout;
    expect(out).toContain(`replaced by: #u${old! + 1}\n`);
  });

  test("a preference prints its header in the local zone and its checked date, as u1 or #u1", () => {
    const root = initedCopy();
    const home = makeCrankHome();
    expect(seedPreferences(home, [{ text: "Prefers tabs", checkedDate: "2026-01-02" }])).toEqual([
      1,
    ]);
    expect(fs.existsSync(path.join(home, "preferences.db"))).toBe(true);
    for (const TZ of ZONES) {
      const expected = `#u1 ${localDate(0, TZ)} preference Prefers tabs\nchecked: 2026-01-02\n`;
      const run = runCli(root, ["get", "u1"], { CRANK_HOME: home, TZ });
      expect(run).toMatchObject({ status: 0, stdout: expected });
      expect(runCli(root, ["get", "#u1"], { CRANK_HOME: home, TZ }).stdout).toBe(expected);
    }
  });

  test("a store that is missing, not a database or newer prints nothing found", () => {
    const root = initedCopy();
    const home = makeCrankHome();
    const missing = runCli(root, ["get", "u1"], { CRANK_HOME: home });
    expect(missing).toMatchObject({ status: 1, stdout: "", stderr: NO_BULLET });
    fs.writeFileSync(preferencesPath(home), "xyz");
    const garbage = runCli(root, ["get", "u1"], { CRANK_HOME: home });
    expect(garbage).toMatchObject({ status: 1, stdout: "", stderr: NO_BULLET });
    fs.rmSync(preferencesPath(home));
    plantPreferences(home, "newer");
    const newer = runCli(root, ["get", "u1"], { CRANK_HOME: home });
    expect(newer).toMatchObject({ status: 1, stdout: "", stderr: NO_BULLET });
  });

  test("an empty store file reads as missing, and a later seed opens it", () => {
    const root = initedCopy();
    const home = makeCrankHome();
    fs.writeFileSync(preferencesPath(home), "");
    expect(runCli(root, ["get", "u1"], { CRANK_HOME: home }).stderr).toBe(NO_BULLET);
    expect(seedPreferences(home, [{ text: "Prefers tabs" }, { text: "prefers  TABS" }])).toEqual([
      1,
    ]);
    expect(runCli(root, ["get", "u1"], { CRANK_HOME: home }).stdout).toMatch(
      /^#u1 \S+ preference Prefers tabs\n/,
    );
  });

  test("a second seed into an existing store adds a new id, and get prints both", () => {
    const root = initedCopy();
    const home = makeCrankHome();
    expect(seedPreferences(home, [{ text: "Prefers tabs" }])).toEqual([1]);
    expect(seedPreferences(home, [{ text: "Prefers dark mode" }])).toEqual([2]);
    const run = runCli(root, ["get", "u1", "u2"], { CRANK_HOME: home });
    expect(run.status).toBe(0);
    expect(run.stdout).toMatch(/^#u1 .* Prefers tabs\n.*\n\n#u2 .* Prefers dark mode\n/s);
  });

  test("u handles mix with observation handles, the preferences block first when named first", () => {
    const root = initedCopy();
    const home = makeCrankHome();
    seedMemory(root, [{ title: "Gizmo today" }]);
    seedPreferences(home, [{ text: "Prefers tabs" }]);
    const blocks = (args: string[]) =>
      runCli(root, ["get", ...args], { CRANK_HOME: home })
        .stdout.trimEnd()
        .split("\n\n")
        .map((b) => b.split(" ")[0]);
    expect(blocks(["u1", "1"])).toEqual(["#u1", "#1"]);
    expect(blocks(["1", "u1"])).toEqual(["#1", "#u1"]);
    expect(blocks(["u1", "u9"])).toEqual(["#u1"]);
  });

  test("get records observation ids only, whatever preference handles it names", () => {
    const root = initedCopy();
    const home = makeCrankHome();
    seedMemory(root, [{ title: "Gizmo today" }]);
    seedPreferences(home, [{ text: "Prefers tabs" }]);
    expect(claudeCli(root, ["get", "u1", "1"], { CRANK_HOME: home }).status).toBe(0);
    expect(usageLines(root)).toEqual([
      expect.objectContaining({ channel: "get", requested: [1], found: [1] }),
    ]);
  });
});

describe("search returns preferences", () => {
  function scene() {
    const root = initedCopy();
    const home = makeCrankHome();
    seedBullets(root, [{ kind: "memory", text: "Tabs are four wide" }]);
    seedPreferences(home, [{ text: "Prefers tabs over spaces" }]);
    const search = (args: string[] = [], env: Record<string, string> = {}) =>
      runCli(root, ["search", "tabs", ...args], { CRANK_HOME: home, ...env });
    return { root, home, search };
  }
  const PREFERENCE = /^#u1 \S+ preference Prefers tabs over spaces$/;
  const lines = (stdout: string) => stdout.trimEnd().split("\n");

  test("a preference ranks after a project bullet at an equal score", () => {
    const { search } = scene();
    const [bullet, preference, ...rest] = lines(search().stdout);
    expect(bullet).toMatch(/^#b1 \S+ memory Tabs are four wide$/);
    expect(preference).toMatch(PREFERENCE);
    expect(rest).toEqual([]);
  });

  test("--limit cuts the preference when the project bullet fills it", () => {
    const { search } = scene();
    expect(lines(search(["--limit", "1"]).stdout)).toEqual([expect.stringMatching(/^#b1 /)]);
  });

  test("--type preference prints only preferences, and a project bullet type none", () => {
    const { search } = scene();
    expect(lines(search(["--type", "preference"]).stdout)).toEqual([
      expect.stringMatching(PREFERENCE),
    ]);
    expect(lines(search(["--type", "memory"]).stdout)).toEqual([expect.stringMatching(/^#b1 /)]);
    expect(search(["--type", "convention"]).stdout).toBe("");
    expect(search(["--type", "discovery"]).stdout).toBe("");
  });

  test("--file, --stale and a --since after the preference return no preference", () => {
    const { root, search } = scene();
    expect(search(["--stale"]).stdout).toBe("");
    expect(search(["--file", path.join(root, "package.json")]).stdout).not.toMatch(/#u1/);
    for (const TZ of ZONES) {
      expect(search(["--since", localDate(1, TZ)], { TZ }).stdout).toBe("");
      expect(search(["--since", localDate(0, TZ)], { TZ }).stdout).toMatch(/#u1/);
    }
  });

  test("--project adds the preferences once, whichever store it names", () => {
    const { root, search } = scene();
    const named = search(["--project", projectName(root)]);
    expect(lines(named.stdout).filter((l) => PREFERENCE.test(l))).toHaveLength(1);
  });

  test("a store that does not open adds no hit and no error", () => {
    const { home, search } = scene();
    fs.writeFileSync(preferencesPath(home), "xyz");
    const run = search();
    expect(lines(run.stdout)).toEqual([expect.stringMatching(/^#b1 /)]);
    expect(run.stderr.replace(/crank-mem: keyword search only[^\n]*\n/, "")).toBe("");
  });

  test("a preference hit writes no usage line under the crank home", () => {
    const { root, home } = scene();
    expect(
      claudeCli(root, ["search", "tabs", "--type", "preference"], { CRANK_HOME: home }).status,
    ).toBe(0);
    expect(fs.existsSync(path.join(home, ".crank"))).toBe(false);
    expect(usageLines(root)).toEqual([expect.objectContaining({ channel: "search", ids: [] })]);
  });
});

describe("consolidation keeps preferences in preferences.db", () => {
  const UTC = { TZ: "UTC" };
  const today = () => new Date().toISOString().slice(0, 10);
  const digestOf = (proposals: { kind: string; bullet: string }[]) => ({
    observations: [],
    summary: SAMPLE_DIGEST.summary,
    proposals: proposals.map((p) => ({ ...p, project: "session" })),
    stale: [],
  });
  const reply = (edits: object[], accepted: number[]) => ({
    lines: okStreamOf({
      edits,
      proposals: accepted.map((id) => ({ id, verdict: "accepted", reason: "r" })),
      stale: [],
    }),
  });

  /** A project with one bullet citing no file and `proposals` pending, a first job's digest and then `rest`'s replies. */
  function run(
    home: string,
    rest: FakeScenario[],
    proposals: { kind: "user_preference" | "memory"; bullet: string }[] = [],
  ) {
    const root = digestProject({}, temps);
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(path.join(root, "src/p.ts"), "export const p = 1;\n");
    seedBullets(root, [
      { kind: "memory", text: "**Plain**: the bullet cites no file", checkedDate: "2026-10-01" },
    ]);
    const [a] = seedMemory(root, [
      { title: "Probe row", narrative: "Reads p.", filesRead: ["src/p.ts"] },
    ]);
    seedMemory(root, [], { proposals, stale: [{ id: a!, reason: "a moved" }] });
    const transcript =
      fs.readFileSync(FIXTURE, "utf8") +
      "\n" +
      readRecord("p-read", "2026-01-02T03:04:31.000Z", path.join(root, "src/p.ts")) +
      "\n";
    const j = journey(root, [{ lines: okStreamOf(digestOf([])) }, ...rest], {
      transcript,
      home,
      env: UTC,
    });
    expect(j.job.status).toBe(0);
    return j;
  }
  const empty = { lines: okStreamOf({ edits: [], proposals: [], stale: [] }) };

  test("the request lists live preferences as [U<id>] lines with no heading", () => {
    const home = makeCrankHome();
    seedPreferences(home, [{ text: "Prefers spaces", archived: true }, { text: "Prefers tabs" }]);
    const j = run(home, [empty]);
    expect(j.fake.calls()[1]!.stdin).toContain(
      "[USER PREFERENCES]\n[U2] Prefers tabs (2026-01-02)\n",
    );
    expect(j.fake.calls()[1]!.stdin).not.toContain("[U1]");
  }, 30_000);

  test.each([
    ["is missing", (_home: string) => {}],
    ["is not a database", (home: string) => fs.writeFileSync(preferencesPath(home), "xyz")],
  ])(
    "the request has no preferences block when preferences.db %s",
    (_cause, plant) => {
      const home = makeCrankHome();
      plant(home);
      const j = run(home, [empty]);
      expect(j.fake.calls()[1]!.stdin).not.toContain("[USER PREFERENCES]");
    },
    30_000,
  );

  const DAILY = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.db$/;
  const snapshotsOf = (home: string) => path.join(home, "backups/preferences");
  const dailySnapshots = (home: string) =>
    fs.existsSync(snapshotsOf(home))
      ? fs.readdirSync(snapshotsOf(home)).filter((n) => DAILY.test(n))
      : [];

  const SPACES = "**Spaces**: two wide";
  const TABS = { kind: "user_preference", bullet: "Prefers spaces" } as const;
  const statsOf = (j: { root: string; home: string }) =>
    runCli(j.root, ["stats"], { CRANK_HOME: j.home }).stdout;
  const getOf = (j: { root: string; home: string }, handle: string) =>
    runCli(j.root, ["get", handle], { CRANK_HOME: j.home, ...UTC });
  const addSpaces = (proposal = 1) => ({
    op: "add",
    heading: "User Preferences",
    bullet: SPACES,
    proposal,
  });

  test("a preference accepted by consolidation lands in preferences.db and reaches every project in that home", () => {
    const home = makeCrankHome();
    seedPreferences(home, [{ text: "Prefers tabs" }]);
    const j = run(
      home,
      [
        reply(
          [
            addSpaces(),
            { op: "add", heading: "user preferences", bullet: "**Bare**: no proposal" },
            { op: "remove", user_bullet_id: 1, reason: "superseded" },
          ],
          [1],
        ),
      ],
      [TABS],
    );
    const day = today();
    expect(getOf(j, "u2").stdout).toBe(`#u2 ${day} preference ${SPACES}\nchecked: ${day}\n`);
    expect(getOf(j, "u1").stdout).toContain(`\narchived: ${day} superseded\n`);
    expect(runCli(j.root, ["search", "Bare"], { CRANK_HOME: home, ...UTC }).stdout).toBe("");
    expect(statsOf(j)).toContain("\n  proposals:        0\n");

    // Consolidation writes the stores and nothing else under the home or the project's .crank/.
    const names = (dir: string) => (fs.existsSync(dir) ? fs.readdirSync(dir) : []);
    expect(names(home).filter((n) => n.endsWith(".md"))).toEqual([]);
    expect(names(path.join(home, "backups/preferences")).filter((n) => n.endsWith(".md"))).toEqual(
      [],
    );
    const crank = path.join(j.root, ".crank");
    for (const gone of ["cerebrum.md", "cerebrum-archive.md", "backups/cerebrum"]) {
      expect(fs.existsSync(path.join(crank, gone))).toBe(false);
    }

    const start = (root: string, crankHome: string) =>
      hookContext(
        runHook("src/hooks/session-start.ts", JSON.stringify(claudeSessionStart(root)), root, {
          CRANK_HOME: crankHome,
          ...UTC,
        }),
      );
    const other = digestProject({}, temps);
    expect(start(other, home)).toContain(`### User Preferences\n- ${SPACES} (${day})`);
    expect(start(other, makeCrankHome())).not.toContain("### User Preferences");

    // The job's daily pass ran before consolidation: the one snapshot holds u1 live and no u2.
    expect(dailySnapshots(home)).toHaveLength(1);
    const again = journey(j.root, [{ lines: okStreamOf(digestOf([])) }, empty], {
      home,
      stem: "s2",
    });
    expect(again.job.status).toBe(0);
    const [snapshot] = dailySnapshots(home);
    expect(snapshot).toMatch(DAILY);
    expect(dailySnapshots(home)).toHaveLength(1);

    // restore-memory --user runs from a directory that is no project.
    const away = fs.mkdtempSync(path.join(os.tmpdir(), "crank-away-"));
    temps.push(away);
    const restore = (...args: string[]) =>
      runCli(away, ["restore-memory", ...args], { CRANK_HOME: home, ...UTC });
    const lines = restore("--user");
    expect(lines.status).toBe(0);
    const [first, second, ...more] = lines.stdout.split("\n");
    expect(first).toBe(`restored preferences.db from ${path.join(snapshotsOf(home), snapshot!)}`);
    expect(more).toEqual([""]);
    const saved = second!.replace("  the previous store is at ", "");
    expect(second).toBe(`  the previous store is at ${saved}`);
    expect(fs.existsSync(saved)).toBe(true);
    const u1 = getOf(j, "u1").stdout;
    expect(u1).toContain("Prefers tabs");
    expect(u1).not.toContain("archived:");
    expect(getOf(j, "u2").status).toBe(1);

    expect(restore("--user", saved).status).toBe(0);
    expect(getOf(j, "u2").stdout).toContain(SPACES);

    const fresh = makeCrankHome();
    expect(runCli(away, ["restore-memory", "--user"], { CRANK_HOME: fresh })).toMatchObject({
      status: 1,
      stdout: "",
      stderr: `crank-mem: no snapshot in ${snapshotsOf(fresh)}.\n`,
    });
    const bogus = restore("--bogus");
    expect(bogus.status).toBe(1);
    expect(bogus.stderr).toContain("crank-mem: unknown flag --bogus");
  }, 30_000);

  test("the daily pass trims preferences snapshots to 7, creates nothing for a missing store, and runs in upkeep-job", () => {
    const planted = makeCrankHome();
    seedPreferences(planted, [{ text: "Prefers tabs" }]);
    fs.mkdirSync(snapshotsOf(planted), { recursive: true });
    const old = [...Array(8).keys()].map((d) => `2026-01-0${d + 1}T00-00-00-000Z.db`);
    for (const name of old) {
      const file = path.join(snapshotsOf(planted), name);
      fs.writeFileSync(file, "x");
      const past = new Date(Date.parse("2026-01-01T00:00:00Z"));
      fs.utimesSync(file, past, past);
    }
    run(planted, [empty]);
    const kept = dailySnapshots(planted);
    expect(kept).toHaveLength(7);
    expect(kept).not.toContain(old[0]);

    const bare = makeCrankHome();
    run(bare, [empty]);
    expect(fs.existsSync(preferencesPath(bare))).toBe(false);
    expect(fs.existsSync(snapshotsOf(bare))).toBe(false);

    const fresh = makeCrankHome();
    seedPreferences(fresh, [{ text: "Prefers tabs" }]);
    const root = digestProject({}, temps);
    expect(runCli(root, ["upkeep-job", root], { CRANK_HOME: fresh }).status).toBe(0);
    expect(dailySnapshots(fresh)).toHaveLength(1);
  }, 60_000);

  test.each([
    [
      "a duplicate of a live preference keeps the model's verdict",
      [{ op: "add", heading: "User Preferences", bullet: "prefers  TABS", proposal: 1 }],
      0,
    ],
    [
      "a replace of a preference that is not live withholds it",
      [{ op: "replace", user_bullet_id: 99, bullet: SPACES, reason: "r", proposal: 1 }],
      1,
    ],
    [
      "a duplicate of an archived preference withholds it",
      [
        { op: "remove", user_bullet_id: 1, reason: "r" },
        { op: "add", heading: "User Preferences", bullet: "Prefers tabs", proposal: 1 },
      ],
      1,
    ],
  ])(
    "an edit skipped in the preferences settles its proposal: %s",
    (_name, edits, pending) => {
      const home = makeCrankHome();
      seedPreferences(home, [{ text: "Prefers tabs" }]);
      const j = run(home, [reply(edits, [1])], [TABS]);
      expect(statsOf(j)).toContain(`\n  proposals:        ${pending}\n`);
      expect(getOf(j, "u2").status).toBe(1);
    },
    30_000,
  );

  test("a write to preferences.db that fails leaves its proposal pending and the run ok, and a rerun lands it", () => {
    const home = makeCrankHome();
    seedPreferences(home, [{ text: "Prefers tabs" }]);
    const stores = ["", "-wal", "-shm"].map((suffix) => `${preferencesPath(home)}${suffix}`);
    fs.chmodSync(stores[0]!, 0o444);
    let j;
    try {
      j = run(
        home,
        [reply([addSpaces()], [1]), { lines: okStreamOf(digestOf([])) }, reply([addSpaces()], [1])],
        [TABS],
      );
      expect(statsOf(j)).toMatch(/^  consolidation:    .*\(ok\)$/m);
      expect(statsOf(j)).toContain("\n  proposals:        1\n");
      expect(getOf(j, "u2").status).toBe(1);
    } finally {
      for (const file of stores) if (fs.existsSync(file)) fs.chmodSync(file, 0o644);
    }
    appendRecords(j.transcript, laterRecords("retry").records);
    stop(j);
    expect(rerun(j, 10_000, UTC, ["--consolidate-every-ms", "1"]).status).toBe(0);
    expect(getOf(j, "u2").stdout).toContain(`preference ${SPACES}\n`);
    expect(statsOf(j)).toContain("\n  proposals:        0\n");
  }, 30_000);

  test("a preferences.db that does not open leaves its proposal pending and the run ok", () => {
    const home = makeCrankHome();
    plantPreferences(home, "newer");
    const j = run(home, [reply([addSpaces()], [1])], [TABS]);
    expect(statsOf(j)).toMatch(/^  consolidation:    .*\(ok\)$/m);
    expect(statsOf(j)).toContain("\n  proposals:        1\n");
    expect(getOf(j, "u1").status).toBe(1);
  }, 30_000);

  const FIRST = "**First**: one";
  const addFirst = (proposal: number) => ({
    op: "add",
    heading: "User Preferences",
    bullet: FIRST,
    proposal,
  });
  const PREFERENCE_PROPOSALS = [
    { kind: "memory", bullet: "**Project**: a project add" },
    { kind: "user_preference", bullet: FIRST },
  ] as const;

  test("a run with project edits only creates no preferences.db, and the first accepted preference creates it", () => {
    const home = makeCrankHome();
    const j = run(
      home,
      [
        reply(
          [{ op: "add", heading: "Memory", bullet: "**Project**: a project add", proposal: 1 }],
          [1],
        ),
        { lines: okStreamOf(digestOf([])) },
        reply([addFirst(2)], [2]),
      ],
      [...PREFERENCE_PROPOSALS],
    );
    expect(fs.existsSync(preferencesPath(home))).toBe(false);
    appendRecords(j.transcript, laterRecords("first").records);
    stop(j);
    expect(rerun(j, 10_000, UTC, ["--consolidate-every-ms", "1"]).status).toBe(0);
    expect(getOf(j, "u1").stdout).toBe(`#u1 ${today()} preference ${FIRST}\nchecked: ${today()}\n`);
  }, 30_000);

  test("an add routes by its heading, whatever user_bullet_id it names, and does not fail the run's preference edits", () => {
    const home = makeCrankHome();
    const j = run(
      home,
      [
        reply(
          [
            {
              op: "add",
              heading: "Memory",
              user_bullet_id: 1,
              bullet: "**Project**: a project add",
              proposal: 1,
            },
            addFirst(2),
          ],
          [1, 2],
        ),
      ],
      [...PREFERENCE_PROPOSALS],
    );
    expect(getOf(j, "u1").stdout).toBe(`#u1 ${today()} preference ${FIRST}\nchecked: ${today()}\n`);
    expect(getOf(j, "b2").stdout).toContain(" memory **Project**: a project add\n");
    expect(statsOf(j)).toContain("\n  proposals:        0\n");
  }, 30_000);

  test("an add that takes the preferences past 150 lines is skipped and its proposal stays pending", () => {
    const home = makeCrankHome();
    seedPreferences(
      home,
      Array.from({ length: 149 }, (_, i) => ({ text: `**Preference ${i}**: a short one` })),
    );
    const j = run(home, [reply([addFirst(1)], [1])], [PREFERENCE_PROPOSALS[1]]);
    expect(statsOf(j)).toContain("\n  proposals:        1\n");
    expect(getOf(j, "u150").status).toBe(1);
  }, 30_000);
});
