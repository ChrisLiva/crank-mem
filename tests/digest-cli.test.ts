import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  git,
  gitCommit,
  makeCrankHome,
  makeProject,
  runCli,
  runHook,
  seedMemory,
  setMtime,
  spoolFiles,
  stopDigests,
} from "./helpers.ts";
import { initedCopy } from "./release-fixtures.ts";
import { claudeStop } from "./fixtures/payloads.ts";
import { defaultConfig } from "../src/hooks/lib/config.ts";
import {
  STOP_FILE,
  clearStopState,
  crankHome,
  ensureCrankHome,
  readStopState,
  writeJsonAtomic,
  writeTextAtomic,
  writeStopState,
  type StopState,
} from "../src/hooks/lib/user-state.ts";
import { digestGate } from "../src/hooks/lib/spool.ts";

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function readConfig(root: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(root, ".crank/config.json"), "utf-8"));
}

function localConfig(root: string): Record<string, unknown> {
  const file = path.join(root, ".crank/config.local.json");
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf-8")) : {};
}

/** A person's shell: the announcement is recorded only for a run that is not an agent's. */
const PERSON = { CLAUDECODE: "" };
const ON_LINE = "crank-mem: digests on. They run on your Claude login through `claude -p`.\n";
const KEPT =
  "It keeps your messages and answers, the agents' replies and web research, the prompts they give subagents, the paths of files they read or change and the patterns they search for, and the reports and messages agents send each other. It leaves out shell commands and their output, file contents, MCP tool results and pasted blocks, except where a reply, report or message quotes them. `crank-mem session-text off` stops it.";
const ON =
  ON_LINE +
  `crank-mem: each digested session's conversation is kept in .crank/sessions.db. ${KEPT}\n`;
const OFF = "crank-mem: digests off. Stored memory stays readable.\n";
const NOT_READY = "crank-mem: warning: search by meaning is not ready; run `crank-mem setup`.\n";
const BROKEN = '{"digest": true, "clone_root": "/somewhere", ';
const USAGE = "Usage: crank-mem digest on|off|resume\n";

describe("digest on|off", () => {
  test("on and off flip the config from the project root or a subdirectory and print the exact line", () => {
    const root = initedCopy();
    const shared = fs.readFileSync(path.join(root, ".crank/config.json"));
    expect("digest" in readConfig(root)).toBe(false);
    const local = localConfig(root);
    expect("digest" in local).toBe(false);
    const on = runCli(root, ["digest", "on"], { CRANK_HOME: makeCrankHome(), ...PERSON });
    expect(on.status).toBe(0);
    expect(on.stdout).toBe(ON);
    expect(on.stderr).toBe(NOT_READY);
    expect(localConfig(root)).toEqual({ ...local, digest: true, session_text_announced: true });
    expect(fs.readFileSync(path.join(root, ".crank/config.json")).equals(shared)).toBe(true);
    const off = runCli(root, ["digest", "off"]);
    expect(off.status).toBe(0);
    expect(off.stdout).toBe(OFF);
    expect(localConfig(root)).toEqual({ ...local, session_text_announced: true });
    expect(fs.readFileSync(path.join(root, ".crank/config.json")).equals(shared)).toBe(true);

    // From a subdirectory the same flip lands at the project root and leaves the store alone.
    const sub = path.join(root, "src/deep");
    fs.mkdirSync(sub, { recursive: true });
    const db = path.join(root, ".crank/memory.db");
    const bytes = Buffer.from([0, 1, 2, 0xff, 0xfe, 0x53, 0x51, 0x4c]);
    fs.writeFileSync(db, bytes);
    expect(runCli(sub, ["digest", "on"], PERSON).stdout).toBe(ON);
    expect(localConfig(root)).toEqual({ ...local, digest: true, session_text_announced: true });
    expect(fs.existsSync(path.join(sub, ".crank"))).toBe(false);
    expect(runCli(sub, ["digest", "off"]).stdout).toBe(OFF);
    expect(localConfig(root)).toEqual({ ...local, session_text_announced: true });
    expect(fs.readFileSync(path.join(root, ".crank/config.json")).equals(shared)).toBe(true);
    expect(fs.readFileSync(db).equals(bytes)).toBe(true);
  });

  test("digest on with session text off says nothing about it", () => {
    const root = initedCopy();
    fs.writeFileSync(path.join(root, ".crank/config.local.json"), '{"session_text": false}');
    const on = runCli(root, ["digest", "on"], { CRANK_HOME: makeCrankHome() });
    expect(on.status).toBe(0);
    expect(on.stdout).toBe(ON_LINE);
    expect(localConfig(root)).toMatchObject({ digest: true, session_text: false });
    expect(localConfig(root).session_text_announced).toBeUndefined();
    expect(fs.existsSync(path.join(root, ".crank/sessions.db"))).toBe(false);
  });

  test("digest on records the announcement, so a later upgrade does not repeat it", () => {
    const root = initedCopy();
    const env = { CRANK_HOME: makeCrankHome(), ...PERSON };
    expect(runCli(root, ["digest", "on"], env).stdout).toContain("conversation is kept in");
    const upgrade = runCli(root, ["upgrade"], env);
    expect(upgrade.status).toBe(0);
    expect(upgrade.stdout).not.toContain("crank-mem: session text on:");
  });

  test("digest on and off refuse a config.local.json that does not parse, and change nothing", () => {
    const root = initedCopy();
    const localFile = path.join(root, ".crank/config.local.json");
    fs.writeFileSync(localFile, BROKEN);
    const shared = fs.readFileSync(path.join(root, ".crank/config.json"));
    for (const sub of ["on", "off"]) {
      const run = runCli(root, ["digest", sub], { CRANK_HOME: makeCrankHome() });
      expect(run.status).toBe(1);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain(
        "config.local.json does not parse as a JSON object; fix or delete it.",
      );
      expect(fs.readFileSync(localFile, "utf-8")).toBe(BROKEN);
      expect(fs.readFileSync(path.join(root, ".crank/config.json")).equals(shared)).toBe(true);
      expect(fs.existsSync(path.join(root, ".crank/sessions.db"))).toBe(false);
    }
  });

  test("any other subcommand, or none, prints usage and exits 1 without touching config", () => {
    const root = initedCopy();
    const before = fs.readFileSync(path.join(root, ".crank/config.json"), "utf-8");
    for (const args of [["digest"], ["digest", "maybe"], ["digest", "ON"]]) {
      const run = runCli(root, args);
      expect(run.status).toBe(1);
      expect(run.stderr).toBe(USAGE);
      expect(run.stdout).toBe("");
    }
    expect(fs.readFileSync(path.join(root, ".crank/config.json"), "utf-8")).toBe(before);
  });
});

describe("sessions from before digests were on", () => {
  const DAY = 86_400_000;
  const QUEUED = (n: number) =>
    `crank-mem: queued ${n} earlier session${n === 1 ? "" : "s"} from the last 7 days.\n`;

  /** A Claude config dir holding `root`'s transcript folder, and a writer of one transcript there. */
  function claudeHome(root: string) {
    const dir = tempDir("crank-claude-");
    const folder = path.join(dir, "projects", fs.realpathSync(root).replace(/[^A-Za-z0-9]/g, "-"));
    fs.mkdirSync(folder, { recursive: true });
    const session = (stem: string, ageMs: number, cwd = fs.realpathSync(root)): string => {
      const file = path.join(folder, `${stem}.jsonl`);
      fs.writeFileSync(
        file,
        JSON.stringify({ type: "mode", mode: "normal" }) +
          "\n" +
          JSON.stringify({
            type: "user",
            uuid: stem,
            cwd,
            message: { role: "user", content: "hi" },
          }) +
          "\n",
      );
      setMtime(file, Date.now() - ageMs);
      return file;
    };
    return { dir, session };
  }

  const entryOf = (home: string, stem: string) =>
    JSON.parse(fs.readFileSync(path.join(home, "spool", `${stem}.json`), "utf8"));

  test("digest on queues the last 7 days' undigested sessions of this project, oldest first, once", () => {
    const root = initedCopy();
    const home = makeCrankHome();
    stopDigests(home);
    const claude = claudeHome(root);
    const newer = claude.session("newer", 60_000);
    const older = claude.session("older", 2 * DAY);
    claude.session("ancient", 8 * DAY);
    claude.session("elsewhere", 60_000, "/somewhere/else");
    claude.session("digested", DAY);
    seedMemory(root, [], { session: "digested" });
    const waiting = claude.session("waiting", DAY);
    fs.mkdirSync(path.join(home, "spool"), { recursive: true });
    const signalled = JSON.stringify({ transcriptPath: waiting, projectRoot: root, ended: false });
    fs.writeFileSync(path.join(home, "spool/waiting.json"), signalled);

    const env = { CRANK_HOME: home, CLAUDE_CONFIG_DIR: claude.dir };
    const before = Date.now();
    const on = runCli(root, ["digest", "on"], env);
    expect(on.status).toBe(0);
    expect(on.stdout).toBe(ON + QUEUED(2));
    expect(spoolFiles(home).sort()).toEqual(["newer.json", "older.json", "waiting.json"]);
    expect(fs.readFileSync(path.join(home, "spool/waiting.json"), "utf8")).toBe(signalled);
    const [first, second] = [entryOf(home, "older"), entryOf(home, "newer")];
    expect(first).toEqual({
      transcriptPath: older,
      projectRoot: fs.realpathSync(root),
      agent: "claude",
      ended: true,
      updatedAt: expect.any(Number),
    });
    expect(second.transcriptPath).toBe(newer);
    expect(first.updatedAt).toBeGreaterThanOrEqual(before);
    expect(second.updatedAt).toBeGreaterThan(first.updatedAt);

    expect(runCli(root, ["digest", "on"], env).stdout).toBe(ON);
  });

  test("init --digest on turns digests on and queues; without it init leaves them off and names the command", () => {
    const { root } = makeProject();
    const home = makeCrankHome();
    stopDigests(home);
    const claude = claudeHome(root);
    claude.session("before-init", 60_000);
    const env = { CRANK_HOME: home, CLAUDE_CONFIG_DIR: claude.dir };
    const on = runCli(root, ["init", "--yes", "--codex", "skip", "--digest", "on"], env);
    expect(on.status).toBe(0);
    expect(on.stdout).toContain(ON + QUEUED(1));
    expect(localConfig(root).digest).toBe(true);
    expect(spoolFiles(home)).toEqual(["before-init.json"]);

    const plain = makeProject();
    const off = runCli(plain.root, ["init", "--yes", "--codex", "skip"]);
    expect(off.status).toBe(0);
    expect(off.stdout).toContain("crank-mem digest on");
    expect("digest" in localConfig(plain.root)).toBe(false);

    const bad = runCli(makeProject().root, ["init", "--yes", "--digest", "maybe"]);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toBe("crank-mem: invalid --digest maybe (expected: on | off)\n");
  });
});

describe("digest in git projects", () => {
  test("commit mode: digest on leaves git status clean, and a linked worktree stays off", () => {
    const root = tempDir("crank-digest-git-");
    fs.writeFileSync(path.join(root, "a.ts"), "export const a = 1;\n");
    git(root, "init", "-q");
    expect(runCli(root, ["init", "--git", "commit", "--yes", "--codex", "skip"]).status).toBe(0);
    gitCommit(root, "init");
    const worktree = path.join(tempDir("crank-digest-wt-"), "wt");
    git(root, "worktree", "add", "-q", worktree);
    expect(runCli(root, ["digest", "on"]).status).toBe(0);
    expect(git(root, "status", "--short")).toBe("");
    const home = makeCrankHome();
    const payload = { ...claudeStop(worktree), transcript_path: "/x/wt-1.jsonl" };
    expect(
      runHook("src/hooks/stop.ts", JSON.stringify(payload), worktree, { CRANK_HOME: home }).status,
    ).toBe(0);
    expect(spoolFiles(home)).toEqual([]);
  });
});

describe("user state under the crank home", () => {
  const saved = process.env.CRANK_HOME;
  let home: string;
  beforeEach(() => {
    home = path.join(tempDir("crank-userstate-"), "home");
    process.env.CRANK_HOME = home;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.CRANK_HOME;
    else process.env.CRANK_HOME = saved;
  });

  test("crankHome is CRANK_HOME when set, otherwise ~/.crank, and an empty value counts as unset", () => {
    expect(crankHome()).toBe(home);
    process.env.CRANK_HOME = "";
    expect(crankHome()).toBe(path.join(os.homedir(), ".crank"));
    delete process.env.CRANK_HOME;
    expect(crankHome()).toBe(path.join(os.homedir(), ".crank"));
  });

  test("the digest gate runs only with digest on, a Claude session and no stop file", () => {
    const on = { ...defaultConfig(), digest: true };
    const root = "/project";
    expect(digestGate({ ...defaultConfig(), digest: false }, false, root).running).toBe(false);
    expect(digestGate(on, true, root).running).toBe(false);
    expect(digestGate(on, false, root).running).toBe(true);
    const stop: StopState = {
      reason: "login",
      atMs: 1_730_000_000_123.456,
      detail: "Not logged in · ünïcode",
    };
    writeStopState(stop);
    expect(readStopState()).toEqual(stop);
    expect(digestGate(on, false, root).running).toBe(false);
    clearStopState();
    expect(digestGate(on, false, root).running).toBe(true);
    writeStopState(stop);
    fs.writeFileSync(path.join(home, STOP_FILE), "not json");
    expect(digestGate(on, false, root).running).toBe(true);
    fs.writeFileSync(path.join(home, STOP_FILE), "");
    expect(digestGate(on, false, root).running).toBe(true);
  });

  test("ensureCrankHome and writeJsonAtomic create a 0700 home and leave no temp file", () => {
    expect(ensureCrankHome()).toBe(home);
    expect(fs.statSync(home).mode & 0o777).toBe(0o700);

    const other = path.join(tempDir("crank-userstate-"), "home");
    const target = path.join(other, "state.json");
    const value = { at: 1_730_000_000_123.456, text: "ünïcode — ✓", list: [0, -1, null] };
    writeJsonAtomic(target, value);
    writeJsonAtomic(target, value);
    expect(fs.statSync(other).mode & 0o777).toBe(0o700);
    expect(JSON.parse(fs.readFileSync(target, "utf-8"))).toEqual(value);
    expect(fs.readdirSync(other).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  test("writeTextAtomic writes atomically and refuses a file that changed", () => {
    const dir = path.join(tempDir("crank-text-"), "d");
    const file = path.join(dir, "cerebrum.md");
    const temps = () => fs.readdirSync(dir).filter((f) => f.endsWith(".tmp"));
    expect(writeTextAtomic(file, "a", null)).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe("a");
    expect(temps()).toEqual([]);
    expect(writeTextAtomic(file, "b", "a")).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe("b");
    expect(writeTextAtomic(file, "c", "zzz")).toBe(false);
    expect(fs.readFileSync(file, "utf8")).toBe("b");
    expect(temps()).toEqual([]);
    expect(writeTextAtomic(file, "ünïcode — ✓\n", "b")).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe("ünïcode — ✓\n");

    const missing = path.join(dir, "gone.md");
    expect(writeTextAtomic(missing, "x", "a")).toBe(false);
    expect(fs.existsSync(missing)).toBe(false);
    expect(fs.readdirSync(dir).sort()).toEqual(["cerebrum.md"]);
  });
});
