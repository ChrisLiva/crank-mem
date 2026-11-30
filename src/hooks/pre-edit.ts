import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type * as sqlite from "node:sqlite";
import { parseApplyPatch } from "./lib/apply-patch.ts";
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
import { consumersOf, LINKED_WAIT_MS, type Consumer } from "./lib/contracts.ts";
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
import { safeStem, transcriptStem } from "./lib/spool.ts";
import { agentOf, markSeen, readSeen, seenFile } from "./lib/user-state.ts";
import { hookActor, recordUsage, type EditPushSymbol, type UsageEvent } from "./lib/usage.ts";

// PreToolUse hook on Claude's Edit and Write and Codex's apply_patch (ADR 0019). A change inside
// a function, method or class shows its callers and covering tests once per symbol per agent
// per session, from the code graph of the project that owns the file. A Write names the symbols
// whose text it changes, a patch the symbols its hunks cover, and a new file stays silent. Half the
// symbols stay silent by session, so the usage lines can compare the two arms. Advisory-only:
// every path exits 0.

const CALLER_ROWS = 5;
const TEST_ROWS = 5;
const CONSUMER_ROWS = 5;
const MAX_SYMBOLS = 3;
const MAX_BYTES = 1024;
/** How long the hook waits on a writer of the owner's code.db before it stays silent. */
const GRAPH_WAIT_MS = 200;
const SYMBOL_KINDS = new Set(["fn", "method", "class"]);
const SEP = "\n\n";

/** The symbols a change to a file's text touches among `rows`, or the reason it names none. */
type Touch = (text: string, rows: SymbolRow[]) => SymbolRow[] | string;

type Edit = {
  root: string;
  rel: string;
  abs: string;
  /** The file in the checkout `code.db` describes; equals `abs` outside a linked worktree checkout. */
  main: string;
  stem: string;
  session: string;
  touch: Touch;
};

/** One line of a symbol's text, with the file it names when it is a row. */
type Line = { text: string; file?: string; heading?: boolean };

/** A symbol the edit touches: what the usage line records, its seen mark and the text to show. */
type Planned = EditPushSymbol & { key: string; text: string | null };

/** What the graph read decides: a file-level skip or the touched symbols; the hook acts on it outside the read. */
type Plan = { skip: string | null; symbols: Planned[] };

const skipped = (skip: string): Plan => ({ skip, symbols: [] });

/** The first line of each occurrence of `old` from offset `from` (only the first without `all`), and where the last one ends. */
function occurrences(
  text: string,
  old: string,
  all: boolean,
  from: number,
): { lines: number[]; end: number } {
  const lines: number[] = [];
  let line = 1;
  let counted = 0;
  let end = from;
  for (
    let at = text.indexOf(old, from);
    at !== -1;
    at = all ? text.indexOf(old, at + old.length) : -1
  ) {
    for (
      let nl = text.indexOf("\n", counted);
      nl !== -1 && nl < at;
      nl = text.indexOf("\n", nl + 1)
    ) {
      line++;
    }
    counted = at;
    lines.push(line);
    end = at + old.length;
  }
  return { lines, end };
}

/** The deepest of `rows` on each line, each once, in file order. */
function touchedSymbols(rows: SymbolRow[], lines: number[]): SymbolRow[] {
  const hit = new Set<number>();
  for (const line of lines) {
    const deepest = rows.findLast((row) => row.start <= line && line <= row.end);
    if (deepest) hit.add(deepest.id);
  }
  return rows.filter((row) => hit.has(row.id));
}

/** An old-text block and the offsets of the lines it changes; null changes every line. */
type Block = { text: string; changed: number[] | null };

const crlf = (text: string) => text.replaceAll("\r\n", "\n");

/** Each block is found after the one before it, as a patch applies its hunks in order. */
const touchBlocks =
  (blocks: Block[], all: boolean): Touch =>
  (text, rows) => {
    if (blocks.length === 0) return "no-old-text";
    const doc = crlf(text);
    const lines: number[] = [];
    let from = 0;
    for (const block of blocks) {
      const old = crlf(block.text);
      const found = old === "" ? null : occurrences(doc, old, all, from);
      if (found === null || found.lines.length === 0) return "no-old-text";
      from = found.end;
      const height = old.replace(/\n$/, "").split("\n").length;
      const offsets = block.changed ?? [...Array(height).keys()];
      for (const first of found.lines) for (const offset of offsets) lines.push(first + offset);
    }
    return touchedSymbols(rows, lines);
  };

const encloses = (outer: SymbolRow, inner: SymbolRow): boolean =>
  inner.start >= outer.start &&
  inner.end <= outer.end &&
  (inner.start !== outer.start || inner.end !== outer.end);

/** The symbols whose current text `content` does not hold verbatim, leaving out one with a touched descendant. */
const touchWrite =
  (content: string): Touch =>
  (text, rows) => {
    const lines = text.split("\n");
    const changed = rows.filter(
      (row) => !content.includes(lines.slice(row.start - 1, row.end).join("\n")),
    );
    return changed.filter((row) => !changed.some((other) => encloses(row, other)));
  };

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

function consumerLines(consumers: Consumer[]): Line[] {
  if (consumers.length === 0) return [];
  // A linked project's row names no file: that project's own store records reads of its files.
  const rows = consumers.slice(0, CONSUMER_ROWS).map((c): Line => {
    const where = `${c.path}:${c.line} ${c.name ?? TOP_LEVEL}`;
    return c.project === null
      ? { text: `- ${where}`, file: c.path }
      : { text: `- ${c.project}: ${where}` };
  });
  const more = consumers.length - rows.length;
  const tail = more > 0 ? [{ text: `+${more} more consumers` }] : [];
  return [{ text: "Consumers:", heading: true }, ...rows, ...tail];
}

/** The lines cut from the end until they fit MAX_BYTES, with a section heading left bare cut too. */
function fit(lines: Line[]): Line[] {
  const kept = [...lines];
  const size = () => Buffer.byteLength(kept.map((l) => l.text).join("\n"));
  while (kept.length > 1 && (size() > MAX_BYTES || kept[kept.length - 1]!.heading)) kept.pop();
  return kept;
}

/** A symbol's text and the distinct files it names, or null when no other file calls it and no line consumes it. */
function pushOf(
  db: sqlite.DatabaseSync,
  root: string,
  row: SymbolRow,
  rel: string,
): { text: string; files: string[] } | null {
  const sites = callersOf(db, [row]).resolved.filter((site) => site.path !== rel);
  const tests = sites.filter((site) => TEST_PATH.test(site.path));
  const others = sites.filter((site) => !TEST_PATH.test(site.path));
  const { consumers } = consumersOf(db, root, row, LINKED_WAIT_MS);
  if (sites.length === 0 && consumers.length === 0) return null;
  const callerGroups = groupByFile(others);
  const testGroups = groupByFile(tests);
  const header =
    `Editing ${row.qualified} (${rel}): ${others.length} calls in ${callerGroups.length} other files, ` +
    `${tests.length} in ${testGroups.length} test files.`;
  const lines = fit([
    { text: header },
    ...callerLines(row, callerGroups),
    ...testLines(testGroups),
    ...consumerLines(consumers),
  ]);
  const files = lines.flatMap((l) => (l.file === undefined ? [] : [l.file]));
  return { text: lines.map((l) => l.text).join("\n"), files: [...new Set(files)] };
}

/** 0 shows the text and 1 withholds it, fixed per session and symbol. */
function armOf(session: string, rel: string, qualified: string): "shown" | "silent" {
  const digest = createHash("sha256").update(`${session}\0${rel}#${qualified}`).digest();
  return (digest[0]! & 1) === 0 ? "shown" : "silent";
}

/** Each touched symbol's decision; the first `room` with something to show take an arm, the rest are over the cap. `room` is what MAX_SYMBOLS leaves for the whole hook call. */
function planSymbols(
  db: sqlite.DatabaseSync,
  edit: Edit,
  rows: SymbolRow[],
  seen: string[],
  room: number,
): Planned[] {
  let reached = 0;
  return rows.map((row) => {
    const key = `edit:${edit.abs}#${row.qualified}`;
    const none = { name: row.qualified, arm: null, files: [], key, text: null };
    if (seen.includes(key)) return { ...none, skip: "seen" };
    const push = pushOf(db, edit.root, row, edit.rel);
    if (push === null) return { ...none, skip: "no-callers" };
    if (++reached > room) return { ...none, skip: "over-cap" };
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

function statOf(file: string): fs.Stats | null {
  try {
    return fs.statSync(file);
  } catch {
    return null;
  }
}

function textOf(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf-8");
  } catch {
    return null;
  }
}

/**
 * The file's text once the graph describes it: its own parse stamp matches, or, in a linked worktree
 * checkout, the main checkout's file is parsed and holds the same bytes. A `Plan` carries the `skip`
 * reason when it does not, and null means a file cannot be read.
 */
function parsedText(db: sqlite.DatabaseSync, edit: Edit, stat: fs.Stats): string | null | Plan {
  if (parsedAt(db, edit.rel, stat)) return textOf(edit.abs);
  if (edit.main === edit.abs) return skipped("behind-parse");
  const mainStat = statOf(edit.main);
  if (mainStat === null) return null;
  if (!parsedAt(db, edit.rel, mainStat)) return skipped("behind-parse");
  const text = textOf(edit.abs);
  if (text === null) return null;
  return text === textOf(edit.main) ? text : skipped("behind-parse");
}

/** Reads the file only once its parse stamp matches, so a big or changed file costs no read. */
function planEdit(db: sqlite.DatabaseSync, edit: Edit, seen: string[], room: number): Plan | null {
  if (!isIndexedFile(db, edit.rel)) return null;
  const stat = statOf(edit.abs);
  if (stat === null) return null;
  if (!parseable(edit.rel, stat.size)) return skipped("unparseable");
  const parsed = parsedText(db, edit, stat);
  if (typeof parsed !== "string") return parsed;
  const rows = symbolsInFile(db, edit.rel).filter((row) => SYMBOL_KINDS.has(row.kind));
  const touched = edit.touch(parsed, rows);
  if (typeof touched === "string") return skipped(touched);
  if (touched.length === 0) return skipped("outside-symbol");
  return { skip: null, symbols: planSymbols(db, edit, touched, seen, room) };
}

/** `file` placed under the project that owns it; null when no project owns it or no session names it. */
function place(payload: HookPayload, cwd: string, file: string, touch: Touch): Edit | null {
  const owner = ownerOf(path.resolve(cwd, file));
  const owned = ownedPath(owner);
  if (owner.kind === "unowned" || owned === null) return null;
  const session = hookActor(payload).session;
  const stem = transcriptStem(payload.transcript_path) ?? safeStem(session);
  if (stem === null) return null;
  const tree = owner.kind === "worktree" ? owner.top : owner.root;
  return {
    root: owner.root,
    rel: owned.rel,
    abs: path.join(tree, owned.rel),
    main: path.join(owner.root, owned.rel),
    stem,
    session: session ?? stem,
    touch,
  };
}

function claudeTouch(payload: HookPayload): Touch | null {
  const { old_string, replace_all, content } = payload.tool_input ?? {};
  if (payload.tool_name === "Edit") {
    const text = typeof old_string === "string" ? old_string : "";
    return touchBlocks([{ text, changed: null }], replace_all === true);
  }
  if (payload.tool_name === "Write" && typeof content === "string") return touchWrite(content);
  return null;
}

/** The file changes a payload makes, each placed under its owning project; an added file has none. */
function editsOf(payload: HookPayload, cwd: string): Edit[] {
  const input = payload.tool_input ?? {};
  if (payload.tool_name === "apply_patch") {
    if (typeof input.command !== "string") return [];
    return parseApplyPatch(input.command)
      .filter((op) => op.kind === "update" || op.kind === "move")
      .flatMap(
        (op) =>
          place(
            payload,
            cwd,
            op.path,
            touchBlocks(
              op.hunks
                .filter((hunk) => hunk.lines.length > 0)
                .map((hunk) => ({ text: hunk.lines.join("\n"), changed: hunk.changed })),
              false,
            ),
          ) ?? [],
      );
  }
  const touch = claudeTouch(payload);
  if (touch === null || typeof input.file_path !== "string") return [];
  const edit = place(payload, cwd, input.file_path, touch);
  return edit ? [edit] : [];
}

/** One file's push: the texts the arm shows, how many symbols took an arm, and the usage line to record once they are emitted. */
type Push = { root: string; armed: number; texts: string[]; usage: UsageEvent };

/** Marks one file's symbols seen and returns its push; null when the file has no plan. */
function pushFor(edit: Edit, payload: HookPayload, room: number): Push | null {
  const marks = seenFile(edit.stem, agentOf(payload));
  const seen = readSeen(marks);
  const plan = readCodeDb(
    edit.root,
    (db) => (db ? planEdit(db, edit, seen, room) : null),
    GRAPH_WAIT_MS,
  );
  if (plan === null) return null;

  const marked = plan.symbols.filter((s) => s.arm !== null).map((s) => s.key);
  if (marked.length > 0) markSeen(marks, marked);
  return {
    root: edit.root,
    armed: marked.length,
    texts: plan.symbols.flatMap((s) => (s.text === null ? [] : [s.text])),
    usage: {
      channel: "edit-push",
      path: edit.rel,
      skip: plan.skip,
      symbols: plan.symbols.map(({ name, arm, files, skip }) => ({ name, arm, files, skip })),
    },
  };
}

async function main(): Promise<void> {
  const payload = parsePayload(await readStdin());
  if (!payload) return;
  const ctx = projectContext(payload);
  if (!ctx) return;
  const pushes: Push[] = [];
  let room = MAX_SYMBOLS;
  for (const edit of editsOf(payload, ctx.cwd)) {
    const push = pushFor(edit, payload, room);
    if (push === null) continue;
    pushes.push(push);
    room -= push.armed;
  }
  const shown = pushes.flatMap((push) => push.texts);
  if (shown.length > 0) emitAdditionalContext("PreToolUse", shown.join(SEP));
  for (const push of pushes) recordUsage(push.root, hookActor(payload), push.usage);
}

await runAdvisoryHook("pre-edit", main);
