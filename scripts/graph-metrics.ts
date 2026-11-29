// `bun scripts/graph-metrics.ts`: print each registered project's code-graph figures:
// its file and import-edge counts, how many import specifiers that name a repo file resolve,
// and how many named-in-project call sites resolve, then one pooled line for the edit push.
// A dev script: it reads every `code.db` and writes nothing.

import * as fs from "node:fs";
import * as path from "node:path";
import type * as sqlite from "node:sqlite";
import { readCodeDb, parseable } from "../src/hooks/lib/code-db.ts";
import { calleesOf, type SymbolRow } from "../src/hooks/lib/code-graph.ts";
import { CRANK_DIR, loadConfig } from "../src/hooks/lib/config.ts";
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

/** One line per figure; a later figure appends its line here. */
function figureLines(db: sqlite.DatabaseSync, root: string): string[] {
  const { resolved, named } = resolvedCalls(db);
  const specifiers = importSpecifiers(db, root);
  return [
    `files ${count(db, "SELECT count(*) AS n FROM files")}`,
    `import edges ${count(db, "SELECT count(*) AS n FROM imports")}`,
    `import specifiers ${specifiers.resolved} of ${specifiers.internal} (${percent(specifiers.resolved, specifiers.internal)})`,
    `resolved calls ${resolved} of ${named} (${percent(resolved, named)})`,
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
