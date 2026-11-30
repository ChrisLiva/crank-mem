import * as path from "node:path";
import type * as sqlite from "node:sqlite";
import type { SymbolRow } from "./code-graph.ts";
import { pendingCount, readCodeDb } from "./code-db.ts";
import { storeLinks } from "./citations.ts";
import { braceNames, resolveTsJs, TS_JS_NAMED } from "./imports.ts";
import { byCodeUnit, TEST_PATH } from "./indexable.ts";
import { projectName } from "./owner.ts";
import { installedStores } from "./registry.ts";
import { readStoreSync } from "./memory.ts";

// The contracts table: per-file text facts about an interface two files share without importing
// each other, here an rpc named by a `.proto` file or a table a model provides and a query reads.
// Extraction stores each file's own facts; the roles pair at query time, so no stored row depends
// on another file.

export interface ContractRow {
  path: string;
  line: number;
  kind: "rpc" | "table";
  /**
   * `declares` (a `.proto` rpc), `procedure` (a Go constant), `client` (a generated service export)
   * or `uses` (a call through one); for a table, `provides` (a model's `__table__`) or `consumes` (a
   * SQL query that names it).
   */
  role: "declares" | "procedure" | "client" | "uses" | "provides" | "consumes";
  /** `<pkg>.<Service>/<Rpc>` for `declares` and `procedure`, `<pkg>.<Service>` for `client`, `<Name>.<member>` for `uses`, the table name for a table. */
  name: string;
  /** The exported name for `client`, the enclosing symbol's qualified name for `uses` and `provides`, the query name for `consumes`. */
  symbol: string | null;
  /** The generated file a `uses` row's import resolves to. */
  via: string | null;
}

/** A line that consumes a provider's contract. `project` is null for the project's own code. */
export interface Consumer {
  project: string | null;
  path: string;
  line: number;
  name: string | null;
}

const PROTO_PACKAGE = /^[ \t]*package\s+([\w.]+)\s*;/m;
const PROTO_SERVICE = /^\s*service\s+(\w+)/;
const PROTO_RPC = /^\s*rpc\s+(\w+)\s*\(/;
const GO_PROCEDURE = /\b\w+Procedure\s*=\s*"\/([\w.]+\/\w+)"/;
const GENERATED_SERVICE = /@generated from service ([\w.]+)/;
const EXPORT_CONST = /^\s*export\s+const\s+([\w$]+)/;
const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*)/;
const TS_JS_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"]);

type EnclosingSymbol = { qualified: string; start: number; end: number };

function row(
  rel: string,
  line: number,
  role: ContractRow["role"],
  name: string,
  symbol: string | null = null,
  via: string | null = null,
): ContractRow {
  return { path: rel, line, kind: "rpc", role, name, symbol, via };
}

function tableRow(
  rel: string,
  line: number,
  role: "provides" | "consumes",
  name: string,
  symbol: string,
): ContractRow {
  return { path: rel, line, kind: "table", role, name, symbol, via: null };
}

function protoContracts(rel: string, content: string, lines: string[]): ContractRow[] {
  const pkg = PROTO_PACKAGE.exec(content)?.[1];
  const rows: ContractRow[] = [];
  let service: string | null = null;
  lines.forEach((text, i) => {
    const named = PROTO_SERVICE.exec(text);
    if (named) service = named[1]!;
    const rpc = service === null ? null : PROTO_RPC.exec(text);
    if (rpc) rows.push(row(rel, i + 1, "declares", `${pkg ? `${pkg}.` : ""}${service}/${rpc[1]}`));
  });
  return rows;
}

function goContracts(rel: string, lines: string[]): ContractRow[] {
  const rows: ContractRow[] = [];
  lines.forEach((text, i) => {
    const name = GO_PROCEDURE.exec(text)?.[1];
    if (name) rows.push(row(rel, i + 1, "procedure", name));
  });
  return rows;
}

/** Each `@generated from service` comment's service, named by the `export const` that follows it. */
function clientContracts(rel: string, lines: string[]): ContractRow[] {
  const rows: ContractRow[] = [];
  let service: string | null = null;
  lines.forEach((text, i) => {
    const found = GENERATED_SERVICE.exec(text)?.[1];
    if (found) service = found;
    const exported = service === null ? undefined : EXPORT_CONST.exec(text)?.[1];
    if (exported) {
      rows.push(row(rel, i + 1, "client", service!, exported));
      service = null;
    } else if (text.trim() !== "" && !COMMENT_LINE.test(text)) {
      service = null;
    }
  });
  return rows;
}

/** The innermost symbol holding `line`, null at top level. */
function innermost(symbols: EnclosingSymbol[], line: number): EnclosingSymbol | null {
  let best: EnclosingSymbol | null = null;
  for (const s of symbols) {
    if (
      s.start <= line &&
      line <= s.end &&
      (best === null || s.end - s.start < best.end - best.start)
    )
      best = s;
  }
  return best;
}

const enclosing = (symbols: EnclosingSymbol[], line: number): string | null =>
  innermost(symbols, line)?.qualified ?? null;

/** A line's member chains on `local`, as the last member of each. */
function members(text: string, local: string): string[] {
  const chain = new RegExp(`\\b${local.replaceAll("$", "\\$")}(?:\\.\\w+)+`, "g");
  return [...text.matchAll(chain)].map((m) => m[0].slice(m[0].lastIndexOf(".") + 1));
}

/** The lines that use a name imported from a generated `_pb` file, each member chain on the imported name. */
function usesContracts(
  rootDir: string,
  rel: string,
  content: string,
  lines: string[],
  symbols: EnclosingSymbol[],
): ContractRow[] {
  const rows: ContractRow[] = [];
  for (const m of content.matchAll(TS_JS_NAMED)) {
    const via = resolveTsJs(rootDir, rel, m.groups!.spec!);
    if (via === null || !path.posix.parse(via).name.endsWith("_pb")) continue;
    for (const [imported, local] of braceNames(m.groups!.names!)) {
      lines.forEach((text, i) => {
        if (COMMENT_LINE.test(text)) return;
        for (const member of members(text, local)) {
          rows.push(
            row(rel, i + 1, "uses", `${imported}.${member}`, enclosing(symbols, i + 1), via),
          );
        }
      });
    }
  }
  return rows;
}

const PY_TABLE = /^\s+__table__\s*=\s*(["'])([^"'\n]+)\1/;
const PY_CLASS = /^\s*class\s/;
const SQL_QUERY = /^\s*--\s*name:\s*(\w+)/;
const SQL_TABLE =
  /(?:(?<!\bDISTINCT\s+)\bFROM|\bJOIN|\bINSERT\s+INTO|(?<!\bDO\s+)\bUPDATE)\s+(?:LATERAL\s+|ONLY\s+)?("?[A-Za-z_][\w.]*"?)(?![\w.(])/gi;

/** True when `owner` opens with a `class` line, past its decorators. */
function isClass(lines: string[], owner: EnclosingSymbol): boolean {
  let at = owner.start - 1;
  while (lines[at]?.trimStart().startsWith("@")) at++;
  return PY_CLASS.test(lines[at] ?? "");
}

/** Each class-body `__table__ = "<name>"` of a non-test Python file, provided by its class. */
function pythonContracts(rel: string, lines: string[], symbols: EnclosingSymbol[]): ContractRow[] {
  if (TEST_PATH.test(rel)) return [];
  const rows: ContractRow[] = [];
  lines.forEach((text, i) => {
    const table = PY_TABLE.exec(text);
    const owner = table === null ? null : innermost(symbols, i + 1);
    if (table && owner && isClass(lines, owner)) {
      rows.push(tableRow(rel, i + 1, "provides", table[2]!, owner.qualified));
    }
  });
  return rows;
}

/** `sql` with the inside of each `EXTRACT(...)` blanked, since its `FROM` names no table. */
function withoutExtract(sql: string): string {
  const open = /\bEXTRACT\s*\(/gi;
  let out = sql;
  while (open.exec(out) !== null) {
    let depth = 1;
    let end = open.lastIndex;
    for (; end < out.length && depth > 0; end++) {
      if (out[end] === "(") depth++;
      else if (out[end] === ")") depth--;
    }
    out = out.slice(0, open.lastIndex) + " ".repeat(end - open.lastIndex) + out.slice(end);
  }
  return out;
}

/** One `consumes` row per distinct table each `-- name: <Query>` block of a `.sql` file reads or writes. */
function sqlContracts(rel: string, lines: string[]): ContractRow[] {
  const blocks: { query: string; line: number; body: string[] }[] = [];
  lines.forEach((text, i) => {
    const query = SQL_QUERY.exec(text)?.[1];
    if (query) blocks.push({ query, line: i + 1, body: [] });
    else blocks.at(-1)?.body.push(text.replace(/--.*$/, ""));
  });
  return blocks.flatMap(({ query, line, body }) => {
    const tables = [...withoutExtract(body.join("\n")).matchAll(SQL_TABLE)];
    const names = new Set(tables.map((m) => m[1]!.replaceAll('"', "")));
    return [...names].map((name) => tableRow(rel, line, "consumes", name, query));
  });
}

/**
 * The contract rows of one file's text: a `.proto` file's rpcs, a Go file's procedure constants, a
 * generated TS client's services and the lines that use one, a non-test Python class's
 * `__table__` and the tables a SQL file's queries name. `symbols` are the file's own symbols,
 * flattened. `[]` when nothing matches; never throws, since one bad file must not stop a parse run
 * in `src/cli/code-parse.ts`.
 */
export function fileContracts(
  rootDir: string,
  relPath: string,
  content: string,
  symbols: EnclosingSymbol[],
): ContractRow[] {
  try {
    const ext = path.posix.extname(relPath).toLowerCase();
    const lines = content.split("\n");
    if (ext === ".proto") return protoContracts(relPath, content, lines);
    if (ext === ".go") return goContracts(relPath, lines);
    if (ext === ".py") return pythonContracts(relPath, lines, symbols);
    if (ext === ".sql") return sqlContracts(relPath, lines);
    if (!TS_JS_EXTENSIONS.has(ext)) return [];
    return [
      ...clientContracts(relPath, lines),
      ...usesContracts(rootDir, relPath, content, lines, symbols),
    ];
  } catch {
    return [];
  }
}

type Candidate = { path: string; from: string; id: number; name: string; line: number };

/** The method that serves an rpc: its symbol id, file and start line. */
interface RpcProvider {
  id: number;
  path: string;
  line: number;
}

/** The rpc names declared by a `.proto` file whose method is `symbol`'s name. */
function declaredRpcs(db: sqlite.DatabaseSync, symbol: SymbolRow): string[] {
  const names = db
    .prepare("SELECT DISTINCT name FROM contracts WHERE kind = 'rpc' AND role = 'declares'")
    .all() as { name: string }[];
  const method = symbol.name.slice(symbol.name.lastIndexOf(".") + 1);
  return names.map((r) => r.name).filter((name) => name.endsWith(`/${method}`));
}

/** The one method that serves `rpc`, or null when no method or several could. */
function providerOf(db: sqlite.DatabaseSync, rpc: string): RpcProvider | null {
  const method = rpc.slice(rpc.lastIndexOf("/") + 1);
  const candidates = db
    .prepare(
      `SELECT c.path AS path, i.from_path AS "from", s.id AS id, s.name AS name,
              s.start_line AS line
       FROM contracts c
       JOIN imports i ON i.to_path = c.path
       JOIN symbols s ON s.path = i.from_path AND s.kind = 'method'
       WHERE c.kind = 'rpc' AND c.role = 'procedure' AND c.name = ?`,
    )
    .all(rpc) as unknown as Candidate[];
  const serving = new Map(
    candidates
      .filter(
        (p) =>
          (p.name === method || p.name.endsWith(`.${method}`)) &&
          !TEST_PATH.test(p.from) &&
          path.dirname(p.from) !== path.dirname(p.path),
      )
      .map((p) => [p.id, { id: p.id, path: p.from, line: p.line }]),
  );
  return serving.size === 1 ? [...serving.values()][0]! : null;
}

/** The lines that call `rpc` through a generated client of its service. */
function consumersOfRpc(db: sqlite.DatabaseSync, rpc: string): Consumer[] {
  const slash = rpc.lastIndexOf("/");
  const method = rpc.slice(slash + 1);
  const lowered = method.charAt(0).toLowerCase() + method.slice(1);
  const rows = db
    .prepare(
      `SELECT DISTINCT u.path AS path, u.line AS line, u.symbol AS name
       FROM contracts cl
       JOIN contracts u ON u.via = cl.path
       WHERE cl.kind = 'rpc' AND cl.role = 'client' AND cl.name = ?
         AND u.kind = 'rpc' AND u.role = 'uses' AND u.name = cl.symbol || '.' || ?`,
    )
    .all(rpc.slice(0, slash), lowered) as { path: string; line: number; name: string | null }[];
  return rows.map((r) => ({ project: null, ...r }));
}

/** How long a pairing waits on a writer of each linked project's `code.db`. */
export const LINKED_WAIT_MS = 100;

/** The most linked projects a pairing reads. */
const MAX_LINKED = 3;

type LinkedRoot = { name: string; root: string };

// One process run reads the project registry and every store's links once per root.
const linkedMemo = new Map<string, LinkedRoot[]>();

/**
 * The projects `root` links, plus the installed projects whose store links `root`'s name; each
 * once, by name, the first MAX_LINKED.
 */
export function linkedRoots(root: string): LinkedRoot[] {
  const known = linkedMemo.get(root);
  if (known) return known;
  const found = new Map<string, LinkedRoot>();
  for (const linked of storeLinks(root)) found.set(linked.root, linked);
  const name = projectName(root);
  for (const store of installedStores()) {
    if (found.has(store.root)) continue;
    const links = readStoreSync(store.root, (memory) => memory.links());
    if (links.status === "open" && links.value.includes(name)) {
      found.set(store.root, { name: projectName(store.root), root: store.root });
    }
  }
  found.delete(root);
  const linked = [...found.values()]
    .sort((a, b) => byCodeUnit(a.name, b.name))
    .slice(0, MAX_LINKED);
  linkedMemo.set(root, linked);
  return linked;
}

const dirNames = (file: string): string[] =>
  path.posix
    .dirname(file)
    .split("/")
    .filter((dir) => dir !== ".");

/**
 * True when `provider` is the one candidate that shares a directory name with the consumer's file:
 * a name no other candidate's path holds.
 */
function pairs(consumerPath: string, provider: ContractRow, candidates: ContractRow[]): boolean {
  const shared = new Set(dirNames(consumerPath));
  const others = candidates
    .filter((o) => o.path !== provider.path || o.line !== provider.line)
    .map((o) => dirNames(o.path));
  return dirNames(provider.path).some(
    (dir) => shared.has(dir) && others.every((dirs) => !dirs.includes(dir)),
  );
}

const TABLE_COLUMNS = "path, line, kind, role, name, symbol, via";

function tableRows(db: sqlite.DatabaseSync, role: string, names: string[]): ContractRow[] {
  const marks = names.map(() => "?").join(",");
  return db
    .prepare(
      `SELECT ${TABLE_COLUMNS} FROM contracts
       WHERE kind = 'table' AND role = ? AND name IN (${marks})`,
    )
    .all(role, ...names) as unknown as ContractRow[];
}

/** A linked project whose `code.db` still has files to parse. */
export interface LinkedPending {
  project: string;
  count: number;
}

interface TableConsumers {
  own: Consumer[];
  cross: Consumer[];
  pending: LinkedPending[];
}

/**
 * The queries that read a table `symbol`'s class provides: this project's own and those of its
 * linked projects, each paired with the provider among this project's providers of that table.
 */
function tableConsumers(
  db: sqlite.DatabaseSync,
  root: string,
  symbol: SymbolRow,
  busyMs: number,
): TableConsumers {
  const provided = db
    .prepare(
      `SELECT ${TABLE_COLUMNS} FROM contracts
       WHERE kind = 'table' AND role = 'provides' AND path = ? AND symbol = ?`,
    )
    .all(symbol.path, symbol.qualified) as unknown as ContractRow[];
  const none: TableConsumers = { own: [], cross: [], pending: [] };
  if (provided.length === 0) return none;
  const names = [...new Set(provided.map((p) => p.name))];
  const candidates = tableRows(db, "provides", names);
  const paired = (rows: ContractRow[], project: string | null): Consumer[] =>
    rows
      .filter((c) =>
        provided.some(
          (p) =>
            p.name === c.name &&
            pairs(
              c.path,
              p,
              candidates.filter((o) => o.name === p.name),
            ),
        ),
      )
      .map((c) => ({ project, path: c.path, line: c.line, name: c.symbol }));
  const result: TableConsumers = { ...none, own: paired(tableRows(db, "consumes", names), null) };
  for (const linked of linkedRoots(root)) {
    readCodeDb(
      linked.root,
      (other) => {
        if (other === null) return;
        result.cross.push(...paired(tableRows(other, "consumes", names), linked.name));
        const count = pendingCount(other);
        if (count > 0) result.pending.push({ project: linked.name, count });
      },
      busyMs,
    );
  }
  return result;
}

const byPathLine = (a: Consumer, b: Consumer): number =>
  byCodeUnit(a.path, b.path) || a.line - b.line;

/**
 * The lines that consume `symbol`. For the provider of a declared rpc (the one non-test method, in
 * a file that imports the rpc's Go procedure constant from another package, named for the rpc),
 * the lines that call it. For a class providing a table, the SQL queries that name the table, in
 * this project and in its linked projects: those come after, by project, path and line. `busyMs`
 * is how long a linked `code.db` read waits on a writer. `pending` lists the linked projects whose
 * `code.db` still has files to parse. Empty for any other symbol.
 */
export function consumersOf(
  db: sqlite.DatabaseSync,
  root: string,
  symbol: SymbolRow,
  busyMs: number,
): { consumers: Consumer[]; pending: LinkedPending[] } {
  const rpc =
    symbol.kind === "method"
      ? declaredRpcs(db, symbol)
          .filter((name) => providerOf(db, name)?.id === symbol.id)
          .flatMap((name) => consumersOfRpc(db, name))
      : [];
  const table = tableConsumers(db, root, symbol, busyMs);
  const cross = table.cross.sort((a, b) => byCodeUnit(a.project!, b.project!) || byPathLine(a, b));
  return {
    consumers: [...[...rpc, ...table.own].sort(byPathLine), ...cross],
    pending: table.pending,
  };
}

/** A provider file of a table, in a linked project. */
export interface ProviderFile {
  project: string;
  root: string;
  path: string;
}

/** A provider file and the table it provides that pairs with the consumer file. */
export interface ProviderTable extends ProviderFile {
  table: string;
}

/**
 * One entry per table the queries of `rel` read and a linked project's file provides and pairs
 * with `rel`, by project, path, then table. `busyMs` is how long each `code.db` read waits on a
 * writer.
 */
export function providerTables(root: string, rel: string, busyMs: number): ProviderTable[] {
  const names = readCodeDb(
    root,
    (db) =>
      db === null
        ? []
        : (
            db
              .prepare(
                `SELECT DISTINCT name FROM contracts
                 WHERE kind = 'table' AND role = 'consumes' AND path = ?`,
              )
              .all(rel) as { name: string }[]
          ).map((r) => r.name),
    busyMs,
  );
  if (names.length === 0) return [];
  const found: ProviderTable[] = [];
  for (const linked of linkedRoots(root)) {
    readCodeDb(
      linked.root,
      (other) => {
        if (other === null) return;
        const provided = tableRows(other, "provides", names);
        for (const p of provided) {
          const candidates = provided.filter((o) => o.name === p.name);
          const known = found.some(
            (f) => f.root === linked.root && f.path === p.path && f.table === p.name,
          );
          if (!known && pairs(rel, p, candidates)) {
            found.push({ project: linked.name, root: linked.root, path: p.path, table: p.name });
          }
        }
      },
      busyMs,
    );
  }
  return found.sort(
    (a, b) =>
      byCodeUnit(a.project, b.project) ||
      byCodeUnit(a.path, b.path) ||
      byCodeUnit(a.table, b.table),
  );
}

/**
 * The provider files, in `root`'s linked projects, of every table the queries of `rel` read: the
 * files `consumersOf` pairs `rel` with, found from the other side. Empty for a file that reads no
 * table.
 */
export function providersOf(root: string, rel: string, busyMs: number): ProviderFile[] {
  const files: ProviderFile[] = [];
  for (const { project, root: linkedRoot, path: file } of providerTables(root, rel, busyMs)) {
    if (!files.some((f) => f.root === linkedRoot && f.path === file)) {
      files.push({ project, root: linkedRoot, path: file });
    }
  }
  return files;
}

/** One declared rpc, its provider when one method serves it, and the lines that consume it (none without a provider). */
export interface RpcPair {
  rpc: string;
  provider: RpcProvider | null;
  consumers: Consumer[];
}

/** Every rpc a `.proto` file declares, in code-unit name order, each paired as `consumersOf` pairs it. */
export function rpcPairs(db: sqlite.DatabaseSync): RpcPair[] {
  const names = db
    .prepare("SELECT DISTINCT name FROM contracts WHERE kind = 'rpc' AND role = 'declares'")
    .all() as { name: string }[];
  return names
    .map((r) => r.name)
    .sort(byCodeUnit)
    .map((rpc) => {
      const provider = providerOf(db, rpc);
      const consumers = provider === null ? [] : consumersOfRpc(db, rpc);
      return { rpc, provider, consumers };
    });
}

/**
 * The files `file` shares a contract with: the consumer files of every rpc it provides and the
 * provider files of every rpc it consumes, each file once.
 */
export function contractNeighbours(db: sqlite.DatabaseSync, file: string): string[] {
  const near = new Set<string>();
  for (const { provider, consumers } of rpcPairs(db)) {
    if (provider === null) continue;
    if (provider.path === file) for (const c of consumers) near.add(c.path);
    if (consumers.some((c) => c.path === file)) near.add(provider.path);
  }
  near.delete(file);
  return [...near];
}
