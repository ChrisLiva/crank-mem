import { afterEach, describe, expect, test } from "bun:test";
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
  hookContext,
  makeCrankHome,
  readRecord,
  runCli,
  runHook,
  seedBullets,
  seedMemory,
  seedPreferences,
  temps,
  userRecord,
  waitFor,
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
  spawnJob,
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

const CEREBRUM =
  "# Cerebrum\n\n## Project Conventions\n\n## Memory\n\n" +
  "- **Lock retry**: `src/lock.ts` → `withLock` retries EEXIST for 2 seconds (2026-10-01)\n" +
  "- **Scanner**: `src/scan.ts` → `walk` skips symlinks (2026-10-01)\n";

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
    fs.writeFileSync(path.join(root, ".crank/cerebrum.md"), CEREBRUM);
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
    expect(stdin).toContain("[CEREBRUM]\n## Project Conventions\n\n## Memory\n\n- **Lock retry**");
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
    const req = consolidationRequest("", { proposals: [], stale: [] });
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
    const cerebrum = path.join(root, ".crank/cerebrum.md");
    const scanner = "- **Scanner**: `src/scan.ts` → `walk` skips symlinks (2026-10-01)\n";
    const afterStep1 = CEREBRUM.replace(
      scanner,
      `${scanner}- **Lock constant**: \`src/lock.ts\` → \`LOCK_RETRY_MS\` holds the retry window (${today} @${head1})\n`,
    );
    expect(fs.readFileSync(cerebrum, "utf8")).toBe(afterStep1);
    const backups = path.join(root, ".crank/backups/cerebrum");
    const backupFiles = () => fs.readdirSync(backups);
    expect(backupFiles().length).toBe(1);
    expect(fs.readFileSync(path.join(backups, backupFiles()[0]!), "utf8")).toBe(CEREBRUM);
    expect(fs.existsSync(path.join(root, ".crank/cerebrum-archive.md"))).toBe(false);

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
    expect(fs.readFileSync(cerebrum, "utf8")).toBe(afterStep1);
    expect(backupFiles().length).toBe(1);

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
    expect(fs.readFileSync(path.join(root, ".crank/cerebrum-archive.md"), "utf8")).toBe(
      "# Cerebrum archive\n\n" +
        "- **Lock retry**: `src/lock.ts` → `withLock` retries EEXIST for 2 seconds (2026-10-01)\n" +
        `  - archived ${today}: retry is 5 s now\n` +
        "- **Scanner**: `src/scan.ts` → `walk` skips symlinks (2026-10-01)\n" +
        `  - archived ${today}: scanner rewritten\n`,
    );
    const memoryBullets = fs
      .readFileSync(cerebrum, "utf8")
      .split("## Memory\n")[1]!
      .split("\n")
      .filter((l) => l.startsWith("- "));
    // The replaced bullet and the rechecked bullet the model left alone both carry the run's commit.
    const head4 = headNow();
    expect(head4).not.toBe(head1);
    expect(memoryBullets).toEqual([
      `- **Lock retry**: \`src/lock.ts\` → \`withLock\` retries EEXIST for 5 seconds (${today} @${head4})`,
      `- **Lock constant**: \`src/lock.ts\` → \`LOCK_RETRY_MS\` holds the retry window (${today} @${head4})`,
    ]);
    expect(git(root, "status", "--short", "--", ".crank/cerebrum.md")).toBe(
      " M .crank/cerebrum.md\n",
    );
    expect(git(root, "diff", "--cached", "--name-only")).toBe("");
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
    fs.writeFileSync(
      path.join(root, ".crank/cerebrum.md"),
      "# Cerebrum\n\n## Project Conventions\n\n## Memory\n\n" +
        "- **A**: `src/a.ts` → `a` holds one (2026-01-01)\n" +
        "- **Gone**: `src/gone.ts` → `g` was removed (2026-11-04)\n",
    );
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
  const BULLET = `- ${TEXT}`;

  /** A project whose `src/a.ts` a commit changed after the bullet's date, so the bullet is due at the first run. */
  function dueProject(): string {
    const root = digestProject({}, temps);
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(path.join(root, "src/a.ts"), "export const a = 1;\n");
    git(root, "init", "-q");
    gitCommitAt(root, "init", "2025-12-01T00:00:00Z");
    commitLaterChange(root, "src/a.ts");
    buildGraph(root);
    fs.writeFileSync(
      path.join(root, ".crank/cerebrum.md"),
      `# Cerebrum\n\n## Project Conventions\n\n## Memory\n\n${BULLET} (2026-01-01)\n`,
    );
    return root;
  }

  const transcript =
    userRecord("c-0", "2026-01-02T00:00:00.000Z", "check the a module ".repeat(120)) + "\n";
  const bulletsOf = (root: string) =>
    fs
      .readFileSync(path.join(root, ".crank/cerebrum.md"), "utf8")
      .split("\n")
      .filter((l) => l.startsWith("- "));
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
    expect(bulletsOf(root)).toEqual([`${BULLET} (${today} @${head1})`]);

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
    expect(bulletsOf(root)).toEqual([`${BULLET} (${today} @${headNow()})`]);
    expect(headNow()).not.toBe(head1);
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
    fs.writeFileSync(
      path.join(root, ".crank/cerebrum.md"),
      "# Cerebrum\n\n## Project Conventions\n\n## Memory\n\n" +
        "- **A**: `src/a.ts` → `a` holds one (2026-01-20)\n" +
        "- **B**: `src/b.ts` → `b` holds two (2026-01-20)\n",
    );
    writeV4Store(root, Date.parse("2026-01-05T00:00:00Z"));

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
  const linkedWorkspace = (bullet: string) => {
    const ws = workspace();
    seedMemory(ws.H, [], { links: ["payments-api"] });
    fs.appendFileSync(path.join(ws.H, ".crank/cerebrum.md"), `${bullet}\n`);
    return ws;
  };
  const scenarios = () => [
    { lines: okStream(SAMPLE_DIGEST) },
    { lines: okStreamOf({ edits: [], proposals: [], stale: [] }) },
  ];

  test("a bullet citing only linked projects is never due", () => {
    const ws = linkedWorkspace("- **Pay**: see `payments-api/src/a.ts` (2020-01-01).");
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

    const mixed = linkedWorkspace(
      "- **Mixed**: `src/h.ts` and `payments-api/src/a.ts` (2020-01-01).",
    );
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

describe("cerebrum links line", () => {
  const ID = "0123456789abcdef0123456789abcdef01234567";
  const scenario = [
    { lines: okStream(SAMPLE_DIGEST) },
    {
      lines: okStreamOf({
        edits: [{ op: "add", heading: "Memory", bullet: "**Added**: new" }],
        proposals: [],
        stale: [],
      }),
    },
  ];
  const run = (ws: ReturnType<typeof workspace>) => {
    const start = runHook(
      "src/hooks/session-start.ts",
      JSON.stringify(claudeSessionStart(ws.H)),
      ws.H,
      { CRANK_HOME: ws.home },
    );
    expect(start.status).toBe(0);
    expect(journey(ws.H, scenario, { home: ws.home }).job.status).toBe(0);
    return fs.readFileSync(path.join(ws.H, ".crank/cerebrum.md"), "utf8");
  };
  const setup = (bullet: string) => {
    const ws = workspace();
    const config = path.join(ws.payments, ".crank/config.json");
    const raw = JSON.parse(fs.readFileSync(config, "utf8"));
    fs.writeFileSync(config, JSON.stringify({ ...raw, id: ID }));
    seedMemory(ws.H, [], { links: ["payments-api"] });
    fs.appendFileSync(path.join(ws.H, ".crank/cerebrum.md"), `${bullet}\n`);
    changeHomeFile(ws.H);
    return ws;
  };
  const mixed = "- **Mixed**: `src/h.ts` and `payments-api/src/a.ts` (2020-01-01).";

  test("a written cerebrum names the linked projects its citations lead with", () => {
    const ws = setup(mixed);
    const id = JSON.parse(fs.readFileSync(path.join(ws.payments, ".crank/config.json"), "utf8")).id;
    const md = run(ws);
    expect(md).toContain("**Added**: new");
    expect(md.split("## ")[0]).toBe(`# Cerebrum\n\n<!-- links: payments-api=${id} -->\n\n`);
  }, 30_000);

  test("a line naming no cited linked project is removed, and a project with no id stays off it", () => {
    const ws = setup("- **Own**: `src/h.ts` (2020-01-01). `storefront/src/a.ts` too.");
    const cerebrum = path.join(ws.H, ".crank/cerebrum.md");
    const md = fs.readFileSync(cerebrum, "utf8");
    fs.writeFileSync(
      cerebrum,
      md.replace("\n\n## ", `\n\n<!-- links: payments-api=${ID} -->\n\n## `),
    );
    seedMemory(ws.H, [], { links: ["payments-api", "storefront"] });
    const next = run(ws);
    expect(next).toContain("**Added**: new");
    expect(next).not.toContain("<!-- links:");
    expect(next.startsWith("# Cerebrum\n\n## Project Conventions")).toBe(true);
  }, 30_000);
});

describe("consolidation edge outcomes", () => {
  const B1 = "- **Plain**: the bullet cites no file (2026-10-01)";
  const START = `# Cerebrum\n\n## Project Conventions\n\n## Memory\n\n${B1}\n`;
  const P = "**P**: `src/p.ts` → `p`";
  const EVERY_MS_1 = ["--consolidate-every-ms", "1"];
  const laterDigest = (): FakeScenario => ({ lines: okStreamOf(digestOf([])) });
  const addP = (proposalId = 1) =>
    okStreamOf({
      edits: [{ op: "add", heading: "Memory", bullet: P, proposal: proposalId }],
      proposals: [{ id: proposalId, verdict: "accepted", reason: "r" }],
      stale: [],
    });

  /** The shared setup: `src/p.ts`, a cerebrum (none when null) whose one bullet cites no file, and row A reading `src/p.ts`. */
  function project(cerebrum: string | null = START): { root: string; a: number; file: string } {
    const root = digestProject({}, temps);
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(path.join(root, "src/p.ts"), "export const p = 1;\n");
    const file = path.join(root, ".crank/cerebrum.md");
    if (cerebrum === null) fs.rmSync(file);
    else fs.writeFileSync(file, cerebrum);
    const [a] = seedMemory(root, [
      { title: "Probe row alpha", narrative: "Alpha reads p.", filesRead: ["src/p.ts"] },
    ]);
    return { root, a: a!, file };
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
  const backupNames = (root: string) => {
    const dir = path.join(root, ".crank/backups/cerebrum");
    return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
  };

  test("with no cerebrum.md, nothing is called or written", () => {
    const { root, a, file } = project(null);
    const j = run(root, a, [{ lines: addP() }]);
    expect(j.fake.calls().length).toBe(1);
    expect(fs.existsSync(file)).toBe(false);
    expect(statsOf(j)).toContain("\n  proposals:        1\n");
    expect(j.job.stderr).not.toContain("consolidation");
  }, 30_000);

  test("an add past the limits leaves its proposal pending", () => {
    const full = "## Memory\n" + Array.from({ length: 148 }, (_, i) => `- b${i}\n`).join("") + "\n";
    expect(full.split("\n").length - 1).toBe(150);
    const { root, a, file } = project(full);
    const j = run(root, a, [{ lines: addP() }]);
    expect(j.fake.calls().length).toBe(2);
    expect(fs.readFileSync(file, "utf8")).toBe(full);
    expect(backupNames(root)).toEqual([]);
    const stats = statsOf(j);
    expect(stats).toContain("\n  proposals:        1\n");
    expect(stats).toMatch(/^  consolidation:    .*\(ok\)$/m);
  }, 30_000);

  test("a cerebrum edited mid-run is left alone, and the next run sends the same work", async () => {
    const { root, a, file } = project();
    const wouldChange = okStreamOf({
      edits: [
        { op: "add", heading: "Memory", bullet: P, proposal: 1 },
        { op: "remove", bullet_id: 1, reason: "gone" },
      ],
      proposals: [{ id: 1, verdict: "accepted", reason: "r" }],
      stale: [{ id: a, verdict: "confirmed" }],
    });
    const j = run(
      root,
      a,
      [
        { lines: wouldChange, hold: true },
        laterDigest(),
        { lines: okStreamOf({ edits: [], proposals: [], stale: [] }) },
      ],
      { skipJob: true },
    );
    const exited = spawnJob(j);
    await waitFor(() => j.fake.calls().length === 2);
    const hand = "# Cerebrum\n\n## Memory\n\n- **Edited**: by hand (2026-11-04)\n";
    fs.writeFileSync(file, hand);
    j.fake.release();
    expect(await exited).toBe(0);

    expect(fs.readFileSync(file, "utf8")).toBe(hand);
    expect(fs.existsSync(path.join(root, ".crank/cerebrum-archive.md"))).toBe(false);
    const stats = statsOf(j);
    expect(stats).toMatch(/^  consolidation:    .*\(conflict\)$/m);
    expect(stats).toContain("\n  proposals:        1\n");
    expect(stats).toContain("\n  month cost:       $0.02 (list price)\n");

    next(j, "c2");
    const calls = j.fake.calls();
    expect(calls.length).toBe(4);
    expect(calls[3]!.stdin).toContain("\n[P1] (memory) ");
    expect(calls[3]!.stdin).toContain(`\n[O${a}] Probe row alpha: `);
  }, 30_000);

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
      const { root, a, file } = project();
      const j = run(root, a, [scenario]);
      expect(j.fake.calls().length).toBe(2);
      if (outcome === "stopped") expectStopped(j.home, "login");
      expect(fs.readFileSync(file, "utf8")).toBe(START);
      expect(backupNames(root)).toEqual([]);
      const stats = statsOf(j);
      expect(stats).toMatch(new RegExp(`^  consolidation:    .*\\(${outcome}\\)$`, "m"));
      expect(stats).toContain("\n  proposals:        1\n");
    },
    30_000,
  );

  test("a failed backup writes nothing", () => {
    const { root, a, file } = project();
    const dir = path.join(root, ".crank/backups/cerebrum");
    fs.mkdirSync(dir, { recursive: true });
    fs.chmodSync(dir, 0o555);
    try {
      const j = run(root, a, [{ lines: addP() }]);
      expect(fs.readFileSync(file, "utf8")).toBe(START);
      const stats = statsOf(j);
      expect(stats).toMatch(/^  consolidation:    .*\(retry\)$/m);
      expect(stats).toContain("\n  proposals:        1\n");
    } finally {
      fs.chmodSync(dir, 0o755);
    }
  }, 30_000);

  test("a consolidation that throws prints one line and changes nothing else", () => {
    const { root, a, file } = project(null);
    fs.mkdirSync(file);
    const j = run(root, a, [{ lines: addP() }]);
    const calls = j.fake.calls();
    expect(calls.length).toBe(1);
    expect(calls[0]!.stdin).not.toContain("[CEREBRUM]");
    const lines = j.job.stderr.split("\n").filter((l) => l.includes("consolidation"));
    expect(lines.length).toBe(1);
    const stats = statsOf(j);
    expect(stats).toContain("\n  consolidation:    never\n");
    expect(stats).toContain("\n  observations:     1\n");
  }, 30_000);

  test("the backup keeps the newest 5 copies", () => {
    const { root, a, file } = project();
    const dir = path.join(root, ".crank/backups/cerebrum");
    fs.mkdirSync(dir, { recursive: true });
    const planted = [1, 2, 3, 4, 5].map((d) => `2026-01-0${d}T00-00-00-000Z.md`);
    planted.forEach((name, i) => fs.writeFileSync(path.join(dir, name), `old ${i + 1}`));
    run(root, a, [{ lines: addP() }]);
    expect(fs.readFileSync(file, "utf8")).not.toBe(START);
    const names = backupNames(root);
    expect(names.length).toBe(5);
    expect(names.slice(0, 4)).toEqual(planted.slice(1));
    expect(planted).not.toContain(names[4]!);
    expect(fs.readFileSync(path.join(dir, names[4]!), "utf8")).toBe(START);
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

  test("an existing archive is appended to, never rewritten", () => {
    const { root, a } = project();
    const archive = path.join(root, ".crank/cerebrum-archive.md");
    const planted =
      "# Cerebrum archive\n\n- **Old**: archived earlier\n  - archived 2026-10-01: old\n";
    fs.writeFileSync(archive, planted);
    run(
      root,
      a,
      [
        {
          lines: okStreamOf({
            edits: [{ op: "remove", bullet_id: 1, reason: "gone" }],
            proposals: [],
            stale: [],
          }),
        },
      ],
      { env: { TZ: "UTC" } },
    );
    const today = new Date().toISOString().slice(0, 10);
    expect(fs.readFileSync(archive, "utf8")).toBe(`${planted}${B1}\n  - archived ${today}: gone\n`);
  }, 30_000);
});

describe("consolidation maintains preferences.md", () => {
  const PLANTED =
    "# Preferences\n\n## User Preferences\n\n- **Verbosity**: answers run long (2026-11-01)\n";
  const TERSE = "**Terse**: reply in two sentences";
  const TABS = "**Tabs**: this user indents with tabs";
  const BRANCHES = "**Branches**: feature branches are named feat/<topic>";
  const THREE = [
    { kind: "user_preference", bullet: TERSE },
    { kind: "project_convention", bullet: TABS },
    { kind: "user_preference", bullet: BRANCHES },
  ] as const;
  const today = () => new Date().toISOString().slice(0, 10);
  const prefsBackups = (home: string) => {
    const dir = path.join(home, "backups/preferences");
    return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
  };
  const stats = (j: Journey) => runCli(j.root, ["stats"], { CRANK_HOME: j.home }).stdout;

  /** A project whose cerebrum is `START`, with row A reading `src/p.ts`. */
  function project(): { root: string; a: number } {
    const root = digestProject({}, temps);
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(path.join(root, "src/p.ts"), "export const p = 1;\n");
    fs.writeFileSync(
      path.join(root, ".crank/cerebrum.md"),
      "# Cerebrum\n\n## Project Conventions\n\n## Memory\n\n- **Plain**: the bullet cites no file (2026-10-01)\n",
    );
    const [a] = seedMemory(root, [
      { title: "Probe row alpha", narrative: "Alpha reads p.", filesRead: ["src/p.ts"] },
    ]);
    return { root, a: a! };
  }

  /** Seeds `proposals`, runs the first job and then each of `rest`'s consolidations in order. */
  function run(
    root: string,
    a: number,
    proposals: { kind: ProposalKind; bullet: string }[],
    rest: FakeScenario[],
    opts: { home?: string; skipJob?: boolean } = {},
  ): Journey {
    seedMemory(root, [], { proposals, stale: [{ id: a, reason: "a moved" }] });
    const transcript =
      fs.readFileSync(FIXTURE, "utf8") +
      "\n" +
      readRecord("p-read", "2026-01-02T03:04:31.000Z", path.join(root, "src/p.ts")) +
      "\n";
    const j = journey(root, [{ lines: okStreamOf(digestOf([])) }, ...rest], {
      transcript,
      env: { TZ: "UTC" },
      ...opts,
    });
    if (!opts.skipJob) expect(j.job.status).toBe(0);
    return j;
  }

  const accept = (edits: object[], ids: number[]) => ({
    lines: okStreamOf({
      edits,
      proposals: ids.map((id) => ({ id, verdict: "accepted", reason: "r" })),
      stale: [],
    }),
  });

  test("an accepted preference lands in preferences.md under the heading its edit uses, a replace archives the old text, and the next session shows it", () => {
    const { root, a } = project();
    const home = makeCrankHome();
    const prefs = path.join(home, "preferences.md");
    fs.writeFileSync(prefs, PLANTED);
    const j = run(
      root,
      a,
      [...THREE],
      [
        accept(
          [
            { op: "add", heading: "user preferences", bullet: TERSE, proposal: 1 },
            { op: "add", heading: "User Preferences", bullet: TABS, proposal: 2 },
            { op: "add", heading: "Project Conventions", bullet: BRANCHES, proposal: 3 },
          ],
          [1, 2, 3],
        ),
        { lines: okStreamOf(digestOf([])) },
        accept(
          [
            {
              op: "replace",
              user_bullet_id: 1,
              bullet: "**Verbosity**: answers stay short",
              reason: "the user said so",
              proposal: 4,
            },
          ],
          [4],
        ),
      ],
      { home },
    );

    // The request lists the file's bullets as [U<n>] under their own block, with no RECHECK.
    expect(j.fake.calls()[1]!.stdin).toContain(
      "\n\n[USER PREFERENCES]\n## User Preferences\n[U1] **Verbosity**: answers run long (2026-11-01)\n\n[PROPOSALS]\n" +
        `[P1] (user_preference) ${TERSE}\n[P2] (project_convention) ${TABS}\n[P3] (user_preference) ${BRANCHES}\n`,
    );
    // Proposals 1 and 2 follow their edits' heading into preferences.md, 3 into the cerebrum, whatever their kind.
    const day = today();
    expect(fs.readFileSync(prefs, "utf8")).toBe(
      `${PLANTED}- ${TERSE} (${day})\n- ${TABS} (${day})\n`,
    );
    const cerebrum = fs.readFileSync(path.join(root, ".crank/cerebrum.md"), "utf8");
    expect(cerebrum).toContain(`- ${BRANCHES} (${day})`);
    expect(cerebrum).not.toContain("Terse");
    expect(cerebrum).not.toContain("Tabs");
    const [backup] = prefsBackups(home);
    expect(prefsBackups(home).length).toBe(1);
    expect(fs.readFileSync(path.join(home, "backups/preferences", backup!), "utf8")).toBe(PLANTED);
    expect(stats(j)).toContain("\n  proposals:        0\n");
    expect(fs.existsSync(path.join(root, ".crank/preferences.md"))).toBe(false);

    // Session start reads the stores, which consolidation does not yet write (Tasks 12 and 13), so
    // they hold what it wrote to the files.
    seedPreferences(home, [{ text: TERSE }, { text: TABS }]);
    seedBullets(root, [{ kind: "project_convention", text: BRANCHES }]);
    const start = runHook(
      "src/hooks/session-start.ts",
      JSON.stringify(claudeSessionStart(root)),
      root,
      {
        ...j.fake.env,
        CRANK_HOME: home,
        TZ: "UTC",
      },
    );
    const ctx = hookContext(start);
    const prefsAt = ctx.indexOf("### User Preferences");
    expect(prefsAt).toBeGreaterThan(-1);
    expect(ctx.indexOf(TERSE, prefsAt)).toBeGreaterThan(prefsAt);
    expect(ctx.indexOf(TABS, prefsAt)).toBeGreaterThan(prefsAt);
    expect(ctx.indexOf("### Project Conventions")).toBeGreaterThan(ctx.indexOf(TABS));
    expect(ctx).toContain(BRANCHES);

    // A replace of [U1] moves the old text into the archive and keeps the rest.
    seedMemory(root, [], {
      proposals: [{ kind: "user_preference", bullet: "**Verbosity**: answers stay short" }],
    });
    appendRecords(j.transcript, laterRecords("u2").records);
    stop(j);
    expect(rerun(j, 10_000, { TZ: "UTC" }, ["--consolidate-every-ms", "1"]).status).toBe(0);
    expect(fs.readFileSync(prefs, "utf8")).toBe(
      "# Preferences\n\n## User Preferences\n\n" +
        `- **Verbosity**: answers stay short (${day})\n- ${TERSE} (${day})\n- ${TABS} (${day})\n`,
    );
    expect(fs.readFileSync(path.join(home, "preferences-archive.md"), "utf8")).toBe(
      "# Preferences archive\n\n" +
        "- **Verbosity**: answers run long (2026-11-01)\n" +
        `  - archived ${day}: the user said so\n`,
    );
    expect(prefsBackups(home).length).toBe(2);
  }, 60_000);

  test("an add or replace into preferences.md must name a sent proposal; a remove of a [U<n>] bullet needs none", () => {
    const { root, a } = project();
    const home = makeCrankHome();
    const prefs = path.join(home, "preferences.md");
    const SECOND = "**Second**: replies end with a summary line";
    fs.writeFileSync(prefs, `${PLANTED}- ${SECOND} (2026-11-02)\n`);
    const j = run(
      root,
      a,
      [{ kind: "user_preference", bullet: TERSE }],
      [
        accept(
          [
            { op: "add", heading: "user preferences", bullet: TABS },
            {
              op: "replace",
              user_bullet_id: 1,
              bullet: "**Verbosity**: answers stay short",
              reason: "free-form",
            },
            { op: "add", heading: "user preferences", bullet: BRANCHES, proposal: 99 },
            { op: "add", heading: "Memory", bullet: BRANCHES },
            { op: "add", heading: "user preferences", bullet: TERSE, proposal: 1 },
            { op: "remove", user_bullet_id: 2, reason: "stale" },
          ],
          [1],
        ),
      ],
      { home },
    );
    const day = today();
    expect(fs.readFileSync(prefs, "utf8")).toBe(`${PLANTED}- ${TERSE} (${day})\n`);
    expect(fs.readFileSync(path.join(home, "preferences-archive.md"), "utf8")).toBe(
      `# Preferences archive\n\n- ${SECOND} (2026-11-02)\n  - archived ${day}: stale\n`,
    );
    expect(fs.readFileSync(path.join(root, ".crank/cerebrum.md"), "utf8")).toContain(
      `- ${BRANCHES} (${day})`,
    );
    expect(stats(j)).toContain("\n  proposals:        0\n");
  }, 30_000);

  test("with no preferences.md the request has no block, and an accepted add creates the file with its heading", () => {
    const { root, a } = project();
    const home = makeCrankHome();
    const j = run(
      root,
      a,
      [{ kind: "user_preference", bullet: TERSE }],
      [accept([{ op: "add", heading: "user preferences", bullet: TERSE, proposal: 1 }], [1])],
      { home },
    );
    expect(j.fake.calls()[1]!.stdin).not.toContain("[USER PREFERENCES]");
    expect(fs.readFileSync(path.join(home, "preferences.md"), "utf8")).toBe(
      `# Preferences\n\n## User Preferences\n- ${TERSE} (${today()})\n`,
    );
    expect(prefsBackups(home)).toEqual([]);
    expect(stats(j)).toContain("\n  proposals:        0\n");
  }, 30_000);

  test.each([
    [
      "its backup cannot be written",
      (home: string) => {
        const dir = path.join(home, "backups/preferences");
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(home, "preferences.md"), PLANTED);
        fs.chmodSync(dir, 0o555);
        return () => fs.chmodSync(dir, 0o755);
      },
    ],
    [
      "the file cannot be read",
      (home: string) => {
        fs.mkdirSync(path.join(home, "preferences.md"));
        return () => {};
      },
    ],
  ])(
    "a preferences edit fails when %s: its proposal stays pending, and the cerebrum edit of the same run lands",
    (_cause, breakPrefs) => {
      const { root, a } = project();
      const home = makeCrankHome();
      const restore = breakPrefs(home);
      try {
        const j = run(
          root,
          a,
          [
            { kind: "user_preference", bullet: TERSE },
            { kind: "memory", bullet: BRANCHES },
          ],
          [
            accept(
              [
                { op: "add", heading: "user preferences", bullet: TERSE, proposal: 1 },
                { op: "add", heading: "Memory", bullet: BRANCHES, proposal: 2 },
              ],
              [1, 2],
            ),
            { lines: okStreamOf(digestOf([])) },
            { lines: okStreamOf({ edits: [], proposals: [], stale: [] }) },
          ],
          { home },
        );
        expect(fs.readFileSync(path.join(root, ".crank/cerebrum.md"), "utf8")).toContain(
          `- ${BRANCHES} (${today()})`,
        );
        const after = stats(j);
        expect(after).toMatch(/^  consolidation:    .*\(ok\)$/m);
        expect(after).toContain("\n  proposals:        1\n");
        expect(prefsBackups(home)).toEqual([]);

        appendRecords(j.transcript, laterRecords("f2").records);
        stop(j);
        expect(rerun(j, 10_000, {}, ["--consolidate-every-ms", "1"]).status).toBe(0);
        const request = j.fake.calls()[3]!.stdin;
        expect(request).toContain(`\n[P1] (user_preference) ${TERSE}\n`);
        expect(request.split("[PROPOSALS]\n")[1]!.split("\n\n")[0]).toBe(
          `[P1] (user_preference) ${TERSE}`,
        );
      } finally {
        restore();
      }
    },
    30_000,
  );

  test("a preferences.md edited between the request and the write keeps the edit, and its proposal stays pending", async () => {
    const { root, a } = project();
    const home = makeCrankHome();
    const prefs = path.join(home, "preferences.md");
    fs.writeFileSync(prefs, PLANTED);
    const j = run(
      root,
      a,
      [
        { kind: "user_preference", bullet: TERSE },
        { kind: "memory", bullet: BRANCHES },
      ],
      [
        {
          ...accept(
            [
              { op: "add", heading: "user preferences", bullet: TERSE, proposal: 1 },
              { op: "add", heading: "Memory", bullet: BRANCHES, proposal: 2 },
            ],
            [1, 2],
          ),
          hold: true,
        },
      ],
      { home, skipJob: true },
    );
    const exited = spawnJob(j);
    await waitFor(() => j.fake.calls().length === 2);
    const hand = `${PLANTED}- **Hand**: typed by hand (2026-11-04)\n`;
    fs.writeFileSync(prefs, hand);
    j.fake.release();
    expect(await exited).toBe(0);

    expect(fs.readFileSync(prefs, "utf8")).toBe(hand);
    expect(fs.readFileSync(path.join(root, ".crank/cerebrum.md"), "utf8")).toContain(BRANCHES);
    expect(stats(j)).toContain("\n  proposals:        1\n");
  }, 30_000);
});
