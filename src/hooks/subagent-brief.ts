import * as fs from "node:fs";
import { readCodeDb } from "./lib/code-db.ts";
import {
  readStdin,
  parsePayload,
  projectContext,
  emitAdditionalContext,
  runAdvisoryHook,
} from "./lib/hook-io.ts";
import { readStoreSync } from "./lib/memory.ts";
import { briefLeads, briefPush, type Picked } from "./lib/push-select.ts";
import { transcriptStem } from "./lib/spool.ts";
import { MAIN_AGENT, agentOf, claimBrief } from "./lib/user-state.ts";
import { hookActor, recordUsage } from "./lib/usage.ts";

// PostToolUse hook on every Claude tool: the subagent brief. On a subagent's first tool call it
// adds the stored history of the code files its task names. It never rewrites the Agent call:
// auto mode reviews that call before PreToolUse hooks run and refuses one a hook changed (ADR 0029).
// Advisory-only: every path exits 0.

/** How long the hook waits on a writer of code.db before it stays silent. */
const GRAPH_WAIT_MS = 200;
/** The tool a subagent ends with; a brief after it reaches no one. */
const HANDBACK_TOOL = "SubagentHandback";

type Brief = { picked: Picked; leads: string[] };

/** The brief for `prompt`, or why there is none: the store's or the code graph's status, or no history. */
function briefFor(root: string, prompt: string): Brief | string {
  const read = readStoreSync(root, (m) =>
    readCodeDb(
      root,
      (db): Brief | string => {
        if (db === null) return "no-graph";
        const picked = briefPush(m, db, prompt, null);
        return picked === null ? "no-history" : { picked, leads: briefLeads(m, picked) };
      },
      GRAPH_WAIT_MS,
    ),
  );
  return read.status === "open" ? read.value : read.status;
}

type Message = { role?: unknown; content?: unknown };

/** A user message's text, from a string or from text blocks only; null for a tool result. */
function userText({ content }: Message): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const texts = content.filter((b) => b?.type === "text" && typeof b.text === "string");
  return texts.length > 0 && texts.length === content.length
    ? texts.map((b) => b.text).join("\n")
    : null;
}

/** The prompt of a spawning call: a fork's transcript starts with the parent's Agent call. */
function spawnPrompt({ content }: Message): string | null {
  if (!Array.isArray(content)) return null;
  const prompt = content.find((b) => b?.type === "tool_use")?.input?.prompt;
  return typeof prompt === "string" ? prompt : null;
}

/**
 * A subagent's task, from the first message record of its transcript, which Claude Code writes under the
 * session's `<stem>/subagents/` before the subagent's first tool call (ADR 0029): a subagent's own first
 * user record, or a fork's inherited Agent call. Null when the file cannot be read or starts otherwise.
 */
function subagentTask(sessionTranscript: string, agent: string): string | null {
  const file = `${sessionTranscript.slice(0, -".jsonl".length)}/subagents/agent-${agent}.jsonl`;
  let lines: string[];
  try {
    lines = fs.readFileSync(file, "utf-8").split("\n");
  } catch {
    return null;
  }
  for (const line of lines) {
    let record: { type?: unknown; message?: Message };
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (record?.type === "user" && record.message) return userText(record.message);
    if (record?.type === "assistant" && record.message) return spawnPrompt(record.message);
  }
  return null;
}

async function main(): Promise<void> {
  const payload = parsePayload(await readStdin());
  if (!payload || payload.tool_name === HANDBACK_TOOL) return;
  const agent = agentOf(payload);
  if (agent === MAIN_AGENT) return;
  const stem = transcriptStem(payload.transcript_path);
  if (!stem) return;
  const ctx = projectContext(payload);
  if (!ctx || !claimBrief(stem, agent)) return;

  const task = subagentTask(String(payload.transcript_path), agent);
  const brief = task === null ? "no-prompt" : briefFor(ctx.root, task);
  const found = typeof brief === "string" ? null : brief;
  if (found !== null) emitAdditionalContext("PostToolUse", found.picked.text);
  recordUsage(ctx.root, hookActor(payload), {
    channel: "brief-push",
    agentType: typeof payload.agent_type === "string" ? payload.agent_type : null,
    skip: typeof brief === "string" ? brief : null,
    ids: found?.picked.ids ?? [],
    files: found?.picked.files ?? [],
    leads: found?.leads ?? [],
  });
}

await runAdvisoryHook("subagent-brief", main);
