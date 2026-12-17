import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs, positive } from "../cli/args.ts";
import { COMMANDS } from "../cli/commands.ts";
import { checkDue, checkNow, laggingProjects, readUpdateState } from "../cli/updates.ts";
import {
  REPO_ROOT,
  cliVersion,
  installedCopy,
  newer,
  toolRoot,
  versionAt,
} from "../cli/version.ts";
import { CEREBRUM_FILE } from "../hooks/lib/cerebrum-files.ts";
import {
  CONFIG_FILE,
  CRANK_DIR,
  errorMessage,
  loadConfig,
  readJsonObject,
} from "../hooks/lib/config.ts";
import { GRAPH_READ_BUSY_MS, openCodeDb, pendingCount } from "../hooks/lib/code-db.ts";
import { identityDue } from "../hooks/lib/identity.ts";
import { renamesDue } from "../hooks/lib/renames.ts";
import { trySteal } from "../hooks/lib/lock.ts";
import { readStoreSync } from "../hooks/lib/memory.ts";
import { installedStores, storeDigestsOn } from "../hooks/lib/registry.ts";
import {
  DAEMON_FILE,
  UNATTENDED_ENV,
  daemonAlive,
  deleteEntry,
  deleteParked,
  readParked,
  readSpool,
  type DaemonState,
  type SpoolItem,
} from "../hooks/lib/spool.ts";
import {
  SEEN_DIR,
  crankHome,
  ensureCrankHome,
  readStopState,
  writeJsonAtomic,
} from "../hooks/lib/user-state.ts";
import { CONSOLIDATE_EVERY_MS } from "./consolidate.ts";
import { RUN_TIMEOUT_MS } from "./gateway.ts";
import { textDue } from "./text-fill.ts";

// `crank-mem daemon`: one per user, owning <crank home>/daemon.json. Each sweep
// heartbeats, prunes the spool and starts at most one child, across every
// project: `crank-mem graph-job` for a project with unparsed files, else
// `crank-mem job` for a spool entry, else `crank-mem upkeep-job` for a store whose
// consolidation is due, else `crank-mem text-job` for a store whose digested sessions
// lack their text. The first sweep starts a release check when one is due;
// in auto mode an installed copy runs `self-update` (or `upgrade --all` for
// lagging projects) as that one child, between digest jobs. Hooks start it
// through ensureDaemon; it exits when idle, stopped, upgraded, or replaced by
// another daemon.

const SWEEP_MS = 30_000;
const IDLE_MS = 600_000;
const RETRY_MS = 300_000;
const RETRY_CAP_MS = 3_600_000;
/** A session whose transcript has not changed for this long is digested before it ends. */
const QUIET_MS = 30 * 60_000;
/** A live session is digested this long after the daemon first saw it, then this long after each digest that exited 0. */
const MID_SESSION_MS = 2 * 3_600_000;
const SEEN_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

type Options = {
  sweepMs: number;
  idleMs: number;
  retryMs: number;
  retryCapMs: number;
  runTimeoutMs: number | null;
  midSessionMs: number;
  consolidateEveryMs: number;
  once: boolean;
};

export async function run(args: string[]): Promise<number> {
  const { flags } = parseArgs(args, COMMANDS.daemon.value);
  const opts: Options = {
    sweepMs: positive(flags["sweep-ms"], SWEEP_MS),
    idleMs: positive(flags["idle-ms"], IDLE_MS),
    retryMs: positive(flags["retry-ms"], RETRY_MS),
    retryCapMs: positive(flags["retry-cap-ms"], RETRY_CAP_MS),
    runTimeoutMs:
      flags["run-timeout-ms"] === undefined
        ? null
        : positive(flags["run-timeout-ms"], RUN_TIMEOUT_MS),
    midSessionMs: positive(flags["mid-session-ms"], MID_SESSION_MS),
    consolidateEveryMs: positive(flags["consolidate-every-ms"], CONSOLIDATE_EVERY_MS),
    once: flags.once === true,
  };
  ensureCrankHome();
  const file = path.join(crankHome(), DAEMON_FILE);
  const startVersion = cliVersion();
  let claimed: boolean;
  try {
    claimed = claim(file, startVersion);
  } catch (err) {
    console.error(`crank-mem: could not start the daemon (${errorMessage(err)})`);
    return 1;
  }
  if (!claimed) return 0;
  const daemon = new Daemon(file, startVersion, opts);
  try {
    await daemon.loop();
  } finally {
    if (ownedBy(file, process.pid)) fs.rmSync(file, { force: true });
  }
  return 0;
}

type AutoKind = "self-update" | "upgrade --all";

function state(version: string): DaemonState {
  return { pid: process.pid, version, heartbeatMs: Date.now() };
}

/** Create daemon.json exclusively; on EEXIST steal it only when its owner's heartbeat is stale. Never signals a pid. */
function claim(file: string, version: string): boolean {
  if (create(file, version)) return true;
  if (daemonAlive()) return false;
  trySteal(file);
  return create(file, version);
}

/** Creates daemon.json; false when it exists. Any other error throws, so it is never read as another daemon. */
function create(file: string, version: string): boolean {
  let fd: number;
  try {
    fd = fs.openSync(file, "wx", 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
  try {
    fs.writeSync(fd, JSON.stringify(state(version)));
    return true;
  } catch (err) {
    fs.rmSync(file, { force: true });
    throw err;
  } finally {
    fs.closeSync(fd);
  }
}

function ownedBy(file: string, pid: number): boolean {
  return readJsonObject(file)?.pid === pid;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class Daemon {
  private readonly file: string;
  private readonly startVersion: string;
  private readonly opts: Options;
  private stopping = false;
  private job: Promise<void> | null = null;
  private busySince = Date.now();
  /** The sweep's one clock reading: a window that closes mid-sweep would otherwise read "waiting" when no job starts and "due" when the idle check runs, and the daemon would exit with the job unrun. */
  private sweepNow = Date.now();
  /** The first sweep fires at most one release check; the daemon does not exit while it is pending. */
  private checkFired = false;
  private check: Promise<void> | null = null;
  /** Auto-update children started so far; each kind starts at most once per daemon start, whatever its exit. */
  private readonly autoStarted = new Set<AutoKind>();
  /** Stems whose last job failed: no job starts before `untilMs`, and the next failure doubles `delayMs`. Memory only. */
  private readonly holds = new Map<string, { untilMs: number; delayMs: number }>();
  /** When each stem's mid-session window opened: the first sweep that saw it, then each exit 0. Memory only, never pruned. */
  private readonly midSessionFromMs = new Map<string, number>();

  constructor(file: string, startVersion: string, opts: Options) {
    this.file = file;
    this.startVersion = startVersion;
    this.opts = opts;
  }

  async loop(): Promise<void> {
    while (true) {
      if (this.sweep() === "exit") return;
      if (this.opts.once) {
        await this.job;
        await this.check;
        return;
      }
      // Sleep until the next sweep, waking early when a job ends so a stopping daemon exits after it.
      const next = Date.now() + this.opts.sweepMs;
      while (Date.now() < next) {
        await Promise.race([sleep(next - Date.now()), this.job ?? new Promise<void>(() => {})]);
        if (this.stopping && this.job === null && this.check === null) return;
      }
    }
  }

  /** One sweep. "exit" ends the daemon at once. */
  private sweep(): "exit" | "continue" {
    // Another daemon took the file: leave it to that one.
    if (!ownedBy(this.file, process.pid)) return "exit";
    this.sweepNow = Date.now();
    // Heartbeat. A failed write must not end the daemon mid-job; the next sweep retries it.
    try {
      writeJsonAtomic(this.file, state(this.startVersion));
    } catch (err) {
      console.error(`crank-mem daemon: heartbeat failed: ${errorMessage(err)}`);
    }
    try {
      // The clone was upgraded, or `current` moved to another installed version, under us:
      // finish the current job, then let the next start load the new code.
      if (versionAt(toolRoot()) !== this.startVersion) this.stopping = true;
      pruneSeen();
      pruneProjects();
      // Digests stopped (credential or login).
      if (readStopState() !== null) this.stopping = true;
      this.pruneSpool();
      this.fireCheck();
      this.startWork();
    } catch (err) {
      console.error(`crank-mem daemon: sweep failed: ${errorMessage(err)}`);
    }
    // `main` exits the process once the daemon returns, which would kill a pending check.
    if (this.job !== null || this.check !== null) {
      this.busySince = Date.now();
      return "continue";
    }
    if (this.stopping) return "exit";
    if (readSpool().length > 0 || this.upkeepWaits()) this.busySince = Date.now();
    else if (Date.now() - this.busySince >= this.opts.idleMs) return "exit";
    return "continue";
  }

  /** Starts at most one child, in order: an update, a graph parse (code before the next digest), the next digest, a due upkeep, a session-text back-fill. */
  private startWork(): void {
    if (this.stopping || this.job !== null) return;
    this.startAuto();
    if (this.job === null) this.startGraph();
    if (this.job === null) this.startNext();
    if (this.job === null) this.startUpkeep();
    if (this.job === null) this.startText();
  }

  /** On the first sweep, start the release check when one is due, without waiting for it. */
  private fireCheck(): void {
    if (this.checkFired) return;
    this.checkFired = true;
    if (!checkDue(readUpdateState(), Date.now())) return;
    const clear = () => {
      this.check = null;
    };
    this.check = checkNow().then(clear, clear);
  }

  /** In auto mode, once the check has landed, an installed copy updates to a newer release. */
  private startAuto(): void {
    if (this.check !== null || !installedCopy()) return;
    const { auto, latest } = readUpdateState();
    if (!auto) return;
    if (latest !== null && newer(latest.version, this.startVersion)) {
      this.startAutoChild("self-update", ["self-update"]);
    } else if (laggingProjects(this.startVersion).length > 0) {
      this.startAutoChild("upgrade --all", ["upgrade", "--all"]);
    }
  }

  private startAutoChild(kind: AutoKind, argv: string[]): void {
    if (this.autoStarted.has(kind)) return;
    this.autoStarted.add(kind);
    this.startChild(toolRoot(), argv, () => {});
  }

  /** Start `graph-job` for the first installed store with no hold whose code.db has pending files, whose project id waits on a new commit or whose renames do. */
  private startGraph(): void {
    this.startFirstDue("graph", (root) =>
      hasPending(root) || identityDue(root) || renamesDue(root) ? ["graph-job", root] : null,
    );
  }

  /** Start `upkeep-job` for the first installed store whose consolidation is due and has no hold. */
  private startUpkeep(): void {
    this.startFirstDue("upkeep", (root, now) =>
      upkeepState(root, this.opts.consolidateEveryMs, now) === "due"
        ? ["upkeep-job", root, ...this.jobFlags()]
        : null,
    );
  }

  /** Start `text-job` for the first installed store with no hold whose digested sessions lack their text. */
  private startText(): void {
    this.startFirstDue("text", (root) => (textDue(root) ? ["text-job", root] : null));
  }

  /** Starts the job for the first installed store with no hold that `argvIfDue` answers for; it runs only after the hold check, since a due test opens stores. */
  private startFirstDue(
    kind: "graph" | "upkeep" | "text",
    argvIfDue: (root: string, now: number) => string[] | null,
  ): void {
    const now = this.sweepNow;
    for (const { root } of installedStores()) {
      const key = `${kind}:${root}`;
      if ((this.holds.get(key)?.untilMs ?? 0) > now) continue;
      const argv = argvIfDue(root, now);
      if (argv === null) continue;
      this.startChild(REPO_ROOT, argv, (code) => this.settle(key, code));
      return;
    }
  }

  /** True while a store's pending work waits out its consolidation window, which keeps an idle daemon alive to run it. */
  private upkeepWaits(): boolean {
    const now = this.sweepNow;
    return installedStores().some(
      ({ root }) => upkeepState(root, this.opts.consolidateEveryMs, now) === "waiting",
    );
  }

  /** The daemon's own timing flags, passed on to a job. */
  private jobFlags(): string[] {
    const flags = ["--consolidate-every-ms", String(this.opts.consolidateEveryMs)];
    if (this.opts.runTimeoutMs !== null)
      flags.push("--run-timeout-ms", String(this.opts.runTimeoutMs));
    return flags;
  }

  /** Entries whose transcript is gone have nothing left to digest; the rest open their mid-session window on first sight. */
  private pruneSpool(): void {
    const seenMs = Date.now();
    for (const item of readSpool()) {
      if (!fs.existsSync(item.entry.transcriptPath)) deleteEntry(item.stem);
      else if (!this.midSessionFromMs.has(item.stem)) this.midSessionFromMs.set(item.stem, seenMs);
    }
  }

  /** Start a job for the first unheld entry that is eligible now, if any. */
  private startNext(): void {
    const now = Date.now();
    const unheld = readSpool().filter((item) => (this.holds.get(item.stem)?.untilMs ?? 0) <= now);
    const next = eligible(
      unheld,
      { fromMs: this.midSessionFromMs, everyMs: this.opts.midSessionMs },
      now,
    );
    if (next) this.startJob(next.stem);
  }

  private startJob(stem: string): void {
    this.startChild(REPO_ROOT, ["job", stem, ...this.jobFlags()], (code) =>
      this.settle(stem, code),
    );
  }

  /** Runs `<root>/bin/crank-mem ...argv` as the daemon's one job; `onEnd` gets its exit code, null when it could not start. */
  private startChild(root: string, argv: string[], onEnd: (code: number | null) => void): void {
    const child = spawn(path.join(root, "bin", "crank-mem"), argv, {
      cwd: root,
      stdio: "ignore",
      env: { ...process.env, [UNATTENDED_ENV]: "1" },
    });
    this.job = new Promise<void>((resolve) => {
      let ended = false;
      const done = (code: number | null) => {
        if (ended) return;
        ended = true;
        onEnd(code);
        this.job = null;
        resolve();
      };
      child.once("exit", (code) => done(code));
      child.once("error", () => done(null));
    });
  }

  /** Exit 0 clears the stem's hold and restarts its mid-session window; any other end holds it for --retry-ms, doubling per failure up to --retry-cap-ms. */
  private settle(stem: string, code: number | null): void {
    if (code === 0) {
      this.holds.delete(stem);
      this.midSessionFromMs.set(stem, Date.now());
      return;
    }
    const prev = this.holds.get(stem);
    const delayMs = prev ? Math.min(prev.delayMs * 2, this.opts.retryCapMs) : this.opts.retryMs;
    this.holds.set(stem, { untilMs: Date.now() + delayMs, delayMs });
  }
}

/**
 * True when the project's code.db opens and lists a parseable file with no current parse. The read
 * waits out a concurrent open: a busy answer read as "nothing pending" would let an idle daemon exit.
 */
function hasPending(root: string): boolean {
  const opened = openCodeDb(root, "read", GRAPH_READ_BUSY_MS);
  if (opened.status !== "open" || opened.db === undefined) return false;
  try {
    return pendingCount(opened.db) > 0;
  } catch {
    return false;
  } finally {
    opened.db.close();
  }
}

/**
 * Where a project's consolidation stands when no digest is coming: "due" when its store holds a pending
 * proposal or an unreviewed stale flag and no run started within `everyMs`, "waiting" inside that window,
 * null when nothing waits, digests are off or its `.crank/cerebrum.md` is not yet imported.
 */
function upkeepState(root: string, everyMs: number, now: number): "due" | "waiting" | null {
  const crankDir = path.join(root, CRANK_DIR);
  if (!storeDigestsOn(root)) return null;
  // Consolidation waits for `upgrade` to import the file; this check can go once no install can still hold one.
  if (fs.existsSync(path.join(crankDir, CEREBRUM_FILE))) return null;
  const read = readStoreSync(root, (memory) => memory.pending(1));
  if (read.status !== "open") return null;
  const { proposals, stale, lastStartMs } = read.value;
  if (proposals.length + stale.length === 0) return null;
  return lastStartMs !== null && now - lastStartMs < everyMs ? "waiting" : "due";
}

/** Drop files under <crank home>/seen/ older than 7 days. */
function pruneSeen(): void {
  const dir = path.join(crankHome(), SEEN_DIR);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  const cutoff = Date.now() - SEEN_MAX_AGE_MS;
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      if (fs.statSync(file).mtimeMs < cutoff) fs.rmSync(file, { force: true });
    } catch {
      // Vanished mid-sweep.
    }
  }
}

/** Drop spool and parked entries whose project was removed or turned digests off. */
function pruneProjects(): void {
  const wanted = (item: SpoolItem): boolean => {
    const crankDir = path.join(String(item.entry.projectRoot), CRANK_DIR);
    return fs.existsSync(path.join(crankDir, CONFIG_FILE)) && loadConfig(crankDir).digest;
  };
  for (const item of readSpool()) if (!wanted(item)) deleteEntry(item.stem);
  for (const item of readParked()) if (!wanted(item)) deleteParked(item.stem);
}

/** The oldest entry that ended, whose transcript has been quiet for QUIET_MS, or whose mid-session window has passed. */
function eligible(
  items: SpoolItem[],
  midSession: { fromMs: Map<string, number>; everyMs: number },
  now: number,
): SpoolItem | undefined {
  const quietBefore = now - QUIET_MS;
  const ready = items.filter((item) => {
    if (item.entry.ended === true) return true;
    let mtimeMs: number;
    try {
      mtimeMs = fs.statSync(item.entry.transcriptPath).mtimeMs;
    } catch {
      return false;
    }
    return (
      mtimeMs < quietBefore || now - (midSession.fromMs.get(item.stem) ?? now) >= midSession.everyMs
    );
  });
  return ready.sort((a, b) => a.entry.updatedAt - b.entry.updatedAt)[0];
}
