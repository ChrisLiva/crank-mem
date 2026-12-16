import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type * as sqlite from "node:sqlite";
import { CRANK_DIR, markSessionTextAnnounced } from "../src/hooks/lib/config.ts";
import { readStoreSync, type Position } from "../src/hooks/lib/memory.ts";
import { searchPassages } from "../src/daemon/passages.ts";
import { openTextForWrite, readText } from "../src/daemon/text-store.ts";
import {
  BROKEN_LOCAL,
  BROKEN_LOCAL_LINE,
  KEPT,
  PERSON,
  PROSE,
  PROSE_TO_U19,
  REPO_ROOT,
  appendRecords,
  childEnv,
  children,
  cleanup,
  digestProject,
  git,
  gitCommit,
  makeCrankHome,
  makeCrankProject,
  plantOldSessionText,
  readSessionText,
  runCli,
  seedMemory,
  sharedWorktree,
  sessionTextBytes,
  tempDir,
  temps,
  userRecord,
} from "./helpers.ts";
import { FIXTURE, fakeClaude, journey, laterRecords, rerun, stop } from "./fake-claude.ts";
import { okStream } from "./fixtures/claude-scenarios.ts";
import { SAMPLE_DIGEST } from "./fixtures/digest-output.ts";

afterEach(cleanup);

const pos = (nn: number): Position => {
  const s = String(nn).padStart(2, "0");
  return { uuid: `u${s}`, timestamp: `2026-01-02T03:04:${s}.000Z` };
};

const localConfig = (root: string) => path.join(root, CRANK_DIR, "config.local.json");

/** Records `stem` as digested through `next`, its transcript the fixture's copy unless `transcript` names one. */
function digested(root: string, stem: string, next: Position, transcript?: string): string {
  let file = transcript;
  if (file === undefined) {
    file = path.join(tempDir("crank-text-"), `${stem}.jsonl`);
    fs.copyFileSync(FIXTURE, file);
  }
  seedMemory(root, [{ title: stem }], { session: stem, next, transcriptPath: file });
  return file;
}

/** A transcript of one user record per entry, written to a temp `s1.jsonl`. */
function transcriptWith(records: { uuid: string; ts: string; text: string }[]): string {
  const file = path.join(tempDir("crank-text-"), "s1.jsonl");
  fs.writeFileSync(
    file,
    records
      .map((r) =>
        JSON.stringify({
          type: "user",
          uuid: r.uuid,
          timestamp: r.ts,
          message: { role: "user", content: r.text },
        }),
      )
      .join("\n") + "\n",
  );
  return file;
}

const at = (uuid: string, ss: string) => ({ uuid, timestamp: `2026-01-02T03:04:${ss}.000Z` });

const textJob = (root: string, ...flags: string[]) => runCli(root, ["text-job", root, ...flags]);

describe("text-job", () => {
  test("back-fills a digested session whose transcript remains, once", () => {
    const root = digestProject({}, temps);
    digested(root, "s1", pos(29));
    const first = textJob(root);
    expect(first.status).toBe(0);
    expect(first.stdout).toBe("");
    const kept = readSessionText(root);
    expect(kept?.deltas.length).toBe(1);
    expect(kept?.deltas[0]).toMatchObject({
      session_id: "s1",
      source: "backfill",
      start_uuid: null,
      end_uuid: "u29",
      digest_id: null,
      text: PROSE,
    });
    expect(kept?.coverage).toMatchObject([
      { session_id: "s1", through_uuid: "u29", outcome: "kept" },
    ]);
    expect(textJob(root).status).toBe(0);
    expect(readSessionText(root)).toEqual(kept);
  });

  test("a partly digested session is filled to its digested position, and the next digest continues the chain", () => {
    const root = digestProject({}, temps);
    const j = journey(root, [{ lines: okStream(SAMPLE_DIGEST) }], { skipJob: true });
    digested(root, "s1", pos(19), j.transcript);
    expect(textJob(root).status).toBe(0);
    expect(readSessionText(root)?.deltas[0]?.text).toBe(PROSE_TO_U19);

    const later = laterRecords();
    appendRecords(j.transcript, later.records);
    stop(j);
    expect(rerun(j).status).toBe(0);
    const kept = readSessionText(root);
    expect(kept?.deltas.length).toBe(2);
    expect(kept?.deltas[1]).toMatchObject({
      source: "digest",
      start_uuid: "u19",
      text: PROSE.slice(PROSE_TO_U19.length + 2) + "\n\n" + later.text,
    });
  });

  test("a session whose transcript is gone gets no text and no file", () => {
    const root = digestProject({}, temps);
    digested(root, "s1", pos(29), "/nonexistent/s1.jsonl");
    expect(textJob(root).status).toBe(0);
    expect(readSessionText(root)).toBeNull();
  });

  test("a stretch the transcript does not hold is marked unreachable once", () => {
    const root = digestProject({}, temps);
    digested(root, "s1", { uuid: "gone", timestamp: "2026-01-02T03:05:00.000Z" });
    expect(textJob(root).status).toBe(0);
    const kept = readSessionText(root);
    expect(kept?.deltas).toEqual([]);
    expect(kept?.coverage).toMatchObject([
      { session_id: "s1", through_uuid: "gone", outcome: "unreachable" },
    ]);
    expect(textJob(root).status).toBe(0);
    expect(readSessionText(root)).toEqual(kept);
  });

  test("each run fills at least one session, then stops past --budget-ms", () => {
    const root = digestProject({}, temps);
    digested(root, "s1", pos(29));
    digested(root, "s2", pos(29));
    expect(textJob(root, "--budget-ms", "1").status).toBe(0);
    expect(readSessionText(root)?.deltas.map((d) => d.session_id)).toEqual(["s1"]);
    expect(textJob(root, "--budget-ms", "1").status).toBe(0);
    expect(readSessionText(root)?.deltas.map((d) => d.session_id)).toEqual(["s1", "s2"]);
  });

  test.each([
    ["digests off", {}],
    ["session text off", { digest: true, session_text: false }],
  ])("with %s, text-job writes nothing", (_, local) => {
    const root = digestProject({}, temps);
    fs.writeFileSync(localConfig(root), JSON.stringify(local));
    digested(root, "s1", pos(29));
    expect(textJob(root).status).toBe(0);
    expect(readSessionText(root)).toBeNull();
  });

  test.each([
    ["the worktree's digests are on", true, ["s1"]],
    ["both checkouts' digests are off", false, []],
  ])(
    "for a store its main checkout and a worktree share, with the main checkout's digests off, text-job fills when %s",
    (_, treeOn, filled) => {
      const { main, home } = sharedWorktree({ main: false, tree: treeOn }, temps);
      digested(main, "s1", pos(29));
      expect(runCli(main, ["text-job", main], { CRANK_HOME: home }).status).toBe(0);
      expect(readSessionText(main)?.deltas.map((d) => d.session_id) ?? []).toEqual(filled);
    },
  );

  test("coverage ahead of a restored memory.db is not refilled", () => {
    const root = digestProject({}, temps);
    digested(root, "s1", pos(29));
    expect(textJob(root).status).toBe(0);
    restored(root);
    digested(root, "s1", pos(19));
    expect(textJob(root).status).toBe(0);
    const kept = readSessionText(root);
    expect(kept?.deltas.length).toBe(1);
    expect(kept?.coverage).toMatchObject([{ session_id: "s1", through_uuid: "u29" }]);
  });

  test("a back-fill continues from a stored coverage row", () => {
    const root = digestProject({}, temps);
    const file = digested(root, "s1", pos(19));
    expect(textJob(root).status).toBe(0);
    seedMemory(root, [{ title: "b" }], { session: "s1", next: pos(29), transcriptPath: file });
    expect(textJob(root).status).toBe(0);
    const kept = readSessionText(root);
    expect(
      kept?.deltas.map((d) => [d.source, d.start_uuid, d.end_uuid, String(d.text).length]),
    ).toEqual([
      ["backfill", null, "u19", PROSE_TO_U19.length],
      ["backfill", "u19", "u29", 108],
    ]);
    expect(textJob(root).status).toBe(0);
    expect(readSessionText(root)).toEqual(kept);
  });

  test("a session digested past its covered record at the same timestamp is filled", () => {
    const root = digestProject({}, temps);
    const file = orderedTranscript();
    digested(root, "s1", at("a2", "02"), file);
    expect(textJob(root).status).toBe(0);
    seedMemory(root, [{ title: "b" }], {
      session: "s1",
      next: at("a3", "02"),
      transcriptPath: file,
    });
    expect(textJob(root).status).toBe(0);
    expect(readSessionText(root)?.deltas[1]).toMatchObject({
      start_uuid: "a2",
      end_uuid: "a3",
      text: "[USER]\nthird",
    });
  });

  test("coverage ahead of memory.db in record order is recorded once, and the session waits until memory.db moves", () => {
    const root = digestProject({}, temps);
    const file = transcriptWith([
      { uuid: "a1", ts: "2026-01-02T03:04:01.000Z", text: "first" },
      { uuid: "a2", ts: "2026-01-02T03:04:09.000Z", text: "second" },
      { uuid: "a3", ts: "2026-01-02T03:04:05.000Z", text: "third" },
    ]);
    digested(root, "s1", at("a3", "05"), file);
    expect(textJob(root).status).toBe(0);
    const kept = readSessionText(root);
    expect(kept?.coverage).toMatchObject([
      { session_id: "s1", through_uuid: "a3", outcome: "kept" },
    ]);
    restored(root);
    digested(root, "s1", at("a2", "09"), file);
    const job = textJob(root);
    expect(job.status).toBe(0);
    expect(job.stderr).toContain("coverage is past the digested position");
    const recorded = readSessionText(root);
    expect(recorded?.coverage).toMatchObject([
      { session_id: "s1", through_uuid: "a3", outcome: "kept", ahead_of: "a2" },
    ]);
    expect(recorded?.deltas).toEqual(kept?.deltas);

    const again = textJob(root);
    expect(again.status).toBe(0);
    expect(again.stderr).toBe("");
    expect(readSessionText(root)).toEqual(recorded);

    fs.appendFileSync(file, userRecord("a4", "2026-01-02T03:04:10.000Z", "fourth") + "\n");
    seedMemory(root, [{ title: "b" }], {
      session: "s1",
      next: at("a4", "10"),
      transcriptPath: file,
    });
    expect(textJob(root).status).toBe(0);
    const moved = readSessionText(root);
    expect(moved?.deltas[1]).toMatchObject({
      start_uuid: "a3",
      end_uuid: "a4",
      text: "[USER]\nfourth",
    });
    expect(moved?.coverage).toMatchObject([
      { session_id: "s1", through_uuid: "a4", ahead_of: null },
    ]);
  });

  test("a transcript text-job cannot read is not due", () => {
    const root = digestProject({}, temps);
    const file = digested(root, "s1", pos(29));
    fs.chmodSync(file, 0o000);
    try {
      expect(textJob(root).status).toBe(0);
      expect(readSessionText(root)).toBeNull();
    } finally {
      fs.chmodSync(file, 0o644);
    }
  });

  test("it makes no model call", () => {
    const root = digestProject({}, temps);
    digested(root, "s1", pos(29));
    const fake = fakeClaude(path.join(tempDir("crank-fake-"), "bin"), [
      { lines: okStream(SAMPLE_DIGEST) },
    ]);
    expect(runCli(root, ["text-job", root], fake.env).status).toBe(0);
    expect(readSessionText(root)?.deltas.length).toBe(1);
    expect(fake.calls()).toEqual([]);
  });
});

const MARKER = "The planner already returns a change list";
const OFF_LINE =
  "crank-mem: session text off. Stored text stays until `crank-mem session-text purge` deletes it.\n";
const ON_LINE = `crank-mem: session text on. Sessions digested from now on keep their text; sessions digested while it was off do not. ${KEPT}\n`;

/** An agent's shell, as Claude Code's Bash tool sets it up. */
const AGENT = { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "agent-session" };

const sessionTextCli = (root: string, ...args: string[]) =>
  runCli(root, ["session-text", ...args], PERSON);
const sessionsFile = (root: string) => path.join(root, CRANK_DIR, "sessions.db");
const readLocal = (root: string) => JSON.parse(fs.readFileSync(localConfig(root), "utf8"));

/** A second connection to `file` that holds its write lock until `release`. */
function holdWriteLock(file: string): { release: () => void } {
  const mod = process.getBuiltinModule("node:sqlite") as typeof sqlite;
  const db = new mod.DatabaseSync(file, { timeout: 0 });
  db.exec("BEGIN IMMEDIATE");
  return {
    release: () => {
      db.exec("ROLLBACK");
      db.close();
    },
  };
}

/** Starts `session-text on` as a person's detached child, so a test can hold a lock while it waits. */
function spawnOn(root: string, ...flags: string[]) {
  const child = spawn(
    process.execPath,
    [path.join(REPO_ROOT, "src/cli/main.ts"), "session-text", "on", ...flags],
    {
      cwd: root,
      env: childEnv({ CRANK_HOME: makeCrankHome(), ...PERSON }),
      detached: true,
      stdio: "ignore",
    },
  );
  children.push(child);
  const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
  return { child, exited };
}

/** Deletes the project's memory.db, as a restore of an older snapshot does before its sessions are digested again. */
function restored(root: string): void {
  for (const suffix of ["", "-wal", "-shm"])
    fs.rmSync(path.join(root, CRANK_DIR, `memory.db${suffix}`), { force: true });
}

/** The record-order fixture: a2 and a3 share a timestamp, so only the transcript tells which comes later. */
const orderedTranscript = () =>
  transcriptWith([
    { uuid: "a1", ts: "2026-01-02T03:04:01.000Z", text: "first" },
    { uuid: "a2", ts: "2026-01-02T03:04:02.000Z", text: "second" },
    { uuid: "a3", ts: "2026-01-02T03:04:02.000Z", text: "third" },
  ]);

describe("session-text", () => {
  const ok = () => ({ lines: okStream(SAMPLE_DIGEST) });

  test("off writes the switch and the next digest keeps no text", () => {
    const root = digestProject({}, temps);
    const off = sessionTextCli(root, "off");
    expect(off).toMatchObject({ status: 0, stdout: OFF_LINE, stderr: "" });
    expect(readLocal(root)).toEqual({ digest: true, session_text: false });
    expect(sessionTextCli(root, "off").stdout).toBe("crank-mem: session text is already off.\n");
    const { job } = journey(root, [ok()]);
    expect(job.status).toBe(0);
    expect(readStoreSync(root, (m) => m.position("s1"))).toMatchObject({
      status: "open",
      value: { uuid: expect.any(String) },
    });
    expect(readSessionText(root)).toBeNull();
  });

  test("on and off refuse a config.local.json beside the store that does not parse", () => {
    const root = digestProject({}, temps);
    fs.writeFileSync(localConfig(root), BROKEN_LOCAL);
    for (const sub of ["on", "off"]) {
      const run = sessionTextCli(root, sub);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain(BROKEN_LOCAL_LINE);
      expect(fs.readFileSync(localConfig(root), "utf8")).toBe(BROKEN_LOCAL);
      expect(fs.existsSync(sessionsFile(root))).toBe(false);
    }
  });

  test("off from a linked worktree turns text off for the whole project", () => {
    const main = digestProject({}, temps);
    git(main, "init", "-q", "-b", "main");
    git(main, "add", "-f", ".crank/config.json");
    gitCommit(main, "install");
    const tree = path.join(tempDir("crank-tree-"), "wt");
    git(main, "worktree", "add", "-q", tree);
    fs.writeFileSync(localConfig(tree), JSON.stringify({ digest: true }));
    const off = sessionTextCli(tree, "off");
    expect(off.status).toBe(0);
    expect(readLocal(main)).toEqual({ digest: true, session_text: false });
    expect(fs.readFileSync(localConfig(tree), "utf8")).toBe(`{"digest":true}`);
    expect(fs.existsSync(sessionsFile(main))).toBe(false);
  });

  test("off while another process holds sessions.db still turns the switch off", () => {
    const root = digestProject({}, temps);
    digested(root, "s1", pos(29));
    expect(textJob(root).status).toBe(0);
    const hold = holdWriteLock(sessionsFile(root));
    try {
      const off = sessionTextCli(root, "off", "--busy-ms", "200");
      expect(off).toMatchObject({ status: 0, stdout: OFF_LINE });
    } finally {
      hold.release();
    }
    expect(readLocal(root)).toEqual({ digest: true, session_text: false });
  });

  test("on after off marks the sessions digested meanwhile, which the back-fill then leaves alone", () => {
    const root = digestProject({}, temps);
    const j = journey(root, [ok()], { skipJob: true });
    digested(root, "s1", pos(29), j.transcript);
    expect(sessionTextCli(root, "off").status).toBe(0);
    const on = sessionTextCli(root, "on");
    expect(on).toMatchObject({ status: 0, stdout: ON_LINE });
    expect(readLocal(root)).toEqual({ digest: true, session_text_announced: true });
    const marked = readSessionText(root);
    expect(marked?.deltas).toEqual([]);
    expect(marked?.coverage).toMatchObject([
      { session_id: "s1", through_uuid: "u29", outcome: "skipped" },
    ]);
    expect(textJob(root).status).toBe(0);
    expect(readSessionText(root)).toEqual(marked);

    appendRecords(j.transcript, laterRecords().records);
    stop(j);
    expect(rerun(j).status).toBe(0);
    const kept = readSessionText(root);
    expect(kept?.deltas.length).toBe(1);
    expect(kept?.deltas[0]).toMatchObject({ source: "digest", start_uuid: "u29" });
    expect(String(kept?.deltas[0]?.text)).not.toContain(MARKER);
  });

  test("on when already on writes nothing, and the back-fill still runs", () => {
    const root = digestProject({}, temps);
    digested(root, "s1", pos(29));
    expect(sessionTextCli(root, "on")).toMatchObject({
      status: 0,
      stdout: "crank-mem: session text is already on.\n",
    });
    expect(fs.existsSync(sessionsFile(root))).toBe(false);
    expect(textJob(root).status).toBe(0);
    expect(readSessionText(root)?.deltas.length).toBe(1);
  });

  test("on while another process holds sessions.db leaves text off", () => {
    const root = digestProject({}, temps);
    digested(root, "s1", pos(29));
    expect(textJob(root).status).toBe(0);
    expect(sessionTextCli(root, "off").status).toBe(0);
    seedMemory(root, [{ title: "b" }], {
      session: "s1",
      next: pos(39),
      transcriptPath: path.join(tempDir("crank-text-"), "s1.jsonl"),
    });
    const before = readSessionText(root);
    const hold = holdWriteLock(sessionsFile(root));
    try {
      const on = sessionTextCli(root, "on", "--busy-ms", "200");
      expect(on.status).toBe(1);
      expect(on.stderr).toContain("session text stays off (sessions.db: busy)");
    } finally {
      hold.release();
    }
    expect(readLocal(root)).toEqual({ digest: true, session_text: false });
    expect(readSessionText(root)).toEqual(before);
  });

  const memoryFiles = (root: string) =>
    ["memory.db", "memory.db-wal", "memory.db-shm"].map((name) => path.join(root, CRANK_DIR, name));

  test("on and purge stop, changing nothing, when memory.db cannot be opened", () => {
    const stays = "crank-mem: session text stays off (memory.db: unreadable).\n";
    const nothing = "crank-mem: nothing deleted (memory.db: unreadable).\n";
    const root = digestProject({}, temps);
    digested(root, "s1", pos(29));
    expect(textJob(root).status).toBe(0);
    expect(sessionTextCli(root, "off").status).toBe(0);
    const kept = readSessionText(root);
    whileUnreadable(memoryFiles(root), () => {
      expect(sessionTextCli(root, "on")).toMatchObject({ status: 1, stdout: "", stderr: stays });
      expect(sessionTextCli(root, "purge", "--yes")).toMatchObject({
        status: 1,
        stdout: "",
        stderr: nothing,
      });
      expect(readLocal(root)).toEqual({ digest: true, session_text: false });
    });
    expect(readSessionText(root)).toEqual(kept);

    const broken = digestProject({}, temps);
    digested(broken, "s1", pos(29));
    expect(sessionTextCli(broken, "off").status).toBe(0);
    fs.writeFileSync(sessionsFile(broken), "not a database");
    whileUnreadable(memoryFiles(broken), () => {
      expect(sessionTextCli(broken, "on")).toMatchObject({ status: 1, stdout: "", stderr: stays });
      expect(sessionTextCli(broken, "purge", "--yes")).toMatchObject({
        status: 1,
        stdout: "",
        stderr: nothing,
      });
    });
    expect(fs.readFileSync(sessionsFile(broken), "utf8")).toBe("not a database");
  });

  test("on after a restored memory.db never moves coverage back", () => {
    const root = digestProject({}, temps);
    const file = orderedTranscript();
    digested(root, "s1", at("a3", "02"), file);
    expect(textJob(root).status).toBe(0);
    const kept = readSessionText(root);
    expect(kept?.coverage).toMatchObject([
      { session_id: "s1", through_uuid: "a3", outcome: "kept" },
    ]);
    restored(root);
    digested(root, "s1", at("a2", "02"), file);
    expect(sessionTextCli(root, "off").status).toBe(0);
    expect(sessionTextCli(root, "on").status).toBe(0);
    expect(readSessionText(root)).toEqual(kept);
  });

  test("on after a restored memory.db whose timestamps run backward never moves coverage back", () => {
    const root = digestProject({}, temps);
    const file = transcriptWith([
      { uuid: "a1", ts: "2026-01-02T03:04:01.000Z", text: "first" },
      { uuid: "a2", ts: "2026-01-02T03:04:09.000Z", text: "second" },
      { uuid: "a3", ts: "2026-01-02T03:04:05.000Z", text: "third" },
    ]);
    digested(root, "s1", at("a3", "05"), file);
    expect(textJob(root).status).toBe(0);
    const kept = readSessionText(root);
    restored(root);
    digested(root, "s1", at("a2", "09"), file);
    expect(sessionTextCli(root, "off").status).toBe(0);
    expect(sessionTextCli(root, "on").status).toBe(0);
    expect(readSessionText(root)).toEqual(kept);
  });

  test("on marks a session whose position follows its coverage in the transcript, though their timestamps are equal", () => {
    const root = digestProject({}, temps);
    const file = orderedTranscript();
    digested(root, "s1", at("a2", "02"), file);
    expect(textJob(root).status).toBe(0);
    expect(sessionTextCli(root, "off").status).toBe(0);
    seedMemory(root, [{ title: "b" }], {
      session: "s1",
      next: at("a3", "02"),
      transcriptPath: file,
    });
    expect(sessionTextCli(root, "on").status).toBe(0);
    expect(readSessionText(root)?.coverage).toMatchObject([
      { session_id: "s1", through_uuid: "a3", outcome: "skipped" },
    ]);
  });

  test.each(["on", "purge"])(
    "%s covers a position that follows coverage in the transcript though its timestamp is earlier, so the back-fill never stores it",
    (cmd) => {
      const root = digestProject({}, temps);
      const file = transcriptWith([
        { uuid: "a1", ts: "2026-01-02T03:04:01.000Z", text: "first" },
        { uuid: "a2", ts: "2026-01-02T03:04:09.000Z", text: "second" },
        { uuid: "a3", ts: "2026-01-02T03:04:05.000Z", text: "third" },
        { uuid: "a4", ts: "2026-01-02T03:04:10.000Z", text: "fourth" },
      ]);
      digested(root, "s1", at("a2", "09"), file);
      expect(textJob(root).status).toBe(0);
      if (cmd === "on") expect(sessionTextCli(root, "off").status).toBe(0);
      seedMemory(root, [{ title: "b" }], {
        session: "s1",
        next: at("a3", "05"),
        transcriptPath: file,
      });
      expect(sessionTextCli(root, ...(cmd === "on" ? ["on"] : ["purge", "--yes"])).status).toBe(0);
      seedMemory(root, [{ title: "c" }], {
        session: "s1",
        next: at("a4", "10"),
        transcriptPath: file,
      });
      expect(textJob(root).status).toBe(0);
      const kept = readSessionText(root);
      expect(kept?.deltas.map((d) => String(d.text)).join("\n")).not.toContain("third");
      expect(kept?.coverage).toMatchObject([{ session_id: "s1", through_uuid: "a4" }]);
    },
  );

  test("on waits for sessions.db without holding memory.db", async () => {
    const root = digestProject({}, temps);
    digested(root, "s1", pos(29));
    expect(textJob(root).status).toBe(0);
    expect(sessionTextCli(root, "off").status).toBe(0);
    const hold = holdWriteLock(sessionsFile(root));
    const { child, exited } = spawnOn(root, "--busy-ms", "5000");
    try {
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(child.exitCode).toBeNull();
      const mod = process.getBuiltinModule("node:sqlite") as typeof sqlite;
      const digestWriter = new mod.DatabaseSync(path.join(root, CRANK_DIR, "memory.db"), {
        timeout: 0,
      });
      try {
        digestWriter.exec("BEGIN IMMEDIATE");
        digestWriter.exec("ROLLBACK");
      } finally {
        digestWriter.close();
      }
    } finally {
      hold.release();
    }
    expect(await exited).toBe(0);
    expect(readLocal(root)).toEqual({ digest: true, session_text_announced: true });
  }, 20_000);

  test("on with digests off says no text is kept until digests are on", () => {
    const root = makeCrankProject();
    temps.push(root);
    expect(sessionTextCli(root, "off").status).toBe(0);
    expect(sessionTextCli(root, "on")).toMatchObject({
      status: 0,
      stdout:
        "crank-mem: session text on. Digests are off here, so no text is kept until `crank-mem digest on`.\n",
      stderr: "",
    });
  });

  test("on in a main checkout with digests off says text is kept while a worktree sharing its store digests", () => {
    const { main, home } = sharedWorktree({ main: false, tree: true }, temps);
    const cli = (sub: string) =>
      runCli(main, ["session-text", sub], { ...PERSON, CRANK_HOME: home });
    expect(cli("off").status).toBe(0);
    expect(cli("on")).toMatchObject({ status: 0, stdout: ON_LINE, stderr: "" });
  });

  test("on after off says what is kept and records it, so the next upgrade is silent", () => {
    const root = digestProject({}, temps);
    digested(root, "s1", pos(29));
    expect(sessionTextCli(root, "off").status).toBe(0);
    const early = runCli(root, ["upgrade"], PERSON);
    expect(early.status).toBe(0);
    expect(early.stdout).not.toContain("crank-mem: session text on:");
    expect(sessionTextCli(root, "on")).toMatchObject({ status: 0, stdout: ON_LINE, stderr: "" });
    expect(readLocal(root).session_text_announced).toBe(true);
    const later = runCli(root, ["upgrade"], PERSON);
    expect(later.status).toBe(0);
    expect(later.stdout).not.toContain("session text");
    expect(later.stderr).not.toContain("session text");
  });

  test("on waits for a digest append holding memory.db, then marks the position that digest reached", async () => {
    const root = digestProject({}, temps);
    const transcript = path.join(tempDir("crank-text-"), "s1.jsonl");
    fs.copyFileSync(FIXTURE, transcript);
    digested(root, "s1", pos(19), transcript);
    expect(sessionTextCli(root, "off").status).toBe(0);

    const mod = process.getBuiltinModule("node:sqlite") as typeof sqlite;
    const digestWriter = new mod.DatabaseSync(path.join(root, CRANK_DIR, "memory.db"), {
      timeout: 0,
    });
    digestWriter.exec("BEGIN IMMEDIATE");
    const { child, exited } = spawnOn(root);
    try {
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(child.exitCode).toBeNull();
      expect(readLocal(root)).toEqual({ digest: true, session_text: false });
      digestWriter.exec(
        "UPDATE sessions SET position_uuid = 'u29', position_ts = '2026-01-02T03:04:29.000Z' WHERE id = 's1'",
      );
      digestWriter.exec("COMMIT");
    } finally {
      digestWriter.close();
    }
    expect(await exited).toBe(0);
    expect(readLocal(root)).toEqual({ digest: true, session_text_announced: true });
    expect(readSessionText(root)?.coverage).toMatchObject([
      { session_id: "s1", through_uuid: "u29", outcome: "skipped" },
    ]);
  }, 20_000);

  test("purge --yes deletes the text from the file and its WAL, and the back-fill never restores it", () => {
    const root = digestProject({}, temps);
    const j = journey(root, [ok()], { skipJob: true });
    digested(root, "s1", pos(29), j.transcript);
    // An open connection keeps SQLite from folding the log into the file when the back-fill exits.
    const opened = openTextForWrite(root);
    if (opened.status !== "open") throw new Error(opened.status);
    try {
      expect(textJob(root).status).toBe(0);
      expect(fs.readFileSync(`${sessionsFile(root)}-wal`).includes(MARKER)).toBe(true);
      expect(sessionTextBytes(root).includes(MARKER)).toBe(true);

      const purge = sessionTextCli(root, "purge", "--yes");
      expect(purge.status).toBe(0);
      expect(purge.stdout).toBe(
        "crank-mem: deleted the stored text of 1 session.\n" +
          "crank-mem: sessions digested from now on keep their text; `crank-mem session-text off` stops that.\n",
      );
      const purged = readSessionText(root);
      expect(purged?.deltas).toEqual([]);
      expect(purged?.coverage).toMatchObject([
        { session_id: "s1", through_uuid: "u29", outcome: "purged" },
      ]);
      expect(sessionTextBytes(root).includes(MARKER)).toBe(false);
    } finally {
      opened.store.close();
    }
    expect(textJob(root).status).toBe(0);
    expect(readSessionText(root)?.deltas).toEqual([]);
    expect(sessionTextBytes(root).includes(MARKER)).toBe(false);

    appendRecords(j.transcript, laterRecords().records);
    stop(j);
    expect(rerun(j).status).toBe(0);
    const kept = readSessionText(root);
    expect(kept?.deltas.length).toBe(1);
    expect(kept?.deltas[0]).toMatchObject({ source: "digest", start_uuid: "u29" });
  });

  test("purge after a restored memory.db never moves coverage back", () => {
    const root = digestProject({}, temps);
    const file = orderedTranscript();
    digested(root, "s1", at("a3", "02"), file);
    expect(textJob(root).status).toBe(0);
    restored(root);
    digested(root, "s1", at("a2", "02"), file);
    expect(sessionTextCli(root, "purge", "--yes").status).toBe(0);
    const purged = readSessionText(root);
    expect(purged?.deltas).toEqual([]);
    expect(purged?.coverage).toMatchObject([
      { session_id: "s1", through_uuid: "a3", outcome: "purged" },
    ]);
  });

  /** Runs `act` with each of `files` that exists unreadable, restoring their modes whatever happens. */
  function whileUnreadable<T>(files: string[], act: () => T): T {
    const modes = files
      .filter((file) => fs.existsSync(file))
      .map((file) => ({ file, mode: fs.statSync(file).mode & 0o777 }));
    for (const { file } of modes) fs.chmodSync(file, 0o000);
    try {
      return act();
    } finally {
      for (const { file, mode } of modes) fs.chmodSync(file, mode);
    }
  }

  test("purge covers a session whose transcript cannot be read, so the back-fill never stores what it purged", () => {
    const root = digestProject({}, temps);
    const file = digested(root, "s1", pos(19));
    expect(textJob(root).status).toBe(0);
    seedMemory(root, [{ title: "b" }], { session: "s1", next: pos(29), transcriptPath: file });
    expect(whileUnreadable([file], () => sessionTextCli(root, "purge", "--yes").status)).toBe(0);
    expect(textJob(root).status).toBe(0);
    const purged = readSessionText(root);
    expect(purged?.deltas).toEqual([]);
    expect(purged?.coverage).toMatchObject([
      { session_id: "s1", through_uuid: "u29", outcome: "purged" },
    ]);
  });

  test("a stretch whose end is already stored moves coverage and stores nothing, so the back-fill finishes and finds nothing due", () => {
    const root = digestProject({}, temps);
    const file = transcriptWith([
      { uuid: "u28", ts: "2026-01-02T03:04:29.000Z", text: "question" },
      { uuid: "u29", ts: "2026-01-02T03:04:29.000Z", text: "reply" },
    ]);
    digested(root, "s1", at("u29", "29"), file);
    expect(textJob(root).status).toBe(0);
    const stored = readSessionText(root)?.deltas;
    expect(stored?.length).toBe(1);
    restored(root);
    digested(root, "s1", at("u28", "29"), file);
    expect(sessionTextCli(root, "off").status).toBe(0);
    expect(whileUnreadable([file], () => sessionTextCli(root, "on").status)).toBe(0);
    expect(readSessionText(root)?.coverage).toMatchObject([
      { session_id: "s1", through_uuid: "u28", outcome: "skipped" },
    ]);
    seedMemory(root, [{ title: "b" }], {
      session: "s1",
      next: at("u29", "29"),
      transcriptPath: file,
    });
    const first = textJob(root);
    expect(first.status).toBe(0);
    expect(first.stderr).toBe("");
    const filled = readSessionText(root);
    expect(filled?.deltas).toEqual(stored);
    expect(filled?.coverage).toMatchObject([
      { session_id: "s1", through_uuid: "u29", outcome: "kept" },
    ]);
    const second = textJob(root);
    expect(second.status).toBe(0);
    expect(second.stderr).toBe("");
    expect(readSessionText(root)).toEqual(filled);
  });

  test("on covers a session digested while text was off and its transcript cannot be read", () => {
    const root = digestProject({}, temps);
    const file = digested(root, "s1", pos(19));
    expect(textJob(root).status).toBe(0);
    const stored = readSessionText(root)?.deltas;
    expect(sessionTextCli(root, "off").status).toBe(0);
    seedMemory(root, [{ title: "b" }], { session: "s1", next: pos(29), transcriptPath: file });
    expect(whileUnreadable([file], () => sessionTextCli(root, "on").status)).toBe(0);
    expect(textJob(root).status).toBe(0);
    const marked = readSessionText(root);
    expect(marked?.deltas).toEqual(stored);
    expect(marked?.coverage).toMatchObject([
      { session_id: "s1", through_uuid: "u29", outcome: "skipped" },
    ]);
  });

  for (const [sub, outcome] of [
    ["purge", "purged"],
    ["on", "skipped"],
  ] as const) {
    test(`${sub} covers a session whose transcript lacks the digested position, which the transcript holds later`, () => {
      const root = digestProject({}, temps);
      const file = orderedTranscript();
      digested(root, "s1", at("a2", "02"), file);
      expect(textJob(root).status).toBe(0);
      if (sub === "on") expect(sessionTextCli(root, "off").status).toBe(0);
      seedMemory(root, [{ title: "b" }], {
        session: "s1",
        next: at("a4", "03"),
        transcriptPath: file,
      });
      const args = sub === "purge" ? ["purge", "--yes"] : ["on"];
      expect(sessionTextCli(root, ...args).status).toBe(0);
      const stored = readSessionText(root)?.deltas;
      fs.appendFileSync(file, userRecord("a4", "2026-01-02T03:04:03.000Z", "fourth") + "\n");
      expect(textJob(root).status).toBe(0);
      const covered = readSessionText(root);
      expect(covered?.deltas).toEqual(stored);
      expect(covered?.coverage).toMatchObject([{ session_id: "s1", through_uuid: "a4", outcome }]);
    });
  }

  test("purge never deletes a store another process holds", () => {
    const root = digestProject({}, temps);
    digested(root, "s1", pos(29));
    expect(textJob(root).status).toBe(0);
    const inode = fs.statSync(sessionsFile(root)).ino;
    const before = readSessionText(root);
    const hold = holdWriteLock(sessionsFile(root));
    try {
      const purge = sessionTextCli(root, "purge", "--yes", "--busy-ms", "200");
      expect(purge.status).toBe(1);
      expect(purge.stderr).toContain("sessions.db is busy; nothing deleted");
    } finally {
      hold.release();
    }
    expect(readSessionText(root)).toEqual(before);
    expect(fs.statSync(sessionsFile(root)).ino).toBe(inode);
  });

  test("purge never replaces a store whose creation another process is holding", () => {
    const root = digestProject({}, temps);
    digested(root, "s1", pos(29));
    const mod = process.getBuiltinModule("node:sqlite") as typeof sqlite;
    const creator = new mod.DatabaseSync(sessionsFile(root), { timeout: 0 });
    creator.exec("PRAGMA journal_mode=WAL");
    creator.exec("BEGIN IMMEDIATE");
    const inode = fs.statSync(sessionsFile(root)).ino;
    try {
      const purge = sessionTextCli(root, "purge", "--yes", "--busy-ms", "200");
      expect(purge.status).toBe(1);
      expect(purge.stderr).toContain("sessions.db is busy; nothing deleted");
    } finally {
      creator.exec("ROLLBACK");
      creator.close();
    }
    expect(fs.statSync(sessionsFile(root)).ino).toBe(inode);
  });

  test("purge with no sessions.db marks every digested session", () => {
    const root = digestProject({}, temps);
    digested(root, "s1", pos(29));
    expect(fs.existsSync(sessionsFile(root))).toBe(false);
    const purge = sessionTextCli(root, "purge", "--yes");
    expect(purge.status).toBe(0);
    expect(purge.stdout).toStartWith("crank-mem: deleted the stored text of 0 sessions.\n");
    expect(readSessionText(root)?.deltas).toEqual([]);
    expect(readSessionText(root)?.coverage).toMatchObject([
      { session_id: "s1", through_uuid: "u29", outcome: "purged" },
    ]);
    expect(textJob(root).status).toBe(0);
    expect(readSessionText(root)?.deltas).toEqual([]);
  });

  test("purge without --yes and without a terminal deletes nothing and exits 1", () => {
    const root = digestProject({}, temps);
    digested(root, "s1", pos(29));
    expect(textJob(root).status).toBe(0);
    const before = readSessionText(root);
    const purge = sessionTextCli(root, "purge");
    expect(purge.status).toBe(1);
    expect(purge.stderr).toContain(
      "crank-mem: nothing deleted; pass --yes to delete without a prompt.",
    );
    expect(readSessionText(root)).toEqual(before);
  });

  test("purge replaces a sessions.db that is not a database", () => {
    const root = digestProject({}, temps);
    digested(root, "s1", pos(29));
    fs.writeFileSync(sessionsFile(root), "not a database");
    const purge = sessionTextCli(root, "purge", "--yes");
    expect(purge.status).toBe(0);
    expect(readSessionText(root)?.coverage).toMatchObject([
      { session_id: "s1", through_uuid: "u29", outcome: "purged" },
    ]);
  });

  test("any other argument prints the usage and exits 1", () => {
    const root = digestProject({}, temps);
    for (const args of [[], ["maybe"], ["on", "off"]]) {
      const run = sessionTextCli(root, ...args);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("Usage: crank-mem session-text on|off|purge [--yes]");
    }
  });
});

describe("upgrade", () => {
  const ANNOUNCED = "crank-mem: session text on:";
  const LINE = `${ANNOUNCED} each digested session's conversation is kept in .crank/sessions.db, and sessions digested earlier are added from their transcripts while those remain. ${KEPT}\n`;
  const CANNOT_OPEN = (status: "damaged" | "unreadable" | "newer") =>
    status === "damaged"
      ? `crank-mem: session text on, but .crank/sessions.db cannot be opened (damaged), so no session text is kept until it can; \`crank-mem session-text purge --yes\` replaces it. ${KEPT}\n`
      : `crank-mem: session text on, but .crank/sessions.db cannot be opened (${status}), so no session text is kept until it can. ${KEPT}\n`;

  const ok = () => ({ lines: okStream(SAMPLE_DIGEST) });

  /** Runs `upgrade` twice: the announcement and its marker the first time, no announcement the second. */
  function announcesOnce(root: string): void {
    const first = runCli(root, ["upgrade"], PERSON);
    expect(first.status).toBe(0);
    expect(first.stdout).toContain(LINE);
    expect(readLocal(root).session_text_announced).toBe(true);
    const second = runCli(root, ["upgrade"], PERSON);
    expect(second.status).toBe(0);
    expect(second.stdout).not.toContain(ANNOUNCED);
  }

  test("announces session text once for a project with digests on", () => {
    const root = digestProject({}, temps);
    announcesOnce(root);
    expect(fs.existsSync(sessionsFile(root))).toBe(true);
  });

  test("announces once even after a digest has stored text", () => {
    const root = digestProject({}, temps);
    journey(root, [ok()]);
    expect(readSessionText(root)?.deltas.length).toBe(1);
    announcesOnce(root);
  });

  test("announces once even after a back-fill has stored text", () => {
    const root = digestProject({}, temps);
    digested(root, "s1", pos(29));
    expect(textJob(root).status).toBe(0);
    expect(readSessionText(root)?.deltas.length).toBe(1);
    announcesOnce(root);
  });

  test("says nothing once the marker is set", () => {
    const root = digestProject({}, temps);
    fs.writeFileSync(
      localConfig(root),
      JSON.stringify({ ...readLocal(root), session_text_announced: true }),
    );
    const run = runCli(root, ["upgrade"], PERSON);
    expect(run.status).toBe(0);
    expect(run.stdout).not.toContain(ANNOUNCED);
    expect(run.stderr).not.toContain("session text");
  });

  test("a sessions.db that cannot be opened is reported once and never called kept", () => {
    const root = digestProject({}, temps);
    fs.symlinkSync(path.join(tempDir("crank-text-"), "gone", "sessions.db"), sessionsFile(root));
    const first = runCli(root, ["upgrade"], PERSON);
    expect(first.status).toBe(0);
    expect(first.stdout).not.toContain(ANNOUNCED);
    expect(first.stderr).toContain(CANNOT_OPEN("unreadable"));
    expect(readLocal(root).session_text_announced).toBe(true);
    const second = runCli(root, ["upgrade"], PERSON);
    expect(second.status).toBe(0);
    expect(second.stdout).not.toContain(ANNOUNCED);
    expect(second.stderr).not.toContain("cannot be opened");
  });

  for (const status of ["damaged", "newer"] as const) {
    test(`a ${status} sessions.db is reported with its status, and purge advice only when damaged`, () => {
      const root = digestProject({}, temps);
      if (status === "damaged") fs.writeFileSync(sessionsFile(root), "not a database".repeat(100));
      else {
        const mod = process.getBuiltinModule("node:sqlite") as typeof sqlite;
        const db = new mod.DatabaseSync(sessionsFile(root));
        db.exec("PRAGMA user_version = 99");
        db.close();
      }
      const run = runCli(root, ["upgrade"], PERSON);
      expect(run.status).toBe(0);
      expect(run.stdout).not.toContain(ANNOUNCED);
      expect(run.stderr).toContain(CANNOT_OPEN(status));
      expect(run.stderr.includes("purge --yes")).toBe(status === "damaged");
    });
  }

  test("an agent's upgrade prints the line and records nothing, and the next person's run prints it again and records it", () => {
    const root = digestProject({}, temps);
    const agent = runCli(root, ["upgrade"], AGENT);
    expect(agent.status).toBe(0);
    expect(agent.stdout).toContain(LINE);
    expect(readLocal(root).session_text_announced).toBeUndefined();
    const person = runCli(root, ["upgrade"], PERSON);
    expect(person.stdout).toContain(LINE);
    expect(readLocal(root).session_text_announced).toBe(true);
  });

  test("upgrade cuts the stored text of a file from before passages", () => {
    const root = digestProject({}, temps);
    markSessionTextAnnounced(path.join(root, CRANK_DIR));
    plantOldSessionText(root, [{ id: "a", text: "[USER]\nwhere is the zanzibar ledger kept" }]);

    expect(runCli(root, ["upgrade"], PERSON).status).toBe(0);

    const read = readText(root, (db) =>
      searchPassages(db, { text: "zanzibar", vector: null, sinceMs: null, limit: 5 }).map(
        (hit) => hit.sessionId,
      ),
    );
    expect(read).toEqual({ status: "open", value: ["a"] });
  });

  test("an agent's digest on prints the line and records nothing, and the next person's run prints it again and records it", () => {
    const root = digestProject({}, temps);
    const line = "crank-mem: each digested session's conversation is kept in .crank/sessions.db.";
    expect(runCli(root, ["digest", "off"], PERSON).status).toBe(0);
    const agent = runCli(root, ["digest", "on"], AGENT);
    expect(agent.status).toBe(0);
    expect(agent.stdout).toContain(`${line} ${KEPT}\n`);
    expect(readLocal(root).session_text_announced).toBeUndefined();
    const person = runCli(root, ["digest", "on"], PERSON);
    expect(person.stdout).toContain(`${line} ${KEPT}\n`);
    expect(readLocal(root).session_text_announced).toBe(true);
  });

  test("an agent's session-text on prints the line and records nothing, and the next person's run prints it again and records it", () => {
    const root = digestProject({}, temps);
    expect(sessionTextCli(root, "off").status).toBe(0);
    const agent = runCli(root, ["session-text", "on"], AGENT);
    expect(agent).toMatchObject({ status: 0, stdout: ON_LINE });
    expect(readLocal(root).session_text_announced).toBeUndefined();
    expect(sessionTextCli(root, "off").status).toBe(0);
    expect(sessionTextCli(root, "on")).toMatchObject({ status: 0, stdout: ON_LINE });
    expect(readLocal(root).session_text_announced).toBe(true);
  });

  test("an upgrade the daemon runs does not count as telling the user", () => {
    const root = digestProject({}, temps);
    const unattended = runCli(root, ["upgrade"], { ...PERSON, CRANK_UNATTENDED: "1" });
    expect(unattended.status).toBe(0);
    expect(unattended.stdout).not.toContain(ANNOUNCED);
    expect(readLocal(root).session_text_announced).toBeUndefined();
    expect(runCli(root, ["upgrade"], PERSON).stdout).toContain(LINE);
  });

  test("says nothing and creates no file with digests off", () => {
    const root = makeCrankProject();
    temps.push(root);
    for (let i = 0; i < 2; i++) {
      const run = runCli(root, ["upgrade"], PERSON);
      expect(run.status).toBe(0);
      expect(run.stdout).not.toContain(ANNOUNCED);
    }
    expect(fs.existsSync(sessionsFile(root))).toBe(false);
    expect(readLocal(root).session_text_announced).toBe(undefined);
  });

  test("says nothing and creates no file with session text off", () => {
    const root = digestProject({}, temps);
    expect(sessionTextCli(root, "off").status).toBe(0);
    for (let i = 0; i < 2; i++) {
      const run = runCli(root, ["upgrade"], PERSON);
      expect(run.status).toBe(0);
      expect(run.stdout).not.toContain(ANNOUNCED);
    }
    expect(fs.existsSync(sessionsFile(root))).toBe(false);
    expect(readLocal(root).session_text_announced).toBeUndefined();
  });
});
