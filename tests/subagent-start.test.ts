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
  seedBullets,
  seedMemory,
  seedPreferences,
} from "./helpers.ts";
import { preferencesPath } from "../src/hooks/lib/preferences-store.ts";
import { CODE_BULLET, INJECTION_HEADING, RECALL_BULLET } from "../src/hooks/lib/injection.ts";
import { claudeSubagentStart } from "./fixtures/payloads.ts";
import { linkedProjectCitationScenario } from "./hook-scenarios.ts";

const HOOK = "src/hooks/subagent-start.ts";

const LABEL =
  "- Excerpt of this project's cerebrum; `crank-mem search <query>` finds the rest. Memory is not proof: verify a claim against the cited file before relying on it.";

function writeCerebrum(root: string, prefs: string[], memory: string[]): void {
  seedBullets(root, [
    ...prefs.map((text) => ({ kind: "project_convention" as const, text })),
    ...memory.map((text) => ({ kind: "memory" as const, text })),
  ]);
}

// One temp CRANK_HOME for every run, so no run reads the real ~/.crank.
const HOME = makeCrankHome();

function context(root: string): string {
  const run = runHook(HOOK, JSON.stringify(claudeSubagentStart(root, "Explore")), undefined, {
    CRANK_HOME: HOME,
  });
  return hookContext(run, "SubagentStart");
}

describe("subagent-start hook (black-box)", () => {
  test("injects the cerebrum excerpt labelled by section, with recall only where it applies", () => {
    // No memory.db: no excerpt, and no recall pointer for a store that does not exist.
    const bare = makeCrankProject({ "src/app.ts": "export const app = 1;\n" });
    expect(context(bare)).toBe(`${INJECTION_HEADING}\n${CODE_BULLET}`);

    const root = makeCrankProject({ "src/app.ts": "export const app = 1;\n" });
    writeCerebrum(
      root,
      ["**Tabs**: user wants tabs, not spaces."],
      [
        "**Build**: `make -j8` OOMs on CI; use `-j4`.",
        "**Loader**: `src/old/loader.ts` retries twice.",
      ],
    );
    const ctx = context(root);
    const lines = ctx.split("\n");
    expect(lines[0]).toBe(INJECTION_HEADING);
    expect(lines[1]).toBe(LABEL);
    expect(lines[2]).toBe(CODE_BULLET);
    expect(lines[3]).toBe(RECALL_BULLET);
    expect(lines).toContain("## Cerebrum");
    expect(lines.filter((l) => l.startsWith("### "))).toEqual([
      "### Project Conventions",
      "### Memory",
    ]);
    expect(ctx).toContain("- **Tabs**: user wants tabs, not spaces. (2026-01-02)");
    expect(ctx).toContain("- **Build**: `make -j8` OOMs on CI; use `-j4`. (2026-01-02)");
    expect(ctx).toContain("[cited file missing: src/old/loader.ts]");
    // Read-only: a subagent spawn creates no code.db.
    expect(fs.existsSync(path.join(root, ".crank/code.db"))).toBe(false);
  });

  // At 2 KB the session-start order, preferences before memory, leaves no room
  // for a memory bullet, so the subagent excerpt splits the budget.
  test("a cerebrum over 2 KB is cut to an excerpt that keeps a gotcha and says what it hides", () => {
    const root = makeCrankProject();
    const clause = "`Support.cpp` caps pillar reach at 3.7 mm, so retries from the head fail ";
    const bullet = (subject: string, i: number): string =>
      `**${subject} ${i}**: ${clause.repeat(4).trim()}.`;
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
    expect(ctx).toMatch(/^### Not shown \(\d+ of 28; open one: crank-mem get <id>\)$/m);
    for (const kept of ["this project's cerebrum;", RECALL_BULLET, "### Memory\n"])
      expect(ctx).toContain(kept);
    for (const dropped of ["journal.md", "agent-kept", "append at its end"])
      expect(ctx).not.toContain(dropped);
  });

  test("user preferences lead the excerpt and outlast the project's bullets inside 2 KB", () => {
    const root = makeCrankProject();
    const bullet = (name: string, i: number) =>
      `**${name} ${i}**: ${"a clause carrying real detail ".repeat(6).trim()}.`;
    // About 2.5 KB unbudgeted, so the cap must shed some of the project's bullets.
    writeCerebrum(
      root,
      [1, 2, 3].map((i) => bullet("Conv", i)),
      [1, 2, 3].map((i) => bullet("Mem", i)),
    );
    const home = makeCrankHome();
    seedPreferences(
      home,
      Array.from({ length: 12 }, (_, i) => ({
        text: `Habit ${i}: ${"answers stay short and plain ".repeat(3).trim()}`,
      })),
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
    expect(ctx).toContain("### Not shown (4 of 6;");
    expect(ctx).not.toContain("- **Conv 1**");
  });

  test("a cerebrum.md on disk changes nothing, and the output names neither it nor grep", () => {
    const root = makeCrankProject();
    writeCerebrum(root, [], ["**Stored**: the store holds this bullet."]);
    fs.writeFileSync(
      path.join(root, ".crank/cerebrum.md"),
      "## Memory\n- FILEMARKER zebra (2026-01-01)\n",
    );
    const ctx = context(root);
    expect(ctx).toContain("- **Stored**: the store holds this bullet. (2026-01-02)");
    for (const absent of ["FILEMARKER", "cerebrum.md", "grep"]) expect(ctx).not.toContain(absent);
  });

  test("user preferences show whenever preferences.db holds any, and are left out quietly when it is not open", () => {
    const root = makeCrankProject();
    const home = makeCrankHome();
    seedPreferences(home, [{ text: "Prefers tabs" }]);
    const run = (): string =>
      hookContext(
        runHook(HOOK, JSON.stringify(claudeSubagentStart(root, "Explore")), undefined, {
          CRANK_HOME: home,
        }),
        "SubagentStart",
      );
    // No memory.db, then one that does not open: the preferences print either way.
    expect(run()).toContain("## Cerebrum\n### User Preferences\n- Prefers tabs (2026-01-02)");
    plantMemory(root, "unreadable");
    expect(run()).toContain("## Cerebrum\n### User Preferences\n- Prefers tabs (2026-01-02)");

    const other = makeCrankProject();
    writeCerebrum(other, [], ["**One**: first bullet.", "**Two**: second bullet."]);
    fs.writeFileSync(preferencesPath(home), "xyz");
    const bad = hookContext(
      runHook(HOOK, JSON.stringify(claudeSubagentStart(other, "Explore")), undefined, {
        CRANK_HOME: home,
      }),
      "SubagentStart",
    );
    expect(bad).toContain("- **One**: first bullet. (2026-01-02)");
    expect(bad).toContain("- **Two**: second bullet. (2026-01-02)");
    expect(bad).not.toContain("### User Preferences");
  });

  test("injects the code pointer wherever the project root is found, and stays silent outside one", () => {
    const noStore = makeCrankProject();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "crank-none-"));
    const unreadable = makeCrankProject();
    plantMemory(unreadable, "unreadable");
    for (const root of [noStore, unreadable])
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
    seedMemory(noStore, [{ title: "a stored observation" }]);
    expect(context(noStore)).toBe(`${INJECTION_HEADING}\n${CODE_BULLET}\n${RECALL_BULLET}`);
  });

  test("a bullet citing a linked project's file reads that project's code.db", () => {
    linkedProjectCitationScenario(
      (root, env) => runHook(HOOK, JSON.stringify(claudeSubagentStart(root, "Explore")), root, env),
      { linkedIndexUnchanged: false },
    );
  });

  test("a store that is newer than this code or whose queries throw after it opens prints no excerpt and no recall pointer", () => {
    for (const state of ["newer", "broken"] as const) {
      const root = makeCrankProject({ "src/app.ts": "export const app = 1;\n" });
      plantMemory(root, state);
      const run = runHook(HOOK, JSON.stringify(claudeSubagentStart(root, "Explore")), undefined, {
        CRANK_HOME: HOME,
      });
      expect(run.status).toBe(0);
      const ctx = hookContext(run, "SubagentStart");
      expect(ctx.split("\n")).toContain(CODE_BULLET);
      expect(ctx).not.toContain("## Cerebrum");
      expect(ctx).not.toContain(RECALL_BULLET);
    }
  });
});
