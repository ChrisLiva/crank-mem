import * as fs from "node:fs";
import * as path from "node:path";
import {
  CRANK_DIR,
  errorMessage,
  loadConfig,
  markSessionTextAnnounced,
  setSessionText,
} from "../hooks/lib/config.ts";
import { UNATTENDED_ENV } from "../hooks/lib/spool.ts";
import { cliActor } from "../hooks/lib/usage.ts";
import { openStoreForWrite, type Memory } from "../hooks/lib/memory.ts";
import { storeDir } from "../hooks/lib/owner.ts";
import {
  TEXT_BUSY_MS,
  failedOpen,
  openTextForWrite,
  sessionTextOn,
  sessionTextPath,
  type TextWrite,
  type TextWriter,
  type WithSessions,
} from "../daemon/text-store.ts";
import { parseArgs, positive } from "./args.ts";
import { COMMANDS } from "./commands.ts";
import { brokenLocalConfig, openNearestProject } from "./project.ts";
import { choose } from "./prompt.ts";

type Store = "memory.db" | "sessions.db" | "config.local.json";

export async function run(args: string[]): Promise<number> {
  const { flags, rest } = parseArgs(args, COMMANDS["session-text"].value);
  const sub = rest[0];
  if ((sub !== "on" && sub !== "off" && sub !== "purge") || rest.length > 1) {
    console.error(COMMANDS["session-text"].usage);
    return 1;
  }
  const project = openNearestProject();
  if (!project) return 1;
  if (sub !== "purge" && brokenLocalConfig(storeDir(project.root))) return 1;
  const busyMs = positive(flags["busy-ms"], TEXT_BUSY_MS);
  if (sub === "off") return turnOff(project.root, busyMs);
  if (sub === "on") return turnOn(project.root, busyMs);
  return purge(project.root, busyMs, flags.yes === true);
}

/**
 * `act` with the way to `memory.db`'s write lock, which it takes after `sessions.db`'s; a throw comes back as the
 * store whose lock it waited on and what that read as, or as the config file when it names no SQLite error.
 */
function underLocks<T>(
  memory: Memory,
  act: (withSessions: WithSessions) => T,
): { value: T } | { store: Store; status: string } {
  let waiting: Store = "sessions.db";
  try {
    return {
      value: act((fn) => {
        waiting = "memory.db";
        return memory.withOwnSessions((sessions) => {
          waiting = "sessions.db";
          return fn(sessions);
        });
      }),
    };
  } catch (err) {
    if ((err as { errcode?: unknown } | null)?.errcode === undefined)
      return { store: "config.local.json", status: errorMessage(err) };
    return { store: waiting, status: failedOpen(err) };
  }
}

/** Writes the switch inside a `sessions.db` write transaction when the file opens; false when it does not, or the write fails. */
function switchedInStore(root: string, busyMs: number): boolean {
  if (!fs.existsSync(sessionTextPath(root))) return false;
  const opened = openTextForWrite(root, busyMs);
  if (opened.status !== "open") return false;
  try {
    opened.store.turnOff();
    return true;
  } catch {
    return false;
  } finally {
    opened.store.close();
  }
}

function turnOff(root: string, busyMs: number): number {
  if (!sessionTextOn(root)) {
    console.log("crank-mem: session text is already off.");
    return 0;
  }
  // Every writer re-reads the switch under its own lock, so a direct write also stops each write that starts after it.
  if (!switchedInStore(root, busyMs)) setSessionText(storeDir(root), false);
  console.log(
    "crank-mem: session text off. Stored text stays until `crank-mem session-text purge` deletes it.",
  );
  return 0;
}

/**
 * Runs `body` with `memory.db` and `sessions.db` open, `memory.db` opened first and closed last; a store that does
 * not open returns `fail`'s number for it.
 */
function withStores(
  root: string,
  busyMs: number,
  openText: (root: string, busyMs: number) => TextWrite,
  fail: (store: Store, status: string) => number,
  body: (memory: Memory, text: TextWriter) => number,
): number {
  const memory = openStoreForWrite(root);
  if (memory.status !== "open") return fail("memory.db", memory.status);
  try {
    const text = openText(root, busyMs);
    if (text.status !== "open") return fail("sessions.db", text.status);
    try {
      return body(memory.memory, text.store);
    } finally {
      text.store.close();
    }
  } finally {
    memory.memory.close();
  }
}

function stayOff(store: Store, status: string): number {
  console.error(`crank-mem: session text stays off (${store}: ${status}).`);
  return 1;
}

function turnOn(root: string, busyMs: number): number {
  if (sessionTextOn(root)) {
    console.log("crank-mem: session text is already on.");
    return 0;
  }
  const failed = withStores(root, busyMs, openTextForWrite, stayOff, (memory, text) => {
    const done = underLocks(memory, text.turnOn);
    return "status" in done ? stayOff(done.store, done.status) : 0;
  });
  if (failed !== 0) return failed;
  if (!loadConfig(path.join(root, CRANK_DIR)).digest) {
    console.log(
      "crank-mem: session text on. Digests are off here, so no text is kept until `crank-mem digest on`.",
    );
    return 0;
  }
  console.log(
    `crank-mem: session text on. Sessions digested from now on keep their text; sessions digested while it was off do not. ${KEPT}`,
  );
  recordAnnounced(root);
  return 0;
}

function nothingDeleted(store: Store, status: string): number {
  console.error(
    status === "busy"
      ? `crank-mem: ${store} is busy; nothing deleted. Try again.`
      : `crank-mem: nothing deleted (${store}: ${status}).`,
  );
  return 1;
}

/** The project's `sessions.db` opened to write; a file that is not a database is deleted with its log and replaced, a busy one never. */
function openForPurge(root: string, busyMs: number): TextWrite {
  const opened = openTextForWrite(root, busyMs);
  if (opened.status !== "damaged") return opened;
  for (const suffix of ["", "-wal", "-shm"])
    fs.rmSync(sessionTextPath(root) + suffix, { force: true });
  return openTextForWrite(root, busyMs);
}

async function purge(root: string, busyMs: number, yes: boolean): Promise<number> {
  if (!yes) {
    if (!process.stdin.isTTY || !process.stderr.isTTY) {
      console.error("crank-mem: nothing deleted; pass --yes to delete without a prompt.");
      return 1;
    }
    const question = "Delete all session text stored for this project? Nothing can bring it back.";
    if ((await choose(question, ["delete", "keep"], "keep")) !== "delete") {
      console.log("crank-mem: nothing deleted.");
      return 0;
    }
  }
  return withStores(root, busyMs, openForPurge, nothingDeleted, (memory, text) => {
    const done = underLocks(memory, text.purge);
    if ("status" in done) return nothingDeleted(done.store, done.status);
    return compacted(root, done.value, () => text.compact());
  });
}

/** Empties the file's log and reports the purge; the rows are already gone, so a log that will not empty is an error to repeat. */
function compacted(root: string, sessions: number, compact: () => void): number {
  const deleted = `deleted the stored text of ${sessions} ${sessions === 1 ? "session" : "sessions"}`;
  try {
    compact();
  } catch {
    console.error(
      `crank-mem: ${deleted}, but sessions.db's log could not be emptied while another process reads it; run \`crank-mem session-text purge\` again.`,
    );
    return 1;
  }
  console.log(`crank-mem: ${deleted}.`);
  if (sessionTextOn(root))
    console.log(
      "crank-mem: sessions digested from now on keep their text; `crank-mem session-text off` stops that.",
    );
  return 0;
}

const KEPT =
  "It keeps your messages and answers, the agents' replies and web research, the prompts they give subagents, the paths of files they read or change and the patterns they search for, and the reports and messages agents send each other. It leaves out shell commands and their output, file contents, MCP tool results and pasted blocks, except where a reply, report or message quotes them. `crank-mem session-text off` stops it.";

const ANNOUNCEMENT = {
  digest: `crank-mem: each digested session's conversation is kept in .crank/sessions.db. ${KEPT}`,
  upgrade: `crank-mem: session text on: each digested session's conversation is kept in .crank/sessions.db, and sessions digested earlier are added from their transcripts while those remain. ${KEPT}`,
};

/** Records in config.local.json that the user was told, when a person ran the command; an agent's shell reads the line for the model, not the user. A throw costs only this step. */
function recordAnnounced(root: string): void {
  if (process.env[UNATTENDED_ENV] || cliActor().agent !== "manual") return;
  try {
    markSessionTextAnnounced(storeDir(root));
  } catch (err) {
    console.error(`crank-mem: session text check skipped (${errorMessage(err)})`);
  }
}

/** What to say when `sessions.db` cannot be opened; only a damaged file is one `purge` replaces. */
function cannotOpen(status: "newer" | "damaged" | "unreadable"): string {
  const stem = `crank-mem: session text on, but .crank/sessions.db cannot be opened (${status}), so no session text is kept until it can`;
  return status === "damaged"
    ? `${stem}; \`crank-mem session-text purge --yes\` replaces it. ${KEPT}`
    : `${stem}. ${KEPT}`;
}

/**
 * Tells the user session text is kept, then records that in config.local.json when a person ran the command: the
 * line when the store opens, a failure line when it cannot. Silent when the daemon runs the command, since nobody
 * reads its output, and when text is off; a throw costs only this step.
 */
export function announceSessionText(root: string, kind: keyof typeof ANNOUNCEMENT): void {
  if (process.env[UNATTENDED_ENV]) return;
  try {
    if (!sessionTextOn(root)) return;
    const opened = openTextForWrite(root);
    if (opened.status === "open") opened.store.close();
    if (opened.status === "open" || opened.status === "busy") console.log(ANNOUNCEMENT[kind]);
    else console.error(cannotOpen(opened.status));
    recordAnnounced(root);
  } catch (err) {
    console.error(`crank-mem: session text check skipped (${errorMessage(err)})`);
  }
}
