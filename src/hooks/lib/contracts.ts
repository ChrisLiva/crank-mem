import * as path from "node:path";
import type * as sqlite from "node:sqlite";
import type { SymbolRow } from "./code-graph.ts";
import { braceNames, resolveTsJs, TS_JS_NAMED } from "./imports.ts";
import { byCodeUnit, TEST_PATH } from "./indexable.ts";

// The contracts table: per-file text facts about an interface two files share without importing
// each other, here an rpc named by a `.proto` file. Extraction stores each file's own facts; the
// roles pair at query time, so no stored row depends on another file.

export interface ContractRow {
  path: string;
  line: number;
  kind: "rpc";
  /** `declares` (a `.proto` rpc), `procedure` (a Go constant), `client` (a generated service export) or `uses` (a call through one). */
  role: "declares" | "procedure" | "client" | "uses";
  /** `<pkg>.<Service>/<Rpc>` for `declares` and `procedure`, `<pkg>.<Service>` for `client`, `<Name>.<member>` for `uses`. */
  name: string;
  /** The exported name for `client`, the enclosing symbol's qualified name for `uses`. */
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

const PROTO_PACKAGE = /^\s*package\s+([\w.]+)\s*;/m;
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
function enclosing(symbols: EnclosingSymbol[], line: number): string | null {
  let best: EnclosingSymbol | null = null;
  for (const s of symbols) {
    if (
      s.start <= line &&
      line <= s.end &&
      (best === null || s.end - s.start < best.end - best.start)
    )
      best = s;
  }
  return best?.qualified ?? null;
}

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

/**
 * The contract rows of one file's text: a `.proto` file's rpcs, a Go file's procedure constants, a
 * generated TS client's services and the lines that use one. `symbols` are the file's own symbols,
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

/**
 * The lines that consume `symbol` when it is the provider of a declared rpc: the one non-test
 * method, in a file that imports the rpc's Go procedure constant from another package, that is
 * named for the rpc. Ordered by path then line; empty for any other symbol.
 */
export function consumersOf(db: sqlite.DatabaseSync, symbol: SymbolRow): Consumer[] {
  if (symbol.kind !== "method") return [];
  const consumers = declaredRpcs(db, symbol)
    .filter((rpc) => providerOf(db, rpc)?.id === symbol.id)
    .flatMap((rpc) => consumersOfRpc(db, rpc));
  return consumers.sort((a, b) => byCodeUnit(a.path, b.path) || a.line - b.line);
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
