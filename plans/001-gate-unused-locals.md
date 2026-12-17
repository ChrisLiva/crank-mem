# Plan 001: Make `bun run typecheck` fail on an unused import or local

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md` — unless a reviewer dispatched you and told you they
> maintain the index.
>
> **Drift check (run first)**: `git diff --stat f3a2e77..HEAD -- tsconfig.json dashboard/tsconfig.json src/hooks/lib/memory-write.ts src/hooks/lib/renames.ts tests/consolidation.test.ts tests/signals.test.ts`
> If any in-scope file changed since this plan was written, compare the
> "Current state" excerpts against the live code before proceeding; on a
> mismatch, treat it as a STOP condition.

## Status

- **Priority**: P2
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none
- **Category**: dx
- **Planned at**: commit `f3a2e77`, 2026-12-16

## Why this matters

No gate in this repo catches an import or local that a refactor left unused. `tsconfig.json` does not set `noUnusedLocals`, knip reports unused files and exports but not unused imports, and fallow only measures complexity. The project's own memory recorded this gap on 2026-11-12, when `tsc --noUnusedLocals` was clean. Since then, eight unused symbols have crept in: two in `src/hooks/lib/`, which is copied into every installed project, and six in tests. Turning the flag on deletes them and makes `bun run typecheck` catch the next one. That command already runs in `scripts/release.ts` and the release workflow's `check` job.

## Current state

Files:

- `tsconfig.json` — root TypeScript config. It covers `src/`, `tests/` and `scripts/`, and has no `noUnusedLocals`.
- `dashboard/tsconfig.json` — the dashboard package's config, which `bun run typecheck` also runs (`tsc --noEmit -p dashboard`).
- `src/hooks/lib/memory-write.ts` — the store's writes. Line 5 imports `NewObservation`, which this file never uses.
- `src/hooks/lib/renames.ts` — fills code.db's `renames` table. Line 3 imports `sqlite`, which this file never uses.
- `tests/consolidation.test.ts` — imports four helpers it never calls.
- `tests/signals.test.ts` — imports `setMtime` and declares `FRESH`, and uses neither.

`tsconfig.json` (whole file):

```json
{
  "compilerOptions": {
    "target": "es2023",
    "module": "nodenext",
    "moduleResolution": "nodenext",
    "lib": ["es2023"],
    "types": ["node", "bun"],
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "erasableSyntaxOnly": true,
    "verbatimModuleSyntax": true,
    "allowImportingTsExtensions": true,
    "noEmit": true,
    "skipLibCheck": true
  },
  "include": ["src/**/*.ts", "tests/**/*.ts", "scripts/**/*.ts"]
}
```

`dashboard/tsconfig.json` (whole file):

```json
{
  "compilerOptions": {
    "target": "es2022",
    "lib": ["es2023", "dom", "dom.iterable"],
    "module": "esnext",
    "moduleResolution": "bundler",
    "jsx": "react-jsx",
    "strict": true,
    "noEmit": true,
    "skipLibCheck": true,
    "types": [],
    "baseUrl": ".",
    "paths": { "@/*": ["./src/*"] }
  },
  "include": ["src/**/*.ts", "src/**/*.tsx"]
}
```

What `bunx tsc --noEmit --noUnusedLocals` prints today (exit 2):

```
src/hooks/lib/memory-write.ts(5,36): error TS6196: 'NewObservation' is declared but never used.
src/hooks/lib/renames.ts(3,1): error TS6133: 'sqlite' is declared but its value is never read.
tests/consolidation.test.ts(18,3): error TS6133: 'hookContext' is declared but its value is never read.
tests/consolidation.test.ts(25,3): error TS6133: 'seedPreferences' is declared but its value is never read.
tests/consolidation.test.ts(28,3): error TS6133: 'waitFor' is declared but its value is never read.
tests/consolidation.test.ts(40,3): error TS6133: 'spawnJob' is declared but its value is never read.
tests/signals.test.ts(13,3): error TS6133: 'setMtime' is declared but its value is never read.
tests/signals.test.ts(30,7): error TS6133: 'FRESH' is declared but its value is never read.
```

`bunx tsc --noEmit --noUnusedLocals -p dashboard` prints nothing and exits 0.

The offending lines:

`src/hooks/lib/memory-write.ts:5`
```ts
import type { DigestInput, Memory, NewObservation, Position, SessionKey } from "./memory.ts";
```

`src/hooks/lib/renames.ts:1-4`
```ts
import * as fs from "node:fs";
import * as path from "node:path";
import type * as sqlite from "node:sqlite";
import { readRepoHead, runGit } from "./activity.ts";
```

`tests/consolidation.test.ts:8-42`
```ts
import {
  buildGraph,
  appendRecords,
  cleanup,
  digestProject,
  commitFileAt,
  commitLaterChange,
  git,
  gitCommit,
  gitCommitAt,
  hookContext,
  makeCrankHome,
  readRecord,
  runCli,
  runHook,
  seedBullets,
  seedMemory,
  seedPreferences,
  temps,
  userRecord,
  waitFor,
} from "./helpers.ts";
import {
  type FakeScenario,
  type Journey,
  FIXTURE,
  TOKEN,
  expectStopped,
  journey,
  laterRecords,
  rerun,
  search,
  spawnJob,
  stop,
} from "./fake-claude.ts";
```

`tests/signals.test.ts:6-16` and `:26-30`
```ts
import {
  REPO_ROOT,
  childEnv,
  digestProject,
  makeCrankHome,
  makeCrankProject,
  runHook,
  setMtime,
  spoolEntry,
  spoolFiles,
} from "./helpers.ts";
```
```ts
const STOP = "src/hooks/stop.ts";
const SESSION_END = "src/hooks/session-end.ts";
const TRANSCRIPT = "/x/abc-1.jsonl";
// Any time after the files were written: cerebrum is fresher than all of them.
const FRESH = Date.now() + 1_000_000_000;
```

Facts already checked, so you don't have to:

- Every removed helper is still used by other test files, so knip, which flags unused exports, will not start failing:
  - `hookContext`, `seedPreferences`, `waitFor` and `setMtime` are exported from `tests/helpers.ts`.
  - `spawnJob` is exported from `tests/fake-claude.ts` and used by `tests/digest-job.test.ts`.
- `NewObservation` is still imported by `src/daemon/digest-route.ts`.
- **The phantom type parameter.** `src/daemon/gateway.ts:20` is `export type ModelRequest<T> = { system: string; input: string; schema: Schema };`. Its `T` is a phantom: callers write `ModelRequest<Digest>`, and `askClaude<T>(req: ModelRequest<T>)` infers its result type from it.
  - `noUnusedLocals` alone does **not** flag this parameter. Only `noUnusedParameters` does, and this plan does not turn that on.
  - So leave `gateway.ts` untouched. Do not "fix" the phantom. Removing it would make `askClaude`'s result untyped at every call site (`digest-prompt.ts:175`, `consolidate.ts:115`, `scripts/scope-eval.ts:74`, `scripts/eval/runner.ts:126`).

Conventions:

- Change nothing but the flag and the dead symbols.
- Keep each import list in its existing order and layout. `bun run format` (oxfmt) re-wraps anything left over.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Unused check (root) | `bunx tsc --noEmit --noUnusedLocals` | exit 0, no output |
| Typecheck (both configs) | `bun run typecheck` | exit 0 |
| Format | `bun run format` then `bun run format:check` | exit 0, "All matched files use the correct format." |
| Lint | `bun run lint:health` | exit 0 (complexity warnings are normal) |
| One test file | `bun test tests/consolidation.test.ts` | all pass, 0 fail |
| Full suite | `caffeinate -i bun run test` | at f3a2e77: 1,382 pass + 50 pass, 0 fail (~2 min) |

The tests need `crank-mem setup` to have been run once on the machine. It has been run here.

## Scope

**In scope** (the only files you should modify):
- `tsconfig.json`
- `dashboard/tsconfig.json`
- `src/hooks/lib/memory-write.ts`
- `src/hooks/lib/renames.ts`
- `tests/consolidation.test.ts`
- `tests/signals.test.ts`

**Out of scope** (do NOT touch):
- `src/daemon/gateway.ts`: its phantom `T` is deliberate and is not flagged by `noUnusedLocals`.
- `noUnusedParameters`: do not turn it on. It flags intended phantom and callback parameters, and that is a separate decision.
- `.crank/hooks/` in this repo: it is the vendored copy, and `crank-mem upgrade` regenerates it.
- `knip.json` and `.fallowrc.json`.

## Git workflow

- Branch: `advisor/001-gate-unused-locals`
- One commit. Conventional Commits, saying why. Example: `build(tsc): fail typecheck on unused imports and locals`. The body says that knip and fallow cannot catch an orphaned import and that eight had accumulated.
- Do NOT push or open a PR.

## Steps

### Step 1: Delete the eight unused symbols

Make these edits:

- `src/hooks/lib/memory-write.ts:5`: remove `NewObservation, ` from the type import. The line becomes `import type { DigestInput, Memory, Position, SessionKey } from "./memory.ts";`.
- `src/hooks/lib/renames.ts:3`: delete the whole line `import type * as sqlite from "node:sqlite";`.
- `tests/consolidation.test.ts`:
  - Remove `hookContext,`, `seedPreferences,` and `waitFor,` from the `./helpers.ts` import.
  - Remove `spawnJob,` from the `./fake-claude.ts` import.
- `tests/signals.test.ts`:
  - Remove `setMtime,` from the `./helpers.ts` import.
  - Delete the two lines `// Any time after the files were written: cerebrum is fresher than all of them.` and `const FRESH = Date.now() + 1_000_000_000;`. The comment describes only that constant.

**Verify**: `bunx tsc --noEmit --noUnusedLocals` → exit 0, no output.

### Step 2: Turn the flag on in both configs

- In `tsconfig.json`, add `"noUnusedLocals": true,` on the line after `"noUncheckedIndexedAccess": true,`.
- In `dashboard/tsconfig.json`, add `"noUnusedLocals": true,` on the line after `"strict": true,`.

**Verify**: `bun run typecheck` → exit 0.

**Verify the gate works**: temporarily add `import * as os from "node:os";` as line 1 of `src/hooks/lib/renames.ts`, then run `bun run typecheck`. Expect exit non-zero, with output containing `renames.ts(1,1): error TS6133: 'os' is declared but its value is never read.` Remove the line, run `bun run typecheck` again and expect exit 0. Confirm `git diff --stat -- src/hooks/lib/renames.ts` shows only the step 1 deletion.

### Step 3: Run every gate

**Verify**:

- `bun run format:check` → exit 0. If it fails, run `bun run format`, then check that `git status` lists only in-scope files.
- `bun run lint:health` → exit 0.
- `bun test tests/consolidation.test.ts tests/signals.test.ts` → all pass, 0 fail.
- `caffeinate -i bun run test` → 0 fail. If only `tests/tool-lock.test.ts` fails, it is a known flake: rerun it alone with `bun test tests/tool-lock.test.ts` before treating it as a regression.

## Test plan

- No new tests. The gate is `bun run typecheck` itself, and step 2 checks that it fires on a planted unused import.
- `tests/consolidation.test.ts` and `tests/signals.test.ts` must still pass unchanged apart from the deleted imports.

## Done criteria

- [ ] `bunx tsc --noEmit --noUnusedLocals` exits 0
- [ ] `grep -n noUnusedLocals tsconfig.json dashboard/tsconfig.json` shows one line in each file
- [ ] `bun run typecheck` exits 0
- [ ] `bun run format:check` and `bun run lint:health` exit 0
- [ ] `caffeinate -i bun run test` reports 0 fail
- [ ] `git diff --stat f3a2e77 -- src/daemon/gateway.ts` is empty
- [ ] `git status` shows only the six in-scope files modified (plus `plans/README.md`)
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report back if:

- `bunx tsc --noEmit --noUnusedLocals` reports a file or symbol not in the list under "Current state". The code has drifted; list the new hits.
- `bun run typecheck` reports an error in `src/daemon/gateway.ts` after step 2. That would mean `noUnusedLocals` does flag the phantom type parameter under the installed TypeScript version. Do not edit `gateway.ts`; report the TypeScript version (`bunx tsc -v`).
- Removing an import makes a test fail. The symbol was used through a path tsc does not see; restore it and report.
- `bun run lint:health` (knip) starts reporting an unused export of `tests/helpers.ts` or `tests/fake-claude.ts`.

## Maintenance notes

- From now on, a refactor that orphans an import fails `bun run typecheck`, both locally and in the release `check` job.
- A future phantom type parameter is fine under this flag. If anyone later turns on `noUnusedParameters`, `ModelRequest<T>` in `src/daemon/gateway.ts` needs a decision first; the phantom is load-bearing for `askClaude`'s typed result.
- When updating TypeScript (currently 5.9.3), re-run the planted-import check from step 2.
