import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isObj, saveConfig } from "../hooks/lib/config.ts";
import { readStoreSync } from "../hooks/lib/memory.ts";
import { ensureDaemon, queueTranscript, transcriptStem } from "../hooks/lib/spool.ts";
import { clearStopState, readStopState } from "../hooks/lib/user-state.ts";
import { COMMANDS } from "./commands.ts";
import { brokenLocalConfig, openNearestProject } from "./project.ts";
import { toolRoot } from "./version.ts";
import { printUpdateNotice } from "./updates.ts";
import { embedderReady } from "../daemon/embedder.ts";
import { sessionTextOn } from "../daemon/text-store.ts";

/** How far back `digest on` looks for sessions that ran before it. */
const EARLIER_DAYS = 7;
/** Read from the top of a transcript to find the directory its session started in. */
const HEAD_BYTES = 65_536;

export async function run(args: string[]): Promise<number> {
  printUpdateNotice();
  const sub = args[0];
  if (sub === "resume") {
    clearStopState();
    ensureDaemon({ clone_root: toolRoot() });
    console.log("crank-mem: digests resumed.");
    return 0;
  }
  if (sub !== "on" && sub !== "off") {
    console.error(COMMANDS.digest.usage);
    return 1;
  }
  const project = openNearestProject();
  if (!project || brokenLocalConfig(project.crankDir)) return 1;
  saveConfig(project.crankDir, { ...project.config, digest: sub === "on" });
  if (sub === "on") await digestsTurnedOn(project.root);
  else console.log("crank-mem: digests off. Stored memory stays readable.");
  return 0;
}

/** After the config says on: say so, queue the sessions that ran before it, and start the daemon for them. */
export async function digestsTurnedOn(root: string): Promise<void> {
  console.log("crank-mem: digests on. They run on your Claude login through `claude -p`.");
  if (sessionTextOn(root)) {
    console.log(
      "crank-mem: each digested session's text is kept in .crank/sessions.db, without shell commands or output, file contents, or MCP tool results; `crank-mem session-text off` stops that.",
    );
  }
  const queued = queueEarlierSessions(root);
  if (queued > 0) {
    const sessions = queued === 1 ? "session" : "sessions";
    console.log(
      `crank-mem: queued ${queued} earlier ${sessions} from the last ${EARLIER_DAYS} days.`,
    );
    if (readStopState() === null) ensureDaemon({ clone_root: toolRoot() });
  }
  if (!(await embedderReady())) {
    console.error("crank-mem: warning: search by meaning is not ready; run `crank-mem setup`.");
  }
}

/**
 * Queue the Claude Code sessions started in `root` within EARLIER_DAYS that its store holds no digest
 * of and the spool no entry for, oldest first. Returns how many were queued.
 */
function queueEarlierSessions(root: string): number {
  const dir = claudeTranscripts(root);
  const since = Date.now() - EARLIER_DAYS * 86_400_000;
  const found: { file: string; stem: string; mtimeMs: number }[] = [];
  for (const name of names(dir)) {
    const file = path.join(dir, name);
    const stem = name.endsWith(".jsonl") ? transcriptStem(file) : null;
    const mtimeMs = stem === null ? null : mtimeOf(file);
    if (stem === null || mtimeMs === null || mtimeMs < since) continue;
    if (startDir(file) === root) found.push({ file, stem, mtimeMs });
  }
  const read = readStoreSync(root, (memory) =>
    found.filter((f) => memory.position(f.stem) === null),
  );
  if (read.status !== "open" && read.status !== "missing") return 0;
  const undigested = read.status === "open" ? read.value : found;
  const now = Date.now();
  // Dated from now, a millisecond apart: an entry dated by its old transcript would read as stalled capture.
  return undigested
    .sort((a, b) => a.mtimeMs - b.mtimeMs)
    .filter((f, i) => queueTranscript(f.file, root, now + i)).length;
}

/** Claude Code's transcript folder for sessions started in `dir`: the path with each character outside A-Z, a-z and 0-9 as "-". */
function claudeTranscripts(dir: string): string {
  const home = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  return path.join(home, "projects", dir.replace(/[^A-Za-z0-9]/g, "-"));
}

function names(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function mtimeOf(file: string): number | null {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

/** The `cwd` of the first record that carries one in the transcript's first HEAD_BYTES; null when none does. */
function startDir(file: string): string | null {
  let head: string;
  try {
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(HEAD_BYTES);
      head = buf.toString("utf8", 0, fs.readSync(fd, buf, 0, HEAD_BYTES, 0));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
  for (const line of head.split("\n")) {
    try {
      const record: unknown = JSON.parse(line);
      if (isObj(record) && typeof record.cwd === "string") return record.cwd;
    } catch {
      // a record cut off at HEAD_BYTES, or an empty line
    }
  }
  return null;
}
