import * as fs from "node:fs";
import * as path from "node:path";
import { isObj, isSensitiveFile } from "./config.ts";
import { isCodexPayload, type HookPayload } from "./hook-io.ts";
import { withLock } from "./lock.ts";
import { memoryPath } from "./memory.ts";

// One JSON line per use of a memory or code channel, appended to the
// usage.jsonl beside memory.db, so a linked worktree records into its main
// checkout. Recording is advisory: it never creates .crank/, never throws and
// never writes stdout, so a read-only .crank/ or a full disk loses the line.

export const USAGE_FILE = "usage.jsonl";
export const USAGE_ROTATED_FILE = "usage.1.jsonl";
/** Held while one writer rotates, so writers racing at the limit rotate once. */
export const USAGE_LOCK_FILE = "usage.lock";
/** An append that would take usage.jsonl past this first renames it to USAGE_ROTATED_FILE. */
const USAGE_MAX_BYTES = 4 * 1024 * 1024;
/** Every list in a line, nested ones included, keeps only its first USAGE_MAX_LIST entries. */
const USAGE_MAX_LIST = 100;

export type UsageActor = { agent: "claude" | "codex" | "manual"; session: string | null };

export type CodeOutcome = "ok" | "refused" | "no-reader" | "not-found";

export type UsageEvent =
  | {
      channel: "session-start";
      source: string | null;
      ids: number[];
      nextSteps: boolean;
      cerebrum: boolean;
      adrs: boolean;
      cerebrumBullets: { shown: number; total: number } | null;
      bytes: number;
      budget: number;
      notes: number;
      recallPointer: boolean;
    }
  | {
      channel: "subagent-start";
      agentType: string | null;
      excerptBytes: number;
      recallPointer: boolean;
    }
  | {
      channel: "file-history";
      tool: string;
      shown: { path: string; ids: number[] }[];
      empty: string[];
      seen: string[];
      cut: string[];
      bytes: number;
    }
  | {
      channel: "edit-push";
      path: string | null;
      skip: string | null;
      symbols: EditPushSymbol[];
    }
  | {
      channel: "brief-push";
      agentType: string | null;
      arm: "shown" | "silent" | null;
      skip: string | null;
      ids: number[];
      files: string[];
      leads: string[];
    }
  | {
      channel: "search";
      query: string;
      limit: number;
      type: string | null;
      since: string | null;
      file: string | null;
      stale: boolean;
      mode: "hybrid" | "keyword";
      ids: number[];
      ms: number;
    }
  | { channel: "timeline"; anchor: number; depth: number; ids: number[] | null }
  | { channel: "get"; requested: number[]; found: number[] }
  | {
      channel: "outline";
      path: string | null;
      from: number | null;
      matches: number;
      chars: number;
      capped: boolean;
      outcome: CodeOutcome;
      ms: number;
    }
  | {
      channel: "unfold";
      path: string | null;
      symbol: string;
      matches: number;
      chars: number;
      capped: boolean;
      outcome: CodeOutcome;
      ms: number;
    }
  | ({ channel: "callers"; symbol: string } & GraphUsage)
  | ({ channel: "callees"; symbol: string } & GraphUsage)
  | ({ channel: "impact"; symbol: string | null } & GraphUsage)
  | ({ channel: "anatomy"; from: string | null } & GraphUsage);

/** One symbol an edit touched: `arm` is null when the symbol was skipped, `files` the paths its text names or would name. */
export type EditPushSymbol = {
  name: string;
  arm: "shown" | "silent" | null;
  files: string[];
  skip: string | null;
};

/** The fields the graph commands record beside their channel: `pending` counts the files not yet parsed. */
export type GraphUsage = {
  path: string | null;
  matches: number;
  chars: number;
  capped: boolean;
  pending: number;
  outcome: CodeOutcome;
  ms: number;
};

export type UsageLine = UsageEvent & UsageActor & { v: 1; ts: number };

function capLists(value: unknown): unknown {
  if (Array.isArray(value)) return value.slice(0, USAGE_MAX_LIST).map(capLists);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, capLists(v)]));
  }
  return value;
}

/** The event with a top-level `file`, `path` or `from` whose basename is sensitive set to null. */
function dropSensitive(event: UsageEvent): UsageEvent {
  const fields: Record<string, unknown> = { ...event };
  for (const key of ["file", "path", "from"]) {
    const value = fields[key];
    if (typeof value === "string" && isSensitiveFile(path.basename(value))) fields[key] = null;
  }
  return fields as UsageEvent;
}

/**
 * Renames `file` to USAGE_ROTATED_FILE under USAGE_LOCK_FILE, re-checking the size inside the
 * lock, so of the writers that crossed the limit together exactly one rotates. A writer that
 * finds the lock taken, or the file already gone, skips the rotation and only appends.
 */
function rotate(file: string, bytes: number): void {
  const dir = path.dirname(file);
  withLock(
    dir,
    0,
    () => {
      try {
        if (fs.statSync(file).size + bytes <= USAGE_MAX_BYTES) return;
        fs.renameSync(file, path.join(dir, USAGE_ROTATED_FILE));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    },
    USAGE_LOCK_FILE,
  );
}

/**
 * Append one usage line for `root`'s store, rotating the file first when the line would take it
 * past USAGE_MAX_BYTES. A sensitive `file`, `path` or `from` is recorded as null. Never throws.
 */
export function recordUsage(root: string, actor: UsageActor, event: UsageEvent): void {
  try {
    const file = path.join(path.dirname(memoryPath(root)), USAGE_FILE);
    const fields = { v: 1, ts: Date.now(), ...actor, ...dropSensitive(event) };
    const line = JSON.stringify(capLists(fields)) + "\n";
    let size = 0;
    try {
      size = fs.statSync(file).size;
    } catch {
      // No usage.jsonl yet: size stays 0 and this line starts the file.
    }
    const bytes = Buffer.byteLength(line, "utf-8");
    if (size + bytes > USAGE_MAX_BYTES) rotate(file, bytes);
    fs.appendFileSync(file, line);
  } catch {
    // Advisory: see the module header.
  }
}

/** The agent and session a hook payload names. */
export function hookActor(payload: HookPayload): UsageActor {
  return {
    agent: isCodexPayload(payload) ? "codex" : "claude",
    session: typeof payload.session_id === "string" ? payload.session_id : null,
  };
}

/** The agent and session of the shell a CLI command runs in (ADR 0012). */
export function cliActor(): UsageActor {
  return process.env.CLAUDECODE
    ? { agent: "claude", session: process.env.CLAUDE_CODE_SESSION_ID || null }
    : { agent: "manual", session: null };
}

const isIds = (value: unknown): value is number[] =>
  Array.isArray(value) && value.every((id) => typeof id === "number");
const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((p) => typeof p === "string");

/** Whether a parsed line is a `v: 1` line whose channel is known and whose read fields hold their types. */
function isUsageLine(line: unknown): line is UsageLine {
  if (!isObj(line)) return false;
  if (line.v !== 1 || typeof line.ts !== "number") return false;
  if (line.session !== null && typeof line.session !== "string") return false;
  switch (line.channel) {
    case "session-start":
      return isIds(line.ids);
    case "search":
      return isIds(line.ids) && typeof line.query === "string";
    case "timeline":
      return line.ids === null || isIds(line.ids);
    case "get":
      return isIds(line.requested) && isIds(line.found);
    case "file-history":
      return (
        isStrings(line.empty) &&
        isStrings(line.seen) &&
        isStrings(line.cut) &&
        Array.isArray(line.shown) &&
        line.shown.every((s) => isObj(s) && typeof s.path === "string" && isIds(s.ids))
      );
    case "edit-push":
      return (
        (line.path === null || typeof line.path === "string") &&
        Array.isArray(line.symbols) &&
        line.symbols.every(
          (s) =>
            isObj(s) &&
            typeof s.name === "string" &&
            isStrings(s.files) &&
            (s.arm === "shown" || s.arm === "silent" || s.arm === null),
        )
      );
    case "brief-push":
      return (
        (line.arm === "shown" || line.arm === "silent" || line.arm === null) &&
        isIds(line.ids) &&
        isStrings(line.files) &&
        isStrings(line.leads)
      );
    case "subagent-start":
    case "outline":
    case "unfold":
    case "callers":
    case "callees":
    case "impact":
    case "anatomy":
      return true;
    default:
      return false;
  }
}

const parsed = new Map<string, { size: number; mtimeMs: number; lines: UsageLine[] }>();

/** The well-formed `v: 1` lines of one usage file, parsed again only when its size or mtime changed. */
function readUsageFile(file: string): UsageLine[] {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    parsed.delete(file);
    return [];
  }
  const cached = parsed.get(file);
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) return cached.lines;
  const lines: UsageLine[] = [];
  try {
    for (const text of fs.readFileSync(file, "utf-8").split("\n")) {
      if (!text) continue;
      try {
        const line: unknown = JSON.parse(text);
        if (isUsageLine(line)) lines.push(line);
      } catch {
        // A malformed line is skipped; readUsage never throws.
      }
    }
  } catch {
    return [];
  }
  parsed.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, lines });
  return lines;
}

/** The usage lines of the store in `storeDir`, the rotated file's first. Never throws. */
export function readUsage(storeDir: string): UsageLine[] {
  return [
    ...readUsageFile(path.join(storeDir, USAGE_ROTATED_FILE)),
    ...readUsageFile(path.join(storeDir, USAGE_FILE)),
  ];
}
