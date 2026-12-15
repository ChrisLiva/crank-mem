import * as fs from "node:fs";
import * as path from "node:path";
import type * as sqlite from "node:sqlite";
import { GRAMMARS, readCodeDb } from "./code-db.ts";
import { byCodeUnit, TEST_PATH } from "./indexable.ts";

// Reads over code.db's symbols, calls and imports: finding a symbol and resolving each call site
// to the one definition it reaches, when exactly one is provable.

export interface SymbolRow {
  id: number;
  path: string;
  parentId: number | null;
  qualified: string;
  name: string;
  kind: string;
  start: number;
  end: number;
}

interface CallRow {
  path: string;
  line: number;
  callerId: number | null;
  callee: string;
  receiver: string | null;
}

type How = "direct" | "inferred";

/** One call site: `target` is the definition it reaches, null when no single definition is provable. */
export interface Site {
  path: string;
  line: number;
  /** The symbol holding the call, null at top level. */
  caller: SymbolRow | null;
  callee: string;
  target: SymbolRow | null;
  how: How | null;
}

export interface Sites {
  resolved: Site[];
  unresolved: Site[];
}

/** The name a call site outside every symbol goes by. */
export const TOP_LEVEL = "(top level)";

/** A bare name or `Class.method`, or a name looked up in one file. */
export type SymbolQuery = string | { file: string; symbol: string };

const SYMBOL_COLUMNS = `id, path, parent_id AS parentId, qualified_name AS qualified, name, kind,
  start_line AS start, end_line AS end`;
const CALL_COLUMNS = `path, line, caller_symbol_id AS callerId, callee_name AS callee, receiver`;
const SYMBOL_ORDER = "ORDER BY path, start_line, id";

/** Callers in these languages resolve by a name that has one definition in the whole project. */
const UNIQUE_DEFINITION = new Set(["java", "ruby", "php", "bash", "powershell", "c-sharp"]);

type Arg = string | number | null;

interface Statements {
  byId: (id: number) => SymbolRow[];
  inFile: (file: string, name: string) => SymbolRow[];
  members: (parentId: number, name: string) => SymbolRow[];
  imported: (name: string, from: string) => SymbolRow[];
  named: (name: string) => SymbolRow[];
  /** The files declaring a namespace the file declares or uses. */
  sharingNamespace: (file: string) => string[];
}

const prepared = new WeakMap<sqlite.DatabaseSync, Statements>();

function statements(db: sqlite.DatabaseSync): Statements {
  const cached = prepared.get(db);
  if (cached) return cached;
  const symbols = (where: string) => {
    const stmt = db.prepare(`SELECT ${SYMBOL_COLUMNS} FROM symbols WHERE ${where} ${SYMBOL_ORDER}`);
    return (...args: Arg[]) => stmt.all(...args) as unknown as SymbolRow[];
  };
  const sharing = db.prepare(
    `SELECT DISTINCT d.path FROM namespaces d JOIN namespaces c ON c.namespace = d.namespace
     WHERE d.role = 'declares' AND c.path = ?`,
  );
  const made: Statements = {
    byId: symbols("id = ?"),
    inFile: symbols("path = ? AND name = ?"),
    members: symbols("parent_id = ? AND name = ?"),
    imported: symbols("name = ? AND path IN (SELECT to_path FROM imports WHERE from_path = ?)"),
    named: symbols("name = ?"),
    sharingNamespace: (file) => (sharing.all(file) as { path: string }[]).map((r) => r.path),
  };
  prepared.set(db, made);
  return made;
}

/** The symbols a query names: a name or qualified name, in every file or in the one `file` names. */
export function findSymbols(db: sqlite.DatabaseSync, query: SymbolQuery): SymbolRow[] {
  const { file, symbol } = typeof query === "string" ? { file: null, symbol: query } : query;
  return db
    .prepare(
      `SELECT ${SYMBOL_COLUMNS} FROM symbols
       WHERE (name = ? OR qualified_name = ?) AND (? IS NULL OR path = ?) ${SYMBOL_ORDER}`,
    )
    .all(symbol, symbol, file, file) as unknown as SymbolRow[];
}

/** The symbols of `file` named `lowered` (a name or qualified name, already lowercase), case-blind. */
export function symbolsNamed(db: sqlite.DatabaseSync, file: string, lowered: string): SymbolRow[] {
  return db
    .prepare(
      `SELECT ${SYMBOL_COLUMNS} FROM symbols
       WHERE path = ? AND (lower(name) = ? OR lower(qualified_name) = ?) ${SYMBOL_ORDER}`,
    )
    .all(file, lowered, lowered) as unknown as SymbolRow[];
}

/** The symbols whose qualified name holds `text`, in every file or in the one `file`, case-blind. */
export function similarSymbols(
  db: sqlite.DatabaseSync,
  text: string,
  file: string | null,
): SymbolRow[] {
  return db
    .prepare(
      `SELECT ${SYMBOL_COLUMNS} FROM symbols
       WHERE instr(lower(qualified_name), lower(?)) > 0 AND (? IS NULL OR path = ?) ${SYMBOL_ORDER}`,
    )
    .all(text, file, file) as unknown as SymbolRow[];
}

/**
 * The qualified name of the one symbol `name` stands for in `file`: the one set whose qualified name it is,
 * else the one set whose bare name it is; null when none or several match.
 */
export function anchoredSymbol(db: sqlite.DatabaseSync, file: string, name: string): string | null {
  const sets = symbolSets(findSymbols(db, { file, symbol: name }));
  const exact = sets.filter((set) => set[0]!.qualified === name);
  const named = exact.length > 0 ? exact : sets.filter((set) => set[0]!.name === name);
  return named.length === 1 ? named[0]![0]!.qualified : null;
}

/** The rows grouped by `(path, qualified)`: an overload set is one symbol. */
export function symbolSets(rows: SymbolRow[]): SymbolRow[][] {
  const sets = new Map<string, SymbolRow[]>();
  for (const row of rows) {
    const key = `${row.path}\0${row.qualified}`;
    const set = sets.get(key);
    if (set) set.push(row);
    else sets.set(key, [row]);
  }
  return [...sets.values()];
}

interface Found {
  sets: SymbolRow[][];
  how: How;
}

function found(rows: SymbolRow[], how: How): Found | null {
  return rows.length === 0 ? null : { sets: symbolSets(rows), how };
}

/** The members named `name` of the nearest container holding one, starting at the caller itself. */
function enclosingMembers(s: Statements, name: string, caller: SymbolRow | null): SymbolRow[] {
  for (
    let at = caller;
    at !== null;
    at = at.parentId === null ? null : (s.byId(at.parentId)[0] ?? null)
  ) {
    const members = s.members(at.id, name);
    if (members.length > 0) return members;
  }
  return [];
}

/** Step 1: a bare call to a name defined in the caller's file, or a self call to a member of the enclosing class. */
function sameFile(s: Statements, call: CallRow, caller: SymbolRow | null): Found | null {
  if (call.receiver === "member") return null;
  const rows =
    call.receiver === "self"
      ? enclosingMembers(s, call.callee, caller)
      : s.inFile(call.path, call.callee);
  return found(rows, "direct");
}

/** Step 2: a name defined in the files the caller imports; a member call needs a method there. */
function viaImports(s: Statements, call: CallRow): Found | null {
  const rows = s.imported(call.callee, call.path);
  if (call.receiver !== "member") return found(rows, "direct");
  return found(
    rows.filter((row) => row.kind === "method"),
    "inferred",
  );
}

/** Step 3: for the languages that name no imports, a name defined once outside the test files. */
function uniqueDefinition(s: Statements, call: CallRow): Found | null {
  const grammar = GRAMMARS[path.extname(call.path).toLowerCase()];
  if (grammar === undefined || !UNIQUE_DEFINITION.has(grammar)) return null;
  let rows = s.named(call.callee).filter((row) => !TEST_PATH.test(row.path));
  if (grammar === "c-sharp") {
    const visible = new Set(s.sharingNamespace(call.path));
    rows = rows.filter((row) => visible.has(row.path));
  }
  return found(rows, "inferred");
}

/**
 * The call site with the one definition it reaches. The first of the resolution steps with any
 * candidate decides: two or more distinct `(path, qualified)` candidates there resolve nothing.
 */
function resolveCall(db: sqlite.DatabaseSync, call: CallRow): Site {
  const s = statements(db);
  const caller = call.callerId === null ? null : (s.byId(call.callerId)[0] ?? null);
  const decided = sameFile(s, call, caller) ?? viaImports(s, call) ?? uniqueDefinition(s, call);
  const resolved = decided?.sets.length === 1 ? decided : null;
  return {
    path: call.path,
    line: call.line,
    caller,
    callee: call.callee,
    target: resolved?.sets[0]![0]! ?? null,
    how: resolved?.how ?? null,
  };
}

/** The sites that call the symbol set, and the sites named like it that reach no single definition. */
export function callersOf(db: sqlite.DatabaseSync, set: SymbolRow[]): Sites {
  const symbol = set[0]!;
  const calls = db
    .prepare(`SELECT ${CALL_COLUMNS} FROM calls WHERE callee_name = ? ORDER BY path, line`)
    .all(symbol.name) as unknown as CallRow[];
  const sites: Sites = { resolved: [], unresolved: [] };
  for (const call of calls) {
    const site = resolveCall(db, call);
    if (site.target === null) sites.unresolved.push(site);
    else if (site.target.path === symbol.path && site.target.qualified === symbol.qualified)
      sites.resolved.push(site);
  }
  return sites;
}

/** The calls made inside the symbol set and its descendants, resolved or not. */
export function calleesOf(db: sqlite.DatabaseSync, set: SymbolRow[]): Sites {
  const marks = set.map(() => "?").join(", ");
  const calls = db
    .prepare(
      `WITH RECURSIVE inside(id) AS (
         SELECT id FROM symbols WHERE id IN (${marks})
         UNION SELECT s.id FROM symbols s JOIN inside ON s.parent_id = inside.id)
       SELECT ${CALL_COLUMNS} FROM calls
       WHERE caller_symbol_id IN (SELECT id FROM inside) ORDER BY line`,
    )
    .all(...set.map((row) => row.id)) as unknown as CallRow[];
  const sites: Sites = { resolved: [], unresolved: [] };
  for (const call of calls) {
    const site = resolveCall(db, call);
    (site.target === null ? sites.unresolved : sites.resolved).push(site);
  }
  return sites;
}

export const IMPACT_DEFAULT_DEPTH = 2;
export const IMPACT_MAX_DEPTH = 3;
/** A symbol with more callers than this prints its count and no subtree. */
const HUB_CALLERS = 50;

/** One line of the impact tree: a symbol, and for a caller the call site that reaches its parent. */
export interface ImpactNode {
  name: string;
  path: string;
  line: number;
  /** True when this symbol's callers already printed under an earlier node. */
  shown: boolean;
  /** The caller count of a symbol left unexpanded for having more than HUB_CALLERS, else null. */
  hub: number | null;
  children: ImpactNode[];
}

const symbolKey = (row: SymbolRow) => `${row.path}\0${row.qualified}`;

/** The first site of each distinct caller, in site order; a file's top-level sites count as one caller. */
function distinctCallers(sites: Site[]): Site[] {
  const seen = new Set<string>();
  return sites.filter((site) => {
    const key = site.caller === null ? `${site.path}\0${TOP_LEVEL}` : symbolKey(site.caller);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

interface Walk {
  db: sqlite.DatabaseSync;
  /** The symbols whose callers are printed, which includes every symbol on the walk's current path. */
  expanded: Set<string>;
}

function callerNode(walk: Walk, site: Site, levelsLeft: number): ImpactNode {
  const node: ImpactNode = {
    name: site.caller?.qualified ?? TOP_LEVEL,
    path: site.path,
    line: site.line,
    shown: false,
    hub: null,
    children: [],
  };
  if (site.caller === null) return node;
  const key = symbolKey(site.caller);
  if (walk.expanded.has(key)) node.shown = true;
  else if (levelsLeft > 0) {
    const caller = site.caller;
    const set = findSymbols(walk.db, { file: caller.path, symbol: caller.qualified }).filter(
      (row) => row.qualified === caller.qualified,
    );
    expandInto(walk, node, key, distinctCallers(callersOf(walk.db, set).resolved), levelsLeft);
  }
  return node;
}

function expandInto(
  walk: Walk,
  node: ImpactNode,
  key: string,
  callers: Site[],
  levelsLeft: number,
): void {
  if (callers.length > HUB_CALLERS) node.hub = callers.length;
  else if (callers.length > 0) {
    walk.expanded.add(key);
    node.children = callers.map((site) => callerNode(walk, site, levelsLeft - 1));
  }
}

/**
 * The callers of each symbol set, then their callers, `depth` levels down, through resolved sites
 * only. The sets share one walk: a symbol's callers print under the first node reaching it, and
 * every later node for it, a cycle's repeat included, stops with `shown` set.
 */
export function impactOf(
  db: sqlite.DatabaseSync,
  sets: SymbolRow[][],
  depth: number,
): ImpactNode[] {
  const walk: Walk = { db, expanded: new Set() };
  return sets.map((set) => {
    const row = set[0]!;
    const key = symbolKey(row);
    const node: ImpactNode = {
      name: row.qualified,
      path: row.path,
      line: row.start,
      shown: walk.expanded.has(key),
      hub: null,
      children: [],
    };
    if (!node.shown) {
      const callers = distinctCallers(callersOf(db, set).resolved);
      if (callers.length > 0) {
        walk.expanded.add(key);
        node.children = callers.map((site) => callerNode(walk, site, depth - 1));
      }
    }
    return node;
  });
}

/** Every symbol of a file, containers before their members. */
export function symbolsInFile(db: sqlite.DatabaseSync, file: string): SymbolRow[] {
  return db
    .prepare(`SELECT ${SYMBOL_COLUMNS} FROM symbols WHERE path = ? ${SYMBOL_ORDER}`)
    .all(file) as unknown as SymbolRow[];
}

/** True when `files` lists the path. */
export function isIndexedFile(db: sqlite.DatabaseSync, file: string): boolean {
  return db.prepare("SELECT 1 FROM files WHERE path = ?").get(file) !== undefined;
}

/** The files whose imports point at `file`, in path order. */
export function importersOf(db: sqlite.DatabaseSync, file: string): string[] {
  return (
    db.prepare("SELECT from_path FROM imports WHERE to_path = ? ORDER BY from_path").all(file) as {
      from_path: string;
    }[]
  ).map((row) => row.from_path);
}

/** The files that changed with `file` in recent commits, with the commits they shared, in rank order; a partner no longer indexed drops out. */
export function changesWith(
  db: sqlite.DatabaseSync,
  file: string,
): { path: string; shared: number }[] {
  return db
    .prepare(
      `SELECT c.partner AS path, c.shared AS shared FROM cochange c
       JOIN files f ON f.path = c.partner WHERE c.path = ? ORDER BY c.rank`,
    )
    .all(file) as { path: string; shared: number }[];
}

/**
 * Each path in `paths` mapped to the other names the file behind it held or holds, following the recorded
 * renames both ways through chains, in code-unit order; a path with no other name has no entry. `UNION` ends
 * a cycle such as a rename back.
 */
function aliasGroups(db: sqlite.DatabaseSync, paths: string[]): Map<string, string[]> {
  const given = [...new Set(paths)];
  const groups = new Map<string, string[]>();
  if (given.length === 0) return groups;
  const found = db
    .prepare(
      `WITH RECURSIVE a(origin, path) AS (
         VALUES ${given.map(() => "(?, ?)").join(", ")}
         UNION
         SELECT a.origin, CASE WHEN r.new_path = a.path THEN r.old_path ELSE r.new_path END
           FROM renames r JOIN a ON r.new_path = a.path OR r.old_path = a.path
       ) SELECT origin, path FROM a WHERE origin != path`,
    )
    .all(...given.flatMap((p) => [p, p])) as { origin: string; path: string }[];
  for (const { origin, path: name } of found)
    groups.set(origin, [...(groups.get(origin) ?? []), name]);
  for (const names of groups.values()) names.sort(byCodeUnit);
  return groups;
}

/** Each path's other names (`aliasGroups`) over `root`'s code.db; empty when it is missing, busy past `busyMs`, at another version or unreadable. */
export function otherNames(root: string, paths: string[], busyMs: number): Map<string, string[]> {
  return readCodeDb(
    root,
    (db) => (db === null ? new Map<string, string[]>() : aliasGroups(db, paths)),
    busyMs,
  );
}

/** `paths` deduped in order, then every other name `groups` holds for them, in code-unit order. */
export function withOtherNames(paths: string[], groups: Map<string, string[]>): string[] {
  const given = [...new Set(paths)];
  const aliases = new Set([...groups.values()].flat());
  return [...given, ...[...aliases].filter((p) => !given.includes(p)).sort(byCodeUnit)];
}

/** `paths`, then every other name of their files, in code-unit order. */
function pathAliases(db: sqlite.DatabaseSync, paths: string[]): string[] {
  return withOtherNames(paths, aliasGroups(db, paths));
}

/** A stored symbol anchor as `root`'s code graph reads it now; `resolved` is null when the graph cannot say. */
export type AnchorState = { path: string; qualified: string; resolved: boolean | null };

/**
 * Where each stored anchor stands: `path` is the file's current name (the first of its renames still in `files`,
 * else the stored one) and `resolved` is whether that file holds a symbol of exactly that qualified name. A file
 * gone from `files` is unresolved; a file not parsed yet, or no readable code.db, leaves `resolved` null.
 */
export function anchorStates(
  root: string,
  anchors: { path: string; qualified: string }[],
): AnchorState[] {
  if (anchors.length === 0) return [];
  return readCodeDb(root, (db) =>
    anchors.map(({ path, qualified }) => {
      if (db === null) return { path, qualified, resolved: null };
      const row = db.prepare("SELECT parsed_size FROM files WHERE path = ?");
      const current = pathAliases(db, [path]).find((name) => row.get(name) !== undefined);
      if (current === undefined) return { path, qualified, resolved: false };
      if ((row.get(current) as { parsed_size: number | null }).parsed_size === null)
        return { path: current, qualified, resolved: null };
      const found = findSymbols(db, { file: current, symbol: qualified });
      return { path: current, qualified, resolved: found.some((s) => s.qualified === qualified) };
    }),
  );
}

/** True when `files` holds the path parsed at exactly this size and mtime, so its rows describe the file on disk. */
function parsedAt(
  db: sqlite.DatabaseSync,
  file: string,
  stat: { size: number; mtimeMs: number },
): boolean {
  return (
    db
      .prepare("SELECT 1 FROM files WHERE path = ? AND parsed_size = ? AND parsed_mtime_ms = ?")
      .get(file, stat.size, stat.mtimeMs) !== undefined
  );
}

function statOf(file: string): fs.Stats | null {
  try {
    return fs.statSync(file);
  } catch {
    return null;
  }
}

/**
 * True when the rows of `rel` in `root`'s code.db describe the file at `abs`: its own size and mtime
 * match the parse stamp, or, when `abs` is a linked worktree checkout's file, the main checkout's
 * file at `root` is parsed and holds the same bytes.
 */
export function describesFile(
  db: sqlite.DatabaseSync,
  root: string,
  rel: string,
  abs: string,
): boolean {
  const stat = statOf(abs);
  if (stat === null) return false;
  if (parsedAt(db, rel, stat)) return true;
  const main = path.join(root, rel);
  if (main === abs) return false;
  const mainStat = statOf(main);
  if (mainStat === null || !parsedAt(db, rel, mainStat)) return false;
  try {
    return fs.readFileSync(abs).equals(fs.readFileSync(main));
  } catch {
    return false;
  }
}

/**
 * The other files whose resolved call sites reach a symbol of `file`, with their site counts, most
 * calls first then by path, at most `limit`. A file's calls into itself make it no caller of itself.
 */
export function callerFiles(
  db: sqlite.DatabaseSync,
  file: string,
  limit: number,
): { path: string; calls: number }[] {
  const counts = new Map<string, number>();
  for (const set of symbolSets(symbolsInFile(db, file)))
    for (const site of callersOf(db, set).resolved)
      if (site.path !== file) counts.set(site.path, (counts.get(site.path) ?? 0) + 1);
  return [...counts]
    .map(([caller, calls]) => ({ path: caller, calls }))
    .sort((a, b) => b.calls - a.calls || byCodeUnit(a.path, b.path))
    .slice(0, limit);
}

/** The files of the resolved callers and callees of the symbol set, its own file left out. */
export function callEdgeFiles(db: sqlite.DatabaseSync, set: SymbolRow[]): Set<string> {
  const own = set[0]!.path;
  const out = new Set<string>();
  for (const site of callersOf(db, set).resolved) if (site.path !== own) out.add(site.path);
  for (const site of calleesOf(db, set).resolved)
    if (site.target!.path !== own) out.add(site.target!.path);
  return out;
}

/**
 * The other files that the resolved calls made inside `file`'s symbols reach, with their site
 * counts, most calls first then by path, at most `limit`. Calls at top level, outside every symbol, are not seen.
 */
export function calleeFiles(
  db: sqlite.DatabaseSync,
  file: string,
  limit: number,
): { path: string; calls: number }[] {
  const roots = symbolsInFile(db, file).filter((row) => row.parentId === null);
  if (roots.length === 0) return [];
  const counts = new Map<string, number>();
  for (const site of calleesOf(db, roots).resolved) {
    const target = site.target!.path;
    if (target !== file) counts.set(target, (counts.get(target) ?? 0) + 1);
  }
  return [...counts]
    .map(([callee, calls]) => ({ path: callee, calls }))
    .sort((a, b) => b.calls - a.calls || byCodeUnit(a.path, b.path))
    .slice(0, limit);
}
