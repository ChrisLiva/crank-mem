import { describe, expect, test } from "bun:test";
import { graphProject, makeCrankHome, runHook, seedMemory, type HookRun } from "./helpers.ts";
import { claudePreAgent } from "./fixtures/payloads.ts";
import { usageLines } from "./fixtures/usage-lines.ts";

const HOOK = "src/hooks/pre-agent.ts";
const PROMPT = "Change src/b.ts so it returns 3";
/** Sessions whose brief for PROMPT lands in the shown and in the silent arm. */
const SHOWN = "session-0";
const SILENT = "session-8";

function project(): { root: string; home: string; id: number } {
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
  return { root, home: makeCrankHome(), id: id! };
}

function spawn(root: string, home: string, prompt: string, sessionId: string): HookRun {
  const payload = claudePreAgent(root, prompt, { sessionId });
  return runHook(HOOK, JSON.stringify(payload), root, { CRANK_HOME: home });
}

const briefs = (root: string) => usageLines(root).filter((l) => l.channel === "brief-push");

describe("pre-agent brief", () => {
  test("the shown arm appends the named files' history to the prompt and keeps every other input", () => {
    const { root, home, id } = project();

    const run = spawn(root, home, PROMPT, SHOWN);

    expect(run.status).toBe(0);
    const out = JSON.parse(run.stdout);
    expect(Object.keys(out.hookSpecificOutput).sort()).toEqual(["hookEventName", "updatedInput"]);
    expect(out.hookSpecificOutput.hookEventName).toBe("PreToolUse");
    const input = out.hookSpecificOutput.updatedInput;
    expect(input.description).toBe("Survey the code");
    expect(input.subagent_type).toBe("Explore");
    expect(input.run_in_background).toBe(false);
    expect(input.prompt).toStartWith(`${PROMPT}\n\nProject memory on the files this task names`);
    expect(input.prompt).toContain(`src/b.ts:\n  #${id} `);
    expect(input.prompt).toContain("b and c change together");
    expect(briefs(root)).toEqual([
      expect.objectContaining({
        agent: "claude",
        session: SHOWN,
        agentType: "Explore",
        arm: "shown",
        skip: null,
        ids: [id],
        files: ["src/b.ts"],
        leads: ["src/c.ts"],
      }),
    ]);
  });

  test("the silent arm leaves the prompt alone and records what it would have shown", () => {
    const { root, home, id } = project();

    const run = spawn(root, home, PROMPT, SILENT);

    expect(run.status).toBe(0);
    expect(run.stdout).toBe("");
    expect(briefs(root)).toEqual([
      expect.objectContaining({ arm: "silent", skip: null, ids: [id], leads: ["src/c.ts"] }),
    ]);
  });

  test("a prompt naming only prose files or files without history leaves the prompt alone", () => {
    const { root, home } = project();

    const run = spawn(root, home, "Read README.md and src/a.ts first", SHOWN);

    expect(run.status).toBe(0);
    expect(run.stdout).toBe("");
    expect(briefs(root)).toEqual([
      expect.objectContaining({ arm: null, skip: "no-history", ids: [], files: [], leads: [] }),
    ]);
  });
});
