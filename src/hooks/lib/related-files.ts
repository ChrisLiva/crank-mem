import * as path from "node:path";
import type * as sqlite from "node:sqlite";
import { callEdgeFiles, calleeFiles, callerFiles, symbolSets, symbolsNamed } from "./code-graph.ts";
import { contractNeighbours } from "./contracts.ts";
import { byCodeUnit } from "./indexable.ts";

const MAX_TERM_FILES = 5;
/** Path-like (`.`, `/`) or identifier-shaped (`_`, a lowercase-then-uppercase pair); plain words seed nothing. */
const SEEDING_TERM = /[./_]|[a-z][A-Z]/;
const MAX_SEEDS = 20;
const MAX_NEIGHBOURS = 100;
const MAX_DECLARING_FILES = 10;

/** A file in code.db with its lowercased path, basename and stem. */
interface FileName {
  file: string;
  lower: string;
  base: string;
  stem: string;
}

/** Each file `code.db` holds, in code-unit path order, with the lowercased names `matchesPath` compares. */
function fileNames(db: sqlite.DatabaseSync): FileName[] {
  const rows = db.prepare("SELECT path FROM files").all() as { path: string }[];
  return rows
    .map((r) => r.path)
    .sort(byCodeUnit)
    .map((file) => {
      const lower = file.toLowerCase();
      const base = path.posix.basename(lower);
      return {
        file,
        lower,
        base,
        stem: base.slice(0, base.length - path.posix.extname(base).length),
      };
    });
}

const ASCII = /^[\x00-\x7f]*$/;

/** Each term's files by a symbol whose name or qualified name, lowercased, equals it; only files in `known`. */
function symbolFiles(
  db: sqlite.DatabaseSync,
  terms: string[],
  known: Set<string>,
): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const wanted = new Set(terms);
  const add = (rows: { path: string; name: string; qualified_name: string }[]): void => {
    for (const row of rows) {
      if (!known.has(row.path)) continue;
      for (const n of [row.name.toLowerCase(), row.qualified_name.toLowerCase()]) {
        if (!wanted.has(n)) continue;
        out.set(n, (out.get(n) ?? new Set<string>()).add(row.path));
      }
    }
  };
  const ascii = [...wanted].filter((t) => ASCII.test(t));
  if (ascii.length > 0) {
    const list = ascii.map(() => "?").join(",");
    add(
      db
        .prepare(
          `SELECT path, name, qualified_name FROM symbols WHERE name COLLATE NOCASE IN (${list}) OR qualified_name COLLATE NOCASE IN (${list})`,
        )
        .all(...ascii, ...ascii) as { path: string; name: string; qualified_name: string }[],
    );
  }
  if (ascii.length < wanted.size) {
    add(
      db.prepare("SELECT path, name, qualified_name FROM symbols").all() as {
        path: string;
        name: string;
        qualified_name: string;
      }[],
    );
  }
  return out;
}

function terms(text: string): string[] {
  return text
    .split(/[\s,;:()[\]{}"'`]+/)
    .map((t) => t.replace(/[?!.]+$/, ""))
    .filter((t) => t.length >= 3 && SEEDING_TERM.test(t))
    .map((t) => t.toLowerCase());
}

function matchesPath(term: string, name: FileName): boolean {
  return (
    term === name.lower ||
    (term.includes("/") && name.lower.endsWith(`/${term}`)) ||
    term === name.base ||
    term === name.stem
  );
}

/** A file a query names, by its path, by the symbols (lowercased terms) it defines, or both. */
interface Seed {
  file: string;
  byPath: boolean;
  terms: string[];
}

/** The files one term names, in code-unit path order; none when it names more than 5. */
function hitsOf(names: FileName[], bySymbol: Map<string, Set<string>>, term: string): Seed[] {
  const hits: Seed[] = [];
  const symbolic = bySymbol.get(term);
  for (const name of names) {
    const byPath = matchesPath(term, name);
    const bySym = symbolic?.has(name.file) ?? false;
    if (byPath || bySym) hits.push({ file: name.file, byPath, terms: bySym ? [term] : [] });
  }
  return hits.length > MAX_TERM_FILES ? [] : hits;
}

/** The files the query's terms name, in term order, a file named twice merged into its first place. */
function seedsOf(db: sqlite.DatabaseSync, names: FileName[], all: string[]): Seed[] {
  const seeds = new Map<string, Seed>();
  const bySymbol = symbolFiles(db, all, new Set(names.map((n) => n.file)));
  for (const term of all) {
    for (const hit of hitsOf(names, bySymbol, term)) {
      const seed = seeds.get(hit.file) ?? { file: hit.file, byPath: false, terms: [] };
      seed.byPath ||= hit.byPath;
      seed.terms.push(...hit.terms);
      seeds.set(hit.file, seed);
    }
  }
  return [...seeds.values()];
}

/** A `namespaces` row: a file that declares or uses a C# namespace. */
type NamespaceRow = { path: string; role: string };

/** Each namespace one of `files` declares or uses, with every row naming it, read in one scan. */
function namespacesOf(db: sqlite.DatabaseSync, files: string[]): Map<string, NamespaceRow[]> {
  const out = new Map<string, NamespaceRow[]>();
  if (files.length === 0) return out;
  const list = files.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT namespace, path, role FROM namespaces WHERE namespace IN (SELECT namespace FROM namespaces WHERE path IN (${list}))`,
    )
    .all(...files) as (NamespaceRow & { namespace: string })[];
  for (const r of rows) {
    const named = out.get(r.namespace) ?? [];
    named.push({ path: r.path, role: r.role });
    out.set(r.namespace, named);
  }
  return out;
}

/** The files one C# `using` away from `file`, both directions, files in `known` only; a namespace more than MAX_DECLARING_FILES declare links nothing. */
function usingNear(
  db: sqlite.DatabaseSync,
  known: Set<string>,
  spaces: Map<string, NamespaceRow[]>,
  file: string,
): string[] {
  const out: string[] = [];
  const own = db.prepare("SELECT namespace FROM namespaces WHERE path = ?").all(file) as {
    namespace: string;
  }[];
  for (const ns of new Set(own.map((r) => r.namespace))) {
    const all = (spaces.get(ns) ?? []).filter((r) => known.has(r.path));
    const declaring = all.filter((r) => r.role === "declares").map((r) => r.path);
    if (declaring.length > MAX_DECLARING_FILES) continue;
    const users = all.filter((r) => r.role !== "declares").map((r) => r.path);
    if (users.includes(file)) out.push(...declaring);
    if (declaring.includes(file)) out.push(...users);
  }
  return out;
}

/** The files one import or C# `using` away from `file`, both directions, files in `known` only. */
function nearOf(
  db: sqlite.DatabaseSync,
  known: Set<string>,
  spaces: Map<string, NamespaceRow[]>,
  file: string,
): Set<string> {
  const out = new Set<string>();
  const add = (other: string): void => {
    if (other !== file && known.has(other)) out.add(other);
  };
  for (const r of db.prepare("SELECT to_path AS p FROM imports WHERE from_path = ?").all(file) as {
    p: string;
  }[])
    add(r.p);
  for (const r of db.prepare("SELECT from_path AS p FROM imports WHERE to_path = ?").all(file) as {
    p: string;
  }[])
    add(r.p);
  for (const other of usingNear(db, known, spaces, file)) add(other);
  return out;
}

/** A file one hop from a seed and the share of the seeds' weight it receives. */
export type Neighbour = { path: string; weight: number };

/** Every file linked to `file` by import, C# using, resolved call or contract, in both directions. */
function fileEdges(
  db: sqlite.DatabaseSync,
  known: Set<string>,
  spaces: Map<string, NamespaceRow[]>,
  file: string,
): string[] {
  return [
    ...nearOf(db, known, spaces, file),
    ...callerFiles(db, file, MAX_NEIGHBOURS).map((c) => c.path),
    ...calleeFiles(db, file, MAX_NEIGHBOURS).map((c) => c.path),
    ...contractNeighbours(db, file),
  ];
}

/**
 * A seed's one-hop files. A file named by path has every edge it holds; a symbol named in a
 * query has only the files of that symbol's resolved callers and callees.
 */
function neighboursOf(
  db: sqlite.DatabaseSync,
  known: Set<string>,
  spaces: Map<string, NamespaceRow[]>,
  seed: Seed,
): Set<string> {
  const around = new Set<string>(seed.byPath ? fileEdges(db, known, spaces, seed.file) : []);
  for (const term of seed.terms) {
    for (const set of symbolSets(symbolsNamed(db, seed.file, term)))
      for (const n of callEdgeFiles(db, set)) around.add(n);
  }
  around.delete(seed.file);
  return new Set([...around].filter((n) => known.has(n)));
}

/** The files a query names by path or by a symbol they define, without the neighbour walk. */
export function namedFiles(db: sqlite.DatabaseSync, text: string): string[] {
  const all = terms(text);
  if (all.length === 0) return [];
  return seedsOf(db, fileNames(db), all)
    .slice(0, MAX_SEEDS)
    .map((s) => s.file);
}

/**
 * The files a query names (seeds) and the files one hop from them (neighbours). Each seed holds
 * 1/seeds and splits it evenly over all its neighbours, so a seed with many edges passes little
 * to each; neighbours come heaviest first, ties in code-unit order.
 */
export function relatedFiles(
  db: sqlite.DatabaseSync | null,
  text: string,
): { seeds: string[]; neighbours: Neighbour[] } {
  if (db === null) return { seeds: [], neighbours: [] };
  const all = terms(text);
  if (all.length === 0) return { seeds: [], neighbours: [] };
  const names = fileNames(db);
  const known = new Set(names.map((n) => n.file));
  const starting = seedsOf(db, names, all).slice(0, MAX_SEEDS);
  const isSeed = new Set(starting.map((s) => s.file));
  const spaces = namespacesOf(
    db,
    starting.filter((s) => s.byPath).map((s) => s.file),
  );
  const weights = new Map<string, number>();
  for (const seed of starting) {
    const around = neighboursOf(db, known, spaces, seed);
    for (const n of around) {
      if (isSeed.has(n)) continue;
      weights.set(n, (weights.get(n) ?? 0) + 1 / around.size / starting.length);
    }
  }
  const neighbours = [...weights]
    .map(([path, weight]) => ({ path, weight }))
    .sort((a, b) => b.weight - a.weight || byCodeUnit(a.path, b.path));
  return { seeds: starting.map((s) => s.file), neighbours: neighbours.slice(0, MAX_NEIGHBOURS) };
}
