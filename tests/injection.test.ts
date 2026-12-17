import { describe, expect, test } from "bun:test";
import {
  composeInjection,
  excerptOf,
  ADR_RECENT_COUNT,
  INDEX_ENTRY_CHARS,
  MEMORY_RECENT_COUNT,
  PREFS_TOKEN_CAP,
  type ExcerptItem,
  type ExcerptLists,
} from "../src/hooks/lib/injection.ts";
import { estimateProseTokens } from "../src/hooks/lib/tokens.ts";

/** Lists numbered from `first`, the way `liveBullets` hands them over: oldest first, ids rising. */
const items = (texts: string[], first = 1): ExcerptItem[] =>
  texts.map((text, i) => ({ id: first + i, line: `- ${text}`, text }));

/** Conventions, then memory, then user preferences, with ids rising through the three in that order. */
const lists = (
  conventions: string[],
  memory: string[],
  userPrefs: string[] = [],
): ExcerptLists => ({
  conventions: items(conventions),
  memory: items(memory, 1 + conventions.length),
  userPrefs: items(userPrefs, 1000),
});

const BULLETS = lists(
  ["Prefers pnpm over npm", "Two-space indent"],
  Array.from({ length: 15 }, (_, i) => `Mistake number ${i}`),
);

/** No budget pressure — isolates the excerpt's own rules from the byte cap. */
const excerpt = (l: ExcerptLists): string => excerptOf(l, 1_000_000).text;

/** The excerpt's lines from the `### <name>` heading up to the next heading. */
const section = (ex: string, name: string): string[] => {
  const lines = ex.split("\n");
  const start = lines.findIndex((l) => l.startsWith(`### ${name}`));
  if (start < 0) return [];
  const end = lines.findIndex((l, i) => i > start && l.startsWith("#"));
  return lines.slice(start, end < 0 ? undefined : end);
};

describe("excerptOf", () => {
  test("prefs in full, plus the most recent memory bullets, and every bullet left out is listed after", () => {
    const ex = excerpt(BULLETS);
    expect(ex).toContain("Prefers pnpm over npm");
    expect(ex).toContain("Mistake number 14");
    // The newest MEMORY_RECENT_COUNT of 15 bullets stay: 8 through 14.
    const memory = section(ex, "Memory");
    expect(memory).toContain("- Mistake number 8");
    expect(memory).not.toContain("- Mistake number 7");
    expect(section(ex, "Not shown")).toEqual([
      "### Not shown (8 of 17; open one: crank-mem get <id>)",
      ...Array.from({ length: 8 }, (_, i) => `- #b${3 + i} Mistake number ${i}`),
    ]);
    // Nothing hidden, no index.
    expect(excerpt(lists([], ["only one"]))).not.toContain("Not shown");
  });

  test("the newest seven memory bullets print whole, oldest first, and the older ones are indexed", () => {
    const l: ExcerptLists = {
      conventions: [],
      memory: items(Array.from({ length: 9 }, (_, i) => `M${i + 1}`)),
      userPrefs: [],
    };
    const ex = excerpt(l);
    expect(section(ex, "Memory")).toEqual([
      "### Memory",
      ...Array.from({ length: 7 }, (_, i) => `- M${i + 3}`),
    ]);
    expect(section(ex, "Not shown")).toEqual([
      "### Not shown (2 of 9; open one: crank-mem get <id>)",
      "- #b1 M1",
      "- #b2 M2",
    ]);
  });

  test("an index entry is the bullet's opening words behind its id, cut at a word boundary", () => {
    const [, entry] = section(
      excerpt(
        lists(
          [],
          [
            "**Build dir**: fresh worktree configure fails on the SDK\n  headers unless DEVELOPER_DIR is set",
            ...Array.from({ length: MEMORY_RECENT_COUNT }, (_, i) => `recent ${i}`),
          ],
        ),
      ),
      "Not shown",
    );
    expect(entry).toBe("- #b1 **Build dir**: fresh worktree configure fails on…");
    expect(entry!.length - "- #b1 …".length).toBeLessThanOrEqual(INDEX_ENTRY_CHARS);
  });

  test("a cut inside a code span closes the span", () => {
    const [, entry] = section(
      excerpt(
        lists(
          [],
          [
            "`test_fates.test_every_vocabulary_entry_has_a_meaning` is red",
            ...Array.from({ length: MEMORY_RECENT_COUNT }, (_, i) => `recent ${i}`),
          ],
        ),
      ),
      "Not shown",
    );
    expect(entry).toBe("- #b1 `test_fates.test_every_vocabulary_entry_has_a_me`…");
  });

  test("a cut at the space before a code span leaves the span out and prints no stamp", () => {
    const text = "The quick brown fox jumps over the lazy dog near `src/a.ts` today";
    const memory = items(Array.from({ length: 11 }, (_, i) => `M${i + 1}`));
    memory[3] = { id: 4, line: `- ${text} (2026-01-02 @9a6627bb9e7c)`, text };
    const ex = excerpt({ conventions: [], memory, userPrefs: [] });
    expect(section(ex, "Not shown")).toContain(
      "- #b4 The quick brown fox jumps over the lazy dog near…",
    );
  });

  test("a project name prefixes each id and the heading's example", () => {
    const l: ExcerptLists = {
      conventions: [],
      memory: items(Array.from({ length: 9 }, (_, i) => `M${i + 1}`)),
      userPrefs: [],
    };
    expect(section(excerptOf(l, 1_000_000, undefined, false, "web").text, "Not shown")).toEqual([
      "### Not shown (2 of 9; open one: crank-mem get web#b<id>)",
      "- web#b1 M1",
      "- web#b2 M2",
    ]);
  });

  test("Project Conventions is capped, oldest first", () => {
    const l = lists(
      Array.from(
        { length: 30 },
        (_, i) => `Preference ${i}: ${"spelled out at length ".repeat(5)}`,
      ),
      ["a learning"],
    );
    const ex = excerpt(l);
    const prefs = section(ex, "Project Conventions").filter((line) => line.startsWith("- "));
    expect(estimateProseTokens(prefs.join("\n"))).toBeLessThanOrEqual(PREFS_TOKEN_CAP);
    expect(prefs.join("\n")).toContain("Preference 29:"); // newest survives
    expect(prefs.join("\n")).not.toContain("Preference 0:"); // oldest evicted first
    expect(ex).toContain("a learning"); // prefs never crowd memory out
    // The evicted ones are listed first in the index.
    const index = section(ex, "Not shown");
    expect(index[1]).toStartWith("- #b1 Preference 0:");
  });

  describe("user preferences", () => {
    const habits = (n: number): string[] =>
      Array.from({ length: n }, (_, i) => `Habit ${i}: ${"spelled out at length ".repeat(5)}`);
    const withUser = (userPrefs: string[], budget = 1_000_000, memory = BULLETS): string =>
      excerptOf({ ...memory, userPrefs: items(userPrefs, 1000) }, budget).text;

    test("render first, capped at PREFS_TOKEN_CAP with the oldest trimmed, and the trimmed ones are not indexed", () => {
      const ex = withUser(habits(30));
      const user = section(ex, "User Preferences").filter((l) => l.startsWith("- "));
      expect(estimateProseTokens(user.join("\n"))).toBeLessThanOrEqual(PREFS_TOKEN_CAP);
      expect(user.join("\n")).toContain("Habit 29:"); // newest survives
      expect(user.join("\n")).not.toContain("Habit 0:"); // oldest trimmed
      expect(ex.indexOf("### User Preferences")).toBeLessThan(
        ex.indexOf("### Project Conventions"),
      );
      expect(ex.indexOf("### Project Conventions")).toBeLessThan(ex.indexOf("### Memory"));
      // A user preference counts in no "Not shown" tally and has no index entry.
      expect(ex).not.toContain("Habit 0:");
      expect(section(ex, "Not shown")[0]).toBe(
        "### Not shown (8 of 17; open one: crank-mem get <id>)",
      );
    });

    test("under budget pressure project conventions and memory shed before a user preference", () => {
      const user = ["Always answer in French"];
      const full = withUser(user);
      const ex = withUser(user, Buffer.byteLength(full, "utf-8") - 60);
      expect(ex).toContain("- Always answer in French");
      expect(ex.length).toBeLessThan(full.length);
      const tight = withUser(
        user,
        // The preference alone, plus the "Not shown" header no cut removes.
        Buffer.byteLength(withUser(user, 1_000_000, lists([], []))) + 60,
      );
      expect(tight).toContain("- Always answer in French");
      expect(tight).not.toContain("### Memory");
      expect(tight).not.toContain("Prefers pnpm over npm");
    });
  });

  // Past its allowance the index outranks no bullet, and a preference outranks both.
  test("over budget, an index past its allowance sheds its oldest memory entries before any bullet", () => {
    const l = lists(
      Array.from(
        { length: 12 },
        (_, i) => `Preference ${i}: ${"spelled out at length ".repeat(8)}`,
      ),
      Array.from({ length: 30 }, (_, i) => `Learning ${i}: ${"detail ".repeat(10)}`),
    );
    const full = excerpt(l);
    const ex = excerptOf(l, Buffer.byteLength(full, "utf-8") - 60).text;
    const index = section(ex, "Not shown").join("\n");
    expect(index).not.toContain("Learning 0:");
    expect(index).toContain("Learning 22:");
    expect(index).toContain("- #b1 Preference 0:");
    expect(section(ex, "Memory")).toHaveLength(1 + MEMORY_RECENT_COUNT);
    // Every recent memory bullet and every index entry gone, preferences stay.
    const starved = excerptOf(
      l,
      Buffer.byteLength(section(full, "Project Conventions").join("\n")) + 200,
    ).text;
    expect(starved).not.toContain("### Memory");
    expect(starved).not.toContain("- Preference 0:");
    expect(starved).toContain("Preference 11:");
    expect(section(starved, "Not shown")[0]).toMatch(
      /^### Not shown \(\d+ of 42; open one: crank-mem get <id>\)$/,
    );
  });

  test("over budget, the oldest memory bullets go first and are listed in the index", () => {
    const l = lists(
      [],
      Array.from({ length: 10 }, (_, i) => `Learning ${i}: ${"detail ".repeat(30).trim()}`),
    );
    const ex = excerptOf(l, 900).text;
    expect(Buffer.byteLength(ex, "utf-8")).toBeLessThanOrEqual(900);
    const memory = section(ex, "Memory").slice(1);
    expect(memory.at(-1)).toStartWith("- Learning 9:");
    expect(memory.join("\n")).not.toContain("Learning 0:");
    // Whole bullets only — a trim never cuts one mid-sentence.
    for (const line of memory) expect(line).toEndWith("detail");
    const index = section(ex, "Not shown");
    expect(index[0]).toBe(
      `### Not shown (${10 - memory.length} of 10; open one: crank-mem get <id>)`,
    );
    expect(index.slice(1)).toHaveLength(10 - memory.length);
    expect(index[1]).toStartWith("- #b1 Learning 0:");
    // A budget too small for even one bullet yields nothing rather than a fragment.
    expect(excerptOf(BULLETS, 10).text).toBe("");
  });

  test("shownIds names exactly the bullets printed in full, oldest first", () => {
    const l = lists(
      ["Convention A"],
      Array.from({ length: 10 }, (_, i) => `Learning ${i}: ${"detail ".repeat(30).trim()}`),
    );
    const ex = excerptOf(l, 900);
    const printed = [...l.conventions, ...l.memory]
      .filter((item) => ex.text.split("\n").includes(item.line))
      .map((item) => item.id);
    expect(printed.length).toBeGreaterThan(0);
    expect(printed.length).toBeLessThan(11);
    expect(ex.shownIds).toEqual(printed);
    expect(ex.shownIds).toHaveLength(ex.shown);
    // An index-only bullet is never in it, and neither is a user preference.
    const indexed = section(ex.text, "Not shown").slice(1);
    expect(indexed.length).toBeGreaterThan(0);
    for (const entry of indexed)
      expect(ex.shownIds).not.toContain(Number(/#b(\d+)/.exec(entry)![1]));
    const withPrefs = excerptOf(lists([], ["Memory one"], ["A preference"]), 1_000_000);
    expect(withPrefs.shownIds).toEqual([1]);
  });
});

describe("composeInjection", () => {
  const sources = {
    bullets: BULLETS as ExcerptLists | null,
    adrFilenames: Array.from(
      { length: 25 },
      (_, i) => `${String(i + 1).padStart(4, "0")}-decision-${i + 1}.md`,
    ),
    graph: { files: 30, pending: 0, gaps: [] as string[] },
    adrPath: "docs/adr",
  };

  test("caps ADR list at most recent 20", () => {
    const out = composeInjection(sources, 8192).text;
    expect(out).toContain("0025-decision-25.md");
    expect(out).toContain("0006-decision-6.md");
    expect(out).not.toContain("0005-decision-5.md");
    expect((out.match(/^- \d{4}-/gm) ?? []).length).toBe(ADR_RECENT_COUNT);
  });

  test("the pointer adds the parsing clause, then the gap clause for the three biggest gaps", () => {
    const graph = { files: 9, pending: 4, gaps: [".lua", ".dart", ".zig", ".sql"] };
    const out = composeInjection({ ...sources, graph }, 8192).text;
    expect(out).toContain(
      "symbol line ranges (symbols for 4 files are still being parsed) (no symbol ranges for .lua, .dart, .zig files); use it before",
    );
    expect(out).not.toContain(".sql");
    const settled = composeInjection(sources, 8192).text;
    expect(settled).not.toContain("still being parsed");
    expect(settled).not.toContain("no symbol ranges");
  });

  // Bytes are the budget that binds: Claude Code caps additionalContext characters, not tokens.
  describe("byte budget", () => {
    // These lists of about 9 KB of wrapped bullets, 5 conventions and 11 memory
    // bullets, are big enough that the byte budget binds before the token cap.
    const wrapped = (label: string, n: number, lines: number): string[] =>
      Array.from(
        { length: n },
        (_, i) =>
          `${label} ${i}: ` +
          Array.from(
            { length: lines },
            (_, l) => `${"a reasonably wordy clause carrying real detail ".repeat(2)}${l}`,
          ).join("\n  "),
      );
    const fatLists = lists(wrapped("Preference", 5, 3), wrapped("Learning", 11, 7));
    const fat = { ...sources, bullets: fatLists };

    test("the ADR section survives a full cerebrum", () => {
      // The fixture must be big enough that bytes, not the token cap, bind; otherwise the
      // ceiling below would pass without the byte trim ever running.
      const size = Buffer.byteLength(
        [...fatLists.conventions, ...fatLists.memory].map((item) => item.line).join("\n"),
        "utf-8",
      );
      expect(size).toBeGreaterThan(9_000);
      expect(size).toBeLessThan(10_000);
      const free =
        8192 - Buffer.byteLength(composeInjection({ ...fat, bullets: null }, 8192).text, "utf-8");
      expect(estimateProseTokens(excerptOf(fatLists, free).text)).toBeLessThan(1500);

      const out = composeInjection(fat, 8192).text;
      expect(Buffer.byteLength(out, "utf-8")).toBeLessThanOrEqual(8192);
      expect(out).toContain("## ADRs");
      expect(out).toContain("0025-decision-25.md");
      expect(out).toContain("## Cerebrum");
      expect(out).toContain("Learning 10:"); // the newest memory bullet
    });

    test("a section that cannot fit is dropped, not truncated mid-way", () => {
      const out = composeInjection(sources, 1200).text;
      expect(out).toContain("crank-mem (project memory)");
      expect(out).not.toContain("## ADRs"); // dropped whole — no half-list
    });

    // The ADR reservation must not hold back bytes it cannot spend: an ADR list
    // too long to fit is dropped anyway, and reserving for it would take the
    // cerebrum down with it.
    test("a budget too tight for the ADRs still spends it on the cerebrum", () => {
      const out = composeInjection(sources, 1230).text;
      expect(out).not.toContain("## ADRs");
      expect(out).toContain("## Cerebrum");
      expect(out).toContain("Mistake number 14");
      expect(Buffer.byteLength(out, "utf-8")).toBeLessThanOrEqual(1230);
    });
  });

  test("no cerebrum / no ADRs still yields instructions and the pointer", () => {
    const out = composeInjection(
      {
        bullets: null,
        adrFilenames: [],
        graph: { files: 3, pending: 0, gaps: [] },
        adrPath: "docs/adr",
      },
      8192,
    ).text;
    expect(out).toContain("crank-mem (project memory)");
    expect(out).toContain("`crank-mem anatomy [<dir>]` lists the project's 3 file(s)");
    expect(out).not.toContain("## Cerebrum");
    expect(out).not.toContain("## ADRs");
  });
});
