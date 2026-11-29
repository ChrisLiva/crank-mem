import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type * as sqlite from "node:sqlite";
import { readCodeDb, parseable } from "./lib/code-db.ts";
import {
  callersOf,
  isIndexedFile,
  parsedAt,
  symbolsInFile,
  TOP_LEVEL,
  type Site,
  type SymbolRow,
} from "./lib/code-graph.ts";
import {
  readStdin,
  parsePayload,
  projectContext,
  emitAdditionalContext,
  runAdvisoryHook,
  ownedPath,
  type HookPayload,
} from "./lib/hook-io.ts";
import { byCodeUnit, TEST_PATH } from "./lib/indexable.ts";
import { ownerOf } from "./lib/owner.ts";
import { transcriptStem } from "./lib/spool.ts";
import { agentOf, markSeen, readSeen, seenFile } from "./lib/user-state.ts";
import { hookActor, recordUsage, type EditPushSymbol } from "./lib/usage.ts";

// PreToolUse hook on Claude's Edit (and, still silent, Write and Codex's apply_patch; ADR 0019).
// An Edit inside a function, method or class shows its callers and covering tests once per
// symbol per agent per session, from the code graph of the project that owns the file. Half the
// symbols stay silent by session, so the usage lines can compare the two arms. Advisory-only:
// every path exits 0.

const CALLER_ROWS = 5;
const TEST_ROWS = 5;
const MAX_SYMBOLS = 3;
const MAX_BYTES = 1024;
/** How long the hook waits on a writer of the owner's code.db before it stays silent. */
const GRAPH_WAIT_MS = 200;
const SYMBOL_KINDS = new Set(["fn", "method", "class"]);
const SEP = "\n\n";

type Edit = { rel: string; abs: string; old: string; all: boolean; stem: string; session: string };

/** One line of a symbol's text, with the file it names when it is a row. */
type Line = { text: string; file?: string; heading?: boolean };

/** A symbol the edit touches: what the usage line records, its seen mark and the text to show. */
type Planned = EditPushSymbol & { key: string; text: string | null };

/** What the graph read decides: a file-level skip or the touched symbols; the hook acts on it outside the read. */
type Plan = { skip: string | null; symbols: Planned[] };

const skipped = (skip: string): Plan => ({ skip, symbols: [] });

/** The lines `old` occupies at its first occurrence, or at every occurrence with `all`. */
function touchedLines(text: string, old: string, all: boolean): number[] {
  const lines: number[] = [];
  const height = old.replace(/\n$/, "").split("\n").length - 1;
  for (let at = text.indexOf(old); at !== -1; at = all ? text.indexOf(old, at + old.length) : -1) {
    const first = text.slice(0, at).split("\n").length;
    for (let line = first; line <= first + height; line++) lines.push(line);
  }
  return lines;
}

/** The deepest function, method or class on each line, each once, in file order. */
function touchedSymbols(rows: SymbolRow[], lines: number[]): SymbolRow[] {
  const kept = rows.filter((row) => SYMBOL_KINDS.has(row.kind));
  const hit = new Set<number>();
  for (const line of lines) {
    const deepest = kept.findLast((row) => row.start <= line && line <= row.end);
    if (deepest) hit.add(deepest.id);
  }
  return kept.filter((row) => hit.has(row.id));
}

/** The files of `sites`, most calls first then by path, each with its sites in line order. */
function groupByFile(sites: Site[]): { path: string; sites: Site[] }[] {
  const byPath = new Map<string, Site[]>();
  for (const site of sites) byPath.set(site.path, [...(byPath.get(site.path) ?? []), site]);
  return [...byPath]
    .map(([file, own]) => ({ path: file, sites: own.sort((a, b) => a.line - b.line) }))
    .sort((a, b) => b.sites.length - a.sites.length || byCodeUnit(a.path, b.path));
}

const calls = (n: number) => `${n} ${n === 1 ? "call" : "calls"}`;

function callerLines(row: SymbolRow, groups: { sites: Site[] }[]): Line[] {
  const sites = groups.flatMap((g) => g.sites);
  if (sites.length === 0) return [];
  const rows = sites.slice(0, CALLER_ROWS).map((site) => ({
    text: `- ${site.path}:${site.line} ${site.caller?.qualified ?? TOP_LEVEL}`,
    file: site.path,
  }));
  const more = sites.length - rows.length;
  const tail =
    more > 0 ? [{ text: `+${more} more calls (crank-mem callers ${row.qualified})` }] : [];
  return [{ text: "Callers:", heading: true }, ...rows, ...tail];
}

function testLines(groups: { path: string; sites: Site[] }[]): Line[] {
  if (groups.length === 0) return [];
  const rows = groups
    .slice(0, TEST_ROWS)
    .map((g) => ({ text: `- ${g.path} (${calls(g.sites.length)})`, file: g.path }));
  const more = groups.length - rows.length;
  const tail = more > 0 ? [{ text: `+${more} more files` }] : [];
  return [{ text: "Tests:", heading: true }, ...rows, ...tail];
}

/** The lines cut from the end until they fit MAX_BYTES, with a section heading left bare cut too. */
function fit(lines: Line[]): Line[] {
  const kept = [...lines];
  const size = () => Buffer.byteLength(kept.map((l) => l.text).join("\n"));
  while (kept.length > 1 && (size() > MAX_BYTES || kept[kept.length - 1]!.heading)) kept.pop();
  return kept;
}

/** A symbol's text and the distinct files it names, or null when no other file calls it. */
function pushOf(
  db: sqlite.DatabaseSync,
  row: SymbolRow,
  rel: string,
): { text: string; files: string[] } | null {
  const sites = callersOf(db, [row]).resolved.filter((site) => site.path !== rel);
  const tests = sites.filter((site) => TEST_PATH.test(site.path));
  const others = sites.filter((site) => !TEST_PATH.test(site.path));
  if (sites.length === 0) return null;
  const callerGroups = groupByFile(others);
  const testGroups = groupByFile(tests);
  const header =
    `Editing ${row.qualified} (${rel}): ${others.length} calls in ${callerGroups.length} other files, ` +
    `${tests.length} in ${testGroups.length} test files.`;
  const lines = fit([
    { text: header },
    ...callerLines(row, callerGroups),
    ...testLines(testGroups),
  ]);
  const files = lines.flatMap((l) => (l.file === undefined ? [] : [l.file]));
  return { text: lines.map((l) => l.text).join("\n"), files: [...new Set(files)] };
}

/** 0 shows the text and 1 withholds it, fixed per session and symbol. */
function armOf(session: string, rel: string, qualified: string): "shown" | "silent" {
  const digest = createHash("sha256").update(`${session}\0${rel}#${qualified}`).digest();
  return (digest[0]! & 1) === 0 ? "shown" : "silent";
}

/** Each touched symbol's decision; the first MAX_SYMBOLS with something to show take an arm, the rest are over the cap. */
function planSymbols(
  db: sqlite.DatabaseSync,
  edit: Edit,
  rows: SymbolRow[],
  seen: string[],
): Planned[] {
  let reached = 0;
  return rows.map((row) => {
    const key = `edit:${edit.abs}#${row.qualified}`;
    const none = { name: row.qualified, arm: null, files: [], key, text: null };
    if (seen.includes(key)) return { ...none, skip: "seen" };
    const push = pushOf(db, row, edit.rel);
    if (push === null) return { ...none, skip: "no-callers" };
    if (++reached > MAX_SYMBOLS) return { ...none, skip: "over-cap" };
    const arm = armOf(edit.session, edit.rel, row.qualified);
    return {
      ...none,
      arm,
      files: push.files,
      skip: null,
      text: arm === "shown" ? push.text : null,
    };
  });
}

/** Reads the file only once its parse stamp matches, so a big or changed file costs no read. */
function planEdit(db: sqlite.DatabaseSync, edit: Edit, seen: string[]): Plan | null {
  if (!isIndexedFile(db, edit.rel)) return null;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(edit.abs);
  } catch {
    return null;
  }
  if (!parseable(edit.rel, stat.size)) return skipped("unparseable");
  if (!parsedAt(db, edit.rel, stat)) return skipped("behind-parse");
  let text: string;
  try {
    text = fs.readFileSync(edit.abs, "utf-8");
  } catch {
    return null;
  }
  if (edit.old === "" || !text.includes(edit.old)) return skipped("no-old-text");
  const rows = touchedSymbols(symbolsInFile(db, edit.rel), touchedLines(text, edit.old, edit.all));
  if (rows.length === 0) return skipped("outside-symbol");
  return { skip: null, symbols: planSymbols(db, edit, rows, seen) };
}

/** The Edit a payload makes, placed under the project that owns its file; null for anything else. */
function editOf(payload: HookPayload, cwd: string): (Edit & { root: string }) | null {
  const { file_path, old_string, replace_all } = payload.tool_input ?? {};
  if (payload.tool_name !== "Edit" || typeof file_path !== "string") return null;
  const owner = ownerOf(path.resolve(cwd, file_path));
  const owned = ownedPath(owner);
  if (owner.kind === "unowned" || owned === null) return null;
  const session = hookActor(payload).session;
  const stem =
    transcriptStem(payload.transcript_path) ??
    (session !== null && /^[\w.-]+$/.test(session) ? session : null);
  if (stem === null) return null;
  const tree = owner.kind === "worktree" ? owner.top : owner.root;
  return {
    root: owner.root,
    rel: owned.rel,
    abs: path.join(tree, owned.rel),
    old: typeof old_string === "string" ? old_string : "",
    all: replace_all === true,
    stem,
    session: session ?? stem,
  };
}

async function main(): Promise<void> {
  const payload = parsePayload(await readStdin());
  if (!payload) return;
  const ctx = projectContext(payload);
  if (!ctx) return;
  const edit = editOf(payload, ctx.cwd);
  if (!edit) return;

  const marks = seenFile(edit.stem, agentOf(payload));
  const seen = readSeen(marks);
  const plan = readCodeDb(edit.root, (db) => (db ? planEdit(db, edit, seen) : null), GRAPH_WAIT_MS);
  if (plan === null) return;

  const marked = plan.symbols.filter((s) => s.arm !== null).map((s) => s.key);
  if (marked.length > 0) markSeen(marks, marked);
  const shown = plan.symbols.flatMap((s) => (s.text === null ? [] : [s.text]));
  if (shown.length > 0) emitAdditionalContext("PreToolUse", shown.join(SEP));
  recordUsage(edit.root, hookActor(payload), {
    channel: "edit-push",
    path: edit.rel,
    skip: plan.skip,
    symbols: plan.symbols.map(({ name, arm, files, skip }) => ({ name, arm, files, skip })),
  });
}

await runAdvisoryHook("pre-edit", main);
