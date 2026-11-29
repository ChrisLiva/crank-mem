// `bun scripts/graph-metrics.ts`: print each registered project's code-graph figures:
// its file and import-edge counts, how many import specifiers that name a repo file resolve,
// how many named-in-project call sites resolve, how many declared rpcs pair a provider with a
// consumer and, with a hand-checked list, how many pairs match it, how many of its queries' reads of
// a table a linked project provides pair with a provider file and, with a hand-checked list, how
// many of those pairs match it, then one pooled line for the edit push.
// A dev script: it reads every `code.db` and writes nothing.

import * as fs from "node:fs";
import * as path from "node:path";
import type * as sqlite from "node:sqlite";
import { readCodeDb, parseable } from "../src/hooks/lib/code-db.ts";
import { calleesOf, type SymbolRow } from "../src/hooks/lib/code-graph.ts";
import { storeLinks } from "../src/hooks/lib/citations.ts";
import { CRANK_DIR, loadConfig } from "../src/hooks/lib/config.ts";
import { LINKED_WAIT_MS, providersOf, rpcPairs, type RpcPair } from "../src/hooks/lib/contracts.ts";
import { specifierShare } from "../src/hooks/lib/imports.ts";
import { projectName } from "../src/hooks/lib/owner.ts";
import { installedStores } from "../src/hooks/lib/registry.ts";
import { readUsage, type UsageLine } from "../src/hooks/lib/usage.ts";
import { editFollowThrough } from "../src/cli/usage-metrics.ts";

const TOP_LEVEL_SYMBOLS = `SELECT id, path, parent_id AS parentId, qualified_name AS qualified, name,
  kind, start_line AS start, end_line AS end FROM symbols WHERE parent_id IS NULL`;

function count(db: sqlite.DatabaseSync, sql: string): number {
  return (db.prepare(sql).get() as { n: number }).n;
}

function percent(part: number, whole: number): string {
  return `${whole === 0 ? 0 : Math.round((100 * part) / whole)}%`;
}

/** Call sites inside a symbol whose name a project symbol defines, and how many of them resolve. */
function resolvedCalls(db: sqlite.DatabaseSync): { resolved: number; named: number } {
  const tops = db.prepare(TOP_LEVEL_SYMBOLS).all() as unknown as SymbolRow[];
  let resolved = 0;
  for (const top of tops) resolved += calleesOf(db, [top]).resolved.length;
  const named = count(
    db,
    `SELECT count(*) AS n FROM calls
     WHERE caller_symbol_id IS NOT NULL AND callee_name IN (SELECT name FROM symbols)`,
  );
  return { resolved, named };
}

/** Import specifiers naming a repo file in every indexed file small enough to parse, and how many resolve. */
function importSpecifiers(
  db: sqlite.DatabaseSync,
  root: string,
): { internal: number; resolved: number } {
  const config = loadConfig(path.join(root, CRANK_DIR));
  const files = db.prepare("SELECT path, size FROM files").all() as unknown as {
    path: string;
    size: number;
  }[];
  const share = { internal: 0, resolved: 0 };
  for (const file of files) {
    if (!parseable(file.path, file.size)) continue;
    let content: string;
    try {
      content = fs.readFileSync(path.join(root, file.path), "utf-8");
    } catch {
      continue;
    }
    const { internal, resolved } = specifierShare(root, file.path, content, config);
    share.internal += internal;
    share.resolved += resolved;
  }
  return share;
}

/** The hand-checked rpc pairs: each line holds `rpc`, its `provider` as `path:line` and its `consumers` as `path:line`. */
const RPC_LIST = path.join(CRANK_DIR, "eval", "contracts-rpc.jsonl");

const at = (p: { path: string; line: number }) => `${p.path}:${p.line}`;
const sameSet = (a: string[], b: string[]) =>
  JSON.stringify([...new Set(a)].sort()) === JSON.stringify([...new Set(b)].sort());

/** Whether the computed pair for a list line's rpc has that line's provider and consumer set; a malformed line is not correct. */
function matches(raw: string, pairs: RpcPair[]): boolean {
  try {
    const want = JSON.parse(raw) as { rpc: string; provider: string; consumers: string[] };
    const got = pairs.find((p) => p.rpc === want.rpc);
    return (
      got?.provider != null &&
      at(got.provider) === want.provider &&
      sameSet(got.consumers.map(at), want.consumers)
    );
  } catch {
    return false;
  }
}

/** How many of the list's lines the computed pairs match, and the line count; null without a list. */
function rpcPairsCorrect(
  root: string,
  pairs: RpcPair[],
): { correct: number; lines: number } | null {
  let text: string;
  try {
    text = fs.readFileSync(path.join(root, RPC_LIST), "utf-8");
  } catch {
    return null;
  }
  const lines = text.split("\n").filter((l) => l.trim() !== "");
  return { correct: lines.filter((l) => matches(l, pairs)).length, lines: lines.length };
}

/** The hand-checked table pairs: each line holds `consumer` as `path:line Query`, its `table` and its `provider` as `project: path`, or null for a pair that must stay unresolved. */
const TABLE_LIST = path.join(CRANK_DIR, "eval", "contracts-table.jsonl");

interface TablePair {
  consumer: string;
  table: string;
  provider: string | null;
}

/** Each table a linked project's models provide, with the `project: path` of each file providing it. */
function linkedProviders(root: string): Map<string, Set<string>> {
  const provided = new Map<string, Set<string>>();
  for (const linked of storeLinks(root)) {
    const rows = readCodeDb(
      linked.root,
      (other) =>
        other === null
          ? []
          : (other
              .prepare(
                "SELECT DISTINCT name, path FROM contracts WHERE kind = 'table' AND role = 'provides'",
              )
              .all() as { name: string; path: string }[]),
      LINKED_WAIT_MS,
    );
    for (const { name, path: file } of rows) {
      provided.set(name, (provided.get(name) ?? new Set()).add(`${linked.name}: ${file}`));
    }
  }
  return provided;
}

/** Every query read of a table a linked project provides by name, with the provider file it pairs with, or null. */
function tablePairs(db: sqlite.DatabaseSync, root: string): TablePair[] {
  const provided = linkedProviders(root);
  const rows = db
    .prepare(
      `SELECT path, line, name, symbol FROM contracts
       WHERE kind = 'table' AND role = 'consumes' ORDER BY path, line, name`,
    )
    .all() as { path: string; line: number; name: string; symbol: string }[];
  const byFile = new Map<string, string[]>();
  const providersFor = (file: string): string[] => {
    if (!byFile.has(file)) {
      byFile.set(
        file,
        providersOf(root, file, LINKED_WAIT_MS).map((f) => `${f.project}: ${f.path}`),
      );
    }
    return byFile.get(file)!;
  };
  return rows
    .filter((r) => provided.has(r.name))
    .map((r) => ({
      consumer: `${r.path}:${r.line} ${r.symbol}`,
      table: r.name,
      provider: providersFor(r.path).find((label) => provided.get(r.name)!.has(label)) ?? null,
    }));
}

/** Whether a list line names a computed pair with its consumer, table and provider; a malformed line is not correct. */
function tableLineMatches(raw: string, pairs: TablePair[]): boolean {
  try {
    const want = JSON.parse(raw) as TablePair;
    return pairs.some(
      (p) => p.consumer === want.consumer && p.table === want.table && p.provider === want.provider,
    );
  } catch {
    return false;
  }
}

/** How many of the table list's lines the computed pairs match, and the line count; null without a list. */
function tablePairsCorrect(
  root: string,
  pairs: TablePair[],
): { correct: number; lines: number } | null {
  let text: string;
  try {
    text = fs.readFileSync(path.join(root, TABLE_LIST), "utf-8");
  } catch {
    return null;
  }
  const lines = text.split("\n").filter((l) => l.trim() !== "");
  return {
    correct: lines.filter((l) => tableLineMatches(l, pairs)).length,
    lines: lines.length,
  };
}

/** One line per figure; a later figure appends its line here. */
function figureLines(db: sqlite.DatabaseSync, root: string): string[] {
  const { resolved, named } = resolvedCalls(db);
  const specifiers = importSpecifiers(db, root);
  const pairs = rpcPairs(db);
  const paired = pairs.filter((p) => p.provider !== null && p.consumers.length > 0).length;
  const listed = rpcPairsCorrect(root, pairs);
  const tables = tablePairs(db, root);
  const tableListed = tablePairsCorrect(root, tables);
  return [
    `files ${count(db, "SELECT count(*) AS n FROM files")}`,
    `import edges ${count(db, "SELECT count(*) AS n FROM imports")}`,
    `import specifiers ${specifiers.resolved} of ${specifiers.internal} (${percent(specifiers.resolved, specifiers.internal)})`,
    `resolved calls ${resolved} of ${named} (${percent(resolved, named)})`,
    `rpc contracts ${paired} of ${pairs.length} paired`,
    ...(listed === null ? [] : [`rpc pairs ${listed.correct} of ${listed.lines} correct`]),
    `table contracts ${tables.filter((t) => t.provider !== null).length} of ${tables.length} paired`,
    ...(tableListed === null
      ? []
      : [`table pairs ${tableListed.correct} of ${tableListed.lines} correct`]),
  ];
}

/** The pooled edit-push line, and the keep rule once each arm holds this many symbols. */
const KEEP_MIN_SYMBOLS = 100;
const KEEP_MIN_POINTS = 10;

function editPushLines(lines: UsageLine[]): string[] {
  const { shown, silent } = editFollowThrough(lines);
  const arm = (a: { symbols: number; followed: number }) =>
    `${a.followed} of ${a.symbols} (${percent(a.followed, a.symbols)})`;
  const out = [`edit push: shown ${arm(shown)}, silent ${arm(silent)}`];
  if (shown.symbols >= KEEP_MIN_SYMBOLS && silent.symbols >= KEEP_MIN_SYMBOLS) {
    const points = Math.round(
      (100 * shown.followed) / shown.symbols - (100 * silent.followed) / silent.symbols,
    );
    out.push(
      `keep rule: shown minus silent = ${points} points (keep at ${KEEP_MIN_POINTS} or more)`,
    );
  }
  return out;
}

const stores = installedStores();
for (const { root } of stores) {
  const name = projectName(root);
  const lines = readCodeDb(root, (db) => (db === null ? null : figureLines(db, root)));
  if (lines === null) console.log(`${name}: code graph not readable`);
  else console.log([name, ...lines.map((line) => `  ${line}`)].join("\n"));
}

// A session's follow can land in another store, so the figure pools every store's lines.
console.log(
  editPushLines(
    stores.flatMap(({ storeDir }) => readUsage(storeDir)).sort((a, b) => a.ts - b.ts),
  ).join("\n"),
);
