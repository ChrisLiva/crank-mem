import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  graphProject,
  makeCrankHome,
  runHook,
  seedMemory,
  tempDir,
  type HookRun,
} from "./helpers.ts";
import { claudePostRead } from "./fixtures/payloads.ts";
import { usageLines } from "./fixtures/usage-lines.ts";

const HOOK = "src/hooks/subagent-brief.ts";
const PROMPT = "Change src/b.ts so it returns 3";

function project(): { root: string; home: string; id: number; transcript: string } {
  const root = graphProject({
    "src/a.ts": 'import { b } from "./b";\nexport const a = b;\n',
    "src/b.ts": "export const b = 1;\n",
    "src/c.ts": "export const c = 2;\n",
    "README.md": "# r\n",
  });
  const [id] = seedMemory(root, [
    {
      title: "b and c change together",
      narrative: "plain",
      type: "bugfix",
      filesModified: ["src/b.ts", "src/c.ts"],
    },
  ]);
  const transcript = path.join(tempDir("crank-claude-"), "551be959.jsonl");
  fs.writeFileSync(transcript, "");
  return { root, home: makeCrankHome(), id: id!, transcript };
}

/** Writes a subagent's transcript where Claude Code keeps it: beside the session's, under `<stem>/subagents/`. */
function subagent(transcript: string, agentId: string, records: unknown[]): void {
  const dir = path.join(transcript.slice(0, -".jsonl".length), "subagents");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, `agent-${agentId}.jsonl`),
    records.map((r) => JSON.stringify(r) + "\n").join(""),
  );
}

const userText = (content: unknown) => ({
  type: "user",
  isSidechain: true,
  message: { role: "user", content },
});
const toolUse = {
  type: "assistant",
  isSidechain: true,
  message: {
    role: "assistant",
    content: [{ type: "tool_use", id: "toolu_1", name: "Read", input: {} }],
  },
};

function call(
  p: { root: string; home: string; transcript: string },
  agentId?: string,
  tool = "Read",
): HookRun {
  const payload = {
    ...claudePostRead(p.root, path.join(p.root, "src/a.ts"), p.transcript, agentId),
    tool_name: tool,
  };
  return runHook(HOOK, JSON.stringify(payload), p.root, { CRANK_HOME: p.home });
}

const briefs = (root: string) => usageLines(root).filter((l) => l.channel === "brief-push");

describe("subagent brief", () => {
  test("a subagent's first tool call shows the history of the files its task names", () => {
    const p = project();
    subagent(p.transcript, "a1", [userText(PROMPT), toolUse]);

    const run = call(p, "a1");

    expect(run.status).toBe(0);
    const out = JSON.parse(run.stdout).hookSpecificOutput;
    expect(Object.keys(out).sort()).toEqual(["additionalContext", "hookEventName"]);
    expect(out.hookEventName).toBe("PostToolUse");
    expect(out.additionalContext).toStartWith("Project memory on the files this task names");
    expect(out.additionalContext).toContain(`src/b.ts:\n  #${p.id} `);
    expect(out.additionalContext).toContain("b and c change together");
    expect(briefs(p.root)).toEqual([
      expect.objectContaining({
        agent: "claude",
        agentType: "general-purpose",
        skip: null,
        ids: [p.id],
        files: ["src/b.ts"],
        leads: ["src/c.ts"],
      }),
    ]);
  });

  test("each subagent gets its brief once, whichever tool it calls first", () => {
    const p = project();
    subagent(p.transcript, "a1", [userText(PROMPT), toolUse]);
    subagent(p.transcript, "a2", [userText([{ type: "text", text: PROMPT }]), toolUse]);

    const first = call(p, "a1", "Grep");
    const again = call(p, "a1");
    const other = call(p, "a2", "Bash");

    expect(JSON.parse(first.stdout).hookSpecificOutput.additionalContext).toContain("src/b.ts:");
    expect(again.stdout).toBe("");
    expect(JSON.parse(other.stdout).hookSpecificOutput.additionalContext).toContain("src/b.ts:");
    expect(briefs(p.root)).toHaveLength(2);
  });

  test("the task is the subagent's first user record, not the reminders after it", () => {
    const p = project();
    subagent(p.transcript, "a1", [
      { type: "attachment" },
      userText(PROMPT),
      userText("<system-reminder>\nRead README.md and src/c.ts first.\n</system-reminder>"),
      {
        type: "api-request-blob",
        message: { role: "user", content: [{ type: "text", text: "Background: src/c.ts" }] },
      },
      toolUse,
    ]);

    const run = call(p, "a1");

    expect(JSON.parse(run.stdout).hookSpecificOutput.additionalContext).toContain("src/b.ts:");
    expect(briefs(p.root)).toEqual([expect.objectContaining({ files: ["src/b.ts"] })]);
  });

  test("a fork's task is the prompt of the Agent call its transcript starts with", () => {
    const p = project();
    const spawn = { type: "tool_use", id: "toolu_0", name: "Agent", input: { prompt: PROMPT } };
    subagent(p.transcript, "f1", [
      { type: "assistant", message: { role: "assistant", content: [spawn] } },
      userText([
        { type: "tool_result", tool_use_id: "toolu_0", content: "" },
        { type: "text", text: "<fork-boilerplate>\nRead README.md\n</fork-boilerplate>" },
      ]),
      toolUse,
    ]);

    const run = call(p, "f1");

    expect(JSON.parse(run.stdout).hookSpecificOutput.additionalContext).toContain("src/b.ts:");
    expect(briefs(p.root)).toEqual([expect.objectContaining({ files: ["src/b.ts"] })]);
  });

  test("the main agent's tool calls and a subagent's hand-back show nothing and record nothing", () => {
    const p = project();
    subagent(p.transcript, "a1", [userText(PROMPT), toolUse]);

    const main = call(p);
    const handback = call(p, "a1", "SubagentHandback");

    expect(main.stdout).toBe("");
    expect(handback.stdout).toBe("");
    expect(briefs(p.root)).toEqual([]);
  });

  test("a task naming only prose files or files without history shows nothing", () => {
    const p = project();
    subagent(p.transcript, "a1", [userText("Read README.md and src/a.ts first"), toolUse]);

    const run = call(p, "a1");

    expect(run.status).toBe(0);
    expect(run.stdout).toBe("");
    expect(briefs(p.root)).toEqual([
      expect.objectContaining({ skip: "no-history", ids: [], files: [], leads: [] }),
    ]);
  });

  test("a subagent whose transcript cannot be read shows nothing and says why", () => {
    const p = project();

    const run = call(p, "a1");

    expect(run.status).toBe(0);
    expect(run.stdout).toBe("");
    expect(briefs(p.root)).toEqual([expect.objectContaining({ skip: "no-prompt", ids: [] })]);
  });
});
