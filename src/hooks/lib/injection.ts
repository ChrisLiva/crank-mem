import * as fs from "node:fs";
import * as path from "node:path";
import { estimateProseTokens } from "./tokens.ts";
import { parseBullets, renderBullet } from "./bullets.ts";
import type { Bullet } from "./bullet-store.ts";
import { citationCheck, type CitationCheck } from "./citations.ts";
import { hookBudget, type GitBudget } from "./git-changes.ts";
import { graphCounts, readCodeDb, type GraphCounts } from "./code-db.ts";
import { CEREBRUM_FILE } from "./cerebrum-files.ts";
import { debugEvent } from "./debug.ts";
import { preferencesFile } from "./user-state.ts";
import { driftNote } from "./drift.ts";
import { formatLine, readStoreSync, storeStatus, type StoreRead } from "./memory.ts";
import { readPreferencesSync } from "./preferences-store.ts";
import { linkedProjects } from "./registry.ts";
import { digestGate, type DigestGate } from "./spool.ts";
import type { CrankConfig } from "./config.ts";
import type { UsageEvent } from "./usage.ts";
import { STORE_TEXT, type ObservationLine } from "./wire.ts";

// Session-start injection. The file list is not injected, only a one-line
// pointer to `crank-mem anatomy`: inlining it cost 74% of the injection
// (ADR 0005).

/** Ceiling on the whole excerpt, set to catch a runaway file. */
const CEREBRUM_INJECT_TOKEN_CAP = 1500;
/**
 * Sub-cap on each of User Preferences and Project Conventions, so neither can crowd memory out of
 * the excerpt; together they still fit CEREBRUM_INJECT_TOKEN_CAP.
 */
export const PREFS_TOKEN_CAP = 400;
export const ADR_RECENT_COUNT = 20;
/** Recent memory bullets shown whole; older memory bullets go to the index. */
export const MEMORY_RECENT_COUNT = 7;
/** Width of one index entry: a bullet's opening words, enough to grep for. */
export const INDEX_ENTRY_CHARS = 48;
/**
 * Bytes of memory index (INDEX_ENTRY_CHARS-wide entries) kept ahead of the
 * oldest recent bullet under budget pressure, so a few long recent bullets
 * cannot push every hidden bullet's name out of the excerpt.
 */
const MEMORY_INDEX_ALLOWANCE_BYTES = 600;
/** First line of every injection; `crank-mem stats` finds it in Codex rollouts. */
export const INJECTION_HEADING = "## crank-mem (project memory)";
/** Points at the memory store's read commands; see recallApplies for when it shows. */
export const RECALL_BULLET =
  "- Past work: before you change how an area behaves, debug a failure again, or act on earlier work the user mentions, run `crank-mem search <query>`; open any `#id` shown here or in file history with `crank-mem get <id...>`, and `crank-mem timeline <id>` shows what surrounds one.";
/** Points at the code commands; session start and SubagentStart show it ungated. */
export const CODE_BULLET =
  "- Code: `crank-mem outline <file>` lists a source file's symbols with line ranges, and `crank-mem unfold <file> <symbol|line>` prints one in full. `crank-mem callers|callees <symbol>` and `crank-mem impact <file|symbol>` show what calls what and what a change reaches.";
/**
 * Session start only: the agent that reads it writes each subagent's prompt, and no hook can
 * (ADR 0007). It names no command, so it reads the same with or without the recall bullets.
 */
export const SUBAGENT_BULLET =
  "- Subagents: when you write a subagent's prompt for code exploration or a question about earlier work, name the `crank-mem` commands above that fit its task.";

/**
 * Cerebrum sections read as memory bullets, lowercased. `## Memory` is the
 * canonical heading; the other two are read for the installs that predate it.
 * Legacy headings are read as-is: consolidation edits bullets, never headings.
 */
const MEMORY_HEADINGS = new Set(["memory", "key learnings", "do-not-repeat"]);
const PREFS_HEADING = "project conventions";

const CEREBRUM_HEADER = "## Cerebrum";
const FILE_CEREBRUM_HEADER = "## Cerebrum (.crank/cerebrum.md)";

/** Unsupported source extensions named in the pointer, most indexed files first. */
const SYMBOL_GAPS_NAMED = 3;

/**
 * The `crank-mem anatomy` pointer. With the graph's counts it states how many files the command
 * lists, how many still await a parse and which languages have no symbol ranges, which tell an
 * agent when to fall back to search; without them it drops the count and both clauses.
 */
function graphPointer(graph: GraphCounts | null): string {
  const lists = graph ? `the project's ${graph.files} file(s)` : "the project's files";
  const pending =
    graph && graph.pending > 0
      ? ` (symbols for ${graph.pending} files are still being parsed)`
      : "";
  const named = graph?.gaps.slice(0, SYMBOL_GAPS_NAMED) ?? [];
  const gaps = named.length ? ` (no symbol ranges for ${named.join(", ")} files)` : "";
  return `- \`crank-mem anatomy [<dir>]\` lists ${lists} with descriptions, token sizes and symbol line ranges${pending}${gaps}; use it before slice-reading a large file.`;
}

/** Bytes of the newest digest's next steps worth a section; longer ones are left to `crank-mem get`. */
const NEXT_STEPS_MAX_BYTES = 512;
/** Byte cap on the recent memory section, heading included. */
const RECENT_MEMORY_MAX_BYTES = 1536;
/** Observations read for the recent memory section, before the byte cap. */
const RECENT_MEMORY_ROWS = 50;

function recallBullets(linked: string[]): string[] {
  return linked.length
    ? [RECALL_BULLET, `- Search also covers linked projects: ${linked.join(", ")}.`]
    : [RECALL_BULLET];
}

function instructions(graph: GraphCounts | null, recall: boolean, linked: string[]): string {
  const lead =
    "This project keeps a code graph in `.crank/code.db` and project memory in `.crank/memory.db`.";
  const bullets = [
    graphPointer(graph),
    CODE_BULLET,
    ...(recall ? recallBullets(linked) : []),
    SUBAGENT_BULLET,
    PROOF_AND_ADR_BULLETS,
  ];
  return `${INJECTION_HEADING}\n\n${lead}\n\n${bullets.join("\n")}`;
}

const PROOF_AND_ADR_BULLETS = `- Memory is not proof of current behavior; verify a consequential claim
  against the cited file before relying on it.
- ADR protocol: decisions that are hard to reverse, surprising, AND carry a
  real trade-off get an ADR (\`NNNN-slug.md\`, Pocock style) in the ADR
  directory. Existing ADRs are settled — don't relitigate them.`;

export interface InjectionSources {
  /** The user's preferences and the project's live bullets, as the excerpt lists them. Null: none. */
  bullets: ExcerptLists | null;
  adrFilenames: string[];
  /** What `code.db` holds, for the anatomy pointer. Absent: the pointer carries no count. */
  graph?: GraphCounts | null;
  /** Italic notes near the top, in display order. Absent: none. */
  notes?: string[];
  adrPath: string;
  /** Project root; when set, the excerpt tags cited files that vanished, moved or changed. */
  projectRoot?: string;
  /** The hook run's git budget for those tags. Absent: a fresh `hookBudget()`. */
  git?: GitBudget;
  /** Digests run for this session, so recall applies with no store yet. Absent: false. */
  running?: boolean;
  /** What the memory store offers this session. Absent: no recall section or pointer. */
  recall?: Recall;
}

type Recall = StoreRead<{
  bullets: Bullet[];
  nextSteps: string | null;
  recent: ObservationLine[];
  linked: { name: string; root: string }[];
}>;

/** The recall bullet shows with a readable store, and while digests run with none yet, since they will fill it. */
function recallApplies(running: boolean, status: Recall["status"]): boolean {
  return status === "open" || (running && status === "missing");
}

/** Notes on the health of memory capture for this project, most urgent first. Never throws. */
function captureNotes(gate: DigestGate, status: Recall["status"]): string[] {
  const notes: string[] = [];
  if (gate.stop)
    notes.push(
      `crank-mem digests stopped (${gate.stop.reason}): run \`crank-mem digest resume\` once that is fixed.`,
    );
  if (status === "newer" || status === "older") notes.push(STORE_TEXT[status].note);
  if (gate.stalled) {
    notes.push(
      "crank-mem: a session here has waited over 2 hours for its digest; see `crank-mem stats`.",
    );
  }
  return notes;
}

const SEP = "\n\n";
const bytes = (s: string): number => Buffer.byteLength(s, "utf-8");

/** The excerpt and the counts `crank-mem stats` reports from it. */
export interface Excerpt {
  text: string;
  total: number;
  shown: number;
  prefsTotal: number;
  prefsShown: number;
  /** Bullets left out of the excerpt, as rendered lines, oldest first. */
  hidden: string[];
}

/** One bullet as the excerpt lists it: its rendered line, its text for the index and its id. */
export type ExcerptItem = { id: number; line: string; text: string };
export type ExcerptLists = {
  conventions: ExcerptItem[];
  memory: ExcerptItem[];
  userPrefs: ExcerptItem[];
};

/** How an excerpt words the parts that differ between the store's and the file's reading. */
interface ExcerptFormat {
  header: string;
  /** The index line of a bullet left out. */
  entry(item: ExcerptItem): string;
  /** The heading over the index lines. */
  notShown(hidden: number, total: number): string;
}

function excerptItems(bullets: Bullet[]): ExcerptItem[] {
  return bullets.map((b) => ({ id: b.id, line: renderBullet(b), text: b.text }));
}

/**
 * The injected slice of the bullets: the user's preferences first, then Project Conventions, then
 * the newest MEMORY_RECENT_COUNT memory bullets, whole. Each list arrives oldest first, oldest id
 * first, and prints in that order.
 *
 * User Preferences keep the newest bullets under PREFS_TOKEN_CAP and trim the older ones with no
 * index entry; they count in no `Excerpt` figure.
 *
 * Every convention or memory bullet left out is listed after the excerpt as `- #b<id> <its first
 * INDEX_ENTRY_CHARS characters>`, so an agent can open it with `crank-mem get`; `name` prefixes
 * each id with the project's name, for an excerpt of another project's store.
 *
 * Over either the token cap or `budgetBytes`, the oldest memory index entry
 * goes first while the memory index is over MEMORY_INDEX_ALLOWANCE_BYTES, then
 * the oldest recent memory bullet, which joins the index, then the rest of the
 * memory index, then the convention index entries, then the oldest convention,
 * then the oldest user preference: the newest bullets consolidation added are
 * what the next session most needs, and a user-stated preference outranks
 * anything the agent inferred.
 *
 * `balanced` drops both index lists first, then the oldest bullet of whichever
 * kind takes more bytes, so the SUBAGENT_EXCERPT_BYTES budget still carries a
 * memory bullet when conventions alone would fill it (ADR 0007).
 */
export function excerptOf(
  lists: ExcerptLists,
  budgetBytes: number,
  cited?: CitationCheck,
  balanced = false,
  name = "",
): Excerpt {
  return buildExcerpt(lists, budgetBytes, cited, balanced, {
    header: CEREBRUM_HEADER,
    entry: (item) => `- ${name}#b${item.id} ${cutText(item.text)}`,
    notShown: (hidden, total) =>
      `### Not shown (${hidden} of ${total}; open one: crank-mem get ${name ? `${name}#b<id>` : "<id>"})`,
  });
}

/**
 * `excerptOf` over the text of a `cerebrum.md` and the user's `preferences.md`, for the readers that
 * have not moved to the stores: its bullets carry no id, and its index lines read as the file's
 * bullets did.
 */
export function fileExcerpt(
  md: string,
  budgetBytes: number,
  cited?: CitationCheck,
  balanced = false,
  userPrefsMd?: string | null,
): Excerpt {
  const sections = cerebrumSections(md);
  const items = (lines: string[]): ExcerptItem[] =>
    parseBullets(lines).map((b) => ({ id: 0, line: b, text: b }));
  const lists = {
    conventions: items(sections.prefs),
    memory: items(sections.memory),
    userPrefs: items((userPrefsMd ?? "").split("\n")),
  };
  return buildExcerpt(lists, budgetBytes, cited, balanced, {
    header: FILE_CEREBRUM_HEADER,
    entry: (item) => `- ${cutText(item.text.replace(/^- /, ""))}`,
    notShown: (hidden, total) => `### Not shown (${hidden} of ${total}; grep .crank/cerebrum.md)`,
  });
}

function buildExcerpt(
  lists: ExcerptLists,
  budgetBytes: number,
  cited: CitationCheck | undefined,
  balanced: boolean,
  format: ExcerptFormat,
): Excerpt {
  const userPrefs = [...lists.userPrefs];
  capPrefs(userPrefs, format);
  const prefs = [...lists.conventions];
  const memory = [...lists.memory];
  const total = prefs.length + memory.length;
  const prefsTotal = prefs.length;
  const prefsIndex = capPrefs(prefs, format);
  const memoryIndex = memory
    .splice(0, Math.max(0, memory.length - MEMORY_RECENT_COUNT))
    .map(format.entry);
  if (cited) {
    for (const list of [prefs, memory])
      list.forEach((b, i) => (list[i] = { ...b, line: b.line + citationTags(b.line, cited) }));
  }

  const state: ExcerptState = { userPrefs, prefs, memory, prefsIndex, memoryIndex, total, format };
  let text = renderExcerpt(state);
  while (
    text &&
    (estimateProseTokens(text) > CEREBRUM_INJECT_TOKEN_CAP || bytes(text) > budgetBytes)
  ) {
    shedOne(state, balanced);
    text = renderExcerpt(state);
  }
  // Every cut takes from the front, so the hidden bullets are the oldest.
  return {
    text,
    total,
    shown: prefs.length + memory.length,
    prefsTotal,
    prefsShown: prefs.length,
    hidden: [
      ...lists.conventions.slice(0, prefsTotal - prefs.length),
      ...lists.memory.slice(0, lists.memory.length - memory.length),
    ].map((item) => item.line),
  };
}

/** The excerpt's bullet and index lists; `shedOne` cuts each from the front in place. */
interface ExcerptState {
  userPrefs: ExcerptItem[];
  prefs: ExcerptItem[];
  memory: ExcerptItem[];
  prefsIndex: string[];
  memoryIndex: string[];
  total: number;
  format: ExcerptFormat;
}

/** The lines under the preferences heading and under every memory heading, headings included. */
function cerebrumSections(md: string): { prefs: string[]; memory: string[] } {
  const prefs: string[] = [];
  const memory: string[] = [];
  let bucket: string[] | null = null;
  for (const line of md.split("\n")) {
    if (line.startsWith("## ")) {
      const heading = line.slice(3).trim().toLowerCase();
      bucket = heading === PREFS_HEADING ? prefs : MEMORY_HEADINGS.has(heading) ? memory : null;
    }
    bucket?.push(line);
  }
  return { prefs, memory };
}

const linesOf = (list: ExcerptItem[]): string[] => list.map((item) => item.line);

/** Moves the oldest preferences into index entries until the rest fit PREFS_TOKEN_CAP. */
function capPrefs(prefs: ExcerptItem[], format: ExcerptFormat): string[] {
  const prefsIndex: string[] = [];
  while (prefs.length && estimateProseTokens(linesOf(prefs).join("\n")) > PREFS_TOKEN_CAP) {
    prefsIndex.push(format.entry(prefs.shift()!));
  }
  return prefsIndex;
}

function renderExcerpt(state: ExcerptState): string {
  const { userPrefs, prefs, memory, prefsIndex, memoryIndex, total, format } = state;
  if (
    !userPrefs.length &&
    !prefs.length &&
    !memory.length &&
    !prefsIndex.length &&
    !memoryIndex.length
  )
    return "";
  const parts: string[] = [format.header];
  if (userPrefs.length) parts.push("### User Preferences", ...linesOf(userPrefs));
  if (prefs.length) parts.push("### Project Conventions", ...linesOf(prefs));
  if (memory.length) parts.push("### Memory", ...linesOf(memory));
  const hidden = total - prefs.length - memory.length;
  if (hidden) parts.push(format.notShown(hidden, total));
  parts.push(...prefsIndex, ...memoryIndex);
  return parts.join("\n");
}

function listBytes(list: string[]): number {
  return bytes(list.join("\n"));
}

/** One cut by the drop rule `excerptOf` documents. */
function shedOne(state: ExcerptState, balanced: boolean): void {
  const { userPrefs, prefs, memory, prefsIndex, memoryIndex, format } = state;
  const indexOver =
    balanced || !memory.length || listBytes(memoryIndex) > MEMORY_INDEX_ALLOWANCE_BYTES;
  if (memoryIndex.length && indexOver) memoryIndex.shift();
  else if (balanced && prefsIndex.length) prefsIndex.shift();
  else if (memory.length && !(balanced && listBytes(linesOf(prefs)) > listBytes(linesOf(memory)))) {
    const dropped = memory.shift()!;
    if (!balanced) memoryIndex.push(format.entry(dropped));
  } else if (prefsIndex.length) prefsIndex.shift();
  else if (prefs.length) prefs.shift();
  else userPrefs.shift();
}

/**
 * Tags for a bullet's flagged citations: ` [cited file missing: …]`, one ` [cited file moved: <to>]`
 * per renamed file and ` [cited file modified since this note; check: …]`, empty when nothing is
 * flagged. "Since this note" is a commit after the bullet's anchor, so an uncommitted edit counts
 * too; "check" because the change may not touch what the bullet says.
 */
function citationTags(bullet: string, check: CitationCheck): string {
  const { missing, modified, moved } = check.status(bullet, null);
  return (
    (missing.length ? ` [cited file missing: ${missing.join(", ")}]` : "") +
    moved.map((m) => ` [cited file moved: ${m.to}]`).join("") +
    (modified.length ? ` [cited file modified since this note; check: ${modified.join(", ")}]` : "")
  );
}

/**
 * A bullet's text on one line, cut at a word boundary to INDEX_ENTRY_CHARS, with a code span the
 * cut opened closed again; `…` marks a cut.
 */
function cutText(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= INDEX_ENTRY_CHARS) return flat;
  const space = flat.lastIndexOf(" ", INDEX_ENTRY_CHARS);
  let cut = flat.slice(0, space > 0 ? space : INDEX_ENTRY_CHARS).trimEnd();
  if ((cut.match(/`/g) ?? []).length % 2) cut += "`";
  return `${cut}…`;
}

/** What an injection showed, section by section, for its usage line. */
export interface Shown {
  /** Ids of the recent memory lines, newest first; empty when that section did not fit. */
  recentIds: number[];
  nextSteps: boolean;
  cerebrum: boolean;
  adrs: boolean;
  /** Staleness, drift and capture notes that fit. */
  notes: number;
  recallPointer: boolean;
}

/**
 * Compose the injection under a hard byte cap: an over-budget section is
 * dropped. The ADR list's cost is reserved ahead of the cerebrum excerpt, so
 * the excerpt is trimmed to what remains instead of evicting the ADRs.
 *
 * The instructions are exempt: a budget too small to hold them is a
 * misconfiguration, not a reason to inject a headless fragment, so the result
 * can exceed `budgetBytes` by their fixed size.
 *
 * Returns the text, the excerpt counts that crank-mem stats reports (a null
 * excerpt without a cerebrum), and what each section showed.
 */
export function composeInjection(
  sources: InjectionSources,
  budgetBytes: number,
): { text: string; excerpt: Excerpt | null; shown: Shown } {
  const running = sources.running ?? false;
  const recall = sources.recall;
  const recallPointer = recall ? recallApplies(running, recall.status) : false;
  const links = recall?.status === "open" ? recall.value.linked : [];
  const parts: string[] = [
    instructions(
      sources.graph ?? null,
      recallPointer,
      links.map((p) => p.name),
    ),
  ];
  const shown: Shown = {
    recentIds: [],
    nextSteps: false,
    cerebrum: false,
    adrs: false,
    notes: 0,
    recallPointer,
  };
  let used = bytes(parts[0]!);

  const fit = (section: string): boolean => {
    const cost = bytes(SEP + section);
    if (used + cost > budgetBytes) return false;
    parts.push(section);
    used += cost;
    return true;
  };

  shown.notes = noteSections(sources.notes ?? [], fit);

  if (recall?.status === "open") Object.assign(shown, recallSections(recall, fit));

  const adrSection = adrSectionOf(sources);
  // Reserve only what the ADR list can actually claim. A list too long to fit
  // at all is dropped either way, and holding its bytes back would starve the
  // cerebrum of budget that then goes unspent — losing both sections.
  const adrCost = adrSection ? bytes(SEP + adrSection) : 0;
  const adrReserve = used + adrCost <= budgetBytes ? adrCost : 0;

  let excerpt: Excerpt | null = null;
  if (sources.bullets) {
    excerpt = excerptOf(
      sources.bullets,
      budgetBytes - used - adrReserve - bytes(SEP),
      sources.projectRoot
        ? citationCheck({ root: sources.projectRoot }, sources.git ?? hookBudget(), {
            resolve: () => links,
          })
        : undefined,
    );
    if (excerpt.text) shown.cerebrum = fit(excerpt.text);
  }

  if (adrSection) shown.adrs = fit(adrSection);

  return { text: parts.join(SEP), excerpt, shown };
}

function noteSections(notes: string[], fit: (section: string) => boolean): number {
  let count = 0;
  for (const note of notes) if (note && fit(`_Note: ${note}_`)) count++;
  return count;
}

/** Add the next steps and recent memory sections through `fit`; returns what they showed. */
function recallSections(
  recall: Extract<Recall, { status: "open" }>,
  fit: (section: string) => boolean,
): Pick<Shown, "nextSteps" | "recentIds"> {
  const { nextSteps, recent } = recall.value;
  const shown: Pick<Shown, "nextSteps" | "recentIds"> = { nextSteps: false, recentIds: [] };
  if (nextSteps !== null && bytes(nextSteps) <= NEXT_STEPS_MAX_BYTES) {
    shown.nextSteps = fit(`## Next steps (last digested session)\n${nextSteps}`);
  }
  // Newest first, so the cap drops the oldest whole lines.
  const lines = recent.map((line) => ({ id: line.id, text: formatLine(line) }));
  const section = () =>
    ["## Recent memory (open one: `crank-mem get <id>`)", ...lines.map((l) => l.text)].join("\n");
  while (lines.length && bytes(section()) > RECENT_MEMORY_MAX_BYTES) lines.pop();
  if (lines.length && fit(section())) shown.recentIds = lines.map((l) => l.id);
  return shown;
}

/** The ADR section: the newest ADR_RECENT_COUNT filenames, or null without ADRs. */
function adrSectionOf(sources: InjectionSources): string | null {
  if (!sources.adrFilenames.length) return null;
  return [
    `## ADRs (${sources.adrPath}/ — settled decisions)`,
    ...[...sources.adrFilenames]
      .sort()
      .slice(-ADR_RECENT_COUNT)
      .map((f) => `- ${f}`),
  ].join("\n");
}

/** Load ADR filenames (NNNN-*.md) from the configured directory. */
function listAdrFilenames(projectRoot: string, adrPath: string): string[] {
  try {
    return fs
      .readdirSync(path.join(projectRoot, adrPath))
      .filter((f) => /^\d{4}-.*\.md$/.test(f))
      .sort();
  } catch {
    return [];
  }
}

/** Excerpt budget per spawn: a quarter of the session injection, paid per subagent. */
const SUBAGENT_EXCERPT_BYTES = 2048;
const SUBAGENT_EXCERPT_LABEL =
  "- Excerpt of `.crank/cerebrum.md`, this project's memory; grep it for more. Memory is not proof: verify a claim against the cited file before relying on it.";

type SubagentStartUsage = Extract<UsageEvent, { channel: "subagent-start" }>;

/**
 * The SubagentStart injection. Read-only, with no index refresh: a compact
 * cerebrum excerpt, CODE_BULLET with no gate, so a project root always yields
 * an injection, plus the recall pointer where recallApplies. Returns the text
 * and the usage event; the caller records the event.
 */
export function subagentInjection(
  root: string,
  crankDir: string,
  config: CrankConfig,
  opts: { agentType: string | null },
): { text: string; usage: SubagentStartUsage } {
  const running = digestGate(config, false, root).running;
  const recall = recallApplies(running, storeStatus(root));

  const md = readCerebrum(crankDir);
  const excerpt = md
    ? fileExcerpt(
        md,
        SUBAGENT_EXCERPT_BYTES,
        citationCheck({ root }, hookBudget()),
        true,
        readUserPreferences(),
      ).text
    : "";

  const lines = [INJECTION_HEADING];
  if (excerpt) lines.push(SUBAGENT_EXCERPT_LABEL);
  lines.push(CODE_BULLET);
  if (recall) lines.push(RECALL_BULLET);
  if (excerpt) lines.push("", excerpt);
  return {
    text: lines.join("\n"),
    usage: {
      channel: "subagent-start",
      agentType: opts.agentType,
      excerptBytes: bytes(excerpt),
      recallPointer: recall,
    },
  };
}

/** The one read of cerebrum.md; any read error reads as absent. */
export function readCerebrum(crankDir: string): string | null {
  try {
    return fs.readFileSync(path.join(crankDir, CEREBRUM_FILE), "utf-8");
  } catch {
    return null;
  }
}

/** The one read of the user's preferences.md; a missing or unreadable file reads as absent. */
function readUserPreferences(): string | null {
  try {
    return fs.readFileSync(preferencesFile(), "utf-8");
  } catch {
    return null;
  }
}

/** The user's live preferences from `preferences.db`; a store that does not open holds none. */
function storedPreferences(): Bullet[] {
  const read = readPreferencesSync((p) => p.liveBullets());
  return read.status === "open" ? read.value : [];
}

/** The excerpt's lists from the project's live bullets (none unless its store opened) and the user's; null when all are empty. */
function excerptLists(recall: Recall, preferences: Bullet[]): ExcerptLists | null {
  const bullets = recall.status === "open" ? recall.value.bullets : [];
  const lists = {
    conventions: excerptItems(bullets.filter((b) => b.kind === "project_convention")),
    memory: excerptItems(bullets.filter((b) => b.kind === "memory")),
    userPrefs: excerptItems(preferences),
  };
  return lists.conventions.length || lists.memory.length || lists.userPrefs.length ? lists : null;
}

type SessionStartUsage = Extract<UsageEvent, { channel: "session-start" }>;

/**
 * The SessionStart injection, for a Codex session when `opts.codex` is set.
 * Gathers every source and adds the drift and capture notes; the caller
 * passes the staleness note. Returns the text, the excerpt `crank-mem stats`
 * reports and the usage event; the caller records the event.
 */
export function sessionStartInjection(
  root: string,
  _crankDir: string,
  config: CrankConfig,
  opts: { codex: boolean; source: string | null; stalenessNote: string | null },
): { text: string; excerpt: Excerpt | null; usage: SessionStartUsage } {
  const gate = digestGate(config, opts.codex, root);
  const recall = readRecall(root, gate);
  const graph = readGraph(root);
  const drift = driftNote(config);
  const notes = [opts.stalenessNote, drift, ...captureNotes(gate, recall.status)].filter(
    (note) => note !== null,
  );
  const sources = {
    git: hookBudget(),
    bullets: excerptLists(recall, storedPreferences()),
    adrFilenames: listAdrFilenames(root, config.adr_path),
    graph,
    adrPath: config.adr_path,
    projectRoot: root,
    recall,
    running: gate.running,
    notes,
  } satisfies InjectionSources;
  const { text, excerpt, shown } = composeInjection(sources, config.injection_budget_bytes);
  debugEvent("injected", {
    source: opts.source,
    fileCount: graph?.files ?? null,
    injectionTokens: estimateProseTokens(text),
    // Bytes bind, not tokens: see injection_budget_bytes in config.ts.
    injectionBytes: bytes(text),
    budgetBytes: config.injection_budget_bytes,
    hasCerebrum: sources.bullets !== null,
    drift: drift !== null,
    adrCount: sources.adrFilenames.length,
    stale: opts.stalenessNote !== null,
  });
  return {
    text,
    excerpt,
    usage: {
      channel: "session-start",
      source: opts.source,
      ids: shown.recentIds,
      nextSteps: shown.nextSteps,
      cerebrum: shown.cerebrum,
      adrs: shown.adrs,
      cerebrumBullets:
        excerpt && excerpt.total > 0 ? { shown: excerpt.shown, total: excerpt.total } : null,
      bytes: bytes(text),
      budget: config.injection_budget_bytes,
      notes: shown.notes,
      recallPointer: shown.recallPointer,
    },
  };
}

function readRecall(root: string, gate: DigestGate): Recall {
  return readStoreSync(root, (memory) => ({
    bullets: memory.liveBullets(),
    nextSteps: gate.running && gate.drained ? memory.latestNextSteps() : null,
    recent: memory.recent(RECENT_MEMORY_ROWS),
    linked: linkedProjects(memory),
  }));
}

/** The graph's counts, or null when `code.db` does not open. */
function readGraph(root: string): GraphCounts | null {
  return readCodeDb(root, (db) => (db ? graphCounts(db) : null));
}
