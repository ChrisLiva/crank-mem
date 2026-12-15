// Claude Code transcripts read as one event list per agent: the main agent of each session and
// each subagent, every tool call paired with its result, and the main agent's typed prompts.

import * as fs from "node:fs";
import * as path from "node:path";

export type Call = {
  kind: "call";
  ts: number;
  name: string;
  input: Record<string, unknown>;
  output: string;
  /** The result came back as an error: a non-zero exit, a refused call or a tool error. */
  failed: boolean;
};
type Prompt = { kind: "prompt"; ts: number; text: string };
export type Ev = Call | Prompt;

export type Agent = {
  session: string;
  /** `main`, or the subagent's id. */
  agent: string;
  cwd: string | null;
  startTs: number;
  /** A subagent's prompt; null for a main agent. */
  prompt: string | null;
  events: Ev[];
};

type Rec = Record<string, unknown>;
type Block = Record<string, unknown>;

function records(file: string): Rec[] {
  const out: Rec[] = [];
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (line === "") continue;
    try {
      const rec = JSON.parse(line) as unknown;
      if (rec && typeof rec === "object") out.push(rec as Rec);
    } catch {
      // A torn last line of a live transcript.
    }
  }
  return out;
}

const blocksOf = (rec: Rec): Block[] | null => {
  const content = (rec.message as Rec | undefined)?.content;
  return Array.isArray(content) ? (content as Block[]) : null;
};

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return (content as Block[])
    .map((b) => (b.type === "text" && typeof b.text === "string" ? b.text : ""))
    .join("\n");
}

/** A user record the user typed: not meta, not a tool result, and not a wrapper starting with `<` or `[` (ADR 0018). */
function typedText(rec: Rec): string | null {
  if (rec.type !== "user" || rec.isMeta === true || rec.toolUseResult !== undefined) return null;
  const content = (rec.message as Rec | undefined)?.content;
  const blocks = Array.isArray(content) ? (content as Block[]) : null;
  if (blocks && !blocks.every((b) => b.type === "text")) return null;
  const text = textOf(content).trim();
  return text === "" || text.startsWith("<") || text.startsWith("[") ? null : text;
}

type Pending = Map<string, { name: string; input: Record<string, unknown> }>;

function addUses(rec: Rec, pending: Pending): void {
  for (const b of blocksOf(rec) ?? []) {
    if (b.type !== "tool_use" || typeof b.id !== "string" || typeof b.name !== "string") continue;
    pending.set(b.id, { name: b.name, input: (b.input as Record<string, unknown>) ?? {} });
  }
}

function addResults(rec: Rec, ts: number, pending: Pending, events: Ev[]): void {
  for (const b of blocksOf(rec) ?? []) {
    if (b.type !== "tool_result" || typeof b.tool_use_id !== "string") continue;
    const use = pending.get(b.tool_use_id);
    if (!use) continue;
    pending.delete(b.tool_use_id);
    events.push({
      kind: "call",
      ts,
      ...use,
      output: textOf(b.content),
      failed: b.is_error === true,
    });
  }
}

/** Adds one timestamped record to `out`: its tool uses, its results and, when the user typed it, its prompt. */
function addRecord(out: Agent, rec: Rec, ts: number, pending: Pending): void {
  if (out.cwd === null && typeof rec.cwd === "string") out.cwd = rec.cwd;
  if (rec.type === "assistant") return addUses(rec, pending);
  if (rec.type !== "user") return;
  addResults(rec, ts, pending, out.events);
  const typed = typedText(rec);
  if (typed === null) return;
  if (out.agent !== "main") out.prompt ??= typed;
  else out.events.push({ kind: "prompt", ts, text: typed });
}

/** One transcript's agent; `main` marks a session's own transcript, whose typed prompts count. */
function readAgent(file: string, session: string, agent: string): Agent | null {
  const out: Agent = { session, agent, cwd: null, startTs: Number.NaN, prompt: null, events: [] };
  const pending: Pending = new Map();
  for (const rec of records(file)) {
    const ts = typeof rec.timestamp === "string" ? Date.parse(rec.timestamp) : Number.NaN;
    if (Number.isNaN(ts)) continue;
    if (Number.isNaN(out.startTs)) out.startTs = ts;
    addRecord(out, rec, ts, pending);
  }
  return Number.isNaN(out.startTs) ? null : out;
}

function subagentFiles(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { recursive: true })
      .map(String)
      .filter((name) => /(^|\/)agent-[\w-]+\.jsonl$/.test(name))
      .map((name) => path.join(dir, name));
  } catch {
    return [];
  }
}

/** Every agent of every session in `dir` whose transcript was last written at or after `sinceMs`, oldest session first. */
export function readAgents(dir: string, sinceMs: number): Agent[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".jsonl"));
  } catch {
    return [];
  }
  const agents: Agent[] = [];
  for (const name of names) {
    const file = path.join(dir, name);
    if (fs.statSync(file).mtimeMs < sinceMs) continue;
    const session = name.slice(0, -".jsonl".length);
    const main = readAgent(file, session, "main");
    if (main) agents.push(main);
    for (const sub of subagentFiles(path.join(dir, session, "subagents"))) {
      const id = path.basename(sub, ".jsonl").replace(/^agent-/, "");
      const agent = readAgent(sub, session, id);
      if (agent) agents.push(agent);
    }
  }
  return agents.sort((a, b) => a.startTs - b.startTs);
}
