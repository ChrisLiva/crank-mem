import type * as sqlite from "node:sqlite";
import type { Bullet } from "./bullet-store.ts";
import { renderBullet } from "./bullets.ts";
import { fileCitations } from "./citations.ts";
import { findSymbols, symbolSets } from "./code-graph.ts";
import { formatLine, type MemoryReader } from "./memory.ts";
import { contentTerms } from "./memory-search.ts";
import { namedFiles, relatedFiles } from "./related-files.ts";
import type { ObservationLine } from "./wire.ts";

// What each proactive push shows, chosen from a project's store and code graph. The hooks that
// push and `scripts/push-replay.ts`, which replays past sessions, call the same functions, so the
// replay measures the code that ships. `beforeMs` is null in a hook; the replay passes the
// trigger's time so no row written later reaches a push.

/** The pushes a replay compares, each named for its trigger. */
export const PUSH_KINDS = [
  "failure",
  "edit-memory",
  "brief",
  "cochange",
  "prompt",
  "grep-memory",
  "bullet",
] as const;
export type PushKind = (typeof PUSH_KINDS)[number];

/** A push: the observations it shows (none for `cochange`), the files it names, and its text. */
export type Picked = { ids: number[]; files: string[]; text: string };

/** A symbol as a push names it: its file, its qualified name and its bare name. */
export type SymbolRef = { path: string; qualified: string; name: string };

const MAX_LINES = 3;
const MAX_BULLETS = 3;
const MAX_BYTES = 1024;
/** How many candidate rows a push reads before it drops seen and late ones. */
const READ_DEPTH = 20;
const MAX_FAILURE_FILES = 5;
const MAX_BRIEF_FILES = 4;
const BRIEF_LINES_PER_FILE = 2;
/** Prose files a prompt names, such as CLAUDE.md, hold history on every topic, which misled the judge on unrelated tasks. */
const PROSE_FILE = /\.(md|mdx|txt)$/i;
const MAX_PARTNERS = 3;
/** A prompt needs this many content terms before its search can say anything about it. */
const MIN_PROMPT_TERMS = 3;
const MAX_WORKING_SET = 10;
const MAX_NEIGHBOURHOOD = 20;
/** A name of 4 or more characters with an uppercase letter, digit or underscore after its first. */
const IDENTIFIER_SHAPED = /^[A-Za-z_](?=[A-Za-z0-9_]*[A-Z0-9_])[A-Za-z0-9_]{3,}$/;
const GET_HINT = "(open one: `crank-mem get <id>`)";

/** A test, type-check, lint or build command, the runs whose failure a push answers. */
const CHECK_COMMAND =
  /\b(bun (run )?test|bun run (typecheck|lint\S*|build)|npm (run )?(test|build|lint)|pnpm (run )?(test|build|lint)|yarn (test|build|lint)|vitest|jest|pytest|go (test|vet|build)|cargo (test|build|check|clippy)|tsc|mypy|ruff|eslint|make( \w+)?)\b/;
/** Output text that reports a failed check even when the command exited 0, such as a run piped through `tail`. */
const FAILURE_MARK =
  /\(fail\)|\bFAIL\b|\berror TS\d+|\bTraceback\b|\bpanic:|\b[1-9]\d* (fail|failed|failures?|errors?)\b|AssertionError|\berror\[E\d+\]/;
/** A path with at least one directory in check output, optionally followed by `:line`. */
const OUTPUT_PATH =
  /(?:^|[\s("'`[])(\/?(?:[\w@.-]+\/)+[\w@.-]+\.[A-Za-z0-9]{1,6})(?=[:\s)"'`\]]|$)/gm;

const lineBefore = (beforeMs: number | null) =>
  beforeMs === null ? null : { createdAtMs: beforeMs, id: 0 };

const before = (beforeMs: number | null) => (line: ObservationLine) =>
  beforeMs === null || line.createdAtMs < beforeMs;

/** `lines` without repeats or `shown` ids, at most MAX_LINES. */
function fresh(lines: ObservationLine[], shown: ReadonlySet<number>): ObservationLine[] {
  const out: ObservationLine[] = [];
  for (const line of lines) {
    if (shown.has(line.id) || out.some((l) => l.id === line.id)) continue;
    out.push(line);
    if (out.length === MAX_LINES) break;
  }
  return out;
}

/** The lines kept from the start until the text would pass MAX_BYTES. */
function fit(head: string, body: string[]): string {
  let text = head;
  for (const line of body) {
    const next = `${text}\n${line}`;
    if (Buffer.byteLength(next) > MAX_BYTES) break;
    text = next;
  }
  return text;
}

function linesPick(head: string, lines: ObservationLine[], files: string[]): Picked | null {
  if (lines.length === 0) return null;
  return { ids: lines.map((l) => l.id), files, text: fit(head, lines.map(formatLine)) };
}

/** Whether a Bash run is a check that failed: a check command that exited non-zero or printed a failure. */
export function isFailedCheck(command: string, output: string, exitedNonZero: boolean): boolean {
  if (!CHECK_COMMAND.test(command)) return false;
  return exitedNonZero || FAILURE_MARK.test(output);
}

/** The distinct paths with a directory that check output names, in order; callers keep the indexed ones. */
export function outputPaths(output: string): string[] {
  const found = new Set<string>();
  for (const m of output.matchAll(OUTPUT_PATH)) found.add(m[1]!);
  return [...found];
}

/** Bugfixes first, then the rest, each newest first: a failure is most often an old bug come back. */
const bugfixesFirst = (a: ObservationLine, b: ObservationLine) =>
  Number(b.type === "bugfix") - Number(a.type === "bugfix");

/** Option 1: the stored lines on the indexed files a failed check names. */
export function failurePush(
  m: MemoryReader,
  files: string[],
  shown: ReadonlySet<number>,
  beforeMs: number | null,
): Picked | null {
  const named = files.slice(0, MAX_FAILURE_FILES);
  if (named.length === 0) return null;
  const lines = m
    .list({
      limit: READ_DEPTH,
      type: null,
      files: named,
      stale: false,
      before: lineBefore(beforeMs),
    })
    .sort(bugfixesFirst);
  return linesPick(
    `Earlier work on the files this failure names ${GET_HINT}:`,
    fresh(lines, shown),
    named,
  );
}

/** The lines on `symbols`: those anchored to one, then those on its file whose text names it. */
function symbolLines(
  m: MemoryReader,
  symbols: SymbolRef[],
  beforeMs: number | null,
): ObservationLine[] {
  const anchored = m.symbolHistory(symbols, READ_DEPTH, beforeMs);
  const named = symbols
    .filter((s) => IDENTIFIER_SHAPED.test(s.name))
    .flatMap((s) =>
      m
        .search({
          text: s.name,
          vector: null,
          limit: READ_DEPTH,
          type: null,
          sinceMs: null,
          files: [s.path],
          stale: false,
          related: { seeds: [], neighbours: [] },
        })
        .map((hit) => hit.line),
    )
    .filter(before(beforeMs));
  return [...anchored, ...named];
}

/** Options 2 and 7: the stored lines on the symbols an edit touches or a grep names. */
export function symbolPush(
  m: MemoryReader,
  symbols: SymbolRef[],
  shown: ReadonlySet<number>,
  beforeMs: number | null,
): Picked | null {
  if (symbols.length === 0) return null;
  const names = symbols.map((s) => s.qualified).join(", ");
  return linesPick(
    `Earlier work on ${names} ${GET_HINT}:`,
    fresh(symbolLines(m, symbols, beforeMs), shown),
    [...new Set(symbols.map((s) => s.path))],
  );
}

/** The function, method or class a grep's name points at, when it names exactly one; null otherwise. */
export function grepSymbol(db: sqlite.DatabaseSync, name: string): SymbolRef | null {
  const sets = symbolSets(findSymbols(db, name)).filter((set) =>
    set.some((row) => row.kind === "fn" || row.kind === "method" || row.kind === "class"),
  );
  if (sets.length !== 1) return null;
  const row = sets[0]![0]!;
  return { path: row.path, qualified: row.qualified, name: row.name };
}

/** Option 4: the history of the files and symbols a subagent's task names, for its first tool call. */
export function briefPush(
  m: MemoryReader,
  db: sqlite.DatabaseSync,
  prompt: string,
  beforeMs: number | null,
): Picked | null {
  const seeds = namedFiles(db, prompt)
    .filter((f) => !PROSE_FILE.test(f))
    .slice(0, MAX_BRIEF_FILES);
  const sections: string[] = [];
  const ids: number[] = [];
  for (const seed of seeds) {
    const lines = m
      .list({
        limit: READ_DEPTH,
        type: null,
        files: [seed],
        stale: false,
        before: lineBefore(beforeMs),
      })
      .filter((l) => !ids.includes(l.id))
      .slice(0, BRIEF_LINES_PER_FILE);
    if (lines.length === 0) continue;
    ids.push(...lines.map((l) => l.id));
    sections.push(`${seed}:`, ...lines.map((l) => `  ${formatLine(l)}`));
  }
  if (ids.length === 0) return null;
  return {
    ids,
    files: seeds,
    text: fit(`Project memory on the files this task names ${GET_HINT}:`, sections),
  };
}

/** The files a brief's observations link beyond the files it names: where it could lead the subagent. */
export function briefLeads(m: MemoryReader, picked: Picked): string[] {
  const named = new Set(picked.files);
  const linked = m.get(picked.ids).flatMap((o) => [...o.filesRead, ...o.filesModified]);
  return [...new Set(linked)].filter((f) => !named.has(f));
}

/** Option 5: `rel`'s co-change partners (`code-graph.ts` → `changesWith`) that this session has not touched. */
export function cochangePush(
  partners: { path: string; shared: number }[],
  rel: string,
  touched: ReadonlySet<string>,
): Picked | null {
  const fresh = partners.filter((p) => !touched.has(p.path)).slice(0, MAX_PARTNERS);
  if (fresh.length === 0) return null;
  return {
    ids: [],
    files: fresh.map((p) => p.path),
    text: fit(
      `Files that changed with ${rel} in recent commits and are not open in this session:`,
      fresh.map((p) => `- ${p.path} (${p.shared} shared commits)`),
    ),
  };
}

/** Option 6: the stored lines near the session's working set that match the user's message. */
export function promptPush(
  m: MemoryReader,
  db: sqlite.DatabaseSync,
  prompt: string,
  workingSet: string[],
  shown: ReadonlySet<number>,
  beforeMs: number | null,
): Picked | null {
  if (contentTerms(prompt).length < MIN_PROMPT_TERMS) return null;
  const recent = workingSet.slice(-MAX_WORKING_SET);
  if (recent.length === 0) return null;
  const near = relatedFiles(db, recent.join(" ")).neighbours.map((n) => n.path);
  const files = [...new Set([...recent, ...near])].slice(0, MAX_NEIGHBOURHOOD);
  const lines = m
    .search({
      text: prompt,
      vector: null,
      limit: READ_DEPTH,
      type: null,
      sinceMs: null,
      files,
      stale: false,
      related: { seeds: [], neighbours: [] },
    })
    .map((hit) => hit.line)
    .filter(before(beforeMs));
  return linesPick(
    `Earlier work near the files of this session that matches this message ${GET_HINT}:`,
    fresh(lines, shown),
    recent,
  );
}

/**
 * Option 7: the bullets of `bullets` that cite `rel` by its exact path and are not in `shown`,
 * newest first, at most MAX_BULLETS in MAX_BYTES. `files` holds the other files they cite;
 * `bullets` holds their ids, which no observation id may share, so `ids` stays empty.
 */
export function bulletPush(
  bullets: Bullet[],
  rel: string,
  shown: ReadonlySet<number>,
): (Picked & { bullets: number[] }) | null {
  const candidates = bullets
    .filter((b) => !shown.has(b.id) && fileCitations(b.text).includes(rel))
    .sort((a, b) => b.createdAtMs - a.createdAtMs || b.id - a.id)
    .slice(0, MAX_BULLETS);
  const head = `Cerebrum bullets citing ${rel} (open one: \`crank-mem get #b<id>\`):`;
  const text = fit(
    head,
    candidates.map((b) => renderBullet(b).replace(/^- /, `- #b${b.id} `)),
  );
  const kept = candidates.slice(0, text.split("\n").length - 1);
  if (kept.length === 0) return null;
  const files = [...new Set(kept.flatMap((b) => fileCitations(b.text)))].filter((f) => f !== rel);
  return { ids: [], files, text, bullets: kept.map((b) => b.id) };
}
