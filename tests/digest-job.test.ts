import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { digestRequest, type Digest } from "../src/daemon/digest-prompt.ts";
import { matchesSchema } from "../src/daemon/gateway.ts";
import { EMBED_MODEL } from "../src/daemon/embedder.ts";
import { redact } from "../src/daemon/redact.ts";
import { CRANK_DIR, defaultConfig, loadConfig, saveConfig } from "../src/hooks/lib/config.ts";
import { openCodeDb, refreshFileFacts } from "../src/hooks/lib/code-db.ts";
import { parseHandle, readStoreSync, type Position } from "../src/hooks/lib/memory.ts";
import type * as sqlite from "node:sqlite";
import { STOP_FILE } from "../src/hooks/lib/user-state.ts";
import {
  PROSE,
  REPO_ROOT,
  appendRecords,
  children,
  cleanup,
  digestProject,
  git,
  gitCommit,
  gitCommitAt,
  hookContext,
  makeCrankHome,
  makeCrankProject,
  plantMemory,
  queryFile,
  readRecord,
  readSessionText,
  runCli,
  runHook,
  seedBullets,
  seedMemory,
  seedPreferences,
  sessionTextBytes,
  sharedWorktree,
  spoolFiles,
  tempDir,
  temps,
  userRecord,
  waitFor,
} from "./helpers.ts";
import {
  TOKEN,
  expectStopped,
  getOne,
  journey,
  laterRecords,
  rerun,
  search,
  spawnJob,
  stop,
  stopState,
} from "./fake-claude.ts";
import { makeModelHome } from "./release-fixtures.ts";
import { claudePostRead, claudeStop } from "./fixtures/payloads.ts";
import {
  AUTH_API_KEY,
  AUTH_LOGGED_OUT,
  AUTH_OAUTH_TOKEN,
  AUTH_THIRD_PARTY,
  badKeyStream,
  okStream,
  okStreamOf,
  refusalStream,
  status500Stream,
} from "./fixtures/claude-scenarios.ts";
import { SAMPLE_DIGEST } from "./fixtures/digest-output.ts";
import { seedMarker, workspace } from "./workspace.ts";

const EXPECTED = fs.readFileSync(
  path.join(REPO_ROOT, "tests/fixtures/transcript.expected.txt"),
  "utf8",
);

afterEach(cleanup);

/** The digest context of a project whose store holds no bullet and no history for the delta's files. */
const BARE_CONTEXT = { cerebrum: null, projects: null, existing: [] };

/** The saved transcript position of session s1, read through the Memory seam. */
function savedPosition(root: string): Position | null {
  const read = readStoreSync(root, (memory) => memory.position("s1"));
  if (read.status !== "open") throw new Error(`store is ${read.status}`);
  return read.value;
}

describe("digest job (black-box)", () => {
  test("an ok run settles the entry with one fixed-shape claude -p call and stores the digest redacted", () => {
    const { root, home, transcript, job, fake, spool } = journey(digestProject({}, temps), [
      { lines: okStream(SAMPLE_DIGEST) },
    ]);
    expect(job.status).toBe(0);
    expect(fake.calls().length).toBe(1);
    expect(spool).toEqual([]);

    const call = fake.calls()[0]!;
    expect(call.stdin).toBe("[TRANSCRIPT]\n" + EXPECTED);
    const longLines = EXPECTED.split("\n").filter((l) => l.length >= 20);
    expect(longLines.length).toBeGreaterThan(0);
    for (const arg of call.argv)
      for (const line of longLines) expect(arg.includes(line)).toBe(false);
    const req = digestRequest("", null, { cerebrum: null, projects: null, existing: [] });
    expect(call.argv).toEqual([
      "-p",
      "--model",
      "haiku",
      "--effort",
      "low",
      "--tools",
      "",
      "--setting-sources",
      "",
      "--settings",
      '{"disableAllHooks":true}',
      "--strict-mcp-config",
      "--no-session-persistence",
      "--max-turns",
      "2",
      "--system-prompt",
      req.system,
      "--json-schema",
      JSON.stringify(req.schema),
      "--output-format",
      "stream-json",
      "--verbose",
    ]);
    expect(call.cwd).toBe(fs.realpathSync(path.join(home, "run")));

    expect(search(root, "EEXIST")).toMatch(/^#\d+ \S+ bugfix Lock file writes retry on EEXIST\n$/);
    expect(getOne(root, "EEXIST")).toContain("files modified: src/hooks/lib/lock.ts");
    const secret = getOne(root, "credentials");
    expect(secret).toContain("narrative: The session pasted the token [redacted] by mistake");
    expect(secret).not.toContain("ghp_");
    expect(getOne(root, "scanner")).toContain("files read: src/a.ts\n");

    // A delta under MIN_DELTA_CHARS: no call, entry deleted, position kept.
    const j = { root, home, fake, transcript };
    const firstPosition = savedPosition(root);
    expect(firstPosition).not.toBeNull();
    appendRecords(j.transcript, [userRecord("short-1", "2026-01-03T00:00:00.500Z", "ok")]);
    stop(j);
    expect(rerun(j).status).toBe(0);
    expect(fake.calls().length).toBe(1);
    expect(spoolFiles(home)).toEqual([]);
    expect(savedPosition(root)).toEqual(firstPosition);

    // A second digest covers only the new records, led by the stored summary in stdin.
    const later = laterRecords();
    appendRecords(j.transcript, later.records);
    stop(j);
    expect(rerun(j).status).toBe(0);
    const second = fake.calls()[1]!;
    expect(
      second.stdin.startsWith(`[PRIOR SUMMARY]\nrequest: ${SAMPLE_DIGEST.summary.request}\n`),
    ).toBe(true);
    expect(second.stdin.endsWith(later.text)).toBe(true);
    for (const line of longLines) expect(second.stdin.includes(line)).toBe(false);
    for (const arg of second.argv) expect(arg.includes(SAMPLE_DIGEST.summary.request)).toBe(false);
    const system = (c: typeof call) => c.argv[c.argv.indexOf("--system-prompt") + 1];
    expect(system(second)).toBe(system(call));
  }, 30_000);

  test("the [CEREBRUM] block is the store's live bullets under both headings", () => {
    const root = digestProject({}, temps);
    seedBullets(root, [
      { kind: "project_convention", text: "**Style**: tabs" },
      { kind: "memory", text: "**Lock**: waits" },
    ]);
    const { fake, job } = journey(root, [{ lines: okStream(SAMPLE_DIGEST) }]);
    expect(job.status).toBe(0);
    expect(fake.calls()[0]!.stdin).toBe(
      "[CEREBRUM]\n## Project Conventions\n- **Style**: tabs (2026-01-02)\n## Memory\n- **Lock**: waits (2026-01-02)\n\n" +
        "[TRANSCRIPT]\n" +
        EXPECTED,
    );
  });

  test("a store with no live bullet leaves the [CEREBRUM] block out, whatever a cerebrum.md holds", () => {
    const root = digestProject({}, temps);
    fs.writeFileSync(path.join(root, ".crank/cerebrum.md"), "## Memory\n- FILEMARKER\n");
    const { fake, job } = journey(root, [{ lines: okStream(SAMPLE_DIGEST) }]);
    expect(job.status).toBe(0);
    const stdin = fake.calls()[0]!.stdin;
    expect(stdin).toBe("[TRANSCRIPT]\n" + EXPECTED);
    expect(stdin).not.toContain("FILEMARKER");
  });

  test("a delta over MAX_DELTA_CHARS is digested in record-boundary parts across runs", () => {
    const words = ["one", "two", "six"].map((w) => `${w} `.repeat(37_500));
    const transcript =
      words.map((w, i) => userRecord(`big-${i}`, `2026-01-02T00:00:0${i}.000Z`, w)).join("\n") +
      "\n";
    const j = journey(digestProject({}, temps), [{ lines: okStream(SAMPLE_DIGEST) }], {
      transcript,
    });
    expect(j.job.status).toBe(0);
    expect(j.fake.calls()[0]!.stdin).toBe(
      digestRequest(`[USER]\n${words[0]}\n\n[USER]\n${words[1]}`, null, BARE_CONTEXT).input,
    );
    expect(j.spool).toEqual(["s1.json"]);
    expect(rerun(j).status).toBe(0);
    expect(j.fake.calls()[1]!.stdin).toBe(
      digestRequest(`[USER]\n${words[2]}`, SAMPLE_DIGEST.summary, BARE_CONTEXT).input,
    );
    expect(spoolFiles(j.home)).toEqual([]);

    const lone = journey(digestProject({}, temps), [{ lines: okStream(SAMPLE_DIGEST) }], {
      transcript: userRecord("huge", "2026-01-02T00:00:00.000Z", "ten ".repeat(112_500)) + "\n",
    });
    expect(lone.job.status).toBe(0);
    const stdin = lone.fake.calls()[0]!.stdin;
    expect(stdin.startsWith("[TRANSCRIPT]\n[USER]\nten ten")).toBe(true);
    expect(stdin.endsWith("...[50007 chars cut]")).toBe(true);
    expect(lone.spool).toEqual(["s1.json"]);
    expect(rerun(lone).status).toBe(0);
    expect(lone.fake.calls().length).toBe(1);
    expect(spoolFiles(lone.home)).toEqual([]);
  }, 30_000);

  test("a small delta held back by an over-limit record is digested, so the position moves past it", () => {
    const small = "hi ".repeat(100);
    const transcript =
      userRecord("small", "2026-01-02T00:00:00.000Z", small) +
      "\n" +
      userRecord("huge", "2026-01-02T00:00:01.000Z", "ten ".repeat(112_500)) +
      "\n";
    const j = journey(digestProject({}, temps), [{ lines: okStream(SAMPLE_DIGEST) }], {
      transcript,
    });
    expect(j.job.status).toBe(0);
    expect(j.fake.calls()[0]!.stdin).toBe(
      digestRequest(`[USER]\n${small}`, null, BARE_CONTEXT).input,
    );
    expect(j.spool).toEqual(["s1.json"]);
    expect(readSessionText(j.root)?.deltas.map((d) => d.end_uuid)).toEqual(["small"]);

    expect(rerun(j).status).toBe(0);
    const second = j.fake.calls()[1]!.stdin;
    expect(second).toContain("[TRANSCRIPT]\n[USER]\nten ten");
    expect(second.endsWith("...[50007 chars cut]")).toBe(true);
    expect(readSessionText(j.root)?.deltas.map((d) => d.end_uuid)).toEqual(["small", "huge"]);

    expect(rerun(j).status).toBe(0);
    expect(j.fake.calls().length).toBe(2);
    expect(spoolFiles(j.home)).toEqual([]);
  }, 30_000);

  test("a session started in a subdirectory stores its relative paths under that subdirectory", () => {
    const root = digestProject({}, temps);
    const transcript = readingTranscript([], path.join(root, "pkg"));
    expect(journey(root, [{ lines: okStream(SAMPLE_DIGEST) }], { transcript }).job.status).toBe(0);
    expect(getOne(root, "scanner")).toContain("files read: pkg/src/a.ts\n");

    // A transcript that records no directory resolves from the project root.
    const bare = journey(digestProject({}, temps), [{ lines: okStream(SAMPLE_DIGEST) }]);
    expect(bare.job.status).toBe(0);
    expect(getOne(bare.root, "scanner")).toContain("files read: src/a.ts\n");
  });

  test("a session that changes directory keeps each relative path under the directory it was written in", () => {
    const root = digestProject({}, temps);
    const [id] = seedMemory(root, [
      { title: "Pkg row", narrative: "About b.", filesRead: ["pkg/b.ts"] },
    ]);
    // The session starts at the root, reads `b.ts` and `x.ts` from pkg/, then `x.ts` from docs/, and stops there.
    const [pkg, docs] = [path.join(root, "pkg"), path.join(root, "docs")];
    const transcript =
      [
        at(userRecord("cd-0", "2026-01-02T00:00:00.000Z", "read these files ".repeat(150)), root),
        at(readRecord("cd-1", "2026-01-02T00:00:01.000Z", "b.ts"), pkg),
        at(readRecord("cd-2", "2026-01-02T00:00:02.000Z", "x.ts"), pkg),
        at(readRecord("cd-3", "2026-01-02T00:00:03.000Z", "x.ts"), docs),
      ].join("\n") + "\n";
    // The model cites a path no call names, the bare name one call names, and the bare name two calls name.
    const scripted = structuredClone(SAMPLE_DIGEST);
    scripted.observations[1]!.files_read = ["src/a.ts", "b.ts", "x.ts"];
    const { fake, job } = journey(root, [{ lines: okStreamOf(scripted) }], { transcript });
    expect(job.status).toBe(0);
    expect(fake.calls()[0]!.stdin).toContain(
      `[EXISTING OBSERVATIONS]\n#${id} discovery Pkg row: About b.\n`,
    );
    expect(getOne(root, "scanner")).toContain("files read: pkg/b.ts, src/a.ts, x.ts\n");
  });

  test("a job killed before commit stores nothing and the entry reruns", async () => {
    const ok = { lines: okStream(SAMPLE_DIGEST) };
    const j = journey(digestProject({}, temps), [{ ...ok, hold: true }, ok], { skipJob: true });
    const exited = spawnJob(j);
    await waitFor(() => j.fake.calls().length === 1);
    process.kill(-children.at(-1)!.pid!, "SIGKILL");
    await exited;
    expect(search(j.root, "EEXIST")).toBe("");
    expect(spoolFiles(j.home)).toEqual(["s1.json"]);
    expect(rerun(j).status).toBe(0);
    expect(search(j.root, "EEXIST").trim().split("\n").length).toBe(1);
    expect(spoolFiles(j.home)).toEqual([]);
  }, 30_000);

  test("a Stop during a job stores the digest and keeps the entry", async () => {
    const j = journey(digestProject({}, temps), [{ lines: okStream(SAMPLE_DIGEST), hold: true }], {
      skipJob: true,
      hooks: true,
    });
    const exited = spawnJob(j);
    await waitFor(() => j.fake.calls().length === 1);
    stop(j);
    j.fake.release();
    expect(await exited).toBe(0);
    expect(search(j.root, "EEXIST").trim().split("\n").length).toBe(1);
    expect(spoolFiles(j.home)).toEqual(["s1.json"]);
  }, 30_000);

  test("two jobs on one stem at once store one digest", async () => {
    const j = journey(digestProject({}, temps), [{ lines: okStream(SAMPLE_DIGEST), hold: true }], {
      skipJob: true,
    });
    seedMemory(j.root, [], { costUsd: 0 });
    const exited = Promise.all([spawnJob(j), spawnJob(j)]);
    await waitFor(() => j.fake.calls().length === 2);
    j.fake.release();
    expect(await exited).toEqual([0, 0]);
    expect(j.fake.calls().length).toBe(2);
    expect(search(j.root, "EEXIST").trim().split("\n").length).toBe(1);
    const read = readStoreSync(j.root, (memory) => memory.stats("m", 0).costUsdSince);
    if (read.status !== "open") throw new Error(`store is ${read.status}`);
    expect(read.value).toBeCloseTo(0.0123, 9);
  }, 30_000);

  test("digests write no tracked file, and a repeated observation adds no row", () => {
    const root = tempDir("crank-job-git-");
    fs.writeFileSync(path.join(root, "a.ts"), "export const a = 1;\n");
    git(root, "init", "-q");
    const home = makeCrankHome();
    temps.push(home);
    expect(
      runCli(root, ["init", "--git", "commit", "--yes", "--codex", "skip"], { CRANK_HOME: home })
        .status,
    ).toBe(0);
    expect(runCli(root, ["digest", "on"], { CRANK_HOME: home }).status).toBe(0);
    const localFile = path.join(root, ".crank/config.local.json");
    fs.writeFileSync(
      localFile,
      JSON.stringify(
        { ...JSON.parse(fs.readFileSync(localFile, "utf8")), clone_root: "" },
        null,
        2,
      ),
    );
    gitCommit(root, "init");

    const [first, , third] = SAMPLE_DIGEST.observations;
    const repeated: Digest = {
      ...SAMPLE_DIGEST,
      observations: [
        first!,
        {
          ...first!,
          title: "  lock FILE writes   retry on eexist ",
          narrative: first!.narrative.toUpperCase().replace(/ /g, "  "),
        },
        third!,
      ],
    };
    const { job } = journey(root, [{ lines: okStream(repeated) }]);
    expect(job.status).toBe(0);
    expect(git(root, "status", "--short")).toBe("");
    expect(search(root, "EEXIST").trim().split("\n").length).toBe(1);
    expect(search(root, "Deploy").trim().split("\n").length).toBe(1);
  });

  test("a digest keeps the symbols it names in a listed file and drops the rest", () => {
    const root = digestProject({}, temps);
    const many = Array.from({ length: 10 }, (_, i) => `export function f${i}() {}\n`).join("");
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(
      path.join(root, "src/a.ts"),
      "export function run() {}\n" +
        "export class Box {\n  open() {}\n  close() {}\n}\n" +
        "export class Lid {\n  close() {}\n}\n",
    );
    fs.writeFileSync(path.join(root, "src/many.ts"), many);
    // Record the files without parsing them: the digest job parses the ones it needs.
    const opened = openCodeDb(root, "write");
    refreshFileFacts(root, loadConfig(path.join(root, CRANK_DIR)), opened.db!, Infinity);
    opened.db!.close();

    const scripted = structuredClone(SAMPLE_DIGEST);
    const [first, second] = scripted.observations;
    first!.files_read = ["src/many.ts"];
    first!.symbols = Array.from({ length: 10 }, (_, i) => ({ file: "src/many.ts", name: `f${i}` }));
    second!.symbols = [
      { file: "src/a.ts", name: "run" },
      { file: "src/a.ts", name: "gone" },
      { file: "src/z.ts", name: "run" },
      { file: "src/many.ts", name: "f9" },
      { file: "src/a.ts", name: "open" },
      { file: "src/a.ts", name: "close" },
      { file: "src/a.ts", name: "Lid.close" },
    ];
    expect(journey(root, [{ lines: okStream(scripted) }]).job.status).toBe(0);

    const got = runCli(root, ["get", "1", "2", "3"]);
    expect(got.status).toBe(0);
    const symbolsOf = (title: string): string[] => {
      const block = got.stdout.split(/\n\n(?=#\d+ )/).find((b) => b.includes(title)) ?? "";
      const after = block.split("\nsymbols:\n")[1];
      return after === undefined ? [] : after.split("\n").map((line) => line.trim());
    };
    expect(symbolsOf("Scanner")).toEqual([
      "src/a.ts → Box.open",
      "src/a.ts → Lid.close",
      "src/a.ts → run",
    ]);
    expect(symbolsOf("Lock")).toEqual(Array.from({ length: 8 }, (_, i) => `src/many.ts → f${i}`));
    expect(symbolsOf("Deploy")).toEqual([]);
  });

  test("early exits settle the entry without calling claude", () => {
    const scenarios = [{ lines: okStream(SAMPLE_DIGEST) }];
    // Stopped digests: exit 0, entry kept.
    const stopped = journey(digestProject({}, temps), scenarios, { skipJob: true });
    fs.writeFileSync(
      path.join(stopped.home, STOP_FILE),
      JSON.stringify({ reason: "login", atMs: 1, detail: "x" }),
    );
    const stoppedRun = runCli(stopped.root, ["job", "s1"], {
      ...stopped.fake.env,
      CRANK_HOME: stopped.home,
    });
    expect(stoppedRun.status).toBe(0);
    expect(spoolFiles(stopped.home)).toEqual(["s1.json"]);
    // No entry for the stem: exit 0.
    expect(
      runCli(stopped.root, ["job", "nope"], { ...stopped.fake.env, CRANK_HOME: stopped.home })
        .status,
    ).toBe(0);

    // Over 4096 bytes whose only message records are none the reader knows: parked.
    const turn = JSON.stringify({ type: "turn", message: { role: "user", content: "" } });
    const junkLine =
      JSON.stringify({
        type: "turn",
        message: { role: "user", content: "x".repeat(100 - turn.length - 1) },
      }) + "\n";
    expect(junkLine.length).toBe(100);
    const junk = journey(digestProject({}, temps), scenarios, { transcript: junkLine.repeat(50) });
    expect(junk.job.status).toBe(0);
    expect(junk.spool).toEqual(["parked"]);
    expect(fs.readdirSync(path.join(junk.home, "spool/parked"))).toEqual(["s1.json"]);

    // Over 4096 bytes of hook output and no message record, a session closed before its first turn: entry deleted.
    const hookLine =
      JSON.stringify({
        type: "attachment",
        attachment: { type: "hook_success", stdout: "x".repeat(60) },
      }) + "\n";
    const noTurn = journey(digestProject({}, temps), scenarios, {
      transcript: hookLine.repeat(50),
    });
    expect(hookLine.length * 50).toBeGreaterThan(4096);
    expect(noTurn.job.status).toBe(0);
    expect(noTurn.spool).toEqual([]);
    expect(noTurn.fake.calls().length).toBe(0);

    // The transcript is gone: entry deleted.
    const gone = journey(digestProject({}, temps), scenarios, { skipJob: true });
    const entry = JSON.parse(fs.readFileSync(path.join(gone.home, "spool/s1.json"), "utf8"));
    fs.rmSync(entry.transcriptPath);
    expect(
      runCli(gone.root, ["job", "s1"], { ...gone.fake.env, CRANK_HOME: gone.home }).status,
    ).toBe(0);
    expect(spoolFiles(gone.home)).toEqual([]);

    for (const j of [stopped, junk, gone]) expect(j.fake.calls()).toEqual([]);
  });

  test("a Stop and a SessionEnd record the session's head in its spool entry, in a linked worktree its own, and a digest anchors to it or to the commit before its transcript ended", () => {
    const entryOf = (home: string): Record<string, unknown> =>
      JSON.parse(fs.readFileSync(path.join(home, "spool/s1.json"), "utf8"));

    const plain = journey(digestProject({}, temps), [], { skipJob: true, hooks: true });
    expect("head" in entryOf(plain.home)).toBe(false);

    const root = digestProject({}, temps);
    git(root, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(root, ".git/info/exclude"), ".crank/\n");
    fs.writeFileSync(path.join(root, "main.txt"), "x");
    gitCommit(root, "initial");
    const committed = journey(root, [], { skipJob: true, hooks: true });
    const head = git(root, "rev-parse", "HEAD").trim();
    expect(head).toMatch(/^[0-9a-f]{40}$/);
    expect(entryOf(committed.home).head).toBe(head);

    const tree = path.join(tempDir("crank-tree-"), "wt");
    git(root, "worktree", "add", "-q", "-b", "feat", tree);
    fs.writeFileSync(path.join(tree, "feature.txt"), "x");
    gitCommit(tree, "feature");
    const own = git(tree, "rev-parse", "HEAD").trim();
    expect(own).not.toBe(head);
    const home = makeCrankHome();
    temps.push(home);
    const transcript = path.join(tempDir("crank-wt-"), "s1.jsonl");
    fs.writeFileSync(transcript, "");
    const payload = { ...claudeStop(tree), transcript_path: transcript };
    expect(
      runHook("src/hooks/stop.ts", JSON.stringify(payload), tree, { CRANK_HOME: home }).status,
    ).toBe(0);
    expect(entryOf(home).head).toBe(own);

    // The fixture transcript ends at 2026-01-02T03:04:30Z. Post-read tags src/a.ts only when the digest's
    // head, which an entry holds ("HEAD" here) or the commit before that time supplies, lacks a later change to it.
    const tagged = (entryHead: string | undefined, dates: string[], dirty = false) => {
      const repo = digestProject({}, temps);
      git(repo, "init", "-q", "-b", "main");
      fs.writeFileSync(path.join(repo, ".git/info/exclude"), ".crank/\n");
      fs.mkdirSync(path.join(repo, "src"));
      dates.forEach((iso, i) => {
        fs.writeFileSync(path.join(repo, "src/a.ts"), `export const a = ${i};\n`);
        gitCommitAt(repo, `commit ${i}`, iso);
      });
      if (dirty) fs.appendFileSync(path.join(repo, "src/a.ts"), "// edit\n");
      const j = journey(repo, [{ lines: okStream(SAMPLE_DIGEST) }], { skipJob: true });
      if (entryHead !== undefined) {
        const file = path.join(j.home, "spool/s1.json");
        fs.writeFileSync(
          file,
          JSON.stringify({
            ...JSON.parse(fs.readFileSync(file, "utf8")),
            head: entryHead === "HEAD" ? git(repo, "rev-parse", "HEAD").trim() : entryHead,
          }),
        );
      }
      expect(rerun(j).status).toBe(0);
      const ctx = hookContext(
        runHook(
          "src/hooks/post-read.ts",
          JSON.stringify(
            claudePostRead(
              repo,
              path.join(repo, "src/a.ts"),
              "/u/.claude/projects/-proj/551be959.jsonl",
            ),
          ),
          repo,
          { CRANK_HOME: makeCrankHome() },
        ),
        "PostToolUse",
      );
      expect(fs.existsSync(path.join(repo, "x"))).toBe(false);
      return ctx.split("\n")[0]!.endsWith(" [file changed since]");
    };
    const A = "2026-01-02T03:00:00Z";
    const B = "2026-01-02T05:00:00Z";
    expect(tagged(undefined, [A, B])).toBe(true);
    expect(tagged("HEAD", [A, B])).toBe(false);
    expect(tagged("--output=x", [A, B])).toBe(true);
    expect(tagged(undefined, [B], true)).toBe(false);
  }, 60_000);
});

describe("digest job user attribution (black-box)", () => {
  /** `crank-mem get` on the one observation a search finds, both run in `home`. */
  function getAs(root: string, home: string, query: string): string {
    const id = /^#(\d+) /.exec(search(root, query, home))?.[1];
    expect(id).toBeDefined();
    const run = runCli(root, ["get", id!], { CRANK_HOME: home });
    expect(run.status).toBe(0);
    return run.stdout;
  }
  const userFile = (home: string) => path.join(home, "user.json");

  test("a digest stamps its session's user once, and a later digest never replaces it", () => {
    const root = digestProject({}, temps);
    const home = makeCrankHome();
    const later: Digest = {
      ...SAMPLE_DIGEST,
      observations: [
        {
          ...SAMPLE_DIGEST.observations[0]!,
          title: "The retry window is two seconds",
          narrative: "The lock writer waits two seconds before it gives up on a held lock.",
        },
      ],
    };
    const j = journey(root, [{ lines: okStream(SAMPLE_DIGEST) }, { lines: okStream(later) }], {
      home,
    });
    expect(j.job.status).toBe(0);
    const first = JSON.parse(fs.readFileSync(userFile(home), "utf8")).id;
    expect(getAs(root, home, "EEXIST")).toMatch(/\nsession: s1\nby you\nnarrative: /);

    fs.writeFileSync(
      userFile(home),
      JSON.stringify({ id: "11111111-2222-4333-8444-555555555555" }),
    );
    appendRecords(j.transcript, laterRecords().records);
    stop(j);
    expect(rerun(j).status).toBe(0);
    const byFirst = `\nsession: s1\nby user ${first.slice(0, 8)}\nnarrative: `;
    expect(getAs(root, home, "EEXIST")).toContain(byFirst);
    expect(getAs(root, home, "retry window")).toContain(byFirst);
  }, 30_000);

  test("an unwritable crank home still stores the digest, and get names no user", () => {
    const root = digestProject({}, temps);
    const home = makeCrankHome();
    const j = journey(root, [{ lines: okStream(SAMPLE_DIGEST) }], { home, skipJob: true });
    fs.mkdirSync(path.join(home, "run"));
    fs.chmodSync(home, 0o500);
    try {
      expect(rerun(j).status).toBe(0);
    } finally {
      fs.chmodSync(home, 0o700);
    }
    expect(fs.existsSync(userFile(home))).toBe(false);
    const got = getAs(root, home, "EEXIST");
    expect(got).toContain("session: s1\nnarrative: ");
    expect(got).not.toMatch(/^by /m);
  });
});

describe("digest job failure classes (black-box)", () => {
  const ok = () => ({ lines: okStream(SAMPLE_DIGEST) });

  test("a symbol check that throws stores the paid digest without symbols and settles the entry", () => {
    const root = digestProject({}, temps);
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(path.join(root, "src/a.ts"), "export function run() {}\n");
    const opened = openCodeDb(root, "write");
    refreshFileFacts(root, loadConfig(path.join(root, CRANK_DIR)), opened.db!, Infinity);
    opened.db!.exec(
      "CREATE TRIGGER refuse_parse BEFORE UPDATE OF parsed_size ON files " +
        "BEGIN SELECT RAISE(ABORT, 'refused'); END",
    );
    opened.db!.close();

    const scripted = structuredClone(SAMPLE_DIGEST);
    scripted.observations[1]!.symbols = [{ file: "src/a.ts", name: "run" }];
    const { job, fake, spool } = journey(root, [{ lines: okStream(scripted) }]);

    expect(job.status).toBe(0);
    expect(fake.calls().length).toBe(1);
    expect(spool).toEqual([]);
    expect(job.stderr).toMatch(/crank-mem: symbol check for \S+ skipped \(/);
    expect(search(root, "EEXIST")).toMatch(/ bugfix Lock file writes retry on EEXIST\n$/);
    const got = runCli(root, ["get", "1", "2", "3"]);
    expect(got.status).toBe(0);
    expect(got.stdout).not.toContain("\nsymbols:\n");
  }, 30_000);

  test.each([
    ["logged out", AUTH_LOGGED_OUT, "login"],
    ["an oauth token", AUTH_OAUTH_TOKEN, "credential"],
    ["an API key", AUTH_API_KEY, "credential"],
    ["a third-party provider", AUTH_THIRD_PARTY, "credential"],
  ] as const)("auth status showing %s stops digests before any -p call", (_, auth, reason) => {
    const { home, fake, job } = journey(digestProject({}, temps), [{ ...ok(), auth }]);
    expect(job.status).toBe(0);
    expect(fake.calls()).toEqual([]);
    expectStopped(home, reason);
  });

  test.each([
    ["hangs", "hang" as const, 1500],
    ["prints no JSON", { stdout: "garbage", exit: 0 }, 10_000],
  ])("auth status that %s retries without a -p call or stop file", (_, auth, timeoutMs) => {
    const { home, fake, job } = journey(digestProject({}, temps), [{ ...ok(), auth }], {
      timeoutMs,
    });
    expect(job.status).toBe(1);
    expect(fake.calls()).toEqual([]);
    expect(stopState(home)).toBeNull();
  });

  test.each(["abc", "0"])(
    "--run-timeout-ms %s falls back to the default timeout and stores the digest",
    (timeoutMs) => {
      const { root, fake, job, spool } = journey(digestProject({}, temps), [ok()], { timeoutMs });
      expect(job.status).toBe(0);
      expect(fake.calls().length).toBe(1);
      expect(spool).toEqual([]);
      expect(search(root, "EEXIST")).toMatch(/ bugfix Lock file writes retry on EEXIST\n$/);
    },
    30_000,
  );

  test("no claude on PATH retries without a stop file", () => {
    const j = journey(digestProject({}, temps), [ok()], { skipJob: true });
    expect(rerun(j, 10_000, { PATH: tempDir("crank-nopath-") }).status).toBe(1);
    expect(stopState(j.home)).toBeNull();
  });

  test("an init line on an API key kills the run at once and stops digests with reason credential", () => {
    const { home, job } = journey(digestProject({}, temps), [{ lines: badKeyStream(), exit: 1 }]);
    expect(job.status).toBe(0);
    expectStopped(home, "credential");

    const slow = journey(
      digestProject({}, temps),
      [{ lines: badKeyStream(), exit: 1, pauseAfterFirstMs: 20_000 }],
      { skipJob: true },
    );
    const start = Date.now();
    expect(rerun(slow).status).toBe(0);
    // Killed before rerun's 10 s --run-timeout-ms would end it; a timer kill also exits 1.
    expect(Date.now() - start).toBeLessThan(10_000);
    expectStopped(slow.home, "credential");
  }, 20_000);

  test("a refusal stores nothing, and the third in a row parks the entry", () => {
    const j = journey(digestProject({}, temps), [{ lines: refusalStream() }]);
    expect(j.job.status).toBe(1);
    expect(stopState(j.home)).toBeNull();
    expect(search(j.root, "EEXIST")).toBe("");
    expect(j.spool).toEqual(["s1.json"]);
    expect(rerun(j).status).toBe(1);
    expect(spoolFiles(j.home)).toEqual(["s1.json"]);
    expect(rerun(j).status).toBe(0);
    expect(spoolFiles(j.home)).toEqual(["parked"]);
    expect(fs.readdirSync(path.join(j.home, "spool/parked"))).toEqual(["s1.json"]);
  }, 20_000);

  test("a Stop during the third refusal keeps the entry unparked", async () => {
    const refusal = { lines: refusalStream() };
    const j = journey(digestProject({}, temps), [refusal, refusal, { ...refusal, hold: true }], {
      hooks: true,
    });
    rerun(j);
    const exited = spawnJob(j);
    await waitFor(() => j.fake.calls().length === 3);
    stop(j);
    j.fake.release();
    expect(await exited).toBe(0);
    expect(spoolFiles(j.home)).toEqual(["s1.json"]);
  }, 30_000);

  test("a stored digest resets the rejection count", () => {
    const refusal = { lines: refusalStream() };
    const j = journey(digestProject({}, temps), [refusal, refusal, ok(), refusal], {
      hooks: true,
    });
    expect(j.job.status).toBe(1);
    expect(rerun(j).status).toBe(1);
    expect(rerun(j).status).toBe(0);
    expect(spoolFiles(j.home)).toEqual([]);

    appendRecords(j.transcript, laterRecords().records);
    stop(j);
    expect(rerun(j).status).toBe(1);
    expect(rerun(j).status).toBe(1);
    expect(j.fake.calls().length).toBe(5);
    expect(spoolFiles(j.home)).toEqual(["s1.json"]);
  }, 30_000);

  test("an API error retries every time, never counted as a rejection", () => {
    const j = journey(digestProject({}, temps), [{ lines: status500Stream(), exit: 1 }]);
    expect(j.job.status).toBe(1);
    expect(rerun(j).status).toBe(1);
    expect(rerun(j).status).toBe(1);
    expect(stopState(j.home)).toBeNull();
    expect(spoolFiles(j.home)).toEqual(["s1.json"]);
  }, 20_000);

  test.each(["newer", "unreadable"] as const)(
    "a store planted %s retries without a -p call",
    (state) => {
      const j = journey(digestProject({}, temps), [ok()], { skipJob: true });
      plantMemory(j.root, state);
      expect(rerun(j).status).toBe(1);
      expect(j.fake.calls()).toEqual([]);
    },
  );
});

describe("digest context", () => {
  test("[EXISTING OBSERVATIONS] holds the touched files' non-stale history, 5 per file, 30 in all, each row once", () => {
    const root = digestProject({}, temps);
    const files = [1, 2, 3, 4, 5, 6, 7].map((n) => `src/f${n}.ts`);
    const row = (title: string, filesRead: string[]) => ({
      title,
      narrative: `About ${title}.`,
      filesRead,
    });
    const ids = seedMemory(root, [
      ...files.flatMap((f) => [1, 2, 3, 4, 5, 6, 7].map((i) => row(`${f} row ${i}`, [f]))),
      row("Shared row", ["src/f1.ts", "src/f2.ts"]),
      row("Env row", [".env"]),
      row("Elsewhere row", ["/elsewhere/x.ts"]),
      row("Stale f1 row", ["src/f1.ts"]),
    ]);
    const [shared, env, bulletNamed] = [ids[49]!, ids[50]!, ids[6]!];
    seedMemory(root, [], { stale: [{ id: ids[52]!, reason: "old" }] });

    const reads = [
      path.join(root, ".env"),
      "/elsewhere/x.ts",
      ...files.map((f) => path.join(root, f)),
    ];
    const transcript =
      [
        userRecord("ctx-0", "2026-01-02T00:00:00.000Z", "read these files ".repeat(150)),
        ...reads.map((p, i) =>
          readRecord(`ctx-${i + 1}`, `2026-01-02T00:00:${String(i + 1).padStart(2, "0")}.000Z`, p),
        ),
      ].join("\n") + "\n";
    const { fake, job } = journey(
      root,
      [
        {
          lines: okStreamOf({
            ...SAMPLE_DIGEST,
            stale: [
              { id: `#${env}`, reason: "unlisted" },
              { id: `#${shared}`, reason: "wrong" },
              { id: `#b${bulletNamed}`, reason: "a bullet is no observation" },
            ],
          }),
        },
      ],
      {
        transcript,
      },
    );
    expect(job.status).toBe(0);

    // The `count` newest own rows of file k, newest first: rows 7, 6, ... of that file.
    const line = (id: number, title: string) => `#${id} discovery ${title}: About ${title}.`;
    const own = (k: number, count: number) =>
      [7, 6, 5, 4, 3, 2, 1]
        .slice(0, count)
        .map((n) => line(ids[7 * k + n - 1]!, `${files[k]} row ${n}`));
    const expected = [
      line(shared, "Shared row"),
      ...own(0, 4),
      ...own(1, 4),
      ...own(2, 5),
      ...own(3, 5),
      ...own(4, 5),
      ...own(5, 5),
      ...own(6, 1),
    ];
    expect(expected.length).toBe(30);
    const stdin = fake.calls()[0]!.stdin;
    expect(stdin).toStartWith(
      "[EXISTING OBSERVATIONS]\n" + expected.join("\n") + "\n\n[TRANSCRIPT]\n",
    );
    for (const title of ["Env row", "Elsewhere row", "Stale f1 row"])
      expect(stdin).not.toContain(title);

    // The first flag names a real row the block left out, so the job drops it; the second names a shown row;
    // the third names a bullet handle whose number is a shown row, which a bullet handle never flags.
    expect(runCli(root, ["stats"]).stdout).toContain("\n  stale:            2\n");
    expect(runCli(root, ["get", String(shared)]).stdout).toMatch(/^stale:.* wrong$/m);
    expect(runCli(root, ["get", String(bulletNamed)]).stdout).not.toMatch(/^stale:/m);
    const got = runCli(root, ["get", String(env)]);
    expect(got.status).toBe(0);
    expect(got.stdout).toContain("Env row");
    expect(got.stdout).not.toMatch(/^stale:/m);
  }, 30_000);
});

describe("digest context across renames", () => {
  test("[EXISTING OBSERVATIONS] holds a renamed file's history stored under its old name", () => {
    const root = digestProject({}, temps);
    const [id] = seedMemory(root, [
      { title: "Old name row", narrative: "About the old name.", filesRead: ["src/old.ts"] },
    ]);
    const opened = openCodeDb(root, "write");
    opened
      .db!.prepare("INSERT INTO renames (commit_sha, old_path, new_path) VALUES (?, ?, ?)")
      .run("a".repeat(40), "src/old.ts", "src/new.ts");
    opened.db!.close();

    const { fake, job } = journey(root, [{ lines: okStream(SAMPLE_DIGEST) }], {
      transcript: readingTranscript([path.join(root, "src/new.ts")]),
    });
    expect(job.status).toBe(0);
    expect(fake.calls()[0]!.stdin).toContain(
      `[EXISTING OBSERVATIONS]\n#${id} discovery Old name row: About the old name.\n`,
    );
  }, 30_000);
});

/** A transcript past MIN_DELTA_CHARS that reads each of `files`, built as the digest-context exemplar builds its own. */
/** A transcript record as written while the session was in `cwd`. */
function at(line: string, cwd: string): string {
  return JSON.stringify({ ...JSON.parse(line), cwd });
}

/** A transcript that reads `files` in order; with `cwd`, every record carries it as the session's directory. */
function readingTranscript(files: string[], cwd?: string): string {
  const records = [
    userRecord("ws-0", "2026-01-02T00:00:00.000Z", "read these files ".repeat(150)),
    ...files.map((p, i) =>
      readRecord(`ws-${i + 1}`, `2026-01-02T00:00:${String(i + 1).padStart(2, "0")}.000Z`, p),
    ),
  ];
  return records.map((r) => (cwd === undefined ? r : at(r, cwd))).join("\n") + "\n";
}

describe("digest context across projects", () => {
  test("the prompt lists each installed project the transcript touches", () => {
    const ws = workspace();
    const { H, storefront, payments } = ws;
    for (const root of [H, storefront, payments]) seedMarker(root);
    const [hid] = seedMemory(H, [
      { title: "Home row", narrative: "About home.", filesRead: ["src/h.ts"] },
      { title: "Clone row", narrative: "About clone.", filesRead: ["clones/u/x.ts"] },
    ]);
    const [sid, , bid] = seedMemory(storefront, [
      { title: "Front row", narrative: "About front.", filesRead: ["src/a.ts"] },
      { title: "Front h row", narrative: "About h.", filesRead: ["src/h.ts"] },
      { title: "Front b row", narrative: "About b.", filesRead: ["src/b.ts"] },
    ]);
    // The session runs in H/src, so the relative `h.ts` is H's src/h.ts.
    const transcript = readingTranscript(
      [
        "h.ts",
        path.join(H, "clones/u/x.ts"),
        path.join(storefront, "src/b.ts"),
        path.join(storefront, "src/a.ts"),
        path.join(payments, "src/a.ts"),
      ],
      path.join(H, "src"),
    );
    const scripted = { ...SAMPLE_DIGEST, stale: [{ id: `H#${hid}`, reason: "named" }] };
    const { fake, job } = journey(H, [{ lines: okStreamOf(scripted) }], {
      home: ws.home,
      transcript,
    });
    expect(job.status).toBe(0);
    // A handle under the session project's own name flags its shown row.
    expect(runCli(H, ["get", String(hid)]).stdout).toMatch(/^stale:.* named$/m);
    const stdin = fake.calls()[0]!.stdin;
    // Each store shows rows about its own files only, in first-cited order: the nested clone's
    // file is no file of H's, and storefront holds no src/h.ts.
    expect(stdin).toContain(
      `\n\n[PROJECTS]\nH ${H} (session)\npayments-api ${payments}\nstorefront ${storefront}\n\n` +
        `[EXISTING OBSERVATIONS]\n#${hid} discovery Home row: About home.\n` +
        `storefront#${bid} discovery Front b row: About b.\n` +
        `storefront#${sid} discovery Front row: About front.\n\n[TRANSCRIPT]\n`,
    );
    const cerebrum = stdin.slice(stdin.indexOf("[CEREBRUM]\n"), stdin.indexOf("[PROJECTS]\n"));
    expect(stdin.startsWith("[CEREBRUM]\n")).toBe(true);
    expect(cerebrum).toContain("project H.");
    expect(cerebrum).not.toContain("project storefront.");
    expect(cerebrum).not.toContain("project payments-api.");

    const rootOnly = journey(H, [{ lines: okStream(SAMPLE_DIGEST) }], {
      home: ws.home,
      stem: "s2",
      transcript: readingTranscript([
        path.join(H, "src/h.ts"),
        storefront,
        path.join(storefront, ".env"),
      ]),
    });
    expect(rootOnly.job.status).toBe(0);
    expect(rootOnly.fake.calls()[0]!.stdin).not.toContain("[PROJECTS]");
  }, 30_000);

  test("two projects sharing a name list by root path, whatever order the transcript reads them", () => {
    const ws = workspace();
    const { H, storefront } = ws;
    // `<parent>/front` sorts before `<parent>/storefront` by code unit ("f" < "s").
    const twin = path.join(ws.parent, "front");
    fs.renameSync(makeCrankProject({ "src/a.ts": "export const a = 1;\n" }), twin);
    saveConfig(path.join(twin, CRANK_DIR), { ...defaultConfig(), name: "storefront" });
    const listed = `[PROJECTS]\nH ${H} (session)\nstorefront ${twin}\nstorefront ${storefront}\n\n`;
    const orders = [
      ["s1", [storefront, twin]],
      ["s2", [twin, storefront]],
    ] as const;
    for (const [stem, roots] of orders) {
      const { fake, job } = journey(H, [{ lines: okStream(SAMPLE_DIGEST) }], {
        home: ws.home,
        stem,
        transcript: readingTranscript(roots.map((r) => path.join(r, "src/a.ts"))),
      });
      expect(job.status).toBe(0);
      expect(fake.calls()[0]!.stdin).toContain(listed);
    }
  }, 30_000);

  test("existing observations cap at 30 across stores", () => {
    const ws = workspace();
    const { H, storefront } = ws;
    const rows = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, k) => `src/${prefix}${k + 1}.ts`).flatMap((file) =>
        [1, 2, 3, 4, 5].map((i) => ({
          title: `${file} row ${i}`,
          narrative: `About ${file} row ${i}.`,
          filesRead: [file],
        })),
      );
    const sids = seedMemory(storefront, rows("s", 4));
    const hids = seedMemory(H, rows("h", 3));
    const transcript = readingTranscript([
      ...[1, 2, 3, 4].map((n) => path.join(storefront, `src/s${n}.ts`)),
      ...[1, 2, 3].map((n) => path.join(H, `src/h${n}.ts`)),
    ]);
    const { fake, job } = journey(H, [{ lines: okStream(SAMPLE_DIGEST) }], {
      home: ws.home,
      transcript,
    });
    expect(job.status).toBe(0);
    // The session project's store lists first, then storefront's, each file's 5 newest rows in
    // first-cited order: H's three files take 15 lines, storefront's first three take 15, and
    // its fourth file finds the block full.
    const lines = (ids: number[], handle: string, prefix: string, files: number[]) =>
      files.flatMap((n) =>
        [5, 4, 3, 2, 1].map((i) => {
          const title = `src/${prefix}${n}.ts row ${i}`;
          return `${handle}#${ids[(n - 1) * 5 + i - 1]!} discovery ${title}: About ${title}.`;
        }),
      );
    const expected = [
      ...lines(hids, "", "h", [1, 2, 3]),
      ...lines(sids, "storefront", "s", [1, 2, 3]),
    ];
    expect(expected.length).toBe(30);
    expect(fake.calls()[0]!.stdin).toContain(
      "[EXISTING OBSERVATIONS]\n" + expected.join("\n") + "\n\n[TRANSCRIPT]\n",
    );
  }, 30_000);
});

describe("session text", () => {
  const ok = () => ({ lines: okStream(SAMPLE_DIGEST) });
  const sessionsDb = (root: string) => path.join(root, CRANK_DIR, "sessions.db");
  const localConfig = (root: string) => path.join(root, CRANK_DIR, "config.local.json");

  /** One record of a hand-built transcript, numbered `a1`... one second apart. */
  function transcriptOf(records: object[]): string {
    return records
      .map((r, i) =>
        JSON.stringify({
          uuid: `a${i + 1}`,
          timestamp: `2026-01-02T03:04:${String(i + 1).padStart(2, "0")}.000Z`,
          ...r,
        }),
      )
      .join("\n");
  }
  const user = (content: string | object[]) => ({
    type: "user",
    message: { role: "user", content },
  });
  const assistant = (content: object[]) => ({
    type: "assistant",
    message: { role: "assistant", content },
  });
  const call = (id: string, name: string, input: object) =>
    assistant([{ type: "tool_use", id, name, input }]);
  const result = (id: string, content: string) =>
    user([{ type: "tool_result", tool_use_id: id, content }]);

  /** A session holding a planted secret and one block of each kind that is, or is not, prose. */
  function mixedTranscript(): string {
    return transcriptOf([
      user("Deploy with the token " + TOKEN + ". " + "Context for the deploy. ".repeat(100)),
      assistant([{ type: "text", text: "PROSE-KEPT-MARKER: the plan is ready." }]),
      call("t1", "Bash", { command: "echo SHELL-COMMAND-MARKER" }),
      result("t1", "SHELL-OUTPUT-MARKER"),
      user("<bash-input>echo BANG-INPUT-MARKER</bash-input>"),
      user("<bash-stdout>BANG-OUTPUT-MARKER</bash-stdout><bash-stderr></bash-stderr>"),
      call("t2", "Read", { file_path: "src/a.ts" }),
      result("t2", "FILE-CONTENT-MARKER"),
      call("t3", "Agent", { prompt: "Survey" }),
      result("t3", "SUBAGENT-REPORT-MARKER"),
      { ...user("Base directory for this skill: /s\n\nSKILL-FILE-MARKER"), isMeta: true },
      user(
        '<task-notification>\n<task-id>b1</task-id>\n<summary>Monitor event: "log"</summary>\n<event>MONITOR-STDOUT-MARKER</event>\n</task-notification>',
      ),
      call("t4", "TaskOutput", { task_id: "b1" }),
      result("t4", "TASKOUTPUT-SHELL-MARKER"),
      call("t5", "mcp__claude_ai_Gmail__get_thread", { id: "x" }),
      result("t5", "MCP-RESULT-MARKER"),
      call("t6", "Write", { file_path: "deploy.yml", content: "WRITE-CONTENT-MARKER" }),
      result("t6", "File created"),
      { ...user("# /apply - Job\n\nCOMMAND-PROMPT-MARKER"), isMeta: true },
      user('see log\n<pasted_content id="p1">\nPASTED-LOG-MARKER\n</pasted_content id="p1">'),
      user("<local-command-stdout>LOCAL-STDOUT-MARKER</local-command-stdout>"),
      {
        ...user("Another Claude session sent a message:\nPEER-MESSAGE-MARKER"),
        isMeta: true,
        origin: { kind: "peer" },
      },
      user(
        "<task-notification>\n<task-id>a9</task-id>\n<result>AGENT-NOTICE-MARKER</result>\n</task-notification>",
      ),
    ]);
  }

  test("a digested delta's prose is kept, linked to its digest", () => {
    const { root } = journey(digestProject({}, temps), [ok()]);
    const kept = readSessionText(root);
    expect(kept?.deltas.length).toBe(1);
    expect(kept?.deltas[0]).toMatchObject({
      session_id: "s1",
      start_uuid: null,
      end_uuid: "u29",
      source: "digest",
      text: PROSE,
    });
    const [digest] = queryFile<{ id: number; created_at: number }>(
      path.join(root, CRANK_DIR, "memory.db"),
      "SELECT id, created_at FROM digests WHERE session_id = 's1' AND origin IS NULL",
    );
    expect(kept?.deltas[0]).toMatchObject({
      digest_id: digest!.id,
      digest_created_at: digest!.created_at,
    });
    expect(kept?.coverage).toMatchObject([
      { session_id: "s1", through_uuid: "u29", outcome: "kept" },
    ]);
  });

  test("a second digest of the session adds its own row, chained", () => {
    const j = journey(digestProject({}, temps), [ok(), ok()]);
    const later = laterRecords();
    appendRecords(j.transcript, later.records);
    stop(j);
    expect(rerun(j).status).toBe(0);
    const kept = readSessionText(j.root);
    const ids = queryFile<{ id: number }>(
      path.join(j.root, CRANK_DIR, "memory.db"),
      "SELECT id FROM digests WHERE session_id = 's1' AND origin IS NULL ORDER BY id",
    );
    expect(ids.length).toBe(2);
    expect(kept?.deltas.length).toBe(2);
    expect(kept?.deltas[1]).toMatchObject({
      start_uuid: "u29",
      end_uuid: "later-2",
      text: later.text,
      source: "digest",
      digest_id: ids[1]!.id,
    });
    expect(kept?.coverage).toMatchObject([{ session_id: "s1", through_uuid: "later-2" }]);
  });

  test("a planted secret is stored redacted", () => {
    const { root } = journey(digestProject({}, temps), [ok()], { transcript: mixedTranscript() });
    const text = String(readSessionText(root)?.deltas[0]?.text);
    expect(text).toContain("[redacted]");
    expect(text).toContain("PROSE-KEPT-MARKER");
    expect(text).toContain("SUBAGENT-REPORT-MARKER");
    expect(text).not.toContain("ghp_");
    expect(sessionTextBytes(root).includes("ghp_")).toBe(false);
  });

  test("a Bash call and its output, the user's ! shell, file-tool results and skill copies are not stored", () => {
    const { root, fake } = journey(digestProject({}, temps), [ok()], {
      transcript: mixedTranscript(),
    });
    const text = String(readSessionText(root)?.deltas[0]?.text);
    const markers = [
      "SHELL-COMMAND-MARKER",
      "SHELL-OUTPUT-MARKER",
      "BANG-INPUT-MARKER",
      "BANG-OUTPUT-MARKER",
      "FILE-CONTENT-MARKER",
      "SKILL-FILE-MARKER",
      "MONITOR-STDOUT-MARKER",
      "TASKOUTPUT-SHELL-MARKER",
      "MCP-RESULT-MARKER",
      "WRITE-CONTENT-MARKER",
      "COMMAND-PROMPT-MARKER",
      "PASTED-LOG-MARKER",
      "LOCAL-STDOUT-MARKER",
    ];
    const bytes = sessionTextBytes(root);
    for (const marker of markers) {
      expect(text).not.toContain(marker);
      expect(bytes.includes(marker)).toBe(false);
    }
    expect(text).toContain('[TOOL_USE Read] {"file_path":"src/a.ts"}');
    expect(text).toContain("PEER-MESSAGE-MARKER");
    expect(text).toContain("AGENT-NOTICE-MARKER");
    expect(text).toContain('[TOOL_USE Write] {"file_path":"deploy.yml"}');
    const stdin = fake.calls()[0]!.stdin;
    expect(stdin).toContain("SHELL-OUTPUT-MARKER");
    expect(stdin).toContain("FILE-CONTENT-MARKER");
    expect(stdin).toContain("MONITOR-STDOUT-MARKER");
    expect(stdin).toContain("MCP-RESULT-MARKER");
  });

  test("with session_text false the job writes no text and creates no sessions.db", () => {
    const root = digestProject({}, temps);
    fs.writeFileSync(localConfig(root), JSON.stringify({ digest: true, session_text: false }));
    const { job } = journey(root, [ok()]);
    expect(job.status).toBe(0);
    expect(search(root, "EEXIST")).toMatch(/ bugfix Lock file writes retry on EEXIST\n$/);
    expect(readSessionText(root)).toBeNull();
  });

  test.each([
    ["a refusal", [{ lines: refusalStream() }]],
    ["an API error", [{ lines: status500Stream(), exit: 1 }]],
  ])("%s keeps no text", (_, scenarios) => {
    const { root, job } = journey(digestProject({}, temps), scenarios);
    expect(job.status).toBe(1);
    expect(readSessionText(root)).toBeNull();
  });

  test("a sessions.db that is not a database leaves the digest stored and the exit 0, with one stderr line", () => {
    const root = digestProject({}, temps);
    fs.writeFileSync(sessionsDb(root), "not a database");
    const { job, spool } = journey(root, [ok()]);
    expect(job.status).toBe(0);
    expect(job.stderr).toContain("crank-mem: session text skipped (");
    expect(spool).toEqual([]);
    expect(search(root, "EEXIST")).toMatch(/ bugfix Lock file writes retry on EEXIST\n$/);
    expect(fs.readFileSync(sessionsDb(root), "utf8")).toBe("not a database");
  });

  test("a linked worktree's digest keeps no text when its main checkout turned session text off", () => {
    const main = digestProject({}, temps);
    git(main, "init", "-q", "-b", "main");
    git(main, "add", "-f", ".crank/config.json");
    gitCommit(main, "install");
    fs.writeFileSync(localConfig(main), JSON.stringify({ digest: true, session_text: false }));
    const tree = path.join(tempDir("crank-tree-"), "wt");
    git(main, "worktree", "add", "-q", tree);
    fs.writeFileSync(localConfig(tree), JSON.stringify({ digest: true }));
    const { job } = journey(tree, [ok()]);
    expect(job.status).toBe(0);
    expect(search(main, "EEXIST")).toMatch(/ bugfix Lock file writes retry on EEXIST\n$/);
    expect(fs.existsSync(sessionsDb(main))).toBe(false);
  });

  test("a config.local.json beside the store that does not parse keeps no text and leaves the digest stored", () => {
    const root = digestProject({}, temps);
    fs.writeFileSync(localConfig(root), "{not json");
    const { job, spool } = journey(root, [ok()]);
    expect(job.status).toBe(0);
    expect(spool).toEqual([]);
    expect(job.stderr).not.toContain("session text");
    expect(search(root, "EEXIST")).toMatch(/ bugfix Lock file writes retry on EEXIST\n$/);
    expect(fs.existsSync(sessionsDb(root))).toBe(false);
  });

  test("a newer sessions.db is left alone silently", () => {
    const root = digestProject({}, temps);
    const mod = process.getBuiltinModule("node:sqlite") as typeof sqlite;
    const planted = new mod.DatabaseSync(sessionsDb(root));
    planted.exec("PRAGMA journal_mode=WAL");
    planted.exec("PRAGMA user_version = 99");
    planted.close();
    const { job } = journey(root, [ok()]);
    expect(job.status).toBe(0);
    expect(job.stderr).not.toContain("session text");
    expect(queryFile(sessionsDb(root), "PRAGMA user_version")).toEqual([{ user_version: 99 }]);
    expect(
      queryFile(sessionsDb(root), "SELECT name FROM sqlite_master WHERE name = 'deltas'"),
    ).toEqual([]);
  });

  test("a delta whose start is not the stored coverage writes no text", () => {
    const root = digestProject({}, temps);
    fs.writeFileSync(localConfig(root), JSON.stringify({ digest: true, session_text: false }));
    const j = journey(root, [ok(), ok()]);
    expect(readSessionText(root)).toBeNull();
    fs.writeFileSync(localConfig(root), JSON.stringify({ digest: true }));
    appendRecords(j.transcript, laterRecords().records);
    stop(j);
    expect(rerun(j).status).toBe(0);
    expect(readSessionText(root)?.deltas ?? []).toEqual([]);
    expect(readSessionText(root)?.coverage.filter((c) => c.session_id === "s1") ?? []).toEqual([]);
  });
});

describe("parseHandle", () => {
  test("reads a bare id, a #id and a name#id, and nothing else", () => {
    expect(parseHandle("209")).toEqual({ project: "", id: 209, kind: "observation" });
    expect(parseHandle("#209")).toEqual({ project: "", id: 209, kind: "observation" });
    expect(parseHandle("payments-api.v2_x#007")).toEqual({
      project: "payments-api.v2_x",
      id: 7,
      kind: "observation",
    });
    for (const bad of ["", "#", "storefront#", "a b#1", "#-1", "1.5", "#1 ", "x##1", "é#1"])
      expect(parseHandle(bad)).toBeNull();
  });

  test("a b names a bullet and a u a preference, and a preference has no project", () => {
    expect(parseHandle("b12")).toEqual({ project: "", id: 12, kind: "bullet" });
    expect(parseHandle("#b12")).toEqual({ project: "", id: 12, kind: "bullet" });
    expect(parseHandle("web#b12")).toEqual({ project: "web", id: 12, kind: "bullet" });
    expect(parseHandle("u3")).toEqual({ project: "", id: 3, kind: "preference" });
    expect(parseHandle("#u3")).toEqual({ project: "", id: 3, kind: "preference" });
    for (const bad of ["foo#u3", "bb12", "B12", "#b", "b", "u", "web#b"])
      expect(parseHandle(bad)).toBeNull();
  });

  test("a t names a passage in the current or a named project", () => {
    expect(parseHandle("t7")).toEqual({ project: "", id: 7, kind: "passage" });
    expect(parseHandle("#t7")).toEqual({ project: "", id: 7, kind: "passage" });
    expect(parseHandle("storefront#t7")).toEqual({ project: "storefront", id: 7, kind: "passage" });
    for (const bad of ["t", "#t", "tt7", "T7", "web#t"]) expect(parseHandle(bad)).toBeNull();
  });
});

describe("digestRequest", () => {
  const req = (delta: string, previous: Parameters<typeof digestRequest>[1] = null) =>
    digestRequest(delta, previous, { cerebrum: null, projects: null, existing: [] });

  test("the digest schema accepts the sample and rejects a missing field, an unknown type, a non-array, a missing array or a broken item shape", () => {
    const { schema } = req("D");
    expect(matchesSchema(schema, SAMPLE_DIGEST)).toBe(true);
    const { learned: _, ...summary } = SAMPLE_DIGEST.summary;
    expect(matchesSchema(schema, { ...SAMPLE_DIGEST, summary })).toBe(false);
    const [first, ...others] = SAMPLE_DIGEST.observations;
    expect(
      matchesSchema(schema, {
        ...SAMPLE_DIGEST,
        observations: [{ ...first!, type: "security" }, ...others],
      }),
    ).toBe(false);
    expect(
      matchesSchema(schema, {
        ...SAMPLE_DIGEST,
        observations: [{ ...first!, facts: "x" }, ...others],
      }),
    ).toBe(false);
    expect(matchesSchema(schema, undefined)).toBe(false);
    const { proposals: _p, ...noProposals } = SAMPLE_DIGEST;
    const { stale: _s, ...noStale } = SAMPLE_DIGEST;
    expect(matchesSchema(schema, noProposals)).toBe(false);
    expect(matchesSchema(schema, noStale)).toBe(false);
    expect(matchesSchema(schema, { ...SAMPLE_DIGEST, stale: [{ id: 1.5, reason: "r" }] })).toBe(
      false,
    );
    expect(
      matchesSchema(schema, { ...SAMPLE_DIGEST, proposals: [{ kind: "other", bullet: "b" }] }),
    ).toBe(false);
    expect(
      matchesSchema(schema, {
        ...SAMPLE_DIGEST,
        stale: [{ id: "#1", reason: "r" }],
        proposals: [{ kind: "memory", bullet: "b", project: "storefront" }],
      }),
    ).toBe(true);
    expect(matchesSchema(schema, { ...SAMPLE_DIGEST, stale: [{ id: 1, reason: "r" }] })).toBe(
      false,
    );
    expect(
      matchesSchema(schema, { ...SAMPLE_DIGEST, proposals: [{ kind: "memory", bullet: "b" }] }),
    ).toBe(false);
  });

  test("input is the delta, led by a prior summary when one exists, then cerebrum, existing observations, transcript", () => {
    const existing = [
      { handle: "#4", type: "discovery" as const, title: "T  x", narrative: "line one\n line two" },
    ];
    expect(req("D").input).toBe("[TRANSCRIPT]\nD");
    expect(
      req("D", { request: "r", investigated: "i", learned: "l", completed: "c", next_steps: "n" })
        .input,
    ).toBe(
      "[PRIOR SUMMARY]\nrequest: r\ninvestigated: i\nlearned: l\ncompleted: c\nnext_steps: n\n\n[TRANSCRIPT]\nD",
    );
    expect(
      digestRequest("D", null, { cerebrum: "## Memory\n- **A**: b", projects: null, existing })
        .input,
    ).toBe(
      "[CEREBRUM]\n## Memory\n- **A**: b\n\n[EXISTING OBSERVATIONS]\n#4 discovery T x: line one line two\n\n[TRANSCRIPT]\nD",
    );
    expect(
      digestRequest("D", SAMPLE_DIGEST.summary, {
        cerebrum: "## Memory",
        projects: null,
        existing,
      }).input.startsWith("[PRIOR SUMMARY]\nrequest: "),
    ).toBe(true);
  });
});

/** The ids and texts in a project's store that have no vector under EMBED_MODEL, read through the Memory seam. */
function unembedded(root: string): { id: number; text: string }[] {
  const read = readStoreSync(root, (memory) => memory.unembedded(EMBED_MODEL, 10));
  if (read.status !== "open") throw new Error(`store is ${read.status}`);
  return read.value;
}

const PUPPY = "The puppy barks at strangers";
const MIGRATIONS = "Database migrations run in a transaction";
const TEA = "Prefers tea over coffee";
// Shares no stem with either bullet: porter reads "barking" and "barks" as one, which a keyword list would match.
const DOG_QUERY = "dog yapping loudly";

/** `search` stdout with the given extra arguments, reading the model from `home`. */
function searchIn(root: string, home: string, query: string, ...flags: string[]): string {
  const run = runCli(root, ["search", query, ...flags], { CRANK_HOME: home });
  expect(run.status).toBe(0);
  return run.stdout;
}

describe("embedding after a digest (black-box, real model)", () => {
  test("a digest whose embed step fails still stands, and the next digest in the repo embeds its rows and its bullets", () => {
    const root = digestProject({}, temps);
    seedBullets(root, [
      { kind: "project_convention", text: PUPPY },
      { kind: "memory", text: MIGRATIONS },
    ]);
    const bare = makeCrankHome();
    seedPreferences(bare, [{ text: TEA }]);
    const first = journey(root, [{ lines: okStream(SAMPLE_DIGEST) }], { home: bare });
    expect(first.job.status).toBe(0);
    expect(first.job.stderr).toBe(
      "crank-mem: embedding skipped (the local search model is not installed)\n",
    );
    expect(search(root, "EEXIST")).toMatch(/ Lock file writes retry on EEXIST\n$/);
    expect(unembedded(root).length).toBe(3);

    const second: Digest = {
      ...SAMPLE_DIGEST,
      observations: [{ ...SAMPLE_DIGEST.observations[1]!, title: "Second session note" }],
    };
    const modelHome = makeModelHome();
    seedPreferences(modelHome, [{ text: TEA }]);
    const next = journey(root, [{ lines: okStream(second) }], { home: modelHome, stem: "s2" });
    expect(next.job.status).toBe(0);
    expect(unembedded(root)).toEqual([]);

    const hits = searchIn(root, modelHome, DOG_QUERY).split("\n");
    const at = (text: string) => hits.findIndex((line) => line.endsWith(` ${text}`));
    expect(at(PUPPY)).toBeGreaterThanOrEqual(0);
    expect(at(MIGRATIONS)).toBeGreaterThan(at(PUPPY));
    expect(searchIn(root, modelHome, "hot drinks choice", "--type", "preference")).toMatch(
      new RegExp(`^#u1 \\S+ preference ${TEA}\\n`),
    );
  }, 60_000);
  test("a bullet added after the last observation was embedded gets its vector on the next job", () => {
    const root = digestProject({}, temps);
    seedBullets(root, [{ kind: "memory", text: MIGRATIONS }]);
    const home = makeModelHome();
    const first = journey(root, [{ lines: okStream(SAMPLE_DIGEST) }], { home });
    expect(first.job.status).toBe(0);
    expect(unembedded(root)).toEqual([]);
    expect(searchIn(root, home, DOG_QUERY)).not.toContain(PUPPY);

    seedBullets(root, [{ kind: "project_convention", text: PUPPY }]);
    expect(runCli(root, ["upkeep-job", root], { CRANK_HOME: home }).status).toBe(0);
    expect(searchIn(root, home, DOG_QUERY)).toContain(` ${PUPPY}\n`);
    expect(fs.existsSync(path.join(home, "preferences.db"))).toBe(false);
  }, 60_000);
  test("search finds a row by an exact identifier and by a paraphrase that shares no distinctive word with it", () => {
    const rows: [string, string][] = [
      [
        "Lock file writes retry on EEXIST for two seconds",
        "The index writer holds a cross-process lock file. A second writer that hits EEXIST waits and retries for two seconds, then gives up and reports the index as stale.",
      ],
      [
        "Session start injection stays under 8192 bytes",
        "Claude Code silently cuts additionalContext at a size cliff. The hook drops whole sections rather than letting the injection pass the budget.",
      ],
      [
        "Daemon heartbeat replaces pid checks",
        "A long-lived process can have its pid reused by another program. The daemon rewrites a heartbeat every sweep and any start treats a heartbeat older than ninety seconds as dead.",
      ],
      [
        "Redaction runs twice on digest text",
        "Secrets are stripped from the transcript before the model call and again from the model output, so a token the model echoes never reaches storage.",
      ],
      [
        "Vector search falls back to keywords without the model",
        "A missing embedding model makes search use keyword matching and print one note to stderr. The exit status stays zero.",
      ],
      [
        "Parsing Bash commands finds file reads",
        "A pure parser splits shell commands on separators outside quotes and takes the arguments of cat, sed, head, tail, awk and nl as candidate paths.",
      ],
    ];
    for (const text of rows.flat()) expect(redact(text)).toBe(text);
    const digest: Digest = {
      ...SAMPLE_DIGEST,
      observations: rows.map(([title, narrative]) => ({
        type: "discovery",
        title,
        narrative,
        facts: [],
        files_read: [],
        files_modified: [],
      })),
    };
    const { root, home, job } = journey(digestProject({}, temps), [{ lines: okStream(digest) }], {
      home: makeModelHome(),
    });
    expect(job.status).toBe(0);
    const top = (query: string) =>
      /^#\d+ \S+ discovery (.*)$/m.exec(search(root, query, home))?.[1];
    expect(top("EEXIST")).toBe(rows[0]![0]);
    expect(top("how do we keep passwords from ending up in saved notes")).toBe(rows[3]![0]);
    expect(top("semantic lookup when the machine learning weights are not downloaded")).toBe(
      rows[4]![0],
    );
    expect(top("why does a background worker not trust process ids to know it is alive")).toBe(
      rows[2]![0],
    );
  }, 60_000);
});

describe("upkeep-job", () => {
  test.each([
    ["the worktree's digests are on", true, 1],
    ["both checkouts' digests are off", false, 0],
  ])(
    "for a store its main checkout and a worktree share, with the main checkout's digests off, runs when %s",
    (_, treeOn, snapshots) => {
      const { main, home } = sharedWorktree({ main: false, tree: treeOn }, temps);
      seedMemory(main, []);
      expect(runCli(main, ["upkeep-job", main], { CRANK_HOME: home }).status).toBe(0);
      const dir = path.join(main, CRANK_DIR, "backups/memory");
      expect(fs.existsSync(dir) ? fs.readdirSync(dir).length : 0).toBe(snapshots);
    },
  );
});
