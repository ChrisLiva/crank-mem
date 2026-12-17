# Plan 016: Resolve graph seeds with SQL lookups instead of loading the whole code graph into JS

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md` — unless a reviewer dispatched you and told you they
> maintain the index.
>
> **Drift check (run first)**: `git diff --stat f3a2e77..HEAD -- src/hooks/lib/related-files.ts src/hooks/lib/code-db.ts tests/related-files.test.ts tests/graph-cli.test.ts`
> If any in-scope file changed since this plan was written, compare the
> "Current state" excerpts against the live code before proceeding; on a
> mismatch, treat it as a STOP condition.

## Status

- **Priority**: P2
- **Effort**: M
- **Risk**: MED
- **Depends on**: none. Land it **before** `plans/018-move-search-core-out-of-recall-cli.md` and `plans/017-share-one-sqlite-store-opener.md`. 018 moves code in `src/cli/recall.ts`, which calls `relatedFiles`. 017 edits `src/hooks/lib/code-db.ts`.
- **Category**: perf
- **Planned at**: commit `f3a2e77`, 2026-12-16

## Why this matters

`relatedFiles` and `namedFiles` in `src/hooks/lib/related-files.ts` turn a query's path-like and identifier-shaped words into "seed" files and their one-hop neighbours. Before matching a single word, both functions load **every** row of `files`, `imports`, `symbols` and `namespaces` from `.crank/code.db` into JS, and they lowercase every symbol name.

They run on these paths:
- every `crank-mem search`
- every dashboard search
- each subagent's first tool call (the PostToolUse brief hook, through `briefPush`)
- the prompt push (`promptPush`)

The advisor timed `namedFiles` on a synthetic `code.db` built with the real schema:
- **119–123 ms** at 20,000 files / 300,000 symbols
- **8 ms** at 2,000 files / 20,000 symbols

Most of that time is spent on files the query never names.

`pendingFiles` in `src/hooks/lib/code-db.ts` also reads every `files` row and filters in JS: 7 ms at 20,000 rows. Its callers include session start, the daemon sweep and `contracts.ts`.

A prototype of this plan, written and checked by the advisor, gives the same output on 975 queries and cuts the times to:
- `namedFiles`: **47 ms** (from 119 ms)
- `relatedFiles`: **50 ms** (from 126 ms)
- `pendingCount`: **1.7 ms** (from 7.1 ms)

Optional Phase B, which needs the owner's approval because it bumps the `code.db` schema, brings the symbol lookup down from ~45 ms to ~0.1 ms.

## Current state

Files involved:
- `src/hooks/lib/related-files.ts`: seeds and neighbours of a query over `code.db`. All of the JS loading lives here.
- `src/hooks/lib/code-db.ts`: the `code.db` schema, every open, and `pendingFiles` / `pendingCount`.
- `tests/related-files.test.ts`: black-box tests of `relatedFiles` over real parsed projects. These pin seed order, both edge directions, the 5-file term cap, the 20-seed and 100-neighbour caps, C# `using` edges and symbol seeds.
- Callers. They need no change; this is listed so you know the blast radius:
  - `src/hooks/lib/push-select.ts:193` (`namedFiles` in `briefPush`)
  - `src/hooks/lib/push-select.ts:258` (`relatedFiles` in `promptPush`)
  - `src/cli/recall.ts:397`
  - `src/cli/dashboard-server.ts:173`
  - `scripts/recall-eval.ts:99`
  - `scripts/replay/simulate.ts:278`

`src/hooks/lib/related-files.ts:22-43`: the whole-graph load:

```ts
/** Each file `code.db` holds, in code-unit path order, with its imports, lowercased symbol names and C# namespaces. */
function nodes(db: sqlite.DatabaseSync): Map<string, Node> {
  const out = new Map<string, Node>();
  const files = db.prepare("SELECT path FROM files").all() as { path: string }[];
  for (const { path: file } of files.sort((a, b) => byCodeUnit(a.path, b.path))) {
    out.set(file, { imports: [], symbols: [], declares: [], uses: [] });
  }
  const fill = (sql: string, add: (node: Node, a: string, b: string) => void): void => {
    for (const row of db.prepare(sql).all() as { file: string; a: string; b: string }[]) {
      const node = out.get(row.file);
      if (node) add(node, row.a, row.b);
    }
  };
  fill("SELECT from_path AS file, to_path AS a, '' AS b FROM imports", (n, a) => n.imports.push(a));
  fill("SELECT path AS file, name AS a, qualified_name AS b FROM symbols", (n, a, b) =>
    n.symbols.push(a.toLowerCase(), b.toLowerCase()),
  );
  fill("SELECT path AS file, namespace AS a, role AS b FROM namespaces", (n, a, role) =>
    (role === "declares" ? n.declares : n.uses).push(a),
  );
  return out;
}
```

`src/hooks/lib/related-files.ts:53-62` and `71-80`: matching a term, done once per term over every file:

```ts
function matchesPath(term: string, file: string): boolean {
  const lower = file.toLowerCase();
  const base = path.posix.basename(lower);
  return (
    term === lower ||
    (term.includes("/") && lower.endsWith(`/${term}`)) ||
    term === base ||
    term === base.slice(0, base.length - path.posix.extname(base).length)
  );
}
```

```ts
/** The files one term names, in code-unit path order; none when it names more than 5. */
function hitsOf(graph: Map<string, Node>, term: string): Seed[] {
  const hits: Seed[] = [];
  for (const [file, node] of graph) {
    const byPath = matchesPath(term, file);
    const bySymbol = node.symbols.includes(term);
    if (byPath || bySymbol) hits.push({ file, byPath, terms: bySymbol ? [term] : [] });
  }
  return hits.length > MAX_TERM_FILES ? [] : hits;
}
```

`src/hooks/lib/related-files.ts:135-147`: adjacency built for **every** file, although only the seeds' entries are read (`near.get(file)` in `fileEdges`, line 159):

```ts
/** Each file's distinct neighbours over both edge directions, files in the graph only. */
function adjacency(graph: Map<string, Node>): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const link = (a: string, b: string): void => {
    out.set(a, (out.get(a) ?? new Set<string>()).add(b));
  };
  for (const [from, to] of edges(graph)) {
    if (from === to || !graph.has(from) || !graph.has(to)) continue;
    link(from, to);
    link(to, from);
  }
  return out;
}
```

`src/hooks/lib/related-files.ts:185-205`: the two exported entry points:

```ts
/** The files a query names by path or by a symbol they define, without the neighbour walk. */
export function namedFiles(db: sqlite.DatabaseSync, text: string): string[] {
  return seedsOf(nodes(db), text)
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
  const graph = nodes(db);
  const starting = seedsOf(graph, text).slice(0, MAX_SEEDS);
  const isSeed = new Set(starting.map((s) => s.file));
  const near = adjacency(graph);
```

`src/hooks/lib/code-db.ts:434-456`: `pendingFiles`. `pendingCount` (line 462) and `pendingPaths` (line 458) wrap it:

```ts
/** The parseable files whose size or mtime differs from their parse stamp (a null stamp differs), in `files` order. */
export function pendingFiles(db: sqlite.DatabaseSync): PendingFile[] {
  const rows = db
    .prepare(
      "SELECT path, size, mtime_ms, parsed_size, parsed_mtime_ms, write_count, churn_rank FROM files",
    )
    .all() as {
    path: string;
    size: number;
    mtime_ms: number;
    parsed_size: number | null;
    parsed_mtime_ms: number | null;
    write_count: number;
    churn_rank: number | null;
  }[];
  return rows
    .filter(
      (row) =>
        parseable(row.path, row.size) &&
        (row.parsed_size !== row.size || row.parsed_mtime_ms !== row.mtime_ms),
    )
    .map((row) => ({ path: row.path, writeCount: row.write_count, churnRank: row.churn_rank }));
}
```

The indexes that exist today (`src/hooks/lib/code-db.ts:133-142`). Phase A uses only these:

```sql
CREATE INDEX IF NOT EXISTS symbols_name ON symbols(name);
CREATE INDEX IF NOT EXISTS symbols_path ON symbols(path);
CREATE INDEX IF NOT EXISTS calls_callee_name ON calls(callee_name);
CREATE INDEX IF NOT EXISTS calls_path ON calls(path);
CREATE INDEX IF NOT EXISTS imports_to_path ON imports(to_path);
CREATE INDEX IF NOT EXISTS namespaces_path ON namespaces(path);
```

`imports` has `PRIMARY KEY (from_path, to_path)`, so `WHERE from_path = ?` is indexed too. `symbols_name` is a case-sensitive (BINARY) index, and terms arrive lowercased, so it cannot serve a case-insensitive lookup. That is why Phase A still scans `symbols` once per call, in SQLite rather than in JS.

**Schema rule** (from `CLAUDE.md`): "A `CODE_SCHEMA_VERSION` rise leaves every registered `code.db` unreadable to the new code until `crank-mem upgrade --all` and then `crank-mem scan` in each project". `code-db.ts:12-14` says the store "is derived data: a corrupt or other-version file is deleted and rebuilt, never migrated". Adding any index means a version bump. Phase A therefore adds none; Phase B does, and only with approval.

Behaviour that must stay **identical**: every value `namedFiles`, `relatedFiles` and `pendingFiles` return, including order and floating-point weights. Specifically:
- seeds in term order, with each term's hits in code-unit path order (`byCodeUnit`)
- a term naming more than 5 files seeds nothing (`MAX_TERM_FILES`)
- at most 20 seeds, at most 100 neighbours
- a symbol term matches a symbol's `name` **or** `qualified_name`, lowercased with JS `toLowerCase()`, so `Class.method` seeds work
- a symbol row or import whose path is not a `files` row is ignored
- a C# namespace declared by more than 10 `namespaces` rows (rows, counted with duplicates, among rows whose path is a `files` row) adds no edge

The one accepted difference is that SQLite's `NOCASE` folds only ASCII `A-Z`. An ASCII query term no longer matches a symbol whose name contains a non-ASCII character that JS lowercases to ASCII. The only such character is U+212A KELVIN SIGN, which lowercases to `k`. Non-ASCII **terms** keep an exact JS path.

Conventions:
- Comments keep only a current constraint; see the `withLock` comments in `src/hooks/lib/lock.ts`.
- Doc comments are one-line `/** … */` above each function, as in the excerpts above.
- `src/hooks/` imports only `node:` modules. `tests/hooks-imports.test.ts` scans source text by regex, so do not write a string literal `"import"` followed by a quote anywhere.
- SQL values are always bound with `?`. Never interpolate a value; an interpolated `?` placeholder list is fine.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Typecheck | `bun run typecheck` | exit 0, no output after the `$ tsc` line |
| Format | `bun run format` then `bun run format:check` | exit 0, "All matched files use the correct format." |
| Lint | `bun run lint:health` | exit 0 (complexity warnings are normal) |
| Focused tests | `bun test tests/related-files.test.ts tests/graph-cli.test.ts tests/push-replay.test.ts tests/subagent-brief.test.ts tests/recall-cli.test.ts` | all pass, 0 fail |
| Full suite | `caffeinate -i bun run test` | 0 fail in both lanes. The baseline at `f3a2e77` is 1,382 + 50 pass, about 2 min. |

Tests need `crank-mem setup` run once on the machine. It has been run on the planning machine; if `tests/embedder.test.ts` fails with a missing model, run `bun src/cli/main.ts setup` first.

## Scope

**In scope** (the only files you should modify):
- `src/hooks/lib/related-files.ts`
- `src/hooks/lib/code-db.ts`: only `pendingFiles` in Phase A; in Phase B also `SCHEMA` and `CODE_SCHEMA_VERSION`
- `tests/related-files.test.ts`: add tests
- `tests/graph-cli.test.ts`: only if Phase B needs a fixture change there

Scratch files (the benchmark and the differential check) go in a temp directory **outside** the repo. Never commit them.

**Out of scope** (do NOT touch, even though they look related):
- `src/hooks/lib/push-select.ts`, `src/cli/recall.ts`, `src/cli/dashboard-server.ts`, `scripts/*`: the callers. Their signatures do not change.
- `src/hooks/lib/code-graph.ts` (`callerFiles`, `calleeFiles`, `callEdgeFiles`, `symbolsNamed`): already indexed per file, and not part of this finding.
- `graphCounts`, `graphHealth` and `refreshFileFacts` in `code-db.ts`: they also read whole tables, but they are a different finding with different callers.
- The repo's own `.crank/` directory: read it only through the differential script, never write it.
- Phase B, unless approved (see Step 6).

## Git workflow

- Branch: `advisor/016-resolve-graph-seeds-in-sql`
- Use Conventional Commits that explain why, matching `git log`, e.g. `perf(text): rank matching passages once instead of once per page`. Suggested messages:
  - `perf(graph): resolve query seeds with indexed lookups instead of loading the whole graph`
  - `perf(graph): filter pending files by their parse stamp in SQL`
- Do NOT push or open a PR.

## Steps

### Step 1: Snapshot the current behaviour and time it

Do this **before** editing any source file.

```sh
export P016=$(mktemp -d)
R=$(git rev-parse --show-toplevel)
sed -e "s#from \"\./#from \"$R/src/hooks/lib/#" "$R/src/hooks/lib/related-files.ts" > "$P016/related-files-old.ts"
sed -e "s#from \"\./#from \"$R/src/hooks/lib/#" "$R/src/hooks/lib/code-db.ts" > "$P016/code-db-old.ts"
```

Create `$P016/bench.ts` with exactly this content:

```ts
// Usage: bun bench.ts <repo root> <files> <symbolsPerFile>
// Builds a synthetic code.db with the real schema under a temp root and times the graph seed reads.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
const repo = process.argv[2]!;
const FILES = Number(process.argv[3] ?? 20000);
const PER = Number(process.argv[4] ?? 15);
const { openCodeDb, pendingCount } = await import(path.join(repo, "src/hooks/lib/code-db.ts"));
const { namedFiles, relatedFiles } = await import(path.join(repo, "src/hooks/lib/related-files.ts"));
const root = fs.mkdtempSync(path.join(os.tmpdir(), "p016-"));
fs.mkdirSync(path.join(root, ".crank"));
const w = openCodeDb(root, "write");
if (w.status !== "open") throw new Error(`open ${w.status}`);
const db = w.db;
db.exec("BEGIN");
const f = db.prepare("INSERT INTO files (path,size,mtime_ms,tokens,description,generated,parsed_size,parsed_mtime_ms) VALUES (?,?,?,?,?,0,?,?)");
const s = db.prepare("INSERT INTO symbols (path,parent_id,qualified_name,name,kind,start_line,end_line,tokens) VALUES (?,NULL,?,?,'function',1,2,10)");
const im = db.prepare("INSERT OR IGNORE INTO imports (from_path,to_path) VALUES (?,?)");
for (let i = 0; i < FILES; i++) {
  const p = `pkg${i % 200}/mod${i}/file${i}.ts`;
  f.run(p, 1000, 1, 100, "d", 1000, i % 10 === 0 ? 2 : 1);
  for (let j = 0; j < PER; j++) s.run(p, `Cls${i}.fnName${i}_${j}`, `fnName${i}_${j}`);
  if (i > 0) im.run(p, `pkg${(i - 1) % 200}/mod${i - 1}/file${i - 1}.ts`);
}
db.exec("COMMIT");
const prompt = "please fix fnName42_3 in pkg7/mod407/file407.ts and look at Cls99.fnName99_1 and the file1234.ts helper";
const time = (name: string, fn: () => unknown) => {
  fn();
  const runs: number[] = [];
  for (let k = 0; k < 5; k++) { const t = performance.now(); fn(); runs.push(performance.now() - t); }
  runs.sort((a, b) => a - b);
  console.log(`${name} median ${runs[2]!.toFixed(1)} ms`);
};
time("namedFiles", () => namedFiles(db, prompt));
time("relatedFiles", () => relatedFiles(db, prompt));
time("pendingCount", () => pendingCount(db));
console.log(JSON.stringify({ named: namedFiles(db, prompt), related: relatedFiles(db, prompt), pending: pendingCount(db) }).slice(0, 400));
db.close();
fs.rmSync(root, { recursive: true, force: true });
```

Create `$P016/diff.ts` with exactly this content. It compares the saved old functions with the live ones on a synthetic graph and on the repo's own `code.db`. It opens the repo's `code.db` read-only through `openCodeDb(..., "read")`, the same way the hooks do. It uses the `query` field of every `.crank/eval/*-set.jsonl` file that exists; those files are git-ignored and may be absent, in which case only the built-in queries run.

```ts
// Usage: bun diff.ts <repo root> <dir holding related-files-old.ts and code-db-old.ts> [<root whose .crank/code.db to compare on>]
// Compares the old and current namedFiles, relatedFiles and pendingFiles on a synthetic graph and on the repo's own code.db.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
const [repo, oldDir] = [process.argv[2]!, process.argv[3]!];
const liveRoot = process.argv[4] ?? repo;
const cur = await import(path.join(repo, "src/hooks/lib/related-files.ts"));
const curDb = await import(path.join(repo, "src/hooks/lib/code-db.ts"));
const old = await import(path.join(oldDir, "related-files-old.ts"));
const oldDb = await import(path.join(oldDir, "code-db-old.ts"));

function synthetic(): { db: any; root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "p016d-"));
  fs.mkdirSync(path.join(root, ".crank"));
  const db = curDb.openCodeDb(root, "write").db;
  db.exec("BEGIN");
  const f = db.prepare("INSERT INTO files (path,size,mtime_ms,tokens,description,generated,parsed_size,parsed_mtime_ms) VALUES (?,?,?,?,?,0,?,?)");
  const s = db.prepare("INSERT INTO symbols (path,parent_id,qualified_name,name,kind,start_line,end_line,tokens) VALUES (?,NULL,?,?,'function',1,2,10)");
  const im = db.prepare("INSERT OR IGNORE INTO imports (from_path,to_path) VALUES (?,?)");
  const ns = db.prepare("INSERT INTO namespaces (path,namespace,role) VALUES (?,?,?)");
  for (let i = 0; i < 3000; i++) {
    const ext = [".ts", ".cs", ".py", ".md", ".tsx"][i % 5];
    const p = `Pkg${i % 40}/Mod${i}/File${i}${ext}`;
    f.run(p, i % 7 === 0 ? 300000 : 1000, 1, 100, "d", i % 3 === 0 ? null : 1000, i % 11 === 0 ? 2 : 1);
    for (let j = 0; j < 6; j++) s.run(p, `Cls${i}.fnName${i}_${j}`, j === 5 ? `Ärger${i}` : `fnName${i}_${j}`);
    s.run(p, "Common.run", "run");
    if (i > 0) im.run(p, `Pkg${(i - 1) % 40}/Mod${i - 1}/File${i - 1}${[".ts", ".cs", ".py", ".md", ".tsx"][(i - 1) % 5]}`);
    if (i % 9 === 0) im.run(p, `missing/not-in-files${i}.ts`);
    if (ext === ".cs") {
      ns.run(p, `Ns${i % 30}`, i % 2 === 0 ? "declares" : "uses");
      if (i % 4 === 0) ns.run(p, `Ns${i % 30}`, "declares");
    }
  }
  s.run("ghost/not-a-file.ts", "ghostFn", "ghostFn");
  db.exec("COMMIT");
  return { db, root };
}

const queries: string[] = [
  "fix fnName42_3 in Pkg2/Mod42/File42.ts", "look at cls99.fnname99_1 and file1234.ts", "File7 File8 file9.cs",
  "Mod5/File5.py is broken", "ärger17 and Ärger18 matter", "common.run and run_thing", "ghostFn in ghost/not-a-file.ts",
  "plain words seed nothing at all", "Ns3 namespace in Pkg3/Mod3/File3.cs and Pkg13/Mod13/File13.cs", "src/ trailing/ slash/",
];
for (const file of fs.existsSync(path.join(liveRoot, ".crank/eval")) ? fs.readdirSync(path.join(liveRoot, ".crank/eval")) : []) {
  if (!file.endsWith("-set.jsonl")) continue;
  for (const line of fs.readFileSync(path.join(liveRoot, ".crank/eval", file), "utf8").split("\n")) {
    try { const q = JSON.parse(line).query; if (typeof q === "string") queries.push(q); } catch {}
  }
}

let checked = 0, bad = 0;
function compare(label: string, db: any) {
  for (const q of queries) {
    for (const [name, a, b] of [
      ["namedFiles", old.namedFiles(db, q), cur.namedFiles(db, q)],
      ["relatedFiles", old.relatedFiles(db, q), cur.relatedFiles(db, q)],
    ] as const) {
      checked++;
      if (JSON.stringify(a) !== JSON.stringify(b)) { bad++; if (bad <= 5) console.log(`DIFF ${label} ${name} ${JSON.stringify(q)}\n old ${JSON.stringify(a).slice(0, 300)}\n new ${JSON.stringify(b).slice(0, 300)}`); }
    }
  }
  checked++;
  if (JSON.stringify(oldDb.pendingFiles(db)) !== JSON.stringify(curDb.pendingFiles(db))) { bad++; console.log(`DIFF ${label} pendingFiles`); }
}
const syn = synthetic();
compare("synthetic", syn.db);
syn.db.close();
fs.rmSync(syn.root, { recursive: true, force: true });
const live = curDb.openCodeDb(liveRoot, "read", 1000);
if (live.status === "open") { compare("repo", live.db); live.db.close(); } else console.log(`repo code.db ${live.status}; skipped`);
console.log(`${queries.length} queries, ${checked} comparisons, ${bad} differ`);
process.exit(bad === 0 ? 0 : 1);
```

Record the "before" numbers in your report:

```sh
bun "$P016/bench.ts" "$R" 20000 15
bun "$P016/diff.ts" "$R" "$P016"
```

**Verify**:
- `bench.ts` prints three `median` lines. On the planning machine they were `namedFiles median 119.1 ms`, `relatedFiles median 125.6 ms` and `pendingCount median 7.1 ms`; yours will differ.
- `diff.ts` ends with `<n> queries, <m> comparisons, 0 differ` and exits 0, since nothing has changed yet. If the repo has no `.crank/code.db`, it also prints `repo code.db missing; skipped`; that is acceptable.

### Step 2: Replace the whole-graph load with per-call file names and one symbol query

In `src/hooks/lib/related-files.ts`:

1. Delete `interface Node` and `function nodes`.
2. Add a `FileName` record and `fileNames`. It is the single `SELECT path FROM files`, sorted with `byCodeUnit`, with the three lowercased names that `matchesPath` compares computed once per call instead of once per term:

```ts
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
```

3. Add `symbolFiles`. ASCII terms go through **one** SQLite query with `COLLATE NOCASE` as a prefilter, and every returned row is re-checked in JS with `toLowerCase()`, so the match rule stays the old one. Only when some term contains a non-ASCII character does it also read all symbols, which keeps the old exact behaviour for those terms:

```ts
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
```

4. Change `matchesPath` to take a `FileName`. The four conditions stay the same, in the same order:

```ts
function matchesPath(term: string, name: FileName): boolean {
  return (
    term === name.lower ||
    (term.includes("/") && name.lower.endsWith(`/${term}`)) ||
    term === name.base ||
    term === name.stem
  );
}
```

5. Change `hitsOf` and `seedsOf`. Keep both doc comments word for word. `seedsOf` now takes `(db, names, text)`, returns `[]` at once when `terms(text)` is empty, and calls `symbolFiles` **once** for all terms:

```ts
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

function seedsOf(db: sqlite.DatabaseSync, names: FileName[], text: string): Seed[] {
  const seeds = new Map<string, Seed>();
  const all = terms(text);
  if (all.length === 0) return [];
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
```

6. Make `namedFiles` and `relatedFiles` skip every table read when the text has no seeding term. Add `if (terms(text).length === 0) return [];` at the top of `namedFiles`, and the same with `{ seeds: [], neighbours: [] }` after the `db === null` line of `relatedFiles`. Then use `seedsOf(db, fileNames(db), text)` in `namedFiles`. Leave `relatedFiles` for Step 3.

**Verify**: `bun run typecheck` reports an error **only** about the now-missing `graph` / `nodes` / `adjacency` names inside `relatedFiles`, `neighboursOf` and `fileEdges`. Step 3 fixes those. Any other error is a STOP condition.

### Step 3: Build adjacency for the seeds only

Delete `importEdges`, `declaringFiles`, `namespaceEdges`, `edges` and `adjacency`. Put `nearOf` in their place: the same neighbours `adjacency(graph).get(file)` gave, read with indexed per-file queries. Keep these rules:
- duplicate `namespaces` rows still count toward the 10-file cap
- rows whose path is not a `files` row are dropped first
- a file is never its own neighbour

```ts
/** The files one import or C# `using` away from `file`, both directions, files in `known` only. */
function nearOf(db: sqlite.DatabaseSync, known: Set<string>, file: string): Set<string> {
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
  const own = db.prepare("SELECT namespace, role FROM namespaces WHERE path = ?").all(file) as {
    namespace: string;
    role: string;
  }[];
  const rows = db.prepare("SELECT path, role FROM namespaces WHERE namespace = ?");
  for (const ns of new Set(own.map((r) => r.namespace))) {
    const all = (rows.all(ns) as { path: string; role: string }[]).filter((r) => known.has(r.path));
    const declaring = all.filter((r) => r.role === "declares").map((r) => r.path);
    if (declaring.length > MAX_DECLARING_FILES) continue;
    const users = all.filter((r) => r.role !== "declares").map((r) => r.path);
    if (users.includes(file)) for (const d of declaring) add(d);
    if (declaring.includes(file)) for (const u of users) add(u);
  }
  return out;
}
```

Then rewire the callers:
- `fileEdges(db, known, file)`: its first spread becomes `...nearOf(db, known, file)`. Keep the doc comment.
- `neighboursOf(db, known, seed)`: replace `graph`/`near` with `known: Set<string>`. Its last line becomes `return new Set([...around].filter((n) => known.has(n)));`.
- `relatedFiles`: replace `const graph = nodes(db);` … `const near = adjacency(graph);` with

```ts
  const names = fileNames(db);
  const known = new Set(names.map((n) => n.file));
  const starting = seedsOf(db, names, text).slice(0, MAX_SEEDS);
  const isSeed = new Set(starting.map((s) => s.file));
```

  and call `neighboursOf(db, known, seed)`. Leave the weight loop, the sort and the slice **unchanged**.

**Verify**:
- `bun run typecheck` → exit 0
- `bun test tests/related-files.test.ts` → 8 pass, 0 fail
- `grep -n "nodes(\|adjacency(\|importEdges\|namespaceEdges\|declaringFiles\|interface Node" src/hooks/lib/related-files.ts` → no output

### Step 4: Filter pending files by their parse stamp in SQL

In `src/hooks/lib/code-db.ts` → `pendingFiles`:
- Append `WHERE parsed_size IS NOT size OR parsed_mtime_ms IS NOT mtime_ms` to the SELECT. `IS NOT` treats a null stamp as different, as the JS `!==` did.
- Reduce the JS filter to `.filter((row) => parseable(row.path, row.size))`.
- Add no `ORDER BY` and no index. The plain table scan keeps the "in `files` order" the doc comment promises, and the differential script checks it.

**Verify**: `bun test tests/graph-cli.test.ts tests/daemon.serial.test.ts` → 0 fail.

### Step 5: Prove identical output and measure

```sh
bun "$P016/diff.ts" "$(git rev-parse --show-toplevel)" "$P016"
bun "$P016/bench.ts" "$(git rev-parse --show-toplevel)" 20000 15
```

**Verify**:
- `diff.ts` ends with `… 0 differ` and exits 0. On the planning machine it ran 975 queries and 3,902 comparisons; your count depends on which eval sets exist.
- `bench.ts` `namedFiles` median is at most 60% of the Step 1 figure (planning machine: 119 ms → 47 ms).
- `pendingCount` median is at most 50% of Step 1 (7.1 ms → 1.7 ms).

Then run the gates: `bun run format && bun run format:check && bun run typecheck && bun run lint:health && caffeinate -i bun run test`. Each one must succeed (0 fail). Commit (two commits, as in Git workflow).

### Step 6 (Phase B, gated): index lowercased symbol names

**Do this step only if the row for plan 016 in `plans/README.md` says "Phase B approved".** Otherwise stop after Step 5, and in your report give the Step 1 and Step 5 numbers and say Phase B is waiting for the owner's decision.

Phase B costs this: `CODE_SCHEMA_VERSION` goes from 6 to 7, so every registered project's `code.db` is rebuilt on its next open, and each owner must run `crank-mem upgrade --all` and then `crank-mem scan` per project.

If approved:
1. Set `const CODE_SCHEMA_VERSION = 7;` in `src/hooks/lib/code-db.ts`.
2. Append these two lines to `SCHEMA`, after `symbols_path`:

   ```sql
   CREATE INDEX IF NOT EXISTS symbols_lower_name ON symbols(lower(name));
   CREATE INDEX IF NOT EXISTS symbols_lower_qualified ON symbols(lower(qualified_name));
   ```

3. In `symbolFiles`, change the ASCII query's WHERE clause to `WHERE lower(name) IN (${list}) OR lower(qualified_name) IN (${list})`. SQLite's `lower()`, like `NOCASE`, folds only ASCII, so the non-ASCII fallback stays.

**Verify**:
- `bun -e 'const m=require("node:sqlite");const d=new m.DatabaseSync(":memory:");d.exec("CREATE TABLE symbols(path,name,qualified_name);CREATE INDEX symbols_lower_name ON symbols(lower(name));CREATE INDEX symbols_lower_qualified ON symbols(lower(qualified_name))");console.log(JSON.stringify(d.prepare("EXPLAIN QUERY PLAN SELECT path FROM symbols WHERE lower(name) IN (?) OR lower(qualified_name) IN (?)").all("a","a")))'` → the output names `symbols_lower_name` and `symbols_lower_qualified`.
- `diff.ts` still `0 differ`, and the `bench.ts` `namedFiles` median is under 10 ms.
- Full gates pass. Commit as `perf(graph)!: index lowercased symbol names for seed lookups`, with a body that says every `code.db` is rebuilt and the owner must run `crank-mem upgrade --all` then `crank-mem scan`.

## Test plan

Add to `tests/related-files.test.ts`. Follow that file's existing tests: build a project with its `project({...})` helper or `graphProject`, then assert on `rel(root, text)` / `weighted(root, text)`.

1. **"a text with no seeding term reads nothing and seeds nothing"**: on any small project, `rel(root, "plain words only")` equals `{ seeds: [], neighbours: [] }`.
2. **"a symbol term matches its name in any ASCII case"**: a project whose `a.ts` declares `export function fetchUserData() {}`, built with `project({ "a.ts": { declares: ["fetchUserData"] } })`. Both `rel(root, "look at FetchUserdata")` and `rel(root, "look at fetchUserDATA")` have `seeds` equal to `["a.ts"]`. Each term is identifier-shaped because it holds a lowercase-then-uppercase pair, and lowercased it equals `fetchuserdata`.
3. **"a non-ASCII symbol term still seeds its file"**: a project whose `b.ts` declares `export function Ärger_x() {}`. `rel(root, "ärger_x")` seeds `b.ts`.

Run: `bun test tests/related-files.test.ts` → 11 pass (8 existing + 3 new), 0 fail.

The differential script in Step 5 is the main equivalence check. The unit tests pin the new behaviour so a later rewrite keeps it.

## Done criteria

- [ ] `bun run typecheck` exits 0
- [ ] `bun run format:check` exits 0
- [ ] `bun run lint:health` exits 0
- [ ] `caffeinate -i bun run test` reports 0 fail in both lanes
- [ ] `bun test tests/related-files.test.ts` → 11 pass
- [ ] `bun "$P016/diff.ts" <repo> "$P016"` prints `0 differ` and exits 0
- [ ] `bench.ts` `namedFiles` median ≤ 60% of the Step 1 median; `pendingCount` ≤ 50%
- [ ] `grep -n "function nodes\|function adjacency" src/hooks/lib/related-files.ts` → no output
- [ ] `git status --porcelain` lists only in-scope files, and no scratch file is in the repo
- [ ] `plans/README.md` row for 016 updated (and Phase B noted as done or awaiting approval)

## STOP conditions

Stop and report back (do not improvise) if:

- The excerpts in "Current state" do not match the live files.
- `diff.ts` reports **any** difference after Step 3 or Step 4. Paste the first `DIFF` lines. Do not change a test or the script to make it pass. Order, weights and the 5/10/20/100 caps must match exactly.
- The `COLLATE NOCASE IN (...)` query fails to prepare under bun or node, for example because the runtime's SQLite rejects the syntax.
- `tests/hooks-imports.test.ts` fails. A string literal in your new code probably tripped its regex.
- Phase B: `EXPLAIN QUERY PLAN` does not name both new indexes, or you are about to bump `CODE_SCHEMA_VERSION` without the README approval line.
- A complexity error from `bun run lint:health` (cognitive complexity over 15) that splitting the function into a helper cannot fix without changing behaviour.

## Maintenance notes

- `matchesPath`, `terms` and the caps are unchanged; only the data access changed. Whoever later changes how a term matches a symbol must change both the SQL prefilter (`COLLATE NOCASE` / `lower()`) and the JS re-check in `symbolFiles`. The re-check is what keeps the rule exact.
- U+212A KELVIN SIGN in a symbol name is the one known difference from the old code (see "Current state"). Nothing in this repo's languages is expected to produce it.
- `graphCounts`, `graphHealth` and `refreshFileFacts` in `code-db.ts` still read every `files` row. If session start shows up as slow on large repos, they are the next place to look.
- Reviewers should check that no `ORDER BY` or index was added to `pendingFiles` (that would change the "files order" its callers sort from), and that the `relatedFiles` weight loop is byte-for-byte unchanged.
- Phase B is deferred to the owner because of the rebuild cost. If it is approved later, Step 6 stands alone on top of Phase A.
