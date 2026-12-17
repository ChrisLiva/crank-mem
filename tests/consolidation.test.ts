import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { consolidationRequest } from "../src/daemon/consolidate.ts";
import { isSensitiveFile } from "../src/hooks/lib/config.ts";
import { memoryPath } from "../src/hooks/lib/memory.ts";
import type { ProposalKind } from "../src/hooks/lib/wire.ts";
import {
  buildGraph,
  appendRecords,
  cleanup,
  digestProject,
  commitFileAt,
  commitLaterChange,
  git,
  gitCommit,
  gitCommitAt,
  makeCrankHome,
  readRecord,
  runCli,
  runHook,
  seedBullets,
  seedMemory,
  temps,
  tempDir,
  userRecord,
} from "./helpers.ts";
import {
  type FakeScenario,
  type Journey,
  FIXTURE,
  TOKEN,
  expectStopped,
  journey,
  laterRecords,
  rerun,
  search,
  stop,
} from "./fake-claude.ts";
import {
  okStream,
  okStreamOf,
  status401Stream,
  status500Stream,
} from "./fixtures/claude-scenarios.ts";
import { SAMPLE_DIGEST } from "./fixtures/digest-output.ts";
import { claudeSessionStart } from "./fixtures/payloads.ts";
import { V1_DDL } from "./fixtures/schema-v1.ts";
import { V2_DDL } from "./fixtures/schema-v2.ts";
import { V3_DDL } from "./fixtures/schema-v3.ts";
import { V4_DDL } from "./fixtures/schema-v4.ts";
import { workspace } from "./workspace.ts";

afterEach(cleanup);

/** The two bullets the first journey starts from, as `seedBullets` takes them. */
const LOCK_BULLETS = [
  {
    kind: "memory" as const,
    text: "**Lock retry**: `src/lock.ts` → `withLock` retries EEXIST for 2 seconds",
    checkedDate: "2026-10-01",
  },
  {
    kind: "memory" as const,
    text: "**Scanner**: `src/scan.ts` → `walk` skips symlinks",
    checkedDate: "2026-10-01",
  },
];

/** The consolidation call's deny rules: the sensitive-file filter as `Read(<glob>)`, in the probed order (ADR 0011). */
const DENY_SETTINGS = JSON.stringify({
  disableAllHooks: true,
  permissions: {
    deny: [
      "**/.npmrc",
      "**/.netrc",
      "**/.htpasswd",
      "**/.pgpass",
      "**/*.pem",
      "**/*.key",
      "**/*.p8",
      "**/*.p12",
      "**/*.pfx",
      "**/*.keystore",
      "**/*.jks",
      "**/*.ppk",
      "**/*.kdbx",
      "**/*.tfstate",
      "**/.env",
      "**/*.env",
      "**/.envrc",
      "**/.env.*",
      "**/id_rsa*",
      "**/id_dsa*",
      "**/id_ecdsa*",
      "**/id_ed25519*",
      "**/*credential*",
      "**/secrets.json",
      "**/secrets.yaml",
      "**/secrets.yml",
      "**/secrets.toml",
    ].map((g) => `Read(${g})`),
  },
});

/** The names `tests/config.test.ts` → describe `isSensitiveFile` checks, plus two near misses. */
const FILTER_NAMES = [
  ".env",
  ".env.local",
  "prod.env",
  ".envrc",
  "server.pem",
  "id_rsa",
  "id_ed25519.pub",
  "aws-credentials.json",
  "secrets.yaml",
  ".npmrc",
  "app.key",
  "terraform.tfstate",
  "index.ts",
  "README.md",
  "environment.ts",
  "keyboard.ts",
  "foo.envelope",
  "env.ts",
  "id_token.ts",
  "secrets.txt",
];

/** Writes `.crank/memory.db` at schema version 4 with one ok consolidation run that started at `startedMs`. */
function writeV4Store(root: string, startedMs: number): void {
  const mod = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
  const db = new mod.DatabaseSync(memoryPath(root));
  db.exec("PRAGMA journal_mode=WAL");
  for (const ddl of [V1_DDL, V2_DDL, V3_DDL, V4_DDL]) db.exec(ddl);
  db.exec("PRAGMA user_version = 4");
  db.prepare(
    "INSERT INTO consolidations (started_at, finished_at, outcome, model, cost_usd) VALUES (?, ?, 'ok', 'haiku', 0)",
  ).run(startedMs, startedMs + 1000);
  db.close();
}

const digestOf = (
  proposals: { kind: string; bullet: string }[],
  stale: { id: number; reason: string }[] = [],
) => ({
  observations: [],
  summary: SAMPLE_DIGEST.summary,
  proposals: proposals.map((p) => ({ ...p, project: "session" })),
  stale: stale.map((f) => ({ id: `#${f.id}`, reason: f.reason })),
});

/** The value after `flag` in a recorded argv. */
const flagValue = (argv: string[], flag: string): string => argv[argv.indexOf(flag) + 1]!;

describe("digest feeds consolidation", () => {
  test("the first job stores a proposal and a flag that its consolidation reviews, and later jobs consolidate only when due", () => {
    const root = digestProject({ git: "commit" }, temps);
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(path.join(root, "src/lock.ts"), "export const LOCK_RETRY_MS = 5000;\n");
    fs.writeFileSync(path.join(root, "src/scan.ts"), "export function walk() {}\n");
    seedBullets(root, LOCK_BULLETS);
    git(root, "init", "-q");
    // Older than every bullet citing them, so no bullet is re-checked until step 4.
    gitCommitAt(root, "init", "2026-01-01T00:00:00Z");
    const [a, b] = seedMemory(root, [
      {
        title: "Lock retry is two seconds",
        narrative: "withLock retries EEXIST for 2 seconds.",
        filesRead: ["src/lock.ts"],
      },
      {
        title: "Lock writes are atomic",
        narrative: "The index is written to a temp file and renamed.",
        filesRead: ["src/lock.ts"],
      },
    ]);
    const transcript =
      [
        userRecord("c-0", "2026-01-02T00:00:00.000Z", "change the lock retry window ".repeat(80)),
        readRecord("c-1", "2026-01-02T00:00:01.000Z", path.join(root, "src/lock.ts")),
      ].join("\n") + "\n";
    const output = digestOf(
      [
        {
          kind: "memory",
          bullet:
            "**Lock constant**: `src/lock.ts` → `LOCK_RETRY_MS` holds the retry window (2026-11-01)",
        },
        { kind: "memory", bullet: "   " },
      ],
      [
        { id: a!, reason: "the session changed  the retry to 5 s; token " + TOKEN },
        { id: 999, reason: "unlisted" },
      ],
    );
    const consolidation1 = okStreamOf({
      edits: [
        {
          op: "add",
          heading: "Memory",
          bullet: "**Lock constant**: `src/lock.ts` → `LOCK_RETRY_MS` holds the retry window",
          proposal: 1,
        },
        { op: "replace", bullet_id: 2 },
        { op: "add", heading: "Memory", bullet: "**X**", proposal: 77 },
      ],
      proposals: [{ id: 1, verdict: "accepted", reason: "LOCK_RETRY_MS exists" }],
      stale: [{ id: a, verdict: "confirmed" }],
    });
    const scenarios = [
      { lines: okStreamOf(output) },
      { lines: consolidation1 },
      {
        lines: okStreamOf(
          digestOf([
            { kind: "memory", bullet: "**Scan depth**: `src/scan.ts` → `walk` stops at 8 levels" },
            { kind: "memory", bullet: "**Lock retry**: `src/lock.ts` → `withLock` retries EEXIST" },
          ]),
        ),
      },
      { lines: okStreamOf(digestOf([])) },
      {
        lines: okStreamOf({
          edits: [],
          proposals: [
            { id: 2, verdict: "rejected", reason: "already said" },
            { id: 3, verdict: "accepted", reason: "already covered" },
          ],
          stale: [],
        }),
      },
      { lines: okStreamOf(digestOf([])) },
      {
        lines: okStreamOf(
          digestOf(
            [
              {
                kind: "memory",
                bullet:
                  "**Lock constant**: `src/lock.ts` → `LOCK_RETRY_MS` holds the retry window (2026-11-04)",
              },
              { kind: "memory", bullet: "**Token rule**: never log " + TOKEN },
            ],
            [
              { id: b!, reason: "first reason" },
              { id: b!, reason: "second reason" },
              { id: 999, reason: "unlisted" },
            ],
          ),
        ),
      },
      {
        lines: okStreamOf({
          edits: [
            {
              op: "replace",
              bullet_id: 1,
              bullet: "**Lock retry**: `src/lock.ts` → `withLock` retries EEXIST for 5 seconds",
              reason: "retry is 5 s now",
            },
            { op: "remove", bullet_id: 2, reason: "scanner rewritten" },
            { op: "remove", bullet_id: 42, reason: "unknown" },
          ],
          proposals: [],
          stale: [
            { id: b, verdict: "cleared" },
            { id: a, verdict: "cleared" },
          ],
        }),
      },
    ];
    const j = journey(root, scenarios, { transcript, env: { TZ: "UTC" } });
    const { home, fake, job } = j;

    const stdin = fake.calls()[0]!.stdin;
    expect(stdin).toContain(
      "[CEREBRUM]\n## Project Conventions\n## Memory\n- **Lock retry**: `src/lock.ts` → `withLock` retries EEXIST for 2 seconds (2026-10-01)\n",
    );
    const lineB = stdin.indexOf(
      `\n#${b} discovery Lock writes are atomic: The index is written to a temp file and renamed.\n`,
    );
    const lineA = stdin.indexOf(
      `\n#${a} discovery Lock retry is two seconds: withLock retries EEXIST for 2 seconds.\n`,
    );
    expect(lineB).toBeGreaterThan(-1);
    expect(lineA).toBeGreaterThan(lineB);
    expect(stdin).toContain("\n\n[TRANSCRIPT]\n");
    expect(job.status).toBe(0);

    expect(search(root, "Lock retry")).not.toContain(`#${a} `);
    const withStale = runCli(root, ["search", "Lock retry", "--stale"]);
    expect(withStale.status).toBe(0);
    expect(withStale.stdout).toMatch(
      new RegExp(`^#${a} \\S+ discovery \\[stale\\] Lock retry is two seconds$`, "m"),
    );
    const got = runCli(root, ["get", String(a)]);
    expect(got.status).toBe(0);
    const staleLine = got.stdout.split("\n")[2]!;
    expect(staleLine.startsWith("stale: ")).toBe(true);
    expect(staleLine).toContain("[redacted]");
    expect(got.stdout).not.toContain(TOKEN);
    const stats = runCli(root, ["stats"], { CRANK_HOME: home }).stdout;
    expect(stats).toContain("\n  proposals:        0\n");
    expect(stats).toContain("\n  stale:            1\n");
    expect(stats).toMatch(/^  consolidation:    \d+s ago \(ok\)$/m);

    // Step 1's consolidation: the project's read-only tools, its deny rules and cwd, and the same env.
    const calls = fake.calls();
    expect(calls.length).toBe(2);
    const [digestCall, call] = [calls[0]!, calls[1]!];
    const req = consolidationRequest([], { proposals: [], stale: [] });
    const swapped: Record<string, string> = {
      "--tools": "Read,Grep,Glob",
      "--max-turns": "40",
      "--settings": DENY_SETTINGS,
      "--system-prompt": req.system,
      "--json-schema": JSON.stringify(req.schema),
    };
    expect(call.argv).toEqual(
      digestCall.argv.map((arg, i) => swapped[digestCall.argv[i - 1]!] ?? arg),
    );
    expect(call.cwd).toBe(fs.realpathSync(root));
    expect(call.env).toEqual(digestCall.env);
    expect(call.stdin).toBe(
      "[CEREBRUM]\n## Project Conventions\n## Memory\n" +
        "[B1] **Lock retry**: `src/lock.ts` → `withLock` retries EEXIST for 2 seconds (2026-10-01)\n" +
        "[B2] **Scanner**: `src/scan.ts` → `walk` skips symlinks (2026-10-01)\n\n" +
        "[PROPOSALS]\n[P1] (memory) **Lock constant**: `src/lock.ts` → `LOCK_RETRY_MS` holds the retry window (2026-11-01)\n\n" +
        `[STALE]\n[O${a}] Lock retry is two seconds: withLock retries EEXIST for 2 seconds. | flagged: the session changed the retry to 5 s; token [redacted]\n`,
    );
    const today = new Date().toISOString().slice(0, 10);
    const headNow = () => git(root, "rev-parse", "--short=12", "HEAD").trim();
    const head1 = headNow();
    const getLines = (...handles: string[]) =>
      runCli(root, ["get", ...handles], { TZ: "UTC" })
        .stdout.trimEnd()
        .split("\n");
    const constant = [
      `#b3 ${today} memory **Lock constant**: \`src/lock.ts\` → \`LOCK_RETRY_MS\` holds the retry window`,
      `checked: ${today} @${head1}`,
      "from: proposal 1",
    ];
    expect(getLines("b3")).toEqual(constant);
    expect(getLines("b1", "b2").filter((l) => l.startsWith("archived:"))).toEqual([]);

    // The deny rules match the sensitive-file filter.
    const deny: string[] = JSON.parse(flagValue(call.argv, "--settings")).permissions.deny;
    const globs = deny.map((rule) => /^Read\((?<glob>.+)\)$/.exec(rule)!.groups!.glob!);
    for (const name of FILTER_NAMES) {
      expect([name, globs.some((g) => path.matchesGlob("src/" + name, g))]).toEqual([
        name,
        isSensitiveFile(name),
      ]);
    }

    // Step 2: inside the 2-hour window, only the digest runs.
    const statsOf = () => runCli(root, ["stats"], { CRANK_HOME: home }).stdout;
    appendRecords(j.transcript, laterRecords("s2").records);
    stop(j);
    expect(rerun(j).status).toBe(0);
    expect(fake.calls().length).toBe(3);
    expect(statsOf()).toContain("\n  proposals:        2\n");

    // Step 3: a 1 ms window runs both calls, and a consolidation that applies no edit writes nothing:
    // a rejected proposal and an accepted one with no edit are both decided.
    appendRecords(j.transcript, laterRecords("s3").records);
    stop(j);
    expect(rerun(j, 10_000, {}, ["--consolidate-every-ms", "1"]).status).toBe(0);
    expect(fake.calls().length).toBe(5);
    expect(statsOf()).toContain("\n  proposals:        0\n");
    expect(getLines("b3")).toEqual(constant);

    // Step 3b: nothing waits, so only the digest runs.
    appendRecords(j.transcript, laterRecords("s3b").records);
    stop(j);
    expect(rerun(j, 10_000, {}, ["--consolidate-every-ms", "1"]).status).toBe(0);
    expect(fake.calls().length).toBe(6);

    // Step 4: src/lock.ts changes in a commit after every bullet's date, with no scan, so the bullets citing it are re-checked.
    commitLaterChange(root, "src/lock.ts");
    appendRecords(j.transcript, [
      ...laterRecords("s4").records,
      readRecord("s4-read", "2026-01-03T00:00:03.000Z", path.join(root, "src/lock.ts")),
    ]);
    stop(j);
    expect(rerun(j, 10_000, { TZ: "UTC" }, ["--consolidate-every-ms", "1"]).status).toBe(0);
    expect(fake.calls().length).toBe(8);
    const step4 = fake.calls()[7]!.stdin;
    expect(step4.split("\n").filter((l) => l.startsWith("[B"))).toEqual([
      "[B1] RECHECK **Lock retry**: `src/lock.ts` → `withLock` retries EEXIST for 2 seconds (2026-10-01)",
      "[B2] **Scanner**: `src/scan.ts` → `walk` skips symlinks (2026-10-01)",
      `[B3] RECHECK **Lock constant**: \`src/lock.ts\` → \`LOCK_RETRY_MS\` holds the retry window (${today} @${head1})`,
    ]);
    expect(step4).toContain(
      "\n\n[PROPOSALS]\n[P4] (memory) **Token rule**: never log [redacted]\n\n[STALE]\n",
    );
    const staleLines = step4
      .slice(step4.indexOf("[STALE]\n"))
      .split("\n")
      .filter((l) => l.startsWith("[O"));
    expect(staleLines.length).toBe(1);
    expect(staleLines[0]!.startsWith(`[O${b}] `)).toBe(true);
    expect(staleLines[0]!.endsWith("| flagged: first reason")).toBe(true);

    const step4Stats = statsOf();
    expect(step4Stats).toContain("\n  proposals:        1\n");
    expect(step4Stats).toContain("\n  stale:            1\n");
    expect(search(root, "Lock writes")).toContain(`#${b} `);
    expect(search(root, "Lock retry")).not.toContain(`#${a} `);
    expect(getLines("b1").slice(2)).toEqual([
      `archived: ${today} retry is 5 s now`,
      "replaced by: #b4",
    ]);
    expect(getLines("b2").slice(2)).toEqual([`archived: ${today} scanner rewritten`]);
    // The replacement and the rechecked bullet the model left alone both carry the run's commit.
    const head4 = headNow();
    expect(head4).not.toBe(head1);
    expect(getLines("b4").slice(0, 2)).toEqual([
      `#b4 ${today} memory **Lock retry**: \`src/lock.ts\` → \`withLock\` retries EEXIST for 5 seconds`,
      `checked: ${today} @${head4}`,
    ]);
    expect(getLines("b3")[1]).toBe(`checked: ${today} @${head4}`);
    expect(git(root, "rev-list", "--count", "HEAD")).toBe("2\n");
  }, 90_000);
});

describe("bullets whose cited files changed", () => {
  test("before any ok run, the bullet's own date decides, and a due bullet alone triggers the run", () => {
    const root = digestProject({}, temps);
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(path.join(root, "src/a.ts"), "export const a = 1;\n");
    git(root, "init", "-q");
    gitCommitAt(root, "init", "2025-12-01T00:00:00Z");
    commitLaterChange(root, "src/a.ts");
    buildGraph(root);
    seedBullets(root, [
      { kind: "memory", text: "**A**: `src/a.ts` → `a` holds one", checkedDate: "2026-01-01" },
      {
        kind: "memory",
        text: "**Gone**: `src/gone.ts` → `g` was removed",
        checkedDate: "2026-11-04",
      },
    ]);
    const transcript =
      userRecord("c-0", "2026-01-02T00:00:00.000Z", "check the a module ".repeat(120)) + "\n";
    const scenarios = [
      { lines: okStreamOf(digestOf([])) },
      { lines: okStreamOf({ edits: [], proposals: [], stale: [] }) },
      { lines: okStreamOf(digestOf([])) },
      { lines: okStreamOf({ edits: [], proposals: [], stale: [] }) },
    ];
    const j = journey(root, scenarios, { transcript });
    expect(j.job.status).toBe(0);
    const calls = j.fake.calls();
    expect(calls.length).toBe(2);
    expect(calls[1]!.stdin).toBe(
      "[CEREBRUM]\n## Project Conventions\n## Memory\n" +
        "[B1] RECHECK **A**: `src/a.ts` → `a` holds one (2026-01-01)\n" +
        "[B2] RECHECK **Gone**: `src/gone.ts` → `g` was removed (2026-11-04)\n",
    );

    // The ok run restamped both bullets with the commit it checked, so neither is due again, the
    // one citing a missing file included.
    appendRecords(j.transcript, laterRecords("s2").records);
    stop(j);
    expect(rerun(j, 10_000, {}, ["--consolidate-every-ms", "1"]).status).toBe(0);
    expect(j.fake.calls().length).toBe(3);
  }, 30_000);
});

describe("consolidation stamps and reads commits", () => {
  const EMPTY = { edits: [], proposals: [], stale: [] };
  const TEXT = "**A**: `src/a.ts` → `a` holds one";

  /** A project whose `src/a.ts` a commit changed after the bullet's date, so the bullet is due at the first run. */
  function dueProject(): string {
    const root = digestProject({}, temps);
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(path.join(root, "src/a.ts"), "export const a = 1;\n");
    git(root, "init", "-q");
    gitCommitAt(root, "init", "2025-12-01T00:00:00Z");
    commitLaterChange(root, "src/a.ts");
    buildGraph(root);
    seedBullets(root, [{ kind: "memory", text: TEXT, checkedDate: "2026-01-01" }]);
    return root;
  }

  const transcript =
    userRecord("c-0", "2026-01-02T00:00:00.000Z", "check the a module ".repeat(120)) + "\n";
  const checkedOf = (root: string, handle = "b1") =>
    /^checked: (.*)$/m.exec(runCli(root, ["get", handle], { TZ: "UTC" }).stdout)?.[1];
  const requestBullets = (stdin: string) => stdin.split("\n").filter((l) => l.startsWith("[B"));

  test("a rechecked bullet the model leaves alone gets the run's commit, and a rename of its citation makes it due again", () => {
    const root = dueProject();
    const UTC = { TZ: "UTC" };
    const j = journey(
      root,
      [
        { lines: okStreamOf(digestOf([])) },
        { lines: okStreamOf(EMPTY) },
        { lines: okStreamOf(digestOf([])) },
        { lines: okStreamOf(digestOf([])) },
        { lines: okStreamOf(EMPTY) },
      ],
      { transcript, env: UTC },
    );
    expect(j.job.status).toBe(0);
    expect(j.fake.calls().length).toBe(2);
    expect(requestBullets(j.fake.calls()[1]!.stdin)).toEqual([`[B1] RECHECK ${TEXT} (2026-01-01)`]);
    const today = new Date().toISOString().slice(0, 10);
    const headNow = () => git(root, "rev-parse", "--short=12", "HEAD").trim();
    const head1 = headNow();
    expect(checkedOf(root)).toBe(`${today} @${head1}`);

    // Nothing changed since the ok run's commit, so the bullet is not due.
    appendRecords(j.transcript, laterRecords("s2").records);
    stop(j);
    expect(rerun(j, 10_000, UTC, ["--consolidate-every-ms", "1"]).status).toBe(0);
    expect(j.fake.calls().length).toBe(3);

    git(root, "mv", "src/a.ts", "src/b.ts");
    gitCommit(root, "rename a to b");
    appendRecords(j.transcript, laterRecords("s3").records);
    stop(j);
    expect(rerun(j, 10_000, UTC, ["--consolidate-every-ms", "1"]).status).toBe(0);
    const calls = j.fake.calls();
    expect(calls.length).toBe(5);
    expect(requestBullets(calls[4]!.stdin)).toEqual([`[B1] RECHECK ${TEXT} (${today} @${head1})`]);
    expect(checkedOf(root)).toBe(`${today} @${headNow()}`);
    expect(headNow()).not.toBe(head1);
  }, 30_000);

  /** A git on PATH that logs each call's arguments and then runs the real git. */
  function loggingGit(): { bin: string; calls(): string[] } {
    const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf-8" }).stdout.trim();
    const bin = tempDir("crank-log-git-");
    const log = path.join(bin, "calls");
    fs.writeFileSync(
      path.join(bin, "git"),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${real}' "$@"\n`,
      { mode: 0o755 },
    );
    return {
      bin,
      calls: () =>
        fs.existsSync(log) ? fs.readFileSync(log, "utf-8").split("\n").filter(Boolean) : [],
    };
  }

  test("a job inside the consolidation window asks git for no diff", () => {
    const root = dueProject();
    const UTC = { TZ: "UTC" };
    const j = journey(
      root,
      [
        { lines: okStreamOf(digestOf([])) },
        { lines: okStreamOf(EMPTY) },
        { lines: okStreamOf(digestOf([])) },
      ],
      { transcript, env: UTC },
    );
    expect(j.job.status).toBe(0);
    expect(j.fake.calls().length).toBe(2);

    // The bullet is due again, but the default 2-hour window has not elapsed.
    fs.writeFileSync(path.join(root, "src/a.ts"), "export const a = 3;\n");
    gitCommit(root, "change a again");
    const g = loggingGit();
    appendRecords(j.transcript, laterRecords("s2").records);
    stop(j);
    const r = rerun(j, 10_000, { ...UTC, PATH: `${g.bin}${path.delimiter}${j.fake.env.PATH}` });
    expect(r.status).toBe(0);
    expect(j.fake.calls().length).toBe(3);
    expect(g.calls().filter((c) => c.includes(" diff "))).toEqual([]);
  }, 30_000);

  test("outside a git repo a due bullet keeps its checked line after an ok run with no edit", () => {
    const root = digestProject({}, temps);
    const gone = "**G**: `src/gone.ts` → `g` was removed";
    seedBullets(root, [{ kind: "memory", text: gone, checkedDate: "2026-01-01" }]);
    const j = journey(root, [{ lines: okStreamOf(digestOf([])) }, { lines: okStreamOf(EMPTY) }], {
      transcript,
    });
    expect(j.job.status).toBe(0);
    expect(requestBullets(j.fake.calls()[1]!.stdin)).toEqual([`[B1] RECHECK ${gone} (2026-01-01)`]);
    expect(runCli(root, ["stats"], { CRANK_HOME: j.home }).stdout).toMatch(
      /^  consolidation:    .*\(ok\)$/m,
    );
    expect(checkedOf(root)).toBe("2026-01-01");
  }, 30_000);

  test("a store with no head on its ok run rechecks only the bullets whose file a later commit changed", () => {
    const root = digestProject({}, temps);
    fs.mkdirSync(path.join(root, "src"));
    for (const f of ["a", "b"])
      fs.writeFileSync(path.join(root, `src/${f}.ts`), `export const ${f} = 1;\n`);
    git(root, "init", "-q");
    gitCommitAt(root, "init", "2026-01-01T00:00:00Z");
    fs.writeFileSync(path.join(root, "src/b.ts"), "export const b = 2;\n");
    commitFileAt(root, "src/b.ts", "2026-01-10T00:00:00Z");
    buildGraph(root);
    // Both bullets postdate the change to b.ts, so each bullet's own anchor would leave both clean.
    writeV4Store(root, Date.parse("2026-01-05T00:00:00Z"));
    seedBullets(root, [
      { kind: "memory", text: "**A**: `src/a.ts` → `a` holds one", checkedDate: "2026-01-20" },
      { kind: "memory", text: "**B**: `src/b.ts` → `b` holds two", checkedDate: "2026-01-20" },
    ]);

    const scenarios = [
      { lines: okStreamOf(digestOf([])) },
      { lines: okStreamOf(EMPTY) },
      { lines: okStreamOf(digestOf([])) },
    ];
    const j = journey(root, scenarios, { transcript });
    expect(j.job.status).toBe(0);
    expect(requestBullets(j.fake.calls()[1]!.stdin)).toEqual([
      "[B1] **A**: `src/a.ts` → `a` holds one (2026-01-20)",
      "[B2] RECHECK **B**: `src/b.ts` → `b` holds two (2026-01-20)",
    ]);

    // The upgraded store's ok run now records a commit, so nothing is due.
    appendRecords(j.transcript, laterRecords("s2").records);
    stop(j);
    expect(rerun(j, 10_000, {}, ["--consolidate-every-ms", "1"]).status).toBe(0);
    expect(j.fake.calls().length).toBe(3);
  }, 30_000);
});

/** Commits `root`, then changes its `src/h.ts` in a later commit, so a bullet citing it dated 2020-01-01 is due. */
function changeHomeFile(root: string): void {
  commitFileAt(root, "src/h.ts", "2019-12-31T00:00:00Z");
  commitLaterChange(root, "src/h.ts");
}

describe("bullets citing linked projects", () => {
  const linkedWorkspace = (text: string) => {
    const ws = workspace();
    seedMemory(ws.H, [], { links: ["payments-api"] });
    seedBullets(ws.H, [{ kind: "memory", text, checkedDate: "2020-01-01" }]);
    return ws;
  };
  const scenarios = () => [
    { lines: okStream(SAMPLE_DIGEST) },
    { lines: okStreamOf({ edits: [], proposals: [], stale: [] }) },
  ];

  test("a bullet citing only linked projects is never due", () => {
    const ws = linkedWorkspace("**Pay**: see `payments-api/src/a.ts`.");
    const indexed = runHook(
      "src/hooks/session-start.ts",
      JSON.stringify(claudeSessionStart(ws.payments)),
      ws.payments,
      { CRANK_HOME: ws.home },
    );
    expect(indexed.status).toBe(0);
    const j = journey(ws.H, scenarios(), { home: ws.home });
    expect(j.job.status).toBe(0);
    expect(j.fake.calls().length).toBe(1);

    const mixed = linkedWorkspace("**Mixed**: `src/h.ts` and `payments-api/src/a.ts`.");
    changeHomeFile(mixed.H);
    const start = runHook(
      "src/hooks/session-start.ts",
      JSON.stringify(claudeSessionStart(mixed.H)),
      mixed.H,
      { CRANK_HOME: mixed.home },
    );
    expect(start.status).toBe(0);
    const k = journey(mixed.H, scenarios(), { home: mixed.home });
    expect(k.job.status).toBe(0);
    expect(k.fake.calls().length).toBe(2);
  }, 30_000);
});

describe("consolidation edge outcomes", () => {
  type SeedBullet = Parameters<typeof seedBullets>[1][number];
  const PLAIN: SeedBullet = {
    kind: "memory",
    text: "**Plain**: the bullet cites no file",
    checkedDate: "2026-10-01",
  };
  const P = "**P**: `src/p.ts` → `p`";
  const EVERY_MS_1 = ["--consolidate-every-ms", "1"];
  const UTC = { TZ: "UTC" };
  const laterDigest = (): FakeScenario => ({ lines: okStreamOf(digestOf([])) });
  const addP = (proposalId = 1) =>
    okStreamOf({
      edits: [{ op: "add", heading: "Memory", bullet: P, proposal: proposalId }],
      proposals: [{ id: proposalId, verdict: "accepted", reason: "r" }],
      stale: [],
    });

  /** The shared setup: `src/p.ts`, no cerebrum.md, the seeded `bullets`, and row A reading `src/p.ts`; `git` also makes the project a repo with one commit. */
  function project(
    bullets: SeedBullet[] = [PLAIN],
    opts: { git?: boolean } = {},
  ): { root: string; a: number } {
    const root = digestProject({}, temps);
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(path.join(root, "src/p.ts"), "export const p = 1;\n");
    if (opts.git) {
      git(root, "init", "-q");
      gitCommitAt(root, "init", "2026-01-01T00:00:00Z");
    }
    seedBullets(root, bullets);
    const [a] = seedMemory(root, [
      { title: "Probe row alpha", narrative: "Alpha reads p.", filesRead: ["src/p.ts"] },
    ]);
    return { root, a: a! };
  }

  /** Seeds proposal P and A's stale flag, then the first job reads `src/p.ts`; `rest` holds every later `-p` call's scenario in order. */
  function run(
    root: string,
    a: number,
    rest: FakeScenario[],
    opts: {
      skipJob?: boolean;
      env?: Record<string, string>;
      args?: string[];
      home?: string;
      proposals?: { kind: ProposalKind; bullet: string }[];
    } = {},
  ): Journey {
    seedMemory(root, [], {
      proposals: opts.proposals ?? [{ kind: "memory", bullet: P }],
      stale: [{ id: a, reason: "a moved" }],
    });
    const transcript =
      fs.readFileSync(FIXTURE, "utf8") +
      "\n" +
      readRecord("p-read", "2026-01-02T03:04:31.000Z", path.join(root, "src/p.ts")) +
      "\n";
    const j = journey(root, [laterDigest(), ...rest], { transcript, ...opts });
    if (!opts.skipJob) expect(j.job.status).toBe(0);
    return j;
  }

  /** Run one more job on a fresh delta, with a 1 ms consolidation window. */
  function next(j: Journey, tag: string): void {
    appendRecords(j.transcript, laterRecords(tag).records);
    stop(j);
    expect(rerun(j, 10_000, {}, EVERY_MS_1).status).toBe(0);
  }

  const statsOf = (j: Journey) => runCli(j.root, ["stats"], { CRANK_HOME: j.home }).stdout;
  const getOf = (root: string, ...handles: string[]) => runCli(root, ["get", ...handles], UTC);
  const todayUtc = () => new Date().toISOString().slice(0, 10);

  test("the request lists the live bullets by store id under both headings", () => {
    const { root, a } = project(
      [
        { kind: "project_convention", text: "**Style**: tabs" },
        { kind: "memory", text: "**Old**: stale fact" },
        { kind: "memory", text: "**Gone**: remove me" },
      ],
      { git: true },
    );
    const j = run(root, a, [{ lines: okStreamOf({ edits: [], proposals: [], stale: [] }) }]);
    expect(j.fake.calls().length).toBe(2);
    expect(j.fake.calls()[1]!.stdin).toStartWith(
      "[CEREBRUM]\n## Project Conventions\n[B1] **Style**: tabs (2026-01-02)\n" +
        "## Memory\n[B2] **Old**: stale fact (2026-01-02)\n[B3] **Gone**: remove me (2026-01-02)\n",
    );
    expect(fs.existsSync(path.join(root, ".crank/cerebrum.md"))).toBe(false);
  }, 30_000);

  test("a project whose cerebrum.md is not yet imported is not consolidated", () => {
    const { root, a } = project();
    fs.writeFileSync(path.join(root, ".crank/cerebrum.md"), "## Memory\n- **Old**: unimported\n");
    const j = run(root, a, [{ lines: addP() }]);
    expect(j.fake.calls().length).toBe(1);
    expect(getOf(root, "b2").status).toBe(1);
    expect(statsOf(j)).toContain("\n  proposals:        1\n");
  }, 30_000);

  test("while preferences.md is not yet imported, a preference proposal stays pending and the project edits land", () => {
    const { root, a } = project();
    const home = makeCrankHome();
    fs.writeFileSync(path.join(home, "preferences.md"), "- **Old**: unimported\n");
    const j = run(
      root,
      a,
      [
        {
          lines: okStreamOf({
            edits: [
              { op: "add", heading: "User Preferences", bullet: "**Spaces**: two", proposal: 1 },
              { op: "add", heading: "Memory", bullet: P, proposal: 2 },
            ],
            proposals: [1, 2].map((id) => ({ id, verdict: "accepted", reason: "r" })),
            stale: [],
          }),
        },
      ],
      {
        home,
        env: UTC,
        proposals: [
          { kind: "user_preference", bullet: "Prefers spaces" },
          { kind: "memory", bullet: P },
        ],
      },
    );
    expect(getOf(root, "b2").stdout).toContain(P);
    expect(runCli(root, ["get", "u1"], { CRANK_HOME: home, ...UTC }).status).toBe(1);
    expect(statsOf(j)).toContain("\n  proposals:        1\n");
  }, 30_000);

  const STORE_BULLETS: SeedBullet[] = [
    { kind: "project_convention", text: "**Style**: tabs" },
    { kind: "memory", text: "**Old**: stale fact" },
    { kind: "memory", text: "**Gone**: remove me" },
  ];
  const THREE_PROPOSALS = (["a", "b", "c"] as const).map((x) => ({
    kind: "memory" as const,
    bullet: `**Proposal ${x}**: from a session`,
  }));
  const headOf = (root: string) => git(root, "rev-parse", "--short=12", "HEAD").trim();

  test("an add's heading picks its kind, its text is one line without the marker, stamp or secret, and an unknown heading adds nothing", () => {
    const { root, a } = project(STORE_BULLETS, { git: true });
    const j = run(
      root,
      a,
      [
        {
          lines: okStreamOf({
            edits: [
              {
                op: "add",
                heading: "MEMORY",
                bullet: "- **New**: fresh\n  fact (2020-01-01 @deadbeef1)",
                proposal: 1,
              },
              {
                op: "add",
                heading: " project conventions ",
                bullet: `**Key**: ci uses ${TOKEN}`,
                proposal: 2,
              },
              { op: "add", heading: "Gotchas", bullet: "**Lost**: nowhere", proposal: 3 },
            ],
            proposals: [1, 2, 3].map((id) => ({ id, verdict: "accepted", reason: "r" })),
            stale: [],
          }),
        },
      ],
      { proposals: THREE_PROPOSALS, env: UTC },
    );
    const added = getOf(root, "b4").stdout.trimEnd().split("\n");
    expect(added).toEqual([
      `#b4 ${todayUtc()} memory **New**: fresh fact`,
      `checked: ${todayUtc()} @${headOf(root)}`,
      "from: proposal 1",
    ]);
    const keyed = getOf(root, "b5").stdout;
    expect(keyed.split("\n")[0]).toBe(`#b5 ${todayUtc()} convention **Key**: ci uses [redacted]`);
    expect(keyed).not.toContain(TOKEN);
    expect(getOf(root, "b6").status).toBe(1);
    expect(statsOf(j)).toContain("\n  proposals:        1\n");
  }, 30_000);

  test("an add or replace whose bullet is only a marker and stamp lands nothing, and its proposal stays pending", () => {
    const { root, a } = project(STORE_BULLETS, { git: true });
    const empty = "- (2020-01-01 @deadbeef1)";
    const j = run(
      root,
      a,
      [
        {
          lines: okStreamOf({
            edits: [
              { op: "add", heading: "Memory", bullet: empty, proposal: 1 },
              { op: "replace", bullet_id: 2, bullet: empty, reason: "r", proposal: 2 },
            ],
            proposals: [1, 2].map((id) => ({ id, verdict: "accepted", reason: "r" })),
            stale: [],
          }),
        },
      ],
      { proposals: THREE_PROPOSALS.slice(0, 2), env: UTC },
    );
    expect(getOf(root, "b4").status).toBe(1);
    const kept = getOf(root, "b2").stdout;
    expect(kept).toContain("**Old**: stale fact");
    expect(kept).not.toContain("archived:");
    expect(statsOf(j)).toContain("\n  proposals:        2\n");
  }, 30_000);

  test("a run adds, replaces and removes bullets as rows, and the next request lists what is live", () => {
    const { root, a } = project(STORE_BULLETS, { git: true });
    const reply = okStreamOf({
      edits: [
        {
          op: "add",
          heading: "MEMORY",
          bullet: "- **New**: fresh\n  fact (2020-01-01 @deadbeef1)",
          proposal: 1,
        },
        { op: "add", heading: "Gotchas", bullet: "**Lost**: nowhere", proposal: 3 },
        {
          op: "replace",
          bullet_id: 2,
          bullet: "**Old**: corrected fact",
          reason: `was wrong, see ${TOKEN}`,
          proposal: 2,
        },
        { op: "remove", bullet_id: 3, reason: "obsolete" },
        { op: "remove", bullet_id: 99, reason: "no such" },
      ],
      proposals: [1, 2, 3].map((id) => ({ id, verdict: "accepted", reason: "r" })),
      stale: [],
    });
    const j = run(
      root,
      a,
      [
        { lines: reply },
        laterDigest(),
        { lines: okStreamOf({ edits: [], proposals: [], stale: [] }) },
      ],
      { proposals: THREE_PROPOSALS, env: UTC },
    );
    const day = todayUtc();
    const head = headOf(root);
    const lines = (...handles: string[]) =>
      getOf(root, ...handles)
        .stdout.trimEnd()
        .split("\n");
    expect(lines("b4")).toEqual([
      `#b4 ${day} memory **Old**: corrected fact`,
      `checked: ${day} @${head}`,
      "from: proposal 2",
    ]);
    expect(lines("b5")).toEqual([
      `#b5 ${day} memory **New**: fresh fact`,
      `checked: ${day} @${head}`,
      "from: proposal 1",
    ]);
    expect(lines("b2")).toEqual([
      `#b2 ${day} memory **Old**: stale fact`,
      "checked: 2026-01-02",
      `archived: ${day} was wrong, see [redacted]`,
      "replaced by: #b4",
    ]);
    expect(lines("b3")).toEqual([
      `#b3 ${day} memory **Gone**: remove me`,
      "checked: 2026-01-02",
      `archived: ${day} obsolete`,
    ]);
    expect(runCli(root, ["search", "stale"], UTC).stdout).toBe("");
    expect(runCli(root, ["search", "corrected"], UTC).stdout).toBe(
      `#b4 ${day} memory **Old**: corrected fact\n`,
    );
    expect(statsOf(j)).toContain("\n  proposals:        1\n");

    seedMemory(root, [], { proposals: [{ kind: "memory", bullet: "**P4**: another" }] });
    next(j, "c2");
    expect(j.fake.calls()[3]!.stdin).toStartWith(
      "[CEREBRUM]\n## Project Conventions\n[B1] **Style**: tabs (2026-01-02)\n" +
        `## Memory\n[B4] **Old**: corrected fact (${day} @${head})\n` +
        `[B5] **New**: fresh fact (${day} @${head})\n`,
    );
    for (const gone of [
      ".crank/cerebrum.md",
      ".crank/cerebrum-archive.md",
      ".crank/backups/cerebrum",
    ])
      expect(fs.existsSync(path.join(root, gone))).toBe(false);
  }, 60_000);

  describe("an add past the cerebrum's limits", () => {
    /** `count` memory bullets of 1,190 characters each, distinct from one another. */
    const longBullets = (count: number): SeedBullet[] =>
      Array.from({ length: count }, (_, i) => ({
        kind: "memory" as const,
        text: `**L${i}**: `.padEnd(1190, "w"),
      }));
    const addsP = { lines: addP() };

    test("is skipped at 150 lines, and its proposal stays pending", () => {
      const filler = Array.from({ length: 148 }, (_, i) => ({
        kind: "memory" as const,
        text: `b${i}`,
      }));
      const { root, a } = project(filler);
      const j = run(root, a, [addsP]);
      expect(j.fake.calls().length).toBe(2);
      expect(getOf(root, "b149").status).toBe(1);
      const stats = statsOf(j);
      expect(stats).toContain("\n  proposals:        1\n");
      expect(stats).toMatch(/^  consolidation:    .*\(ok\)$/m);
    }, 30_000);

    test("is skipped at 3,000 tokens, and a smaller store takes the same add", () => {
      const long = `**L9**: ${P}`.padEnd(1190, "w");
      const reply = {
        lines: okStreamOf({
          edits: [{ op: "add", heading: "Memory", bullet: long, proposal: 1 }],
          proposals: [{ id: 1, verdict: "accepted", reason: "r" }],
          stale: [],
        }),
      };
      const full = project(longBullets(9));
      const j = run(full.root, full.a, [reply]);
      expect(getOf(full.root, "b10").status).toBe(1);
      expect(statsOf(j)).toContain("\n  proposals:        1\n");

      const small = project(longBullets(1));
      const k = run(small.root, small.a, [reply]);
      expect(getOf(small.root, "b2").stdout).toContain(long);
      expect(statsOf(k)).toContain("\n  proposals:        0\n");
    }, 60_000);
  });

  test("three runs that leave a proposal pending expire it, and it is never sent again", () => {
    const { root, a } = project();
    const empty = { lines: okStreamOf({ edits: [], proposals: [], stale: [] }) };
    const j = run(
      root,
      a,
      [
        empty,
        laterDigest(),
        { lines: status500Stream(), exit: 1 },
        laterDigest(),
        { lines: okStreamOf({ edits: [] }) },
        laterDigest(),
        empty,
      ],
      { args: EVERY_MS_1 },
    );
    next(j, "e2");
    next(j, "e3");
    expect(j.fake.calls().length).toBe(6);
    expect(statsOf(j)).toContain("\n  proposals:        0\n");
    next(j, "e4");
    const calls = j.fake.calls();
    expect(calls.length).toBe(8);
    expect(calls[7]!.stdin).not.toContain("[PROPOSALS]");
    expect(calls[7]!.stdin).toContain(`\n[O${a}] `);
  }, 60_000);

  test.each([
    ["stopped", { lines: status401Stream(), exit: 1 }],
    ["retry", { lines: status500Stream(), exit: 1 }],
    ["rejected", { lines: okStreamOf({ edits: [] }) }],
  ] as const)(
    "a %s result applies nothing",
    (outcome, scenario) => {
      const { root, a } = project();
      const j = run(root, a, [scenario]);
      expect(j.fake.calls().length).toBe(2);
      if (outcome === "stopped") expectStopped(j.home, "login");
      expect(getOf(root, "b1").stdout).toContain(`${PLAIN.text}\nchecked: 2026-10-01\n`.trimEnd());
      expect(getOf(root, "b2").status).toBe(1);
      const stats = statsOf(j);
      expect(stats).toMatch(new RegExp(`^  consolidation:    .*\\(${outcome}\\)$`, "m"));
      expect(stats).toContain("\n  proposals:        1\n");
    },
    30_000,
  );

  test("a consolidation that throws prints one line and changes nothing else", () => {
    const { root, a } = project();
    const mod = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
    const db = new mod.DatabaseSync(memoryPath(root));
    db.exec(
      "CREATE TRIGGER planted BEFORE INSERT ON consolidations BEGIN SELECT RAISE(ABORT, 'planted'); END",
    );
    db.close();
    const j = run(root, a, [{ lines: addP() }]);
    expect(j.fake.calls().length).toBe(2);
    const lines = j.job.stderr.split("\n").filter((l) => l.includes("consolidation"));
    expect(lines).toEqual(["crank-mem: consolidation skipped (planted)"]);
    expect(getOf(root, "b2").status).toBe(1);
    const stats = statsOf(j);
    expect(stats).toContain("\n  consolidation:    never\n");
    expect(stats).toContain("\n  observations:     1\n");
    expect(stats).toContain("\n  proposals:        1\n");
  }, 30_000);

  test("each block sends the oldest 20, and a verdict for an unsent id is skipped", () => {
    const { root, a } = project();
    seedMemory(root, [], {
      proposals: Array.from({ length: 20 }, (_, i) => ({
        kind: "memory" as const,
        bullet: `**Q${i}**: q${i}`,
      })),
    });
    const cap = seedMemory(
      root,
      Array.from({ length: 20 }, (_, i) => ({ title: `Cap row ${i}`, narrative: `cap ${i}` })),
    );
    seedMemory(root, [], { stale: cap.map((id) => ({ id, reason: "cap" })) });
    const j = run(root, a, [
      {
        lines: okStreamOf({
          edits: [],
          proposals: [{ id: 21, verdict: "rejected", reason: "unsent" }],
          stale: [{ id: a, verdict: "cleared" }],
        }),
      },
    ]);
    const stdin = j.fake.calls()[1]!.stdin;
    const proposals = stdin.slice(stdin.indexOf("[PROPOSALS]\n"), stdin.indexOf("[STALE]\n"));
    expect(
      proposals
        .split("\n")
        .filter((l) => /^\[P\d/.test(l))
        .map((l) => /^\[P(?<id>\d+)\]/.exec(l)!.groups!.id),
    ).toEqual(Array.from({ length: 20 }, (_, i) => String(i + 1)));
    const stale = stdin
      .slice(stdin.indexOf("[STALE]\n"))
      .split("\n")
      .filter((l) => l.startsWith("[O"));
    expect(stale.map((l) => /^\[O(?<id>\d+)\] (?<title>[^:]+):/.exec(l)!.groups!.title)).toEqual(
      Array.from({ length: 20 }, (_, i) => `Cap row ${i}`),
    );
    expect(stdin).not.toContain(`[O${a}]`);
    const stats = statsOf(j);
    expect(stats).toContain("\n  proposals:        21\n");
    expect(stats).toContain("\n  stale:            21\n");
  }, 30_000);
});
