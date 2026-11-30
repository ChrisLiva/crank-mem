import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  hookContext,
  makeCrankHome,
  makeCrankProject,
  plantMemory,
  runHook,
  seedMemory,
} from "./helpers.ts";
import { defaultConfig, saveConfig } from "../src/hooks/lib/config.ts";
import { CODE_BULLET, INJECTION_HEADING, RECALL_BULLET } from "../src/hooks/lib/injection.ts";
import { claudeSubagentStart } from "./fixtures/payloads.ts";
import { linkedProjectCitationScenario } from "./hook-scenarios.ts";

const HOOK = "src/hooks/subagent-start.ts";

function writeCerebrum(root: string, prefs: string[], memory: string[]): void {
  fs.writeFileSync(
    path.join(root, ".crank/cerebrum.md"),
    `# Cerebrum\n\n## Project Conventions\n${prefs.join("\n")}\n\n## Memory\n${memory.join("\n")}\n`,
  );
}

// One temp CRANK_HOME for every run, so no run reads the real ~/.crank.
const HOME = makeCrankHome();

function setDigest(root: string, digest: boolean): void {
  saveConfig(path.join(root, ".crank"), { ...defaultConfig(), digest });
}

function context(root: string): string {
  const run = runHook(HOOK, JSON.stringify(claudeSubagentStart(root, "Explore")), undefined, {
    CRANK_HOME: HOME,
  });
  return hookContext(run, "SubagentStart");
}

describe("subagent-start hook (black-box)", () => {
  test("injects the cerebrum excerpt labelled by section, with recall only where it applies", () => {
    const root = makeCrankProject({ "src/app.ts": "export const app = 1;\n" });
    writeCerebrum(
      root,
      ["- **Tabs**: user wants tabs, not spaces (2026-10-01)."],
      [
        "- **Build**: `make -j8` OOMs on CI; use `-j4` (2026-10-02).",
        "- **Loader**: `src/old/loader.ts` retries twice (2026-10-01).",
      ],
    );
    const shape = (ctx: string): string[] => {
      const lines = ctx.split("\n");
      expect(lines[0]).toBe(INJECTION_HEADING);
      expect(lines.filter((l) => l.startsWith("### "))).toEqual([
        "### Project Conventions",
        "### Memory",
      ]);
      expect(ctx).toContain("- **Tabs**: user wants tabs");
      expect(ctx).toContain("- **Build**: `make -j8` OOMs on CI");
      return lines;
    };

    const off = context(root);
    expect(shape(off)[2]).toBe(CODE_BULLET);
    expect(off).not.toContain(RECALL_BULLET);
    expect(off).toContain("[cited file missing: src/old/loader.ts]");
    // Read-only: a subagent spawn creates no code.db.
    expect(fs.existsSync(path.join(root, ".crank/code.db"))).toBe(false);

    setDigest(root, true);
    const on = shape(context(root));
    expect(on[2]).toBe(CODE_BULLET);
    expect(on[3]).toBe(RECALL_BULLET);
  });

  // At 2 KB the session-start order, preferences before memory, leaves no room
  // for a memory bullet, so the subagent excerpt splits the budget.
  test("a cerebrum over 2 KB is cut to an excerpt that keeps a gotcha and says what it hides", () => {
    const root = makeCrankProject();
    const clause = "`Support.cpp` caps pillar reach at 3.7 mm, so retries from the head fail ";
    const bullet = (subject: string, i: number): string =>
      `- **${subject} ${i}**: ${clause.repeat(4).trim()} (2026-09-${10 + i}).`;
    writeCerebrum(
      root,
      Array.from({ length: 7 }, (_, i) => bullet("Pref", i)),
      Array.from({ length: 21 }, (_, i) => bullet("Gotcha", i)),
    );
    const ctx = context(root);
    const excerpt = ctx.slice(ctx.indexOf("## Cerebrum"));
    expect(Buffer.byteLength(excerpt, "utf-8")).toBeLessThanOrEqual(2048);
    expect(ctx).toContain("- **Pref 6**:"); // the newest preference, whole
    expect(ctx).toContain("- **Gotcha 20**:"); // the newest memory bullet, whole
    expect(ctx).toMatch(/^### Not shown \(\d+ of 28; grep \.crank\/cerebrum\.md\)$/m);

    // Digests running add the recall pointer; no upkeep pointer appears.
    setDigest(root, true);
    const running = context(root);
    for (const kept of ["this project's memory;", RECALL_BULLET, "### Memory\n"])
      expect(running).toContain(kept);
    for (const dropped of ["journal.md", "agent-kept", "append at its end"])
      expect(running).not.toContain(dropped);
    const runningExcerpt = running.slice(running.indexOf("\n\n") + 2);
    expect(Buffer.byteLength(runningExcerpt, "utf-8")).toBeLessThanOrEqual(2048);
  });

  test("user preferences lead the excerpt and outlast the project's bullets inside 2 KB", () => {
    const root = makeCrankProject();
    const bullet = (name: string, i: number) =>
      `- **${name} ${i}**: ${"a clause carrying real detail ".repeat(6).trim()} (2026-10-0${i}).`;
    // About 2.5 KB unbudgeted, so the cap must shed some of the project's bullets.
    writeCerebrum(
      root,
      [1, 2, 3].map((i) => bullet("Conv", i)),
      [1, 2, 3].map((i) => bullet("Mem", i)),
    );
    const home = makeCrankHome();
    fs.writeFileSync(
      path.join(home, "preferences.md"),
      "## User Preferences\n\n" +
        Array.from(
          { length: 12 },
          (_, i) => `- Habit ${i}: ${"answers stay short and plain ".repeat(3).trim()}`,
        ).join("\n") +
        "\n",
    );
    const run = runHook(HOOK, JSON.stringify(claudeSubagentStart(root, "Explore")), undefined, {
      CRANK_HOME: home,
    });
    const ctx = hookContext(run, "SubagentStart");
    const excerpt = ctx.slice(ctx.indexOf("## Cerebrum"));
    expect(Buffer.byteLength(excerpt, "utf-8")).toBeLessThanOrEqual(2048);
    expect(excerpt.split("\n").filter((l) => l.startsWith("### "))[0]).toBe("### User Preferences");
    expect(ctx.indexOf("### User Preferences")).toBeLessThan(
      ctx.indexOf("### Project Conventions"),
    );
    expect(ctx).toContain("- Habit 0:");
    expect(ctx).toContain("- Habit 11:");
    expect(ctx).toContain("### Not shown (3 of 6;");
    expect(ctx).not.toContain("- **Conv 1**");
  });

  test("injects the code pointer wherever the project root is found, and stays silent outside one", () => {
    // The template cerebrum holds headings and no bullets.
    const fresh = makeCrankProject();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "crank-none-"));
    const noCerebrum = makeCrankProject();
    fs.rmSync(path.join(noCerebrum, ".crank/cerebrum.md"));
    const dirCerebrum = makeCrankProject();
    fs.rmSync(path.join(dirCerebrum, ".crank/cerebrum.md"));
    fs.mkdirSync(path.join(dirCerebrum, ".crank/cerebrum.md")); // the read fails with EISDIR
    for (const root of [fresh, noCerebrum, dirCerebrum])
      expect(context(root)).toBe(`${INJECTION_HEADING}\n${CODE_BULLET}`);
    const none = runHook(HOOK, JSON.stringify(claudeSubagentStart(outside)), undefined, {
      CRANK_HOME: HOME,
    });
    expect(none.status).toBe(0);
    expect(none.stdout).toBe("");
    const garbage = runHook(HOOK, "not json", undefined, { CRANK_HOME: HOME });
    expect(garbage.status).toBe(0);
    expect(garbage.stdout).toBe("");

    // No excerpt, but recall applies: the heading and the two pointers alone.
    seedMemory(noCerebrum, [{ title: "a stored observation" }]);
    expect(context(noCerebrum)).toBe(`${INJECTION_HEADING}\n${CODE_BULLET}\n${RECALL_BULLET}`);
  });

  test("a bullet citing a linked project's file reads that project's code.db", () => {
    linkedProjectCitationScenario(
      (root, env) => runHook(HOOK, JSON.stringify(claudeSubagentStart(root, "Explore")), root, env),
      { linkedIndexUnchanged: false },
    );
  });

  test("a store whose queries throw after it opens still prints the excerpt, its citations read at home, and no recall pointer", () => {
    const root = makeCrankProject({ "src/app.ts": "export const app = 1;\n" });
    const bullet = "- **Linked**: see `payments-api/src/a.ts`.";
    writeCerebrum(root, [], [bullet]);
    setDigest(root, true);
    plantMemory(root, "broken");
    const ctx = context(root);
    expect(ctx.split("\n")).toContain(`${bullet} [cited file missing: payments-api/src/a.ts]`);
    expect(ctx).not.toContain(RECALL_BULLET);
  });
});
