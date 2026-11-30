import * as fs from "node:fs";
import * as path from "node:path";
import {
  readStdin,
  parsePayload,
  projectContext,
  emitAdditionalContext,
  runAdvisoryHook,
  ownedPath,
  isProjectFile,
  type HookPayload,
} from "./lib/hook-io.ts";
import { CEREBRUM_FILE } from "./lib/cerebrum-files.ts";
import { CRANK_DIR } from "./lib/config.ts";
import { debugEvent, safePath } from "./lib/debug.ts";
import { citationCheck } from "./lib/citations.ts";
import { changesSince, hookBudget, type GitBudget } from "./lib/git-changes.ts";
import { readCodeDb } from "./lib/code-db.ts";
import { callerFiles, expandPaths, parsedAt } from "./lib/code-graph.ts";
import { LINKED_WAIT_MS, providersOf } from "./lib/contracts.ts";
import { excerptOf, readCerebrum } from "./lib/injection.ts";
import { formatLine, memoryPath, readStore, type MemoryReader } from "./lib/memory.ts";
import { ownerOf, projectName } from "./lib/owner.ts";
import { projectResolver } from "./lib/registry.ts";
import { recordUntouched } from "./lib/untouched.ts";
import { shellHistoryPaths, shellReadPaths } from "./lib/shell-reads.ts";
import { transcriptStem } from "./lib/spool.ts";
import { agentOf, markSeen, readSeen, seenFile } from "./lib/user-state.ts";
import { hookActor, recordUsage } from "./lib/usage.ts";
import type { ObservationLine } from "./lib/wire.ts";

// PostToolUse hook for Claude's Read and Bash, Claude Code only (ADR 0009).
// When the agent reads a file memory has observations on, it adds that file's
// newest lines from the store of the project that owns it, plus the sections
// each helper below documents. Each section shows once per agent per session;
// a read that showed only paired files is marked seen too. Every path exits 0.

const HISTORY_LINES = 5;
const PAIRED_FILES = 3;
const MAX_BYTES = 1536;
const SEP = "\n\n";
const EXCERPT_BYTES = 2048;
const MAX_CALL_BYTES = 4096;
const USED_BY_FILES = 5;
const USED_BY_BYTES = 512;
/** Marker line prefix for a project whose excerpt was shown; never a path, which is absolute. */
const CEREBRUM_MARK = "cerebrum:";
/** Marker line prefix for a file whose "Used by" section was shown. */
const GRAPH_MARK = "graph:";

/** The files a call reads or, with a git history command, asks about. */
function readPaths(payload: HookPayload): string[] {
  const { file_path, command } = payload.tool_input ?? {};
  if (payload.tool_name === "Read") return typeof file_path === "string" ? [file_path] : [];
  if (payload.tool_name === "Bash" && typeof command === "string")
    return [...shellReadPaths(command), ...shellHistoryPaths(command)];
  return [];
}

/** A read path its owner holds: the owner-relative path, the tree it sits in, and the store it reads. */
type Read = { abs: string; rel: string; tree: string; owner: string; store: string };

/** The read `p` names, or null when no installed project owns it or it is not a file now. */
function resolveRead(cwd: string, p: string, unowned: Set<string>): Read | null {
  const owner = ownerOf(path.resolve(cwd, p));
  if (owner.kind === "unowned") {
    if (owner.repo !== null) unowned.add(owner.repo);
    return null;
  }
  const rel = ownedPath(owner)?.rel;
  const tree = owner.kind === "worktree" ? owner.top : owner.root;
  if (rel === undefined || !isProjectFile(tree, rel)) return null;
  return { abs: path.join(tree, rel), rel, tree, owner: owner.root, store: memoryPath(owner.root) };
}

/** Each read once, in order; the unowned repos among them are recorded once. */
function resolveReads(cwd: string, paths: string[], session: string | null): Read[] {
  const reads = new Map<string, Read>();
  const unowned = new Set<string>();
  for (const p of paths) {
    const r = resolveRead(cwd, p, unowned);
    if (r && !reads.has(r.abs)) reads.set(r.abs, r);
  }
  recordUntouched(unowned, session);
  return [...reads.values()];
}

/** `root` is set for a contract pair, whose project the code graph already placed; a stored pair has `projectId` instead. */
type Pair = { project: string; projectId?: string | null; path: string; root?: string };
/** A stored line with its dedupe key. */
type PairLine = { line: ObservationLine; hash: string | undefined };
/** A file's lines, every name it held, and the other projects' files the lines cite. */
type History = { lines: PairLine[]; names: string[]; pairs: Pair[] };
type Histories = Map<string, Map<string, History>>;

function linesOf(m: MemoryReader, names: string[]): PairLine[] {
  const lines = m.fileHistory(names, HISTORY_LINES);
  const hashes = m.contentHashes(lines.map((l) => l.id));
  return lines.map((line) => ({ line, hash: hashes.get(line.id) }));
}

/** The lines and paired files of a file under `names`, every name it held: the files its lines cite, then the providers of the tables it reads. */
function historyOf(m: MemoryReader, names: string[], contract: Pair[]): History {
  const lines = linesOf(m, names);
  const stored = lines.length === 0 ? [] : m.pairedPaths(names, PAIRED_FILES);
  const extra = contract.filter(
    (c) => !stored.some((p) => p.project === c.project && p.path === c.path),
  );
  return { lines, names, pairs: [...stored, ...extra] };
}

/** The provider files, in linked projects, of the tables `read`'s queries read. */
const contractPairs = (read: Read): Pair[] =>
  providersOf(read.owner, read.rel, LINKED_WAIT_MS).slice(0, PAIRED_FILES);

/** Each owner's history for its unseen reads; an owner whose store does not open is absent. */
async function fetchHistories(reads: Read[], isSeen: (r: Read) => boolean): Promise<Histories> {
  const out: Histories = new Map();
  for (const owner of new Set(reads.map((r) => r.owner))) {
    const unseen = reads.filter((r) => r.owner === owner && !isSeen(r));
    const contract = new Map(unseen.map((r) => [r.rel, contractPairs(r)]));
    const names = new Map(unseen.map((r) => [r.rel, expandPaths(owner, [r.rel], LINKED_WAIT_MS)]));
    const got = await readStore(
      owner,
      (m) =>
        new Map(unseen.map((r) => [r.rel, historyOf(m, names.get(r.rel)!, contract.get(r.rel)!)])),
    );
    if (got.status === "open") out.set(owner, got.value);
  }
  return out;
}

/** A paired project's store: its root, its current name and its paired files' lines. */
type PairStore = { root: string; name: string; store: string; files: Map<string, PairLine[]> };

const pairKey = (p: Pair): string => `${p.projectId ?? ""}\0${p.project}`;

/** Each paired project's store that resolves (by id, then name) and opens as "open", keyed by `pairKey`. */
async function fetchPairs(found: Histories): Promise<Map<string, PairStore>> {
  const wanted = new Map<string, { root: string | null; paths: Set<string> }>();
  let resolve: ReturnType<typeof projectResolver> | undefined;
  for (const history of found.values())
    for (const h of history.values())
      for (const p of h.pairs) {
        const key = pairKey(p);
        const want = wanted.get(key) ?? {
          root:
            p.root ?? (resolve ??= projectResolver())({ id: p.projectId ?? null, name: p.project }),
          paths: new Set(),
        };
        wanted.set(key, { root: want.root, paths: want.paths.add(p.path) });
      }
  const out = new Map<string, PairStore>();
  for (const [key, { root, paths }] of wanted) {
    if (root === null) continue;
    const store = memoryPath(root);
    const names = new Map([...paths].map((p) => [p, expandPaths(root, [p], LINKED_WAIT_MS)]));
    const files = await readStore(
      root,
      (m) => new Map([...names].map(([p, aliases]) => [p, linesOf(m, aliases)])),
    );
    if (files.status === "open")
      out.set(key, { root, name: projectName(root), store, files: files.value });
  }
  return out;
}

type Tally = {
  owner: string;
  sections: string[];
  shown: { path: string; ids: number[] }[];
  empty: string[];
  seen: string[];
  cut: string[];
};

const tallyOf = (owner: string): Tally => ({
  owner,
  sections: [],
  shown: [],
  empty: [],
  seen: [],
  cut: [],
});

/** True when git lists the file, under any of `names` or as the target of a rename, as changed since the newest line's commit. */
function changedSince(read: Read, names: string[], head: string | null, git: GitBudget): boolean {
  if (head === null) return false;
  const changes = changesSince(read.tree, head, git);
  if (changes === null || changes === "unknown") return false;
  return (
    names.some((n) => changes.has(n)) ||
    [...changes.values()].some(
      (c) => c.kind === "moved" && c.to !== undefined && names.includes(c.to),
    )
  );
}

/** `handle` is "" for the start project's store, else the owner's name, so ids print as `<name>#<id>`. */
function section(
  read: Read,
  own: History,
  lines: ObservationLine[],
  handle: string,
  git: GitBudget,
): string {
  const tag = changedSince(read, own.names, lines[0]!.head, git) ? " [file changed since]" : "";
  const body = lines.map((l) => handle + formatLine(l));
  return `History of ${read.rel} (open one: \`crank-mem get <id>\`):${tag}\n${body.join("\n")}`;
}

type Assembled = {
  sections: string[];
  tallies: Map<string, Tally>;
  marked: Read[];
  full: boolean;
  /** How many of `sections` each read (by `abs`) and the reads before it account for. */
  ends: Map<string, number>;
};

function tallyFor(out: Assembled, store: string, owner: string): Tally {
  const tally = out.tallies.get(store) ?? tallyOf(owner);
  out.tallies.set(store, tally);
  return tally;
}

/** Adds `text` unless it would pass MAX_BYTES, which cuts it and every section after; true when added. */
function place(out: Assembled, tally: Tally, rel: string, text: string, ids: number[]): boolean {
  if (out.full || Buffer.byteLength([...out.sections, text].join(SEP)) > MAX_BYTES) {
    out.full = true;
    tally.cut.push(rel);
    return false;
  }
  out.sections.push(text);
  tally.sections.push(text);
  tally.shown.push({ path: rel, ids });
  return true;
}

function show(
  out: Assembled,
  tally: Tally,
  read: Read,
  own: History,
  handle: string,
  git: GitBudget,
) {
  const lines = own.lines.map((l) => l.line);
  const ids = lines.map((l) => l.id);
  if (place(out, tally, read.rel, section(read, own, lines, handle, git), ids))
    out.marked.push(read);
}

/** `read`'s paired files' sections, leaving out lines that repeat one already shown for `read`; true when one was placed. */
function showPairs(
  out: Assembled,
  startStore: string,
  read: Read,
  own: History,
  pairStores: Map<string, PairStore>,
): boolean {
  let placed = false;
  const shownHashes = new Set(own.lines.map((l) => l.hash));
  for (const pair of own.pairs) {
    const ps = pairStores.get(pairKey(pair));
    const fresh = (ps?.files.get(pair.path) ?? []).filter(
      (l) => l.hash === undefined || !shownHashes.has(l.hash),
    );
    if (!ps || fresh.length === 0) continue;
    for (const l of fresh) shownHashes.add(l.hash);
    const lines = fresh.map((l) => l.line);
    const handle = ps.store === startStore ? "" : ps.name;
    const body = lines.map((l) => handle + formatLine(l)).join("\n");
    const text = `History of ${ps.name}/${pair.path}, paired with ${read.rel}:\n${body}`;
    const added = place(
      out,
      tallyFor(out, ps.store, ps.root),
      pair.path,
      text,
      lines.map((l) => l.id),
    );
    placed ||= added;
  }
  return placed;
}

/** `read`'s history section, when it has lines and the call has room, then its paired files' sections. */
function assembleRead(
  out: Assembled,
  startStore: string,
  read: Read,
  found: Histories,
  pairStores: Map<string, PairStore>,
  isSeen: (r: Read) => boolean,
  git: GitBudget,
): void {
  const history = found.get(read.owner);
  if (!history) return;
  const tally = tallyFor(out, read.store, read.owner);
  const own = history.get(read.rel);
  if (isSeen(read) || !own) {
    tally.seen.push(read.rel);
    return;
  }
  if (out.full) tally.cut.push(read.rel);
  else if (own.lines.length === 0) tally.empty.push(read.rel);
  else show(out, tally, read, own, read.store === startStore ? "" : projectName(read.owner), git);
  if (showPairs(out, startStore, read, own, pairStores) && !out.marked.includes(read)) {
    out.marked.push(read);
  }
}

/** Sections in read order until the next would pass MAX_BYTES; every read of an open store lands in its tally. */
function assemble(
  startStore: string,
  reads: Read[],
  found: Histories,
  pairStores: Map<string, PairStore>,
  isSeen: (r: Read) => boolean,
  git: GitBudget,
): Assembled {
  const out: Assembled = {
    sections: [],
    tallies: new Map(),
    marked: [],
    full: false,
    ends: new Map(),
  };
  for (const read of reads) {
    assembleRead(out, startStore, read, found, pairStores, isSeen, git);
    out.ends.set(read.abs, out.sections.length);
  }
  return out;
}

/**
 * `read`'s "Used by" section: the files calling into it, from its owner's code.db, up to
 * USED_BY_FILES of them in USED_BY_BYTES. Null when the store does not open, the file's size or
 * mtime differs from its parse stamp, or no other file calls it. The command it prints names the
 * file by its owner-relative path in the start project and by its absolute path in another, so the
 * pasted command finds that file from the start project's cwd.
 */
function usedBySection(read: Read, startRoot: string): string | null {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(read.abs);
  } catch {
    return null;
  }
  const callers = readCodeDb(read.owner, (db) =>
    db && parsedAt(db, read.rel, stat) ? callerFiles(db, read.rel, USED_BY_FILES) : [],
  );
  const named = read.owner === startRoot ? read.rel : read.abs;
  const head = `Used by (crank-mem impact ${named}):`;
  let text = head;
  for (const c of callers) {
    const next = `${text}\n- ${c.path} (${c.calls} ${c.calls === 1 ? "call" : "calls"})`;
    if (Buffer.byteLength(next) > USED_BY_BYTES) break;
    text = next;
  }
  return text === head ? null : text;
}

/**
 * The call's sections: each read's history and pair sections, then its "Used by" when that is
 * unseen and the whole call, the history still to come included, stays under MAX_CALL_BYTES.
 * `marks` holds the `graph:` line of each one shown.
 */
function withUsedBy(
  startRoot: string,
  reads: Read[],
  assembled: Assembled,
  seen: string[],
): { sections: string[]; marks: string[] } {
  const sections: string[] = [];
  const marks: string[] = [];
  let at = 0;
  for (const read of reads) {
    const end = assembled.ends.get(read.abs)!;
    sections.push(...assembled.sections.slice(at, end));
    at = end;
    const mark = GRAPH_MARK + read.abs;
    if (seen.includes(mark)) continue;
    const text = usedBySection(read, startRoot);
    const call = text === null ? [] : [...sections, text, ...assembled.sections.slice(at)];
    if (text !== null && Buffer.byteLength(call.join(SEP)) < MAX_CALL_BYTES) {
      sections.push(text);
      marks.push(mark);
    }
  }
  return { sections, marks };
}

/** One usage line per store, each with its own paths, bare ids and bytes; the start project always gets one. */
function recordTallies(
  payload: HookPayload,
  start: { root: string; store: string },
  tallies: Map<string, Tally>,
): void {
  if (!tallies.has(start.store)) tallies.set(start.store, tallyOf(start.root));
  for (const t of tallies.values()) {
    recordUsage(t.owner, hookActor(payload), {
      channel: "file-history",
      tool: payload.tool_name!,
      shown: t.shown,
      empty: t.empty,
      seen: t.seen,
      cut: t.cut,
      bytes: Buffer.byteLength(t.sections.join(SEP), "utf-8"),
    });
  }
}

/** An excerpt block for one project's cerebrum, and the marker line that records it shown. */
type Block = { text: string; mark: string };

/**
 * The excerpt of the first read's owner that is not the start project and not yet shown,
 * sized so the call's whole context stays under MAX_CALL_BYTES; null when there is none
 * or its cerebrum does not read.
 */
function excerptBlock(
  startRoot: string,
  reads: Read[],
  seen: string[],
  sections: string[],
  git: GitBudget,
): Block | null {
  const root = reads
    .map((r) => r.owner)
    .find((o) => o !== startRoot && !seen.includes(CEREBRUM_MARK + o));
  if (root === undefined) return null;
  const crankDir = path.join(root, CRANK_DIR);
  const md = readCerebrum(crankDir);
  if (!md) return null;
  const name = projectName(root);
  const head =
    `Excerpt of \`${path.join(crankDir, CEREBRUM_FILE)}\`, project ${name}'s memory; grep it for more.\n` +
    `Recall there: \`crank-mem search --project ${name} <query>\`; its ids show as \`${name}#<id>\`.`;
  const used = Buffer.byteLength([...sections, head].join(SEP)) + SEP.length;
  const budget = Math.min(EXCERPT_BYTES, MAX_CALL_BYTES - 1 - used);
  const check = citationCheck({ root }, git);
  const text = excerptOf(md, budget, check, true).text;
  return text ? { text: head + SEP + text, mark: CEREBRUM_MARK + root } : null;
}

async function main(): Promise<void> {
  const payload = parsePayload(await readStdin());
  if (!payload) return;

  const paths = readPaths(payload);
  if (paths.length === 0) return;

  const ctx = projectContext(payload);
  if (!ctx) return;

  const stem = transcriptStem(payload.transcript_path);
  if (!stem) return;

  const reads = resolveReads(ctx.cwd, paths, hookActor(payload).session);
  const marks = seenFile(stem, agentOf(payload));
  const seen = readSeen(marks);
  if (reads.length === 0) return;

  const isSeen = (r: Read) => seen.includes(r.abs);
  const found = await fetchHistories(reads, isSeen);

  const startStore = memoryPath(ctx.root);
  const pairStores = await fetchPairs(found);
  const git = hookBudget();
  const assembled = assemble(startStore, reads, found, pairStores, isSeen, git);
  const { tallies, marked } = assembled;
  const used = withUsedBy(ctx.root, reads, assembled, seen);
  const block = excerptBlock(ctx.root, reads, seen, used.sections, git);
  const shown = block ? [...used.sections, block.text] : used.sections;
  if (shown.length > 0) {
    markSeen(marks, [...marked.map((r) => r.abs), ...used.marks, ...(block ? [block.mark] : [])]);
    emitAdditionalContext("PostToolUse", shown.join(SEP));
    debugEvent("file-history", { paths: marked.map((r) => safePath(r.rel)) });
  }
  if (found.size > 0) recordTallies(payload, { root: ctx.root, store: startStore }, tallies);
}

await runAdvisoryHook("post-read", main);
