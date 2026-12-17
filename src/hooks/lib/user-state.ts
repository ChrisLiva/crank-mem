import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readJsonObject } from "./config.ts";
import type { HookPayload } from "./hook-io.ts";

// Per-user state under <crank home>: $CRANK_HOME when set, otherwise ~/.crank.

export const STOP_FILE = "digest-state.json";
/** Per-session markers of the file histories each agent has already seen. */
export const SEEN_DIR = "seen";
/** The name a session's main agent has in its seen file's name; a subagent has its agent id. */
export const MAIN_AGENT = "main";

/** The user's own preferences, shared by every project: markdown bullets, oldest first. */
export const PREFERENCES_FILE = "preferences.md";

export type StopState = { reason: "credential" | "login"; atMs: number; detail: string };

/** `||`, not `??`: an empty CRANK_HOME would turn every path under it relative. */
export function crankHome(): string {
  return process.env.CRANK_HOME || path.join(os.homedir(), ".crank");
}

export function preferencesFile(): string {
  return path.join(crankHome(), PREFERENCES_FILE);
}

/** The seen file of one agent of a session; `stem` is the session transcript's stem. */
export function seenFile(stem: string, agent: string): string {
  return path.join(crankHome(), SEEN_DIR, `${stem}-${agent}.seen`);
}

/**
 * True for the one caller that first claims `agent`'s brief in a session: an exclusive create, so the
 * parallel hooks of a subagent's first tool calls deliver it once. False when claimed before or on any error.
 */
export function claimBrief(stem: string, agent: string): boolean {
  const file = path.join(crankHome(), SEEN_DIR, `${stem}-${agent}.brief`);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.closeSync(fs.openSync(file, "wx"));
    return true;
  } catch {
    return false;
  }
}

export function agentOf(payload: HookPayload): string {
  return typeof payload.agent_id === "string" && /^[\w-]+$/.test(payload.agent_id)
    ? payload.agent_id
    : MAIN_AGENT;
}

export function readSeen(file: string): string[] {
  try {
    return fs.readFileSync(file, "utf-8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

/** Appends, so parallel hooks on one transcript each keep their marks. */
export function markSeen(file: string, marked: string[]): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.appendFileSync(file, marked.map((p) => p + "\n").join(""));
  } catch {
    // A lost mark costs only a repeat of what it recorded.
  }
}

/** Removes group and other access from `file` when it has any; never throws, since hooks call it. */
export function restrictToOwner(file: string): void {
  try {
    const mode = fs.statSync(file).mode & 0o777;
    if ((mode & 0o077) !== 0) fs.chmodSync(file, mode & 0o700);
  } catch {
    // A file that vanished or that another user owns keeps its mode.
  }
}

/** Creates `file` empty with mode 0600 when missing, so SQLite opens it, and its -wal and -shm, owner-only. */
export function createPrivateFile(file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    fs.closeSync(fs.openSync(file, "wx", 0o600));
  } catch (err) {
    // An existing file, even a read-only one, is SQLite's to open; its own error then names the failure.
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
}

/** Creates `dir` 0700 when missing and removes group and other access when it exists. */
export function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  restrictToOwner(dir);
}

export function ensureCrankHome(): string {
  const home = crankHome();
  ensurePrivateDir(home);
  return home;
}

let tmpCounter = 0;

/**
 * Write text through a unique temp file and a rename, so a reader never sees a partial file.
 * With `unchangedFrom`, rename only while the file still holds exactly those bytes: a file
 * that changed or vanished since the caller read it is left alone, and the call returns false.
 * `opts.mode` sets the file mode the temp file, and so the renamed file, is created with.
 */
export function writeTextAtomic(
  file: string,
  text: string,
  unchangedFrom: string | null,
  opts: { mode?: number } = {},
): boolean {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${tmpCounter++}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { mode: opts.mode ?? 0o666 });
    if (unchangedFrom !== null && !holds(file, unchangedFrom)) {
      fs.rmSync(tmp, { force: true });
      return false;
    }
    fs.renameSync(tmp, file);
    return true;
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

function holds(file: string, text: string): boolean {
  try {
    return fs.readFileSync(file, "utf-8") === text;
  } catch {
    return false;
  }
}

/** `value` as JSON through writeTextAtomic. */
export function writeJsonAtomic(file: string, value: unknown, opts: { mode?: number } = {}): void {
  writeTextAtomic(file, JSON.stringify(value), null, opts);
}

/** The recorded reason digests stopped, or null when none is recorded or the file is unreadable. */
export function readStopState(): StopState | null {
  const parsed = readJsonObject(path.join(crankHome(), STOP_FILE));
  if (parsed?.reason !== "credential" && parsed?.reason !== "login") return null;
  return parsed as StopState;
}

export function writeStopState(state: StopState): void {
  writeJsonAtomic(path.join(crankHome(), STOP_FILE), state);
}

export function clearStopState(): void {
  fs.rmSync(path.join(crankHome(), STOP_FILE), { force: true });
}
