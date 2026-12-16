import { readCodeDb } from "./lib/code-db.ts";
import {
  readStdin,
  parsePayload,
  projectContext,
  emitUpdatedInput,
  runAdvisoryHook,
} from "./lib/hook-io.ts";
import { readStoreSync } from "./lib/memory.ts";
import { briefLeads, briefPush, type Picked } from "./lib/push-select.ts";
import { hookActor, recordUsage } from "./lib/usage.ts";

// PreToolUse hook on Claude's Agent tool: the subagent brief. It appends the stored history of the
// code files the task's prompt names to the prompt, through updatedInput (ADR 0026), so the
// subagent starts with it and the parent never sees it (ADR 0027). Advisory-only: every path
// exits 0.

/** How long the hook waits on a writer of code.db before it stays silent. */
const GRAPH_WAIT_MS = 200;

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

async function main(): Promise<void> {
  const payload = parsePayload(await readStdin());
  if (!payload || payload.tool_name !== "Agent") return;
  const input = payload.tool_input ?? {};
  if (typeof input.prompt !== "string") return;
  const prompt = input.prompt;
  const ctx = projectContext(payload);
  if (!ctx) return;

  const brief = briefFor(ctx.root, prompt);
  const found = typeof brief === "string" ? null : brief;
  if (found !== null) emitUpdatedInput({ ...input, prompt: `${prompt}\n\n${found.picked.text}` });
  recordUsage(ctx.root, hookActor(payload), {
    channel: "brief-push",
    agentType: typeof input.subagent_type === "string" ? input.subagent_type : null,
    skip: typeof brief === "string" ? brief : null,
    ids: found?.picked.ids ?? [],
    files: found?.picked.files ?? [],
    leads: found?.leads ?? [],
  });
}

await runAdvisoryHook("pre-agent", main);
