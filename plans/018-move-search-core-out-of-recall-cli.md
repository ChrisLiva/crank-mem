# Plan 018: Move the shared recall search functions out of the `search`/`timeline`/`get` command module

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md` — unless a reviewer dispatched you and told you they
> maintain the index.
>
> **Drift check (run first)**: `git diff --stat f3a2e77..HEAD -- src/cli/recall.ts src/cli/recall-search.ts src/cli/dashboard-server.ts scripts/text-search-eval.ts scripts/recall-eval.ts tests/text-search-eval.test.ts tests/recall-cli.test.ts CLAUDE.md`
> If any in-scope file changed since this plan was written, compare the
> "Current state" excerpts against the live code before proceeding; on a
> mismatch, treat it as a STOP condition. (`CLAUDE.md` changes often. Only
> the two sentences quoted below matter for this plan.)

## Status

- **Priority**: P3
- **Effort**: S-M
- **Risk**: LOW. A pure move; the tests are black-box.
- **Depends on**: none. `plans/016-resolve-graph-seeds-in-sql.md` touches none of these files, so the two can land in either order. If `plans/001-*` (turn on `noUnusedLocals`) has landed, `bun run typecheck` will also catch any import this move orphans.
- **Category**: tech-debt
- **Planned at**: commit `f3a2e77`, 2026-12-16

## Why this matters

`src/cli/recall.ts` (831 lines) is the module behind three commands, `search`, `timeline` and `get`. `src/cli/main.ts` loads it by dynamic import. It also exports three things other layers use as a library:
- `queryVector`
- `passageLines`
- `TEXT_LINES`

The dashboard server, two eval scripts and two test files import them from the command module. So the dashboard loads the whole CLI command (argument parsing, `COMMANDS`, usage recording, printing) to get one embedding helper. And a change to command handling in `recall.ts` shows up in the review of the dashboard and the evals.

This plan moves those three, and the two types they need, into `src/cli/recall-search.ts`. The importers then depend on a small module with no command code. Behaviour does not change.

## Current state

Importers of `src/cli/recall.ts` (from `grep -rn "recall.ts\"" src scripts tests`):

```
src/cli/main.ts:12:  search: async (args) => (await import("./recall.ts")).search(args),
src/cli/main.ts:13:  timeline: async (args) => (await import("./recall.ts")).timeline(args),
src/cli/main.ts:14:  get: async (args) => (await import("./recall.ts")).get(args),
src/cli/dashboard-server.ts:25:import { queryVector } from "./recall.ts";
scripts/text-search-eval.ts:13:import { passageLines, queryVector, TEXT_LINES } from "../src/cli/recall.ts";
scripts/recall-eval.ts:10:import { queryVector } from "../src/cli/recall.ts";
tests/text-search-eval.test.ts:13:import { TEXT_LINES } from "../src/cli/recall.ts";
tests/recall-cli.test.ts:26:import { TEXT_LINES } from "../src/cli/recall.ts";
```

`main.ts` keeps importing `./recall.ts`, since the command handlers stay there. The other five change.

The code to move, `src/cli/recall.ts:523-539`:

```ts
/**
 * The query's embedding, or null when the store holds no `EMBED_MODEL` vectors or the local model
 * cannot run. It never fetches and never prints.
 */
export async function queryVector(
  memory: MemoryReader,
  text: string,
  host?: string,
): Promise<SearchQuery["vector"]> {
  if (!memory.hasVectors(EMBED_MODEL)) return null;
  try {
    const [values] = await embed([text], { remote: false, host });
    return { model: EMBED_MODEL, values: values! };
  } catch {
    return null;
  }
}
```

`src/cli/recall.ts:552-587`:

```ts
/** How many passage lines a plain search shows. */
export const TEXT_LINES = 5;
export type PassageLine = PassageHit & { name: string; root: string };

/** The passages a search shows: the searched project's and its linked projects', best first, one per session. */
export function passageLines(
  memory: MemoryReader,
  current: string,
  only: Target | null,
  query: PassageQuery,
): PassageLine[] {
  const targets = only
    ? [only]
    : [{ name: "", root: current }, ...linkedProjects(memory).filter((l) => l.root !== current)];
  const lists = targets.map((target) => {
    const read = readText(target.root, (db) => searchPassages(db, query));
    return read.status === "open" ? read.value.map((hit) => ({ ...hit, ...target })) : [];
  });
  // Each project's lines keep their order; a rank in one project says nothing about a rank in another, so the
  // next line comes from the project whose next passage has the highest `strength`, the current project on a
  // tie. `strength` favours the project with more passages.
  const lines: PassageLine[] = [];
  const seen = new Set<string>();
  while (lines.length < query.limit) {
    const next = lists
      .filter((list) => list.length > 0)
      .reduce<PassageLine[] | null>(
        (best, list) => (best && best[0]!.strength >= list[0]!.strength ? best : list),
        null,
      );
    if (!next) break;
    const line = next.shift()!;
    if (!seen.has(line.sessionId) && seen.add(line.sessionId)) lines.push(line);
  }
  return lines;
}
```

The type `passageLines` takes, `src/cli/recall.ts:338-339`. It is used across `recall.ts` too: `Scope`, `namedStore`, `searchTargets`, `targetFiles`, `routeHandles`:

```ts
/** A store a search reads: `name` prefixes its lines (`""` for the current project). */
type Target = { name: string; root: string };
```

The imports at the top of `src/cli/recall.ts` that only the moved code uses, from lines 2-11 and 30:
- `embed`, from `../daemon/embedder.ts`
- `searchPassages` and `type PassageHit`, from `../daemon/passages.ts`

`PassageQuery` is used only in `passageLines`'s signature: check with grep after the move. `EMBED_MODEL`, `modelPresent`, `readText`, `linkedProjects` and `passageById` are still used by code that stays (lines 207, 209, 402, 764).

Two places stay in `recall.ts` on purpose:
- `printPassages` (`recall.ts:544-550`), which prints with `console.log`. It is command output.
- `PASSAGE_HEADING` (`recall.ts:541`).

Vocabulary (`GLOSSARY.md`):
- **Recall**: "An agent's reading of the store and the session text through search, timeline and get." (_Avoid_: Retrieval, lookup, query.)
- **Passage**: "A part of a session's text that search can find and get can open." (_Avoid_: Chunk, snippet, excerpt.)

Hence the module name `recall-search.ts`, and no "retrieval" or "chunk" in any name or comment.

`CLAUDE.md` sentences naming the old home, which must be updated:
- Line 15 (the `text-search-eval.ts` command): "score `src/cli/recall.ts` → `passageLines`, the passage search, on a labelled set"
- Line 39 (Architecture → CLI): "`search`, `timeline` and `get` live in `src/cli/recall.ts`, where `passageLines` merges the searched project's and its linked projects' passages by match strength, one per session, up to `TEXT_LINES`, for a plain `search`"

`docs/adr/0028-session-text-search.md:11` also names `src/cli/recall.ts` → `passageLines`. ADRs record settled history and are **not** edited.

Conventions:
- Comments keep only a current constraint; see the `withLock` comments in `src/hooks/lib/lock.ts`.
- Move doc comments with their functions, word for word.
- Every comment naming a moved thing is rewritten: grep `src`, `scripts`, `tests` and `CLAUDE.md`.
- `tsconfig.json` does not set `noUnusedLocals` (unless plan 001 has landed), so `bun run typecheck` will not catch an import the move leaves unused. Check with `bunx tsc --noEmit --noUnusedLocals` and compare against the baseline in Step 1.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Typecheck | `bun run typecheck` | exit 0 |
| Unused imports | `bunx tsc --noEmit --noUnusedLocals 2>&1 \| grep -c "error TS"` | the same count as the Step 1 baseline (8 at `f3a2e77`, or 0 if plan 001 landed) |
| Format | `bun run format` then `bun run format:check` | exit 0 |
| Lint (knip + complexity) | `bun run lint:health` | exit 0; knip lists no unused export or file |
| Focused tests | `bun test tests/recall-cli.test.ts tests/text-search-eval.test.ts tests/recall-eval.test.ts tests/dashboard.test.ts tests/cli-commands.test.ts` | 0 fail |
| Script imports load | `bun scripts/text-search-eval.ts --nope; echo $?` and `bun scripts/recall-eval.ts --nope; echo $?` | each prints its `usage:` line and `1`; an import error would show a stack trace instead |
| Full suite | `caffeinate -i bun run test` | 0 fail in both lanes (baseline at `f3a2e77`: 1,382 + 50 pass, about 2 min) |

Tests need `crank-mem setup` run once (it has been on the planning machine).

## Scope

**In scope** (the only files you should modify):
- `src/cli/recall-search.ts` (create)
- `src/cli/recall.ts`
- `src/cli/dashboard-server.ts`: the import line only
- `scripts/text-search-eval.ts`: the import line only
- `scripts/recall-eval.ts`: the import line only
- `tests/text-search-eval.test.ts`: the import line only
- `tests/recall-cli.test.ts`: the import line only
- `CLAUDE.md`: only the two sentences quoted above

**Out of scope** (do NOT touch, even though they look related):
- `federatedSearch`, `storeHits`, `searchTargets`, `preferenceHits` and the rest of the ranked-list search in `recall.ts`: only the `search` command uses them, so moving them buys nothing now. Defer it until a second caller exists.
- The dashboard's own search route (`src/cli/dashboard-server.ts:169-190`). It ranks differently from the CLI's federated search, and unifying the two is a behaviour change.
- `src/cli/main.ts`, since the commands stay in `recall.ts`.
- `docs/adr/*`: settled history.
- Any change to the moved functions' bodies, signatures or doc comments.

## Git workflow

- Branch: `advisor/018-move-search-core-out-of-recall-cli`
- One commit. Use Conventional Commits that explain why, as in `git log` (e.g. `refactor(text): share one sessions.db reader and correct outgrown docs`). Suggested:
  `refactor(search): move the recall search functions the dashboard and evals share out of the command module`
- Do NOT push or open a PR.

## Steps

### Step 1: Record the baseline

```sh
bunx tsc --noEmit --noUnusedLocals 2>&1 | grep -c "error TS"
bun test tests/recall-cli.test.ts tests/text-search-eval.test.ts
```

**Verify**:
- The first prints a number. Write it down: 8 at `f3a2e77`, 0 if plan 001 landed.
- The tests show 0 fail.

### Step 2: Create `src/cli/recall-search.ts`

Create the file with:
- A one-line file comment in the repo's style, e.g. `// The recall search functions the search command, the dashboard and the eval scripts share.`
- `export type Target = { name: string; root: string };`, with its doc comment from `recall.ts:338`
- `queryVector`, cut from `recall.ts` with its doc comment
- `TEXT_LINES`, `PassageLine` and `passageLines`, cut from `recall.ts` with their doc comments and the in-body comment
- The imports these need, and only these:
  - `EMBED_MODEL` and `embed` from `../daemon/embedder.ts`
  - `searchPassages`, `type PassageHit` and `type PassageQuery` from `../daemon/passages.ts`
  - `readText` from `../daemon/text-store.ts`
  - `type MemoryReader` and `type SearchQuery` from `../hooks/lib/memory.ts`
  - `linkedProjects` from `../hooks/lib/linked.ts`

Do not import anything from `./recall.ts`, `./args.ts`, `./commands.ts` or `../hooks/lib/usage.ts`. The point of the move is that this module carries no command code.

**Verify**: `grep -n "recall.ts\|args.ts\|commands.ts\|usage.ts" src/cli/recall-search.ts` → no output.

### Step 3: Point `recall.ts` and the importers at the new module

1. In `src/cli/recall.ts`, delete the moved code and the local `type Target`. Add:

   ```ts
   import { passageLines, queryVector, TEXT_LINES, type PassageLine, type Target } from "./recall-search.ts";
   ```

   Keep only the names `recall.ts` still uses; `bunx tsc --noEmit --noUnusedLocals` tells you which are unused. Then remove the imports nothing in `recall.ts` uses any more. Expected: `embed`, `searchPassages`, `PassageHit`, and probably `PassageQuery`. Confirm each with `grep -n "<name>" src/cli/recall.ts` before deleting.
2. `src/cli/dashboard-server.ts:25` → `import { queryVector } from "./recall-search.ts";`
3. `scripts/text-search-eval.ts:13` → `import { passageLines, queryVector, TEXT_LINES } from "../src/cli/recall-search.ts";`
4. `scripts/recall-eval.ts:10` → `import { queryVector } from "../src/cli/recall-search.ts";`
5. `tests/text-search-eval.test.ts:13` and `tests/recall-cli.test.ts:26` → `import { TEXT_LINES } from "../src/cli/recall-search.ts";`

**Verify**:
- `bun run typecheck` → exit 0
- `bunx tsc --noEmit --noUnusedLocals 2>&1 | grep -c "error TS"` → the Step 1 number. A higher number means an import was orphaned; remove it.
- `grep -rn "from \"\(\.\./\)*\(src/\)\?cli/recall.ts\"\|from \"\./recall.ts\"" src scripts tests` → no output. `main.ts` uses `import("./recall.ts")`, a dynamic import, which this pattern does not match.
- `grep -rn "export.*\(queryVector\|passageLines\|TEXT_LINES\)" src/cli/recall.ts` → no output

### Step 4: Update the two `CLAUDE.md` sentences

- Line 15: replace "score `src/cli/recall.ts` → `passageLines`, the passage search," with "score `src/cli/recall-search.ts` → `passageLines`, the passage search,"
- Line 39: replace exactly "`search`, `timeline` and `get` live in `src/cli/recall.ts`, where `passageLines` merges" with "`search`, `timeline` and `get` live in `src/cli/recall.ts`; `queryVector` and `passageLines`, which the dashboard and the eval scripts also call, live in `src/cli/recall-search.ts`, where `passageLines` merges". Leave the rest of the sentence unchanged.

**Verify**:
- `grep -n "recall.ts\` → \`passageLines" CLAUDE.md` → no output
- `grep -c "recall-search.ts" CLAUDE.md` → 2

### Step 5: Run every gate

```sh
bun run format && bun run format:check && bun run typecheck && bun run lint:health
bun scripts/text-search-eval.ts --nope; echo $?
bun scripts/recall-eval.ts --nope; echo $?
caffeinate -i bun run test
```

**Verify**:
- The formatters, `typecheck` and `lint:health` exit 0. knip must list no unused export: `Target` and `PassageLine` are used by `recall.ts`.
- Each script prints its `usage:` line followed by `1`.
- The full suite has 0 fail in both lanes.

Then commit.

## Test plan

- No new tests. This is a pure move, and the existing black-box tests cover every moved function through the real commands:
  - `tests/recall-cli.test.ts` runs `crank-mem search` as a child process, including the passage lines and the `TEXT_LINES` cap at lines 782-808.
  - `tests/text-search-eval.test.ts` runs `scripts/text-search-eval.ts`, which calls `passageLines` and `queryVector`.
  - `tests/dashboard.test.ts` covers the dashboard search route, which calls `queryVector`.
  - `tests/recall-eval.test.ts` runs `scripts/recall-eval.ts`.
- Verification: `caffeinate -i bun run test` → 0 fail, the same pass count as the baseline.

## Done criteria

- [ ] `bun run typecheck` exits 0
- [ ] `bun run format:check` exits 0
- [ ] `bun run lint:health` exits 0
- [ ] `caffeinate -i bun run test` → 0 fail; pass count equals the pre-change count
- [ ] `bunx tsc --noEmit --noUnusedLocals 2>&1 | grep -c "error TS"` equals the Step 1 baseline
- [ ] `grep -rn "recall.ts\"" src/cli/dashboard-server.ts scripts tests` → no output
- [ ] `grep -n "recall.ts\|args.ts\|commands.ts\|usage.ts" src/cli/recall-search.ts` → no output
- [ ] `wc -l < src/cli/recall.ts` is at least 50 lines lower than 831
- [ ] `git status --porcelain` lists only in-scope files
- [ ] `plans/README.md` row for 018 updated

## STOP conditions

Stop and report back (do not improvise) if:

- The excerpts above do not match `src/cli/recall.ts`. For example, `passageLines` or `queryVector` has a new signature, or a new export of `recall.ts` is imported elsewhere.
- `grep -rn "recall.ts" src scripts tests dashboard/src` finds an importer not listed in "Current state".
- The moved code needs any of `parseArgs`, `COMMANDS`, `recordUsage`, `console.log` or another `recall.ts`-private helper. That means the boundary is wrong; report which name.
- Any test fails after the move. A pure move cannot change behaviour, so do not edit a test's expectation.
- knip reports `Target` or `PassageLine` unused. Report it rather than un-exporting it blindly, since `recall.ts` should be using both.

## Maintenance notes

- The next function that the dashboard, an eval and the CLI all need belongs in `recall-search.ts`, not `recall.ts`. A reviewer should reject a new `import … from "../src/cli/recall.ts"` outside `main.ts`.
- If the dashboard ever adopts the CLI's federated ranking, move `federatedSearch` and its helpers here at that time. Doing it now would move code that has one caller.
- `docs/adr/0028-session-text-search.md` still says `src/cli/recall.ts` → `passageLines`. That is fine: ADRs record what was true when they were decided.
