import * as fs from "node:fs";
import * as path from "node:path";
import { isObj, isSensitiveFile } from "../hooks/lib/config.ts";
import type { Position } from "../hooks/lib/memory.ts";
import { shellReadPaths } from "../hooks/lib/shell-reads.ts";
import { redact, stripBlocks } from "./redact.ts";

/**
 * `prose`: the allowlisted part of `text`: assistant text, the user's own text, peer agents' messages and
 * finished-task notices, and the calls and results `PROSE_INPUTS` and `PROSE_RESULTS` name, cut at `maxChars`;
 * a record's prose counts only when its text was kept.
 * `paths`: the paths the delta's tool calls name, each once, in first-seen order; absolute when the call's
 * record carries its `cwd`, else as written. `cwd`: the directory the session started in, or null when no
 * record carries one. `messages`: the covered records that carry a `message`, conversation or not.
 */
export type Distilled = {
  text: string;
  prose: string;
  next: Position | null;
  truncated: boolean;
  records: number;
  messages: number;
  paths: string[];
  cwd: string | null;
};

const INPUT_CAP = 500;
const RESULT_CAP = 500;
const LONG_RESULT_CAP = 4000;
const LONG_RESULT_TOOLS = new Set(["Agent", "Task", "Workflow"]);
const SKIPPED_TOOLS = new Set([
  "ToolSearch",
  "Skill",
  "TodoWrite",
  "ListMcpResourcesTool",
  "ListAgents",
  "Monitor",
  "ScheduleWakeup",
  "TaskStop",
]);
/** Allowlist: the tools whose calls are prose, each with the input keys kept (`null` keeps the whole input). */
const PROSE_INPUTS = new Map<string, readonly string[] | null>([
  ["Agent", null],
  ["Task", null],
  ["AskUserQuestion", null],
  ["SendMessage", null],
  ["WebSearch", null],
  ["WebFetch", null],
  ["Read", ["file_path"]],
  ["Edit", ["file_path"]],
  ["Write", ["file_path"]],
  ["NotebookEdit", ["notebook_path"]],
  ["Grep", ["pattern", "path", "glob"]],
  ["Glob", ["pattern", "path", "glob"]],
]);
/** Allowlist: the tools whose results are prose, which are agents' reports, the user's answers and web research. */
const PROSE_RESULTS = new Set([
  "Agent",
  "Task",
  "Workflow",
  "AskUserQuestion",
  "SendMessage",
  "WebSearch",
  "WebFetch",
]);
/** Allowlist: the tags a user text may start with and still be prose, a slash command the user typed. */
const PROSE_USER_TAGS = ["<command-name>", "<command-message>"];
const PASTED = /<pasted_content\b[^>]*>[\s\S]*?(?:<\/pasted_content\b[^>]*>|$)/g;
const PASTED_NOTE = "[pasted content omitted]";
const SENSITIVE = "[sensitive file omitted]";
const BLOCK_SEP = "\n\n";

type Rec = Record<string, unknown>;
type Block = Record<string, unknown>;
type Call = { name: string; skip: boolean; sensitive: boolean };
type Rendered = { line: string; prose: string | null };

/**
 * Renders a Claude Code transcript (JSONL) into redacted, capped text for a digest.
 * Covers records after `after`, up to and including `until` when given, and stops at a record boundary
 * before `maxChars`.
 * Reads only `file`: subagent transcripts are never followed.
 */
export function distill(
  file: string,
  after: Position | null,
  maxChars: number,
  until: Position | null = null,
): Distilled {
  const all = readRecords(file);
  const calls = indexCalls(all);
  const covered = coveredRecords(all, after, until);

  const kept: Kept = { parts: [], length: 0, truncated: false };
  let next: Position | null = null;
  let records = 0;
  const proseParts: string[] = [];
  const paths = new Set<string>();
  for (const r of covered) {
    const conversation = isConversation(r);
    const { text, prose } = conversation ? renderedText(r, calls) : NO_TEXT;
    if (text && !keep(kept, text, maxChars)) break;
    proseParts.push(prose);
    if (conversation) {
      records++;
      for (const p of toolPaths(r)) paths.add(p);
    }
    next = positionOf(r) ?? next;
    if (kept.truncated) break;
  }
  const { parts, truncated } = kept;
  const cwd = all.find((r) => typeof r.cwd === "string")?.cwd;
  return {
    text: parts.join(BLOCK_SEP),
    prose: cut(proseParts.filter(Boolean).join(BLOCK_SEP), maxChars),
    next,
    truncated,
    records,
    messages: covered.filter((r) => isObj(r.message)).length,
    paths: [...paths],
    cwd: typeof cwd === "string" ? cwd : null,
  };
}

type Kept = { parts: string[]; length: number; truncated: boolean };

/** Adds a record's text to `kept`; false when `maxChars` holds the record back. */
function keep(kept: Kept, text: string, maxChars: number): boolean {
  const added = (kept.parts.length ? BLOCK_SEP.length : 0) + text.length;
  if (kept.length + added <= maxChars) {
    kept.parts.push(text);
    kept.length += added;
    return true;
  }
  kept.truncated = true;
  if (kept.parts.length) return false;
  kept.parts.push(cut(text, maxChars)); // a lone over-limit record goes alone, cut
  return true;
}

function toolPaths(r: Rec): string[] {
  const out: string[] = [];
  for (const b of blocksOf(r)) {
    if (b.type !== "tool_use" || !isObj(b.input)) continue;
    const { file_path, path: p, notebook_path, command } = b.input;
    for (const v of [file_path, p, notebook_path]) if (typeof v === "string") out.push(v);
    if (b.name === "Bash" && typeof command === "string") out.push(...shellReadPaths(command));
  }
  const cwd = r.cwd;
  return typeof cwd === "string" ? out.map((p) => path.resolve(cwd, p)) : out;
}

/** Where `to` stands against `from` in the transcript, reading `from` as `distill` does; throws when the file cannot be read. */
export function placeOf(
  file: string,
  from: Position | null,
  to: Position,
): "after" | "before" | "absent" {
  const all = readRecords(file);
  if (afterRecords(all, from).some((r) => r.uuid === to.uuid)) return "after";
  return all.some((r) => r.uuid === to.uuid) ? "before" : "absent";
}

function readRecords(file: string): Rec[] {
  const out: Rec[] = [];
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    try {
      const r: unknown = JSON.parse(line);
      if (isObj(r)) out.push(r);
    } catch {
      // a malformed, empty or partial (still being written) line is skipped
    }
  }
  return out;
}

function positionOf(r: Rec): Position | null {
  return typeof r.uuid === "string" && typeof r.timestamp === "string"
    ? { uuid: r.uuid, timestamp: r.timestamp }
    : null;
}

function coveredRecords(all: Rec[], after: Position | null, until: Position | null): Rec[] {
  const later = afterRecords(all, after);
  if (!until) return later;
  const end = later.findIndex((r) => r.uuid === until.uuid);
  return end >= 0 ? later.slice(0, end + 1) : [];
}

function afterRecords(all: Rec[], after: Position | null): Rec[] {
  if (!after) return all;
  const i = all.findIndex((r) => r.uuid === after.uuid);
  if (i >= 0) return all.slice(i + 1);
  const since = Date.parse(after.timestamp);
  return all.filter((r) => typeof r.timestamp === "string" && Date.parse(r.timestamp) > since);
}

function isConversation(r: Rec): boolean {
  return (r.type === "user" || r.type === "assistant") && r.isCompactSummary !== true;
}

function contentOf(r: Rec): unknown {
  const message = r.message;
  return isObj(message) ? message.content : undefined;
}

function blocksOf(r: Rec): Block[] {
  const content = contentOf(r);
  return Array.isArray(content) ? content.filter(isObj) : [];
}

/** Every tool_use id in the file, so a result in a delta keeps its call's name and treatment. */
function indexCalls(all: Rec[]): Map<string, Call> {
  const calls = new Map<string, Call>();
  for (const r of all) {
    for (const b of blocksOf(r)) {
      if (b.type !== "tool_use" || typeof b.id !== "string") continue;
      const name = typeof b.name === "string" ? b.name : "unknown";
      calls.set(b.id, {
        name,
        skip: SKIPPED_TOOLS.has(name),
        sensitive: touchesSensitiveFile(name, b.input),
      });
    }
  }
  return calls;
}

function touchesSensitiveFile(name: string, input: unknown): boolean {
  if (!isObj(input)) return false;
  const { file_path, path: p, notebook_path, command } = input;
  const candidates = [file_path, p, notebook_path].filter(
    (v): v is string => typeof v === "string",
  );
  if (name === "Bash" && typeof command === "string") {
    candidates.push(...command.replace(/["']/g, "").split(/[\s|&;<>()`$]+/));
  }
  return candidates.some((c) => c !== "" && isSensitiveFile(path.posix.basename(c)));
}

/** The headers `digest-prompt.ts` starts each section of the digest input with. */
export const INPUT_HEADERS = {
  prior: "PRIOR SUMMARY",
  cerebrum: "CEREBRUM",
  projects: "PROJECTS",
  existing: "EXISTING OBSERVATIONS",
  transcript: "TRANSCRIPT",
} as const;

/** The markers this file starts each rendered block with. */
const BLOCK_MARKERS = {
  user: "USER",
  assistant: "ASSISTANT",
  toolUse: "TOOL_USE",
  toolResult: "TOOL_RESULT",
} as const;

/** The names a line of the digest input starts with: the block markers and the input headers. */
const INPUT_MARKERS = [...Object.values(BLOCK_MARKERS), ...Object.values(INPUT_HEADERS)];
/** One whitespace, control or format (invisible) character that does not end the line. */
const GAP = "(?:(?![\\n\\r\\u2028\\u2029])[\\s\\p{Cc}\\p{Cf}])";
const MARKER_NAMES = INPUT_MARKERS.map((name) => name.replaceAll(" ", `${GAP}+`)).join("|");
// A body line that starts like a marker would read to the digest model as a block or header of its own,
// even when such characters indent it, follow its bracket, part its words or end its name.
const FORGED_MARKER = new RegExp(
  `^(${GAP}*)\\[(?=${GAP}*(?:${MARKER_NAMES})(?:${GAP}|\\]))`,
  "gimu",
);

/** `text` with each line that starts like a digest-input marker escaped, so no inserted value can forge a block or header. */
export function escapeMarkers(text: string): string {
  return text.replace(FORGED_MARKER, "$1\\[");
}

function clean(text: string): string {
  return escapeMarkers(redact(stripBlocks(text)));
}

function cut(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}...[${text.length - max} chars cut]`;
}

const NO_TEXT = { text: "", prose: "" };

/** A record's rendered blocks joined, as `text` and as the prose among them. */
function renderedText(r: Rec, calls: Map<string, Call>): { text: string; prose: string } {
  const rendered = renderRecord(r, calls);
  const prose = rendered.map((b) => b.prose).filter((p) => p !== null);
  return { text: rendered.map((b) => b.line).join(BLOCK_SEP), prose: prose.join(BLOCK_SEP) };
}

function renderRecord(r: Rec, calls: Map<string, Call>): Rendered[] {
  const role = `[${r.type === "user" ? BLOCK_MARKERS.user : BLOCK_MARKERS.assistant}]`;
  const content = contentOf(r);
  const blocks: Block[] =
    typeof content === "string" ? [{ type: "text", text: content }] : blocksOf(r);
  const out: Rendered[] = [];
  for (const b of blocks) {
    const rendered = renderBlock(b, r, role, calls);
    if (rendered !== null) out.push(rendered);
  }
  return out;
}

/** One block's line and its prose form, or null when the block is left out. */
function renderBlock(b: Block, r: Rec, role: string, calls: Map<string, Call>): Rendered | null {
  if (b.type === "text") return renderText(b, r, role, calls);
  if (b.type === "tool_use") return renderToolUse(b, calls);
  if (b.type === "tool_result") return renderToolResult(b, calls);
  return null; // thinking, top-level image and any other block type are left out
}

function renderText(b: Block, r: Rec, role: string, calls: Map<string, Call>): Rendered | null {
  if (typeof b.text !== "string") return null;
  const text = clean(b.text);
  if (!text.trim()) return null;
  const line = `${role}\n${text}`;
  const prose = r.type === "user" ? userProse(r, text, calls) : text;
  return { line, prose: prose === null ? null : `${role}\n${prose}` };
}

/** A user text's prose form, or null when its shape is not on the allowlist. */
function userProse(r: Rec, text: string, calls: Map<string, Call>): string | null {
  if (r.isMeta === true) return isObj(r.origin) && r.origin.kind === "peer" ? text : null;
  const typed = text.replace(PASTED, PASTED_NOTE);
  const head = typed.trimStart();
  if (head.startsWith("<task-notification>")) return agentNotice(typed, calls) ? typed : null;
  if (head.startsWith("<")) return PROSE_USER_TAGS.some((t) => head.startsWith(t)) ? typed : null;
  return typed;
}

/** An agent's finished-task notice: it holds a result and no Monitor event, and either names no call id or names a call in the file that is on the result allowlist. */
function agentNotice(text: string, calls: Map<string, Call>): boolean {
  if (!text.includes("<result>") || text.includes("<event>")) return false;
  const id = /<tool-use-id>([^<]*)<\/tool-use-id>/.exec(text)?.[1];
  if (id === undefined) return true;
  const call = calls.get(id);
  return call !== undefined && PROSE_RESULTS.has(call.name);
}

function renderToolUse(b: Block, calls: Map<string, Call>): Rendered | null {
  const call = typeof b.id === "string" ? calls.get(b.id) : undefined;
  const name = call?.name ?? (typeof b.name === "string" ? b.name : "unknown");
  if (call?.skip) return null;
  const body = call?.sensitive ? SENSITIVE : cut(clean(JSON.stringify(b.input ?? {})), INPUT_CAP);
  const head = `[${BLOCK_MARKERS.toolUse} ${name}]`;
  const line = `${head} ${body}`;
  const keys = PROSE_INPUTS.get(name);
  if (keys === undefined) return { line, prose: null };
  if (keys === null || call?.sensitive) return { line, prose: line };
  const picked = cut(clean(JSON.stringify(pick(b.input, keys))), INPUT_CAP);
  return { line, prose: `${head} ${picked}` };
}

function pick(input: unknown, keys: readonly string[]): Rec {
  const source = isObj(input) ? input : {};
  return Object.fromEntries(keys.filter((k) => k in source).map((k) => [k, source[k]]));
}

function renderToolResult(b: Block, calls: Map<string, Call>): Rendered | null {
  const call = typeof b.tool_use_id === "string" ? calls.get(b.tool_use_id) : undefined;
  const name = call?.name ?? "unknown";
  if (call?.skip) return null;
  const cap = LONG_RESULT_TOOLS.has(name) ? LONG_RESULT_CAP : RESULT_CAP;
  const body = call?.sensitive ? SENSITIVE : cut(clean(resultText(b.content)), cap);
  const line = `[${BLOCK_MARKERS.toolResult} ${name}] ${body}`;
  return { line, prose: call !== undefined && PROSE_RESULTS.has(name) ? line : null };
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b: unknown) => {
      const block: Block = isObj(b) ? b : {};
      return block.type === "text" && typeof block.text === "string"
        ? block.text
        : `[${String(block.type)}]`;
    })
    .join("\n");
}
